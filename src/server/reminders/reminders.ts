/**
 * Late-payment reminders and late fees, the way FreshBooks does them
 * (https://support.freshbooks.com/hc/en-us/articles/227559727):
 *
 * - Up to 3 reminder emails per unpaid invoice, each a number of days before or after its due date.
 *   Paid (fully), draft, archived and deleted invoices get none; partly paid ones do, for what's left.
 * - A late fee is added once, `days` after the due date, as a late fee line on the invoice: a
 *   percentage of the invoice total or of the outstanding balance, or a flat amount, with up to two
 *   taxes. The invoice total, balance, client balance and reports all follow from that line. The
 *   line is marked as the late fee (see isLateFeeLine), and its name and description are in the
 *   client's language ("Frais de retard" for a French client).
 * - Each invoice carries its own settings (see ./config.ts for where they come from).
 * - The reminder email is in the client's language while the business uses the built-in text. A
 *   subject or message the business customised (Settings → Reminders) is sent as written, the way
 *   saved email templates are (Settings → Email). Amounts and dates use the client's formatting.
 *
 * Runs in the Durable Object's alarm (src/server/runtime/database-do.ts), next to recurring invoices.
 * Every step (invoice, kind, step, due date) is claimed in invoice_automation_runs before anything is
 * sent or charged, so a retried or repeated alarm never sends a reminder or adds a fee twice. Moving
 * the due date starts a new schedule.
 *
 * Catch-up: when several reminders are due at once (the invoice was just sent, or its due date moved
 * back), only the latest is sent. Anything more than GRACE_DAYS late is recorded as skipped rather
 * than sent or charged, so turning the feature on, or importing old overdue invoices, never sends a
 * burst of reminders or back-dates fees.
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/client";
import { clients, invoiceAutomationRuns, invoices } from "../../db/schema";
import {
  DEFAULT_REMINDER_BODY,
  DEFAULT_REMINDER_SUBJECT,
  isLateFeeLine,
  daysBetween,
  isIsoDate,
  lateFeeDate,
  lateFeeMinor,
  lateFeeOn,
  normalizeLateFee,
  normalizeReminders,
  reminderDate,
} from "../../shared/late-payments";
import type { LateFee, LateReminder } from "../../shared/late-payments";
import {
  defaultReminderEmail,
  documentTranslator,
  reminderDueStatus,
} from "../../shared/document-i18n";
import { formatMinor, parseMinor } from "../../shared/money";
import { clientDocumentLocale } from "../document-locale";
import { zonedMorning } from "../recurring/recurring";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { assertTransactionUnlocked } from "../repositories/lock-date";
import { getResource, updateTypedResource } from "../repositories/resources";
import { readSettings } from "../settings-store";
import { getOrCreatePublicToken } from "../services/auth-store";
import { sendEmail } from "../services/email-service";
import { readRemindersSettings } from "./config";

/** Reminders and fees more than this many days late are skipped, not sent or charged. */
export const GRACE_DAYS = 7;

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;
export type ReminderDeps = {
  db: DatabaseClient;
  sqlite: SqliteDatabase;
  /** Public base URL (APP_URL), for the "View and pay" link. Without it the PDF is attached. */
  appUrl?: string | null;
};

type InvoiceRow = typeof invoices.$inferSelect;

export type StepKind = "reminder" | "late_fee";
export type StepStatus = "sent" | "applied" | "skipped" | "failed";
export type StepResult = {
  invoiceSourceId: string;
  kind: StepKind;
  step: number;
  scheduledFor: string;
  status: StepStatus;
  detail?: string;
};

// ---------------------------------------------------------------------------
// Which invoices, and what is due
// ---------------------------------------------------------------------------

function isOpen(inv: InvoiceRow): boolean {
  if ((inv.visibilityState ?? 0) !== 0) return false;
  if (inv.displayStatus === "draft" || inv.v3Status === "draft" || inv.status === "draft")
    return false;
  if (inv.paymentStatus === "paid") return false;
  if (parseMinor(inv.outstanding ?? inv.amount) <= 0) return false;
  return isIsoDate(inv.dueDate);
}

/** Unpaid, sent invoices (not drafts, not archived or deleted) with a due date. */
function openInvoices(db: DatabaseClient): InvoiceRow[] {
  return db.select().from(invoices).all().filter(isOpen);
}

type Planned = { kind: StepKind; step: number; date: string };

/** Every reminder and late fee step of an invoice, for its current due date. */
export function plannedSteps(
  dueDate: string,
  reminders: LateReminder[] | null,
  lateFee: LateFee | null,
): Planned[] {
  const out: Planned[] = [];
  for (const r of reminders ?? []) {
    if (r.enabled) out.push({ kind: "reminder", step: r.position, date: reminderDate(dueDate, r) });
  }
  if (lateFeeOn(lateFee))
    out.push({ kind: "late_fee", step: 1, date: lateFeeDate(dueDate, lateFee!) });
  return out;
}

function claimedKeys(sqlite: SqliteDatabase): Set<string> {
  const rows = sqlite
    .prepare("SELECT invoice_source_id, kind, step, due_date FROM invoice_automation_runs")
    .all() as Array<{ invoice_source_id: string; kind: string; step: number; due_date: string }>;
  return new Set(rows.map((r) => key(r.invoice_source_id, r.kind, r.step, r.due_date)));
}

function key(invoice: string, kind: string, step: number, due: string): string {
  return `${invoice}\u0000${kind}\u0000${step}\u0000${due}`;
}

/** Claims a step. False when it was already claimed (sent, applied or skipped before). */
function claim(
  sqlite: SqliteDatabase,
  inv: InvoiceRow,
  p: Planned,
  status: StepStatus,
  detail: string | null = null,
): boolean {
  const res = sqlite
    .prepare(
      `INSERT OR IGNORE INTO invoice_automation_runs
        (invoice_source_id, kind, step, due_date, scheduled_for, status, detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      inv.sourceId,
      p.kind,
      p.step,
      inv.dueDate,
      p.date,
      status,
      detail,
      new Date().toISOString(),
    ) as {
    changes?: number;
  };
  return (res.changes ?? 0) > 0;
}

function settle(
  sqlite: SqliteDatabase,
  inv: InvoiceRow,
  p: Planned,
  status: StepStatus,
  detail: string | null,
) {
  sqlite
    .prepare(
      "UPDATE invoice_automation_runs SET status = ?, detail = ? WHERE invoice_source_id = ? AND kind = ? AND step = ? AND due_date = ?",
    )
    .run(status, detail, inv.sourceId, p.kind, p.step, inv.dueDate);
}

/**
 * When the alarm should next run for reminders and late fees: soon if a step is due (and not too late
 * to run), otherwise early on the next step's day (06:00 business time). Null when nothing is planned.
 */
export function remindersPendingAt(
  db: DatabaseClient,
  sqlite: SqliteDatabase,
  now = Date.now(),
): number | null {
  const info = loadReportBusinessInfo(db);
  const today = businessToday(info);
  const oldest = addDaysIso(today, -GRACE_DAYS);
  const claimed = claimedKeys(sqlite);
  let earliest: string | null = null;
  for (const inv of openInvoices(db)) {
    const steps = plannedSteps(
      inv.dueDate!,
      normalizeReminders(inv.lateRemindersJson),
      normalizeLateFee(inv.lateFeeJson),
    );
    for (const p of steps) {
      if (claimed.has(key(inv.sourceId, p.kind, p.step, inv.dueDate!))) continue;
      if (p.date < oldest) continue; // too late: skipped when the invoice is next looked at
      if (!earliest || p.date < earliest) earliest = p.date;
    }
  }
  if (!earliest) return null;
  if (earliest <= today) return now + 2_000;
  return Math.max(now + 2_000, zonedMorning(earliest, info.timezone));
}

function addDaysIso(date: string, days: number): string {
  const t = new Date(`${date}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + days);
  return t.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Running one invoice
// ---------------------------------------------------------------------------

/**
 * Runs whatever is due for one invoice today: the late fee first (so a reminder sent the same day
 * shows the new balance), then the most recent due reminder. Idempotent.
 */
export async function runInvoiceSteps(
  deps: ReminderDeps,
  invoiceSourceId: string,
  opts: { today?: string; recordEvent?: RecordEvent } = {},
): Promise<StepResult[]> {
  const today = opts.today ?? businessToday(loadReportBusinessInfo(deps.db));
  const oldest = addDaysIso(today, -GRACE_DAYS);
  const results: StepResult[] = [];
  const load = () =>
    deps.db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();

  let inv = load();
  if (!inv || !isOpen(inv)) return results;
  const claimed = claimedKeys(deps.sqlite);
  const isClaimed = (p: Planned) => claimed.has(key(inv!.sourceId, p.kind, p.step, inv!.dueDate!));
  const record = (p: Planned, status: StepStatus, detail?: string) =>
    results.push({
      invoiceSourceId,
      kind: p.kind,
      step: p.step,
      scheduledFor: p.date,
      status,
      ...(detail ? { detail } : {}),
    });

  const lateFee = normalizeLateFee(inv.lateFeeJson);
  const steps = plannedSteps(inv.dueDate!, normalizeReminders(inv.lateRemindersJson), lateFee);
  const due = steps.filter((p) => p.date <= today && !isClaimed(p));

  // Late fee
  for (const p of due.filter((s) => s.kind === "late_fee")) {
    if (p.date < oldest) {
      if (claim(deps.sqlite, inv, p, "skipped", "missed")) record(p, "skipped", "missed");
      continue;
    }
    if (hasLateFeeLine(deps.db, inv.sourceId)) {
      // An imported invoice that FreshBooks already charged.
      if (claim(deps.sqlite, inv, p, "skipped", "already on the invoice"))
        record(p, "skipped", "already on the invoice");
      continue;
    }
    if (inBooksLock(deps.db, inv.sourceId)) {
      // Settings → Accounting → Lock Date: a closed period's invoices don't change.
      if (claim(deps.sqlite, inv, p, "skipped", "books locked"))
        record(p, "skipped", "books locked");
      continue;
    }
    if (!claim(deps.sqlite, inv, p, "applied")) continue;
    try {
      const amount = applyLateFee(deps.db, inv, lateFee!, today);
      settle(deps.sqlite, inv, p, "applied", amount);
      record(p, "applied", amount);
      opts.recordEvent?.("invoices.late_fee", "reminders", { invoiceSourceId, amount });
    } catch (err) {
      const message = errorText(err);
      settle(deps.sqlite, inv, p, "failed", message);
      record(p, "failed", message);
      opts.recordEvent?.("invoices.late_fee_failed", "reminders", { invoiceSourceId, message });
    }
  }

  // Reminders: only the most recent one due is sent; earlier ones that were missed are skipped.
  inv = load();
  if (!inv || !isOpen(inv)) return results;
  const reminders = due
    .filter((s) => s.kind === "reminder")
    .sort((a, b) => a.date.localeCompare(b.date) || a.step - b.step);
  const latest = reminders.at(-1);
  for (const p of reminders) {
    if (p !== latest || p.date < oldest) {
      if (claim(deps.sqlite, inv, p, "skipped", "missed")) record(p, "skipped", "missed");
      continue;
    }
    const reminder = normalizeReminders(inv.lateRemindersJson)?.find((r) => r.position === p.step);
    if (!claim(deps.sqlite, inv, p, "sent")) continue;
    try {
      const email = await sendReminderEmail(deps, inv, { reminder, today });
      settle(deps.sqlite, inv, p, "sent", email.toEmail ?? null);
      record(p, "sent");
      opts.recordEvent?.("invoices.reminder", "reminders", { invoiceSourceId, step: p.step });
    } catch (err) {
      // Never retried: the owner can send one by hand ("Send Reminder").
      const message = errorText(err);
      settle(deps.sqlite, inv, p, "failed", message);
      record(p, "failed", message);
      opts.recordEvent?.("invoices.reminder_failed", "reminders", {
        invoiceSourceId,
        step: p.step,
        message,
      });
    }
  }
  return results;
}

/** One alarm step: everything due for every open invoice. Returns when to run next. */
export async function runRemindersStep(
  deps: ReminderDeps & { recordEvent: RecordEvent; today?: string },
): Promise<number | null> {
  for (const inv of openInvoices(deps.db)) {
    try {
      await runInvoiceSteps(deps, inv.sourceId, {
        today: deps.today,
        recordEvent: deps.recordEvent,
      });
    } catch (err) {
      deps.recordEvent("reminders.error", "reminders", {
        invoiceSourceId: inv.sourceId,
        message: errorText(err),
      });
    }
  }
  return remindersPendingAt(deps.db, deps.sqlite);
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

// ---------------------------------------------------------------------------
// Late fee
// ---------------------------------------------------------------------------

function inBooksLock(db: DatabaseClient, invoiceSourceId: string): boolean {
  try {
    assertTransactionUnlocked(db, "invoices", invoiceSourceId);
    return false;
  } catch {
    return true;
  }
}

function hasLateFeeLine(db: DatabaseClient, invoiceSourceId: string): boolean {
  const inv = getResource(db, "invoices", invoiceSourceId) as Record<string, unknown> | undefined;
  const lines = Array.isArray(inv?.lines) ? (inv!.lines as Array<Record<string, unknown>>) : [];
  return lines.some((l) => isLateFeeLine(l));
}

/** Adds the fee as a line and recalculates the invoice. Returns the fee before tax, e.g. "12.50". */
function applyLateFee(db: DatabaseClient, inv: InvoiceRow, fee: LateFee, today: string): string {
  const current = getResource(db, "invoices", inv.sourceId) as Record<string, unknown>;
  const lines = Array.isArray(current.lines)
    ? (current.lines as Array<Record<string, unknown>>)
    : [];
  const amounts = {
    totalMinor: parseMinor(inv.amount),
    outstandingMinor: parseMinor(inv.outstanding ?? inv.amount),
  };
  const minor = lateFeeMinor(fee, amounts);
  if (minor <= 0) throw new Error("The late fee works out to nothing");
  const amount = formatMinor(minor);
  const currency = inv.currencyCode || loadReportBusinessInfo(db).baseCurrency;
  const tax1 = Number(fee.first_tax_percent) > 0;
  const tax2 = Number(fee.second_tax_percent) > 0;
  const raw = (inv.rawJson ?? {}) as Record<string, unknown>;
  // In the client's language, with amounts in their formatting, like the rest of the invoice.
  const { language, locale } = clientDocumentLocale(db, inv.clientSourceId);
  const t = documentTranslator(language);
  updateTypedResource(db, "invoices", inv.sourceId, {
    lines: [
      ...lines,
      {
        name: t("lateFeeName"),
        description: lateFeeDescription(fee, amounts, currency, language, locale),
        qty: 1,
        unitCost: amount,
        taxName1: tax1 ? (fee.first_tax_name ?? "Tax") : null,
        taxPercent1: tax1 ? fee.first_tax_percent : 0,
        taxName2: tax2 ? (fee.second_tax_name ?? "Tax") : null,
        taxPercent2: tax2 ? fee.second_tax_percent : 0,
        compoundedTax: tax2 && fee.compounded_taxes,
        // Known as the late fee by this mark, not by its (translated) name.
        lateFee: true,
      },
    ],
  });
  // For the invoice history.
  const after = db.select().from(invoices).where(eq(invoices.sourceId, inv.sourceId)).get();
  const afterRaw = (after?.rawJson ?? raw) as Record<string, unknown>;
  db.update(invoices)
    .set({
      rawJson: {
        ...afterRaw,
        late_fee_applied: { date: today, amount, currency, at: new Date().toISOString() },
      },
    })
    .where(eq(invoices.sourceId, inv.sourceId))
    .run();
  return amount;
}

/** How the fee was worked out, for the line's description, in the client's language. */
export function lateFeeDescription(
  fee: Pick<LateFee, "type" | "calculation_type" | "value">,
  amounts: { totalMinor: number; outstandingMinor: number },
  currency: string,
  language: string,
  locale: string,
): string {
  const t = documentTranslator(language);
  if (fee.type === "flat") return t("lateFeeFlat");
  const base = fee.calculation_type === "total" ? amounts.totalMinor : amounts.outstandingMinor;
  let percent = String(Number(fee.value));
  try {
    percent = new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }).format(Number(fee.value));
  } catch {
    // keep the plain number
  }
  return t(
    fee.calculation_type === "total" ? "lateFeePercentOfTotal" : "lateFeePercentOfOutstanding",
    { percent, amount: formatMoney(formatMinor(base), currency, locale) },
  );
}

// ---------------------------------------------------------------------------
// Reminder email
// ---------------------------------------------------------------------------

function formatMoney(amount: string, currency: string, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency }).format(Number(amount));
  } catch {
    return `${currency} ${amount}`;
  }
}

function formatDate(date: string, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(
      new Date(`${date}T00:00:00Z`),
    );
  } catch {
    return date;
  }
}

/** "is due in 3 days", "is due today", "is 5 days overdue" (FreshBooks' reminder wording). */
export function dueStatus(dueDate: string, today: string): string {
  const d = daysBetween(today, dueDate);
  if (d > 0) return `is due in ${d} day${d === 1 ? "" : "s"}`;
  if (d === 0) return "is due today";
  return `is ${-d} day${d === -1 ? "" : "s"} overdue`;
}

/** FreshBooks' `::Field Name::` merge fields, mapped to ours. */
const FRESHBOOKS_FIELDS: Record<string, string> = {
  amount_outstanding: "amount_due",
  invoice_amount: "amount_due",
  client_company_name: "client_name",
  client_first_name: "client_first_name",
  invoice_due_date: "due_date",
  invoice_number: "invoice_number",
  before_after_due_date: "due_status",
};

export function fillReminderTemplate(template: string, vars: Record<string, string>): string {
  // A line built around an empty value (no link, no personal message) is left out.
  const lines = template.split("\n").filter((line) => {
    const m = /\{\{\s*(invoice_link|reminder_message)\s*\}\}/.exec(line);
    return !m || Boolean(vars[m[1]]);
  });
  return lines
    .join("\n")
    .replaceAll(/\{\{\s*([a-z_]+)\s*\}\}/g, (match, k: string) => (k in vars ? vars[k] : match))
    .replaceAll(/::([A-Za-z /]+)::/g, (match, label: string) => {
      const k =
        FRESHBOOKS_FIELDS[
          label
            .trim()
            .toLowerCase()
            .replaceAll(/[^a-z]+/g, "_")
        ];
      return k && k in vars ? vars[k] : match;
    })
    .replaceAll(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * The reminder text the business saved (Settings → Reminders), or null for a part it left as the
 * built-in text. Saving the settings page stores the built-in English text, so that counts as built-in.
 */
function customisedReminderText(settings: Record<string, any>): {
  subject: string | null;
  body: string | null;
} {
  const saved = settings.reminders ?? {};
  const subject = typeof saved.subject === "string" ? saved.subject.trim() : "";
  const body = typeof saved.body === "string" ? saved.body : "";
  return {
    subject: subject && subject !== DEFAULT_REMINDER_SUBJECT ? subject : null,
    body: body.trim() && body.trim() !== DEFAULT_REMINDER_BODY.trim() ? body : null,
  };
}

/** The subject and body of a reminder for this invoice, and whether to attach the PDF. */
export function composeReminder(
  deps: ReminderDeps,
  inv: InvoiceRow,
  opts: { reminder?: LateReminder | null; today: string },
): { subject: string; body: string; attachPdf: boolean; link: string | null } {
  const settings = readSettings(deps.db) as Record<string, any>;
  const templates = readRemindersSettings(deps.db);
  const custom = customisedReminderText(settings);
  const company =
    String(settings.business?.name ?? "") || loadReportBusinessInfo(deps.db).companyName;
  const client = inv.clientSourceId
    ? deps.db.select().from(clients).where(eq(clients.sourceId, inv.clientSourceId)).get()
    : undefined;
  const clientName =
    client?.organization ||
    [client?.firstName, client?.lastName].filter(Boolean).join(" ") ||
    inv.organization ||
    "";
  // The client's language and formatting (FreshBooks parity), as for the invoice email.
  const { language, locale } = clientDocumentLocale(deps.db, inv.clientSourceId);
  const currency = inv.currencyCode || loadReportBusinessInfo(deps.db).baseCurrency;
  const link = deps.appUrl
    ? `${deps.appUrl.replace(/\/$/, "")}/view/invoice/${getOrCreatePublicToken(deps.sqlite, "invoice", inv.sourceId)}`
    : null;
  const overdue = inv.dueDate! < opts.today;
  const days = daysBetween(opts.today, inv.dueDate!);
  const vars: Record<string, string> = {
    invoice_number: inv.invoiceNumber ?? inv.sourceId,
    client_name: clientName,
    client_first_name: client?.firstName || clientName || "there",
    company_name: company,
    business_name: company,
    amount_due: formatMoney(normalizeAmount(inv.outstanding ?? inv.amount), currency, locale),
    invoice_total: formatMoney(normalizeAmount(inv.amount), currency, locale),
    due_date: formatDate(inv.dueDate!, locale),
    due_status: dueStatus(inv.dueDate!, opts.today),
    invoice_state: overdue ? "overdue" : "unpaid",
    days_overdue: String(Math.max(0, daysBetween(inv.dueDate!, opts.today))),
    invoice_link: link ?? "",
    reminder_message: opts.reminder?.body?.trim() ?? "",
  };
  // The built-in text, and the words it fills in, are in the client's language.
  const t = documentTranslator(language);
  const builtInVars: Record<string, string> = {
    ...vars,
    client_first_name: client?.firstName || clientName,
    due_status: reminderDueStatus(language, days),
    invoice_state: t(overdue ? "reminderStateOverdue" : "reminderStateUnpaid"),
  };
  const builtIn = defaultReminderEmail({
    language,
    hasName: Boolean(builtInVars.client_first_name),
  });
  const subject = custom.subject
    ? fillReminderTemplate(templates.subject, vars)
    : fillReminderTemplate(builtIn.subject, builtInVars);
  const body = custom.body
    ? fillReminderTemplate(templates.body, vars)
    : fillReminderTemplate(builtIn.body, builtInVars);
  return {
    subject: subject.replaceAll(/\s+/g, " ").slice(0, 300),
    body,
    // The link shows the invoice; without APP_URL there's no link, so the PDF goes along instead.
    attachPdf: !link,
    link,
  };
}

function normalizeAmount(v: string | null): string {
  return formatMinor(parseMinor(v));
}

async function sendReminderEmail(
  deps: ReminderDeps,
  inv: InvoiceRow,
  opts: { reminder?: LateReminder | null; today: string; toEmail?: string | null },
) {
  const msg = composeReminder(deps, inv, opts);
  return sendEmail(deps.db, {
    entityType: "invoice",
    entitySourceId: inv.sourceId,
    clientSourceId: inv.clientSourceId,
    toEmail: opts.toEmail ?? null,
    subject: msg.subject,
    body: msg.body,
    attachPdf: msg.attachPdf,
    kind: "reminder",
  });
}

/**
 * "Send Reminder" (More Actions, or Bulk Actions on the invoice list): a one-off reminder now. It
 * doesn't use up any of the scheduled ones. Only for unpaid invoices that have been sent.
 */
export async function sendReminderNow(
  deps: ReminderDeps,
  invoiceSourceId: string,
  opts: { toEmail?: string | null } = {},
) {
  const inv = deps.db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) throw Object.assign(new Error("Invoice not found"), { status: 404 });
  if (!isOpen(inv)) {
    const why =
      inv.displayStatus === "draft" || inv.v3Status === "draft"
        ? "it's a draft: send it first"
        : (inv.visibilityState ?? 0) !== 0
          ? "it's archived or deleted"
          : !isIsoDate(inv.dueDate)
            ? "it has no due date"
            : "nothing is owing on it";
    throw Object.assign(new Error(`No reminder sent for this invoice: ${why}`), { status: 400 });
  }
  const today = businessToday(loadReportBusinessInfo(deps.db));
  return sendReminderEmail(deps, inv, { today, toEmail: opts.toEmail });
}

/** The scheduled steps of one invoice and what happened to each, for the invoice page. */
export function reminderStatus(deps: ReminderDeps, invoiceSourceId: string) {
  const inv = deps.db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return null;
  const runs = deps.db
    .select()
    .from(invoiceAutomationRuns)
    .where(eq(invoiceAutomationRuns.invoiceSourceId, invoiceSourceId))
    .all();
  const planned = isIsoDate(inv.dueDate)
    ? plannedSteps(
        inv.dueDate,
        normalizeReminders(inv.lateRemindersJson),
        normalizeLateFee(inv.lateFeeJson),
      )
    : [];
  return {
    open: isOpen(inv),
    planned: planned.map((p) => ({
      ...p,
      run:
        runs.find((r) => r.kind === p.kind && r.step === p.step && r.dueDate === inv.dueDate) ??
        null,
    })),
    runs,
  };
}
