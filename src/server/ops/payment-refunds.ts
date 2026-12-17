/**
 * GET / POST /api/payments/:sourceId/refund: refund an online (Stripe) payment, in full or in part,
 * as in FreshBooks (Payments → Refund). Owners and admins only.
 *
 * GET syncs the payment's refunds from Stripe first (so a refund made in the Stripe dashboard shows
 * even if its webhook was missed) and returns what can still be refunded. POST asks Stripe for the
 * refund (with an idempotency key) and records it; the webhook for the same refund is then a no-op.
 * See src/server/payments/refunds.ts for how a refund changes the payment and the invoice.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { payments } from "../../db/schema";
import { formatMinor, parseMinor } from "../../shared/money";
import {
  applyStripeRefunds,
  isSharedCharge,
  orderPaymentIntentId,
  refundState,
  refundStateDto,
  stripeOrderForPayment,
} from "../payments/refunds";
import { createStripeRefund, listStripeRefunds, STRIPE_REFUND_REASONS } from "../stripe";
import {
  isRecordReconciled,
  PAYMENT_RECONCILED_MESSAGE,
} from "../repositories/reconciliation-lock";
import { assertTransactionUnlocked } from "../repositories/lock-date";
import { sessionOf } from "./domain-shared";
import { inTransaction } from "../repositories/resources";
import { getStripeConfig } from "./public-shared";
import { assertVisible } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const RefundInfoInput = z.object({ sourceId: z.string().min(1).max(200) });

export const RefundInput = RefundInfoInput.extend({
  /** Omit (or send the full refundable amount) for a full refund. */
  amount: z
    .union([z.string().max(40), z.number()])
    .optional()
    .nullable(),
  reason: z.enum(STRIPE_REFUND_REASONS).optional().nullable(),
  /** Made once per refund form: a retried or double-clicked request refunds once. */
  requestId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,64}$/)
    .optional()
    .nullable(),
});

function requireAdmin(ctx: OpContext) {
  const role = sessionOf(ctx).member.role;
  if (role !== "owner" && role !== "admin")
    throw new OpError(403, "Only owners and admins can refund payments");
}

function loadRefundable(ctx: OpContext, sourceId: string) {
  const payment = ctx.db.select().from(payments).where(eq(payments.sourceId, sourceId)).get();
  if (!payment || (payment.visibilityState ?? 0) === 1) throw new OpError(404, "Payment not found");
  assertVisible(ctx, "payments", payment);
  const order = stripeOrderForPayment(ctx.db, sourceId);
  const paymentIntentId = order ? orderPaymentIntentId(order) : null;
  if (!order || !paymentIntentId)
    throw new OpError(
      409,
      "Only payments made online through Stripe can be refunded from Freshbos. Record other refunds by editing the payment.",
    );
  if (isSharedCharge(order))
    throw new OpError(
      409,
      "This payment was part of one Stripe charge that paid several invoices in the client portal. Refund it in the Stripe dashboard, then edit the payments here.",
    );
  const stripe = getStripeConfig(ctx);
  if (!stripe)
    throw new OpError(409, "Stripe isn't set up. Add the secret key in Settings → Payments.");
  return { payment, order, paymentIntentId, stripe };
}

/** Records the refunds Stripe has now; a sync that can't be applied is reported, not fatal. */
async function syncFromStripe(ctx: OpContext, sourceId: string) {
  const { payment, order, paymentIntentId, stripe } = loadRefundable(ctx, sourceId);
  let warning: string | null = null;
  try {
    const incoming = await listStripeRefunds(stripe, paymentIntentId);
    return {
      state: applyStripeRefunds(ctx.db, ctx.services.recordEvent, {
        payment,
        order,
        incoming,
        authoritative: true,
        source: "stripe",
        actor: "domain-api",
      }).state,
      warning,
      payment,
      order,
      paymentIntentId,
      stripe,
    };
  } catch (err) {
    warning = err instanceof Error ? err.message : String(err);
  }
  return {
    state: refundState(payment, order),
    warning,
    payment,
    order,
    paymentIntentId,
    stripe,
  };
}

export const get = defineOp({
  access: "session",
  input: RefundInfoInput,
  run: async (ctx, { sourceId }) => {
    requireAdmin(ctx);
    const { state, warning } = await syncFromStripe(ctx, sourceId);
    return { ok: true as const, data: refundStateDto(state), warning };
  },
});

export const create = defineOp({
  access: "session",
  input: RefundInput,
  run: async (ctx, { sourceId, amount, reason, requestId }) => {
    requireAdmin(ctx);
    // A payment in a finished bank reconciliation is locked: refuse before asking Stripe.
    if (isRecordReconciled(ctx.db, "payments", sourceId))
      throw new OpError(409, PAYMENT_RECONCILED_MESSAGE);
    // So is a payment dated in locked books (Settings → Accounting): its amount can't drop.
    assertTransactionUnlocked(ctx.db, "payments", sourceId);
    const { state, payment, order, paymentIntentId, stripe } = await syncFromStripe(ctx, sourceId);
    if (state.refundableMinor <= 0)
      throw new OpError(409, "This payment has already been refunded in full");
    const amountMinor =
      amount === undefined || amount === null || amount === ""
        ? state.refundableMinor
        : parseMinor(amount);
    if (!(amountMinor > 0)) throw new OpError(400, "Refund amount must be greater than 0");
    if (amountMinor > state.refundableMinor)
      throw new OpError(
        400,
        `You can refund up to ${formatMinor(state.refundableMinor)} ${state.currency} of this payment`,
      );

    // Check the invoice can take the refund before any money moves: a payment whose overpayment
    // became a credit that was already used can't shrink below it.
    const rollback = new Error("dry run");
    try {
      inTransaction(ctx.db, () => {
        applyStripeRefunds(ctx.db, () => {}, {
          payment,
          order,
          incoming: [
            {
              id: "re_dry_run",
              paymentIntentId,
              amount: Number(formatMinor(amountMinor)),
              currency: state.currency,
              status: "succeeded",
              reason: null,
              created: null,
            },
          ],
          authoritative: false,
          source: "freshbos",
          actor: "domain-api",
        });
        throw rollback;
      });
    } catch (err) {
      if (err !== rollback) {
        const status =
          typeof (err as { status?: unknown }).status === "number"
            ? (err as { status: number }).status
            : 409;
        throw new OpError(status, err instanceof Error ? err.message : String(err));
      }
    }

    // The key names this refund: a retry (double click, lost response) gets the same refund back
    // from Stripe instead of a second one. Without a request id, a second partial refund made after
    // this one is recorded still gets a new key.
    const idempotencyKey = requestId
      ? `freshbos-refund-${payment.sourceId}-${requestId}-${amountMinor}`
      : `freshbos-refund-${payment.sourceId}-${state.refunds.length}-${amountMinor}`;
    let refund;
    try {
      refund = await createStripeRefund(stripe, {
        paymentIntentId,
        amount: formatMinor(amountMinor),
        currency: state.currency,
        reason: reason ?? null,
        idempotencyKey,
        metadata: {
          freshbos_kind: "refund",
          freshbos_payment_source_id: payment.sourceId,
          ...(payment.invoiceSourceId ? { invoice_source_id: payment.invoiceSourceId } : {}),
        },
      });
    } catch (err) {
      throw new OpError(
        502,
        err instanceof Error ? err.message : "Stripe couldn't refund the payment",
      );
    }
    const auth = sessionOf(ctx);
    let applied;
    try {
      applied = applyStripeRefunds(
        ctx.db,
        (type, source, payload) =>
          ctx.services.recordEvent(type, source, { ...payload, userSourceId: auth.userSourceId }),
        {
          payment,
          order,
          incoming: [refund],
          authoritative: false,
          source: "freshbos",
          actor: "domain-api",
        },
      );
    } catch (err) {
      // Stripe refunded the money, but the invoice can't take the change (its overpayment credit
      // was used). Say so: the next sync records it once the credit is freed.
      throw new OpError(
        409,
        `Stripe refunded ${formatMinor(amountMinor)} ${state.currency}, but Freshbos couldn't record it: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return {
      ok: true as const,
      data: refundStateDto(applied.state),
      refund: applied.state.refunds.find((r) => r.id === refund.id) ?? null,
    };
  },
});
