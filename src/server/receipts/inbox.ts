/**
 * Receipts emailed in (FreshBooks' "email your receipts" parity), the Durable Object side.
 *
 * The Worker's `email()` handler (./email-handler.ts) checks the message's size and DMARC result,
 * parses it and hands the attachments to `ingestReceiptEmail` over RPC. Here:
 *
 *   sender is an active team member who can add expenses?  no ──▶ rejected (nothing stored)
 *     each PDF/image attachment ──▶ stored like an upload
 *       receipt scanning on and a total was read ──▶ a draft expense for that member, with the
 *                                                    receipt attached, marked "to review"
 *       otherwise                                ──▶ left in Uploads, to turn into an expense
 *
 * The same Message-ID is only processed once.
 */
import { sql } from "drizzle-orm";
import { files } from "../../db/schema";
import type { AppServices } from "../app-context";
import { suggestExpenseCategory } from "../ai/categorize";
import { scanReceipt } from "../ai/receipt-scan";
import { MAX_UPLOAD_BYTES, sniffMediaType } from "../file-storage";
import { storeFile } from "../ops/domain-files";
import { createTypedResource } from "../repositories/resources";
import { findLoginMember } from "../services/auth-service";
import { MAX_RECEIPT_ATTACHMENTS, normalizeAddress, REVIEW_FLAG } from "./types";
import type { InboundReceiptEmail, IngestResult } from "./types";

export type { InboundReceiptEmail, IngestResult } from "./types";

function alreadyProcessed(services: AppServices, messageId: string): boolean {
  return Boolean(
    services.db
      .select({ id: files.id })
      .from(files)
      .where(sql`json_extract(${files.rawJson}, '$.emailMessageId') = ${messageId}`)
      .get(),
  );
}

/** Creates draft expenses (or Uploads) from an emailed receipt. Never throws for bad input. */
export async function ingestReceiptEmail(
  services: AppServices,
  email: InboundReceiptEmail,
): Promise<IngestResult> {
  const { db } = services;
  const from = normalizeAddress(email.from);
  const member = from ? findLoginMember(db, from) : null;
  if (!member || member.status !== "Active" || !member.permissions.modules.expenses) {
    services.recordEvent("receipts.email.rejected", "receipt-inbox", {
      reason: "not-a-member",
    });
    return { ok: false, reason: "This address only accepts receipts from team members." };
  }

  const receipts = email.attachments
    .map((a) => ({ ...a, mediaType: sniffMediaType(a.bytes) }))
    .filter(
      (a): a is typeof a & { mediaType: string } =>
        a.mediaType !== null && a.bytes.byteLength > 0 && a.bytes.byteLength <= MAX_UPLOAD_BYTES,
    )
    .slice(0, MAX_RECEIPT_ATTACHMENTS);
  if (!receipts.length) {
    services.recordEvent("receipts.email.rejected", "receipt-inbox", {
      userSourceId: member.userSourceId,
      reason: "no-receipt",
    });
    return {
      ok: false,
      reason: "No receipt found. Attach a PDF, JPEG, PNG, GIF, WebP or HEIC file (max 10 MB each).",
    };
  }

  const messageId = email.messageId?.trim().slice(0, 300) || null;
  if (messageId && alreadyProcessed(services, messageId))
    return { ok: true, expenses: [], uploads: [], duplicate: true };

  const subject = (email.subject ?? "").replaceAll(/\s+/g, " ").trim().slice(0, 200);
  const receivedAt = new Date().toISOString();
  const actor = { userSourceId: member.userSourceId, name: member.fullName || member.email };
  const created: string[] = [];
  const uploads: string[] = [];

  for (const receipt of receipts) {
    const fileSourceId = await storeFile(services, {
      bytes: receipt.bytes,
      filename: receipt.filename || "receipt",
      mediaType: receipt.mediaType,
      rawJson: {
        origin: "email",
        uploadedBy: member.userSourceId,
        emailSubject: subject || null,
        ...(messageId ? { emailMessageId: messageId } : {}),
      },
    });

    const scan = await scanReceipt(db, receipt);
    if (!scan.scanned || !scan.fields.total) {
      uploads.push(fileSourceId);
      continue;
    }
    const f = scan.fields;
    const category = await suggestExpenseCategory(db, {
      merchant: f.vendor,
      amount: f.total,
      currency: f.currency,
      date: f.date,
    });
    try {
      const expense = createTypedResource(
        db,
        "expenses",
        {
          vendor: f.vendor ?? (subject || "Emailed receipt"),
          amount: f.total,
          ...(f.currency ? { currencyCode: f.currency } : {}),
          ...(f.date ? { date: f.date } : {}),
          ...(category ? { categorySourceId: category.categorySourceId } : {}),
          ...(f.tax ? { taxName1: f.taxName ?? "Tax", taxAmount1: f.tax } : {}),
          taxInclusive: true,
          notes: subject ? `Emailed receipt: ${subject}` : "Emailed receipt",
          receiptFileSourceId: fileSourceId,
        },
        { actor },
      ) as { sourceId?: string } | undefined;
      const sourceId = expense?.sourceId;
      if (!sourceId) {
        uploads.push(fileSourceId);
        continue;
      }
      services.sqlite
        .prepare(
          `UPDATE expenses SET raw_json = json_set(raw_json, '$.${REVIEW_FLAG}', json(?)) WHERE source_id = ?`,
        )
        .run(
          JSON.stringify({
            source: "email",
            receivedAt,
            provider: scan.provider,
            model: scan.model,
            ...(category ? { categorizedBy: category.source } : {}),
          }),
          sourceId,
        );
      created.push(sourceId);
    } catch {
      // The model read something the expense rules refuse (tax above the total, say): keep the file.
      uploads.push(fileSourceId);
    }
  }

  services.recordEvent("receipts.email", "receipt-inbox", {
    userSourceId: member.userSourceId,
    expenses: created,
    uploads,
  });
  return { ok: true, expenses: created, uploads };
}
