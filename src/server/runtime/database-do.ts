/**
 * FreshbosDatabaseDO: the single SQLite-backed Durable Object that holds the Freshbos database.
 *
 * - `call(op, input, meta)` is the Workers RPC entry point used by every Start server route
 *   (through `callDb()` in src/server/rpc.ts). Session checks, RBAC and the operation all run here,
 *   in one round trip, against the synchronous SQLite API.
 * - The object has no `fetch` handler: HTTP is only ever served by the Start routes in the Worker.
 * - `alarm()` runs background work: the in-app FreshBooks import advances one bounded step per alarm
 *   (src/server/freshbooks/import-job.ts), and AI categorization works through new uncategorized
 *   expenses in small batches (src/server/ai/categorize.ts). The alarm re-arms for whichever needs
 *   to run next. Recurring invoices and recurring expenses (src/server/recurring) run here too, and
 *   late-payment reminders and late fees (src/server/reminders).
 */
import { connect } from "cloudflare:sockets";
import { DurableObject } from "cloudflare:workers";
import { createWorkerSqliteDatabase, ensureWorkerSchema } from "../../db/d1-adapter";
import type { DatabaseClient, SqliteDatabase } from "../../db/d1-adapter";
import { APP_NAME } from "../../shared/app-info";
import { aiCategorizationPendingAt, runAiCategorizationStep } from "../ai/categorize";
import { configureAiBinding } from "../ai/decider";
import type { WorkersAiBinding } from "../ai/decider";
import {
  deliverNotificationEmails,
  notificationsPendingAt,
} from "../notifications/notification-emails";
import { recurringPendingAt, runRecurringStep } from "../recurring/recurring";
import { retainersPendingAt, runRetainersStep } from "../recurring/retainers";
import { recordLockedSkips } from "../recurring/locked-skips";
import type { LockedSkip } from "../recurring/locked-skips";
import { remindersPendingAt, runRemindersStep } from "../reminders/reminders";
import {
  recurringExpensesPendingAt,
  runRecurringExpensesStep,
} from "../recurring/recurring-expenses";
import { createServices, prepareDatabase } from "../app-context";
import type { AppServices } from "../app-context";
import { freshbooksHosts } from "../freshbooks/client";
import { pendingAlarmAt, runImportStep } from "../freshbooks/import-job";
import { handleAuthRequest } from "../auth/handler";
import type { SerializedRequest, SerializedResponse } from "../auth/handler";
import { executeOp } from "../ops/execute";
import { getStripeCheckoutConfig } from "../ops/public-shared";
import { prepareSetupCode } from "../ops/setup";
import { ingestReceiptEmail } from "../receipts/inbox";
import type { InboundReceiptEmail, IngestResult } from "../receipts/types";
import type { OpResult, RequestMeta } from "../ops/types";
import { configureSecretKey, isEncryptionEnabled } from "../security/secret-box";
import {
  configureEmailBinding,
  configureEmailRuntime,
  configureSmtpConnector,
} from "../services/email-service";
import type { EmailBinding, SmtpConnector } from "../services/email-service";
import { createFileStorage } from "../storage/sqlite-file-storage";
import { loadRuntimeConfig } from "./env";
import type { RuntimeConfig, WorkerEnv } from "./env";

export class FreshbosDatabaseDO extends DurableObject<WorkerEnv> {
  private readonly db: DatabaseClient;
  private readonly sqlite: SqliteDatabase;
  private readonly config: RuntimeConfig;
  private readonly services: AppServices;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    this.config = loadRuntimeConfig(env);

    // Process-wide runtime settings (this isolate only ever hosts this one object).
    configureSecretKey(this.config.settingsEncryptionKey);
    configureEmailRuntime({ runtime: "worker", env: this.config.vars });
    configureSmtpConnector(connect as unknown as SmtpConnector);
    configureEmailBinding((env as { EMAIL?: unknown }).EMAIL as EmailBinding | undefined);
    configureAiBinding((env as { AI?: unknown }).AI as WorkersAiBinding | undefined);

    const database = createWorkerSqliteDatabase(ctx.storage);
    this.db = database.db;
    this.sqlite = database.sqlite;
    ensureWorkerSchema(this.sqlite);
    prepareDatabase({ db: this.db, sqlite: this.sqlite, env: this.config.runtimeEnv });
    if (!isEncryptionEnabled() && this.config.runtimeEnv.production) {
      console.warn(
        `[${APP_NAME}] SETTINGS_ENCRYPTION_KEY is not set: secrets saved in Settings (SMTP password, API keys) are stored unencrypted.`,
      );
    }
    if (this.config.runtimeEnv.production && !this.config.runtimeEnv.appUrl) {
      console.warn(
        `[${APP_NAME}] APP_URL is not set. Password-reset and invite emails, share links and Stripe redirects need it.`,
      );
    }

    this.services = createServices({
      db: this.db,
      sqlite: this.sqlite,
      storage: createFileStorage((env as { FILES?: R2Bucket }).FILES, database.sqlite),
      env: this.config.runtimeEnv,
      scheduleAlarm: (atMs) => this.scheduleAlarm(atMs),
      defer: (task) => ctx.waitUntil(task),
    });
    prepareSetupCode(this.services);

    // Resume background work after a restart or deploy: re-arm the alarm if a job is still active.
    const pending = earliest(
      earliest(pendingAlarmAt(this.sqlite), this.aiPendingAt()),
      earliest(this.recurringAt(), earliest(this.notificationsAt(), this.remindersAt())),
    );
    if (pending !== null) ctx.waitUntil(this.scheduleAlarm(pending));
  }

  /** Sets the alarm to `atMs` unless one is already set to fire sooner. */
  private async scheduleAlarm(atMs: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > atMs) await this.ctx.storage.setAlarm(atMs);
  }

  /** When background AI categorization should run, or null. Never throws. */
  private aiPendingAt(): number | null {
    try {
      return aiCategorizationPendingAt({ db: this.db, sqlite: this.sqlite });
    } catch {
      return null;
    }
  }

  /** When recurring invoices, recurring expenses or retainer periods are next due, or null. Never throws. */
  private recurringAt(): number | null {
    let invoicesAt: number | null = null;
    let expensesAt: number | null = null;
    try {
      invoicesAt = recurringPendingAt(this.db);
    } catch {
      invoicesAt = null;
    }
    try {
      expensesAt = recurringExpensesPendingAt(this.db);
    } catch {
      expensesAt = null;
    }
    let retainersAt: number | null = null;
    try {
      retainersAt = retainersPendingAt(this.db);
    } catch {
      retainersAt = null;
    }
    return earliest(earliest(invoicesAt, expensesAt), retainersAt);
  }

  /** When a late-payment reminder or late fee is next due, or null. Never throws. */
  private remindersAt(): number | null {
    try {
      return remindersPendingAt(this.db, this.sqlite);
    } catch {
      return null;
    }
  }

  /** When queued notification emails are next due, or null. Never throws. */
  private notificationsAt(): number | null {
    try {
      return notificationsPendingAt(this.db);
    } catch {
      return null;
    }
  }

  /** Durable Object alarm: one step of the in-app FreshBooks import, one AI batch, any due recurring invoices and expenses, reminders and late fees, and queued notification emails, then the next alarm. */
  async alarm(): Promise<void> {
    const { nextRunAt: importAt } = await runImportStep({
      sqlite: this.sqlite,
      storage: this.services.storage,
      fetch: this.services.fetch,
      hosts: freshbooksHosts(this.config.runtimeEnv),
    });
    let aiAt: number | null = null;
    try {
      aiAt = await runAiCategorizationStep({
        db: this.db,
        sqlite: this.sqlite,
        recordEvent: this.services.recordEvent,
      });
    } catch (err) {
      console.error(`[${APP_NAME}] AI categorization step failed`, err);
    }
    // Catch-up dates skipped because the books are locked: one notification for all three steps.
    const lockedSkips: LockedSkip[] = [];
    let recurringAt: number | null = null;
    try {
      recurringAt = await runRecurringStep({
        db: this.db,
        sqlite: this.sqlite,
        stripe: getStripeCheckoutConfig(this.services),
        recordEvent: this.services.recordEvent,
        lockedSkips,
      });
    } catch (err) {
      console.error(`[${APP_NAME}] Recurring invoices step failed`, err);
    }
    try {
      recurringAt = earliest(
        recurringAt,
        await runRetainersStep({
          db: this.db,
          sqlite: this.sqlite,
          stripe: getStripeCheckoutConfig(this.services),
          recordEvent: this.services.recordEvent,
          lockedSkips,
        }),
      );
    } catch (err) {
      console.error(`[${APP_NAME}] Retainer periods step failed`, err);
    }
    let recurringExpensesAt: number | null = null;
    try {
      recurringExpensesAt = await runRecurringExpensesStep({
        db: this.db,
        sqlite: this.sqlite,
        recordEvent: this.services.recordEvent,
        lockedSkips,
      });
    } catch (err) {
      console.error(`[${APP_NAME}] Recurring expenses step failed`, err);
    }
    try {
      recordLockedSkips(this.services.recordEvent, lockedSkips);
    } catch (err) {
      console.error(`[${APP_NAME}] Recording skipped locked dates failed`, err);
    }
    // After recurring invoices, so an invoice issued today is looked at too.
    let remindersAt: number | null = null;
    try {
      remindersAt = await runRemindersStep({
        db: this.db,
        sqlite: this.sqlite,
        appUrl: this.config.runtimeEnv.appUrl,
        recordEvent: this.services.recordEvent,
      });
    } catch (err) {
      console.error(`[${APP_NAME}] Reminders and late fees step failed`, err);
    }
    // Last, so emails queued by the steps above (a recurring invoice sent) go out in this run.
    const notifyAt = await deliverNotificationEmails({ db: this.db, sqlite: this.sqlite });
    const next = earliest(
      earliest(importAt, aiAt),
      earliest(earliest(recurringAt, recurringExpensesAt), earliest(remindersAt, notifyAt)),
    );
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  /** Workers RPC: run one registered op. Never throws; errors come back as `{ ok: false, status }`. */
  async call(op: string, input: unknown, meta: RequestMeta): Promise<OpResult> {
    const result = await executeOp(
      {
        services: this.services,
        adminToken: this.config.adminSeedToken,
        databaseSize: () => this.ctx.storage.sql.databaseSize,
      },
      op,
      input,
      meta,
    );
    // A change may have added uncategorized expenses (an import, a bank sync, a new expense) or
    // turned AI categorization on: wake the background categorizer if it has work.
    // A template (invoice or expense) created, edited or resumed may move the next recurring date.
    // An invoice sent, paid or given a new due date (or new reminder settings) moves its reminders.
    if (result.ok && meta.method !== "GET") {
      const next = earliest(earliest(this.aiPendingAt(), this.recurringAt()), this.remindersAt());
      if (next !== null) await this.scheduleAlarm(next);
    }
    // Any call can queue a notification email (a webhook, a client opening an invoice): send it soon.
    const notifyAt = this.notificationsAt();
    if (notifyAt !== null) await this.scheduleAlarm(notifyAt);
    return result;
  }

  /**
   * Workers RPC from the Worker's `email()` handler (src/server/receipts/email-handler.ts): a receipt
   * emailed in by a team member becomes a draft expense or an upload.
   */
  /** Better Auth (/api/auth/*, OAuth discovery): runs against this object's database. */
  async auth(request: SerializedRequest): Promise<SerializedResponse> {
    return handleAuthRequest(this.services, request);
  }

  async receiveReceiptEmail(email: InboundReceiptEmail): Promise<IngestResult> {
    const result = await ingestReceiptEmail(this.services, email);
    // New expenses may be uncategorized: wake the background categorizer if it is on.
    if (result.ok && result.expenses.length) {
      const next = this.aiPendingAt();
      if (next !== null) await this.scheduleAlarm(next);
    }
    return result;
  }
}

function earliest(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}
