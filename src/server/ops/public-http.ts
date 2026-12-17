/**
 * Route-side helpers for the public API routes (src/routes/api/public/**, share links, Stripe
 * webhook). They run in the Worker, not in the Durable Object.
 */
import { pdfResponse } from "../app-helpers";
import { fileResponseHeaders } from "../file-storage";
import { ApiError, callOp, opResponse } from "../rpc";
import type { BinaryResult } from "./public";
import type { OpResult } from "./types";
import { STRIPE_WEBHOOK_MAX_BYTES } from "./stripe";

/** Turns a PDF op result into a download (Content-Disposition: attachment, nosniff, no-store). */
export function pdfOpResponse(result: OpResult<BinaryResult>): Response {
  if (!result.ok) return opResponse(result);
  return pdfResponse(result.data.bytes, result.data.filename);
}

/**
 * Turns a public attachment download into a response: the same safe headers as authenticated file
 * downloads (inline only for PDF and images, nosniff, sandbox CSP), never cached by shared caches.
 */
export function attachmentOpResponse(result: OpResult<BinaryResult>): Response {
  if (!result.ok) return opResponse(result);
  const headers = fileResponseHeaders(
    result.data.mediaType,
    result.data.filename,
    result.data.bytes.byteLength,
  );
  headers["Cache-Control"] = "private, no-store";
  headers["Referrer-Policy"] = "no-referrer";
  return new Response(result.data.bytes as unknown as BodyInit, { status: 200, headers });
}

/** Turns the logo op result into an inline image response that browsers may cache briefly. */
export function imageOpResponse(result: OpResult<BinaryResult>): Response {
  if (!result.ok) return opResponse(result);
  const headers = fileResponseHeaders(
    result.data.mediaType,
    result.data.filename,
    result.data.bytes.byteLength,
  );
  headers["Cache-Control"] = "public, max-age=300";
  return new Response(result.data.bytes as unknown as BodyInit, { status: 200, headers });
}

/** Reads the Stripe webhook's raw body (needed for the signature) and hands it to the op. */
export async function stripeWebhook(request: Request): Promise<Response> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > STRIPE_WEBHOOK_MAX_BYTES) throw new ApiError(413, "Payload too large");
  const rawBody = await request.text();
  if (rawBody.length > STRIPE_WEBHOOK_MAX_BYTES) throw new ApiError(413, "Payload too large");
  return opResponse(
    await callOp(request, "stripe.webhook", {
      rawBody,
      signature: request.headers.get("stripe-signature"),
    }),
  );
}
