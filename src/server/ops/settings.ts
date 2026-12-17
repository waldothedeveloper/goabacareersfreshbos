/**
 * Business settings: GET /api/settings, GET/PUT /api/settings/:section.
 * Secrets never leave the server: they come back as "" plus a `<field>Set` flag (redactSettings).
 */
import { z } from "zod";
import { normalizeRemindersSettings } from "../../shared/late-payments";
import { isEmailConfigured } from "../services/email-service";
import {
  isEditableSection,
  isValidCurrency,
  isValidTimezone,
  fiscalYearFrom,
  readSettings,
  redactSettings,
  writeSettingsSection,
} from "../settings-store";
import { getStripeStatus } from "./public-shared";
import { plaidStatus } from "../services/banking-service";
import { TIME_ROUNDING_CHOICES } from "../../shared/time-rates";
import { defineOp, OpError } from "./types";

/** Stripe secret (sk_) or restricted (rk_) API key, live or test mode. */
export const STRIPE_SECRET_KEY_RE = /^(sk|rk)_(live|test)_[A-Za-z0-9_]{4,}$/;
/** Stripe webhook endpoint signing secret. */
export const STRIPE_WEBHOOK_SECRET_RE = /^whsec_[A-Za-z0-9_+/=]{4,}$/;

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function isValidLocale(tag: string): boolean {
  try {
    return (
      Intl.getCanonicalLocales(tag).length === 1 &&
      Intl.NumberFormat.supportedLocalesOf([tag]).length === 1
    );
  } catch {
    return false;
  }
}

const isRecord = (v: unknown): v is Record<string, any> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** GET /api/settings: every section, redacted, plus whether email and Stripe are usable. */
export const getAll = defineOp({
  access: "session",
  run: ({ db, env }) => {
    const raw = readSettings(db) as Record<string, any>;
    const all = redactSettings(raw) as Record<string, any>;
    all.emails = { ...(isRecord(all.emails) ? all.emails : {}), configured: isEmailConfigured(db) };
    const stripe = getStripeStatus({ db, env });
    const plaid = plaidStatus(db, env.vars);
    all.payments = {
      ...(isRecord(all.payments) ? all.payments : {}),
      /** "Pay now" is offered: Stripe is switched on and both the secret key and the webhook secret are set. */
      stripeConfigured: stripe.ready,
      stripeSecretKeyConfigured: stripe.secretKeySet,
      stripeWebhookSecretConfigured: stripe.webhookSecretSet,
      stripeSecretsFromEnv: Boolean(env.stripeSecretKey),
      /** Plaid credentials exist, from PLAID_CLIENT_ID/PLAID_SECRET or Settings. */
      plaidConfigured: plaid.configured,
      /** The Plaid environment in effect (sandbox or production). */
      plaidEnvironment: plaid.environment,
    };
    return all;
  },
});

export const SectionInput = z.object({ section: z.string().trim().min(1).max(64) });

/** GET /api/settings/:section (redacted; `{}` for an unknown section). */
export const getSection = defineOp({
  access: "session",
  input: SectionInput,
  run: ({ db }, { section }) => {
    const all = readSettings(db) as Record<string, unknown>;
    if (section === "reminders") return normalizeRemindersSettings(all.reminders);
    return redactSettings(Object.hasOwn(all, section) ? all[section] : {});
  },
});

export const UpdateSectionInput = SectionInput.extend({
  body: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())], {
    error: "Body must be an object",
  }),
});

/** PUT /api/settings/:section. An empty or missing secret means "unchanged"; `null` clears it. */
export const updateSection = defineOp({
  access: "session",
  input: UpdateSectionInput,
  run: (ctx, { section, body }) => {
    const auth = ctx.session!;
    if (!isEditableSection(section))
      throw new OpError(400, `Unknown settings section '${section}'`);
    if (!Array.isArray(body)) {
      const cur = body.defaultCurrency ?? body.baseCurrencyCode;
      if (
        section === "finance" &&
        typeof cur === "string" &&
        cur &&
        !isValidCurrency(cur.toUpperCase())
      ) {
        throw new OpError(400, "Unknown currency code");
      }
      if (
        section === "finance" &&
        ((body.fiscalYearEnd !== undefined && String(body.fiscalYearEnd ?? "").trim()) ||
          body.fiscalYearStart !== undefined) &&
        !fiscalYearFrom(body)
      ) {
        throw new OpError(400, 'Fiscal year end must be a date such as "June 30" or "06-30"');
      }
      if (section === "payments") {
        const key = typeof body.stripeSecretKey === "string" ? body.stripeSecretKey.trim() : "";
        if (key && !STRIPE_SECRET_KEY_RE.test(key)) {
          throw new OpError(
            400,
            "That isn't a Stripe secret key. Paste the key that starts with sk_live_ or sk_test_ (or a restricted key, rk_live_ / rk_test_) from the Stripe Dashboard → Developers → API keys.",
          );
        }
        const hook =
          typeof body.stripeWebhookSecret === "string" ? body.stripeWebhookSecret.trim() : "";
        if (hook && !STRIPE_WEBHOOK_SECRET_RE.test(hook)) {
          throw new OpError(
            400,
            "That isn't a Stripe webhook signing secret. It starts with whsec_ and is shown on the webhook endpoint in the Stripe Dashboard → Developers → Webhooks.",
          );
        }
      }
      if (section === "accounting" && body.financialLockDate !== undefined) {
        const lock = String(body.financialLockDate ?? "").trim();
        if (lock && !isCalendarDate(lock))
          throw new OpError(400, "Lock date must be a date (YYYY-MM-DD), or empty to unlock");
      }
      if (
        section === "time-tracking" &&
        body.roundTo !== undefined &&
        !TIME_ROUNDING_CHOICES.includes(String(body.roundTo))
      ) {
        throw new OpError(
          400,
          `Time rounding must be one of: ${TIME_ROUNDING_CHOICES.join(", ")} (minutes)`,
        );
      }
      if (
        section === "business" &&
        typeof body.locale === "string" &&
        body.locale.trim() &&
        !isValidLocale(body.locale.trim())
      ) {
        throw new OpError(400, "Unknown number and date format (locale)");
      }
      if (
        section === "business" &&
        typeof body.timezone === "string" &&
        body.timezone &&
        !isValidTimezone(body.timezone)
      ) {
        throw new OpError(400, "Unknown timezone");
      }
    }
    // Reminders and late fees (src/server/reminders): stored validated, with defaults filled in.
    const data = writeSettingsSection(
      ctx.db,
      section,
      section === "reminders" && !Array.isArray(body)
        ? normalizeRemindersSettings({
            ...normalizeRemindersSettings(
              (readSettings(ctx.db) as Record<string, unknown>).reminders,
            ),
            ...body,
          })
        : body,
    );
    ctx.services.recordEvent(`settings.${section}.update`, "settings-api", {
      userSourceId: auth.userSourceId,
      section,
      fields: isRecord(body) ? Object.keys(body) : [],
    });
    return { ok: true as const, data: redactSettings(data) };
  },
});
