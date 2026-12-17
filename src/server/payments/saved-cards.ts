/**
 * Saved cards and auto-bill (FreshBooks AutoPay).
 *
 * - A client's card is saved when they pay one of their invoices through Stripe Checkout while one of
 *   their recurring templates has auto-bill on (src/server/ops/public.ts asks Checkout to save it;
 *   the webhook in src/server/ops/stripe.ts stores it). The card stays in Stripe: Freshbos keeps
 *   Stripe's customer and card IDs, the brand, last 4 and expiry, one card per client.
 * - When a recurring template with auto-bill issues an invoice (src/server/recurring/recurring.ts),
 *   autoBillInvoice charges that card off-session. The payment is recorded by the webhook
 *   (payment_intent.succeeded), like Checkout payments. Until then the invoice's pay link is off
 *   (raw_json.autobill.status = "pending"), so the client can't pay it twice.
 * - A declined card or a bank asking the client to confirm (SCA) charges nothing: the invoice stays
 *   unpaid, goes out with the usual pay link, and the owner is notified (invoice.autobill_failed).
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { clientPaymentMethods, invoices, recurringProfiles } from "../../db/schema";
import { formatMinor, parseMinor } from "../../shared/money";
import { isRecord } from "../app-helpers";
import { loadReportBusinessInfo } from "../repositories/business-info";
import { chargeSavedCard } from "../stripe";
import type { SavedCardDetails, StripeConfig } from "../stripe";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;
export type SavedCardRow = typeof clientPaymentMethods.$inferSelect;

export function getSavedCard(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
): SavedCardRow | null {
  if (!clientSourceId) return null;
  return (
    db
      .select()
      .from(clientPaymentMethods)
      .where(eq(clientPaymentMethods.clientSourceId, clientSourceId))
      .get() ?? null
  );
}

/** Saves (or replaces) the client's card. */
export function storeSavedCard(
  db: DatabaseClient,
  clientSourceId: string,
  card: SavedCardDetails,
): void {
  const now = new Date().toISOString();
  const values = {
    provider: "stripe",
    customerId: card.customerId,
    paymentMethodId: card.paymentMethodId,
    brand: card.brand,
    last4: card.last4,
    expMonth: card.expMonth,
    expYear: card.expYear,
    updatedAt: now,
  };
  db.insert(clientPaymentMethods)
    .values({ clientSourceId, createdAt: now, ...values })
    .onConflictDoUpdate({
      target: clientPaymentMethods.clientSourceId,
      set: { ...values, createdAt: now },
    })
    .run();
}

export function deleteSavedCard(db: DatabaseClient, clientSourceId: string): void {
  db.delete(clientPaymentMethods)
    .where(eq(clientPaymentMethods.clientSourceId, clientSourceId))
    .run();
}

/** Forgets a card that was removed in Stripe (payment_method.detached). */
export function forgetPaymentMethod(db: DatabaseClient, paymentMethodId: string): void {
  db.delete(clientPaymentMethods)
    .where(eq(clientPaymentMethods.paymentMethodId, paymentMethodId))
    .run();
}

export function savedCardDto(row: SavedCardRow) {
  return {
    brand: row.brand ?? "card",
    last4: row.last4 ?? "",
    expMonth: row.expMonth,
    expYear: row.expYear,
    savedAt: row.updatedAt,
  };
}

/** "Visa ending 4242". */
export function cardLabel(row: Pick<SavedCardRow, "brand" | "last4">): string {
  const brand = row.brand ? row.brand.charAt(0).toUpperCase() + row.brand.slice(1) : "Card";
  return row.last4 ? `${brand} ending ${row.last4}` : brand;
}

/**
 * Whether Checkout should save this client's card: one of their recurring templates has auto-bill on
 * (active or paused, not completed or deleted).
 */
export function clientUsesAutoBill(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
): boolean {
  if (!clientSourceId) return false;
  return db
    .select()
    .from(recurringProfiles)
    .where(
      and(
        eq(recurringProfiles.clientSourceId, clientSourceId),
        eq(recurringProfiles.autoBill, true),
      ),
    )
    .all()
    .some(
      (p) => (p.visibilityState ?? 0) === 0 && (p.status ?? "active").toLowerCase() !== "completed",
    );
}

export type AutoBillState = {
  status: "pending" | "paid" | "failed";
  paymentIntentId?: string | null;
  card?: string;
  message?: string;
  at: string;
};

export function autoBillStateOf(inv: { rawJson: unknown }): AutoBillState | null {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  return isRecord(raw.autobill) ? (raw.autobill as AutoBillState) : null;
}

/** An auto-bill charge is waiting for Stripe's webhook: the client must not be offered the pay link. */
export function isAutoBillPending(inv: { rawJson: unknown }): boolean {
  return autoBillStateOf(inv)?.status === "pending";
}

/** Updates the invoice's auto-bill state. A recorded payment ("paid") is never overwritten. */
export function setAutoBillState(
  db: DatabaseClient,
  invoiceSourceId: string,
  next: Omit<AutoBillState, "at">,
): void {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return;
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const prev = isRecord(raw.autobill) ? (raw.autobill as AutoBillState) : null;
  if (prev?.status === "paid" && next.status !== "paid") return;
  const autobill: AutoBillState = { ...(prev ?? {}), ...next, at: new Date().toISOString() };
  db.update(invoices)
    .set({ rawJson: { ...raw, autobill } })
    .where(eq(invoices.sourceId, invoiceSourceId))
    .run();
}

export type AutoBillResult =
  | { status: "charging"; paymentIntentId: string; card: string }
  | { status: "failed"; message: string; card: string | null }
  | { status: "skipped"; reason: "stripe-off" | "no-card" | "nothing-due" };

/** Charges the client's saved card for what's due on an invoice. Never throws. */
export async function autoBillInvoice(
  db: DatabaseClient,
  stripe: StripeConfig | null,
  invoiceSourceId: string,
  opts: { recurringProfileSourceId?: string; recordEvent?: RecordEvent } = {},
): Promise<AutoBillResult> {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return { status: "skipped", reason: "nothing-due" };
  const notify = (message: string, card: string | null) =>
    opts.recordEvent?.("invoice.autobill_failed", "recurring", {
      invoiceSourceId,
      invoiceNumber: inv.invoiceNumber,
      organization: inv.organization,
      card,
      message,
    });

  if (!stripe) {
    notify("Stripe isn't set up in Settings → Payments, so no card was charged.", null);
    return { status: "skipped", reason: "stripe-off" };
  }
  const card = getSavedCard(db, inv.clientSourceId);
  if (!card) {
    notify(
      "This client has no saved card yet. When they pay this invoice online, their card is saved for next time.",
      null,
    );
    return { status: "skipped", reason: "no-card" };
  }
  const outstanding =
    inv.outstanding !== null && inv.outstanding !== "" ? inv.outstanding : inv.amount;
  const amountMinor = parseMinor(outstanding ?? 0);
  if (amountMinor <= 0) return { status: "skipped", reason: "nothing-due" };

  const label = cardLabel(card);
  const currency = (inv.currencyCode || loadReportBusinessInfo(db).baseCurrency).toUpperCase();
  const amount = formatMinor(amountMinor);
  // Pending before the charge: Stripe's webhook can arrive before its answer to this request.
  setAutoBillState(db, invoiceSourceId, { status: "pending", card: label, paymentIntentId: null });
  const charge = () =>
    chargeSavedCard(stripe, {
      amount,
      currency,
      customerId: card.customerId,
      paymentMethodId: card.paymentMethodId,
      description: `Invoice ${inv.invoiceNumber ?? invoiceSourceId}`,
      idempotencyKey: `freshbos-autobill-${invoiceSourceId}`,
      metadata: {
        freshbos_kind: "autobill",
        invoice_source_id: invoiceSourceId,
        ...(opts.recurringProfileSourceId
          ? { recurring_profile_source_id: opts.recurringProfileSourceId }
          : {}),
      },
    });
  // Stripe may have charged the card even when its answer didn't arrive. Asking again with the same
  // idempotency key returns that charge (or makes it once), so a lost answer isn't taken for a decline.
  let result = await charge();
  for (
    let attempt = 1;
    attempt < 3 && result.outcome === "failed" && result.code === "network_error";
    attempt++
  ) {
    result = await charge();
  }
  if (result.outcome === "failed" && result.code === "network_error") {
    // Still no answer: the charge may have gone through. Keep the pay link off and let the owner check
    // Stripe; payment_intent.succeeded or payment_failed settles it when it arrives.
    const message =
      "Stripe couldn't be reached, so it's not known yet whether the card was charged. Check the payment in Stripe before asking the client to pay.";
    notify(`${label}: ${message}`, label);
    return { status: "failed", message, card: label };
  }
  if (result.outcome === "started") {
    setAutoBillState(db, invoiceSourceId, {
      status: "pending",
      card: label,
      paymentIntentId: result.paymentIntentId,
    });
    return { status: "charging", paymentIntentId: result.paymentIntentId, card: label };
  }
  const message =
    result.code === "authentication_required"
      ? "The client's bank wants them to confirm this payment, so they need to pay with the invoice's link."
      : result.message.replace(/^Stripe: /, "").slice(0, 300);
  setAutoBillState(db, invoiceSourceId, {
    status: "failed",
    card: label,
    paymentIntentId: result.paymentIntentId,
    message,
  });
  notify(`${label} wasn't charged: ${message}`, label);
  return { status: "failed", message, card: label };
}
