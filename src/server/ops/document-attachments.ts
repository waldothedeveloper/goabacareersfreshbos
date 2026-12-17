/**
 * Invoice and estimate attachments (FreshBooks: "Notes, Terms, and Invoice Attachments"): files the
 * business attaches to a document for the client. They're shown on the document, listed in the
 * client portal (downloadable only through the document's share token) and sent with the email.
 *
 * Files are the same uploads as everywhere else (`files` + `file_links`, bytes in R2 or the
 * database), so they share the upload size limit, the type sniffing and the backups.
 *
 * Authenticated routes live under /api/invoices/:id/attachments and /api/estimates/:id/attachments,
 * so the invoice/estimate permissions apply (src/shared/api-permissions.ts).
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { estimates, invoices } from "../../db/schema";
import type { FileStorage } from "../file-storage";
import {
  DOCUMENT_ATTACHMENT_RELATION,
  detachDocumentAttachment,
  listDocumentAttachments,
} from "../repositories/files";
import type { AttachmentDocumentKind, DocumentAttachment } from "../repositories/files";
import { storeUpload } from "./domain-files";
import { asClientError, PathId } from "./domain-shared";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

const Kind = z.enum(["invoice", "estimate"]);
export const DocumentRefInput = z.object({ kind: Kind, sourceId: PathId });
export const AttachmentRefInput = DocumentRefInput.extend({ fileSourceId: PathId });
export const AttachmentUploadInput = DocumentRefInput.extend({
  filename: z.string().max(500),
  bytes: z.instanceof(Uint8Array),
});

/** Most files one document can carry: keeps emails and the portal list a sensible size. */
export const MAX_DOCUMENT_ATTACHMENTS = 20;

const LABEL: Record<AttachmentDocumentKind, string> = { invoice: "Invoice", estimate: "Estimate" };

/** The client-safe description of an attachment (no storage key). */
export type AttachmentDto = {
  fileSourceId: string;
  filename: string;
  mediaType: string;
  byteLength: number | null;
  uploadedAt: string | null;
};

export function attachmentDto(a: DocumentAttachment): AttachmentDto {
  return {
    fileSourceId: a.fileSourceId,
    filename: a.filename,
    mediaType: a.mediaType,
    byteLength: a.byteLength,
    uploadedAt: a.uploadedAt,
  };
}

/** 404 unless the document exists and isn't deleted. */
function requireDocument(ctx: OpContext, kind: AttachmentDocumentKind, sourceId: string): void {
  const table = kind === "invoice" ? invoices : estimates;
  const row = ctx.db
    .select({ visibilityState: table.visibilityState })
    .from(table)
    .where(eq(table.sourceId, sourceId))
    .get();
  if (!row || row.visibilityState === 1) throw new OpError(404, `${LABEL[kind]} not found`);
}

async function readAll(body: Uint8Array | ReadableStream): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/** The bytes of one of a document's attachments, or a 404. Only keys from the database are read. */
export async function readDocumentAttachment(
  ctx: { db: OpContext["db"]; storage: FileStorage },
  kind: AttachmentDocumentKind,
  documentSourceId: string,
  fileSourceId: string,
): Promise<{ bytes: Uint8Array; mediaType: string; filename: string }> {
  const found = listDocumentAttachments(ctx.db, kind, documentSourceId).find(
    (a) => a.fileSourceId === fileSourceId,
  );
  if (!found?.localPath) throw new OpError(404, "Attachment not found");
  const obj = await ctx.storage.get(found.localPath);
  if (!obj) throw new OpError(404, "Attachment file is missing from storage");
  return { bytes: await readAll(obj.body), mediaType: found.mediaType, filename: found.filename };
}

/** Every attachment of a document with its bytes, for sending with the email. */
export async function loadDocumentAttachments(
  ctx: { db: OpContext["db"]; storage: FileStorage },
  kind: AttachmentDocumentKind,
  documentSourceId: string,
): Promise<Array<{ filename: string; mediaType: string; bytes: Uint8Array }>> {
  const out: Array<{ filename: string; mediaType: string; bytes: Uint8Array }> = [];
  for (const a of listDocumentAttachments(ctx.db, kind, documentSourceId)) {
    if (!a.localPath) continue;
    const obj = await ctx.storage.get(a.localPath);
    // A missing object can't be sent; the email still goes out with the rest.
    if (!obj) continue;
    out.push({ filename: a.filename, mediaType: a.mediaType, bytes: await readAll(obj.body) });
  }
  return out;
}

export const list = defineOp({
  access: "session",
  input: DocumentRefInput,
  run: (ctx, { kind, sourceId }) => {
    requireDocument(ctx, kind, sourceId);
    return { data: listDocumentAttachments(ctx.db, kind, sourceId).map(attachmentDto) };
  },
});

export const upload = defineOp({
  access: "session",
  input: AttachmentUploadInput,
  run: async (ctx, { kind, sourceId, filename, bytes }) => {
    requireDocument(ctx, kind, sourceId);
    if (listDocumentAttachments(ctx.db, kind, sourceId).length >= MAX_DOCUMENT_ATTACHMENTS) {
      throw new OpError(
        400,
        `An ${kind} can have at most ${MAX_DOCUMENT_ATTACHMENTS} attachments. Remove one first.`,
      );
    }
    const file = await storeUpload(ctx, {
      filename,
      bytes,
      entityType: kind,
      entitySourceId: sourceId,
      relation: DOCUMENT_ATTACHMENT_RELATION,
    });
    ctx.services.recordEvent(`${kind}.attachment_added`, "domain-api", {
      [`${kind}SourceId`]: sourceId,
      fileSourceId: file.sourceId,
      filename: file.originalFilename,
    });
    ctx.setStatus(201);
    const added = listDocumentAttachments(ctx.db, kind, sourceId).find(
      (a) => a.fileSourceId === file.sourceId,
    );
    return { ok: true as const, data: added ? attachmentDto(added) : null };
  },
});

export const content = defineOp({
  access: "session",
  input: AttachmentRefInput,
  run: (ctx, { kind, sourceId, fileSourceId }) => {
    requireDocument(ctx, kind, sourceId);
    return readDocumentAttachment(ctx, kind, sourceId, fileSourceId);
  },
});

export const remove = defineOp({
  access: "session",
  input: AttachmentRefInput,
  run: async (ctx, { kind, sourceId, fileSourceId }) => {
    requireDocument(ctx, kind, sourceId);
    const { storageKey } = await asClientError(() =>
      detachDocumentAttachment(ctx.db, kind, sourceId, fileSourceId),
    );
    // The rows are gone; a storage failure only leaves an orphaned object behind.
    if (storageKey && ctx.storage.delete)
      await ctx.storage.delete(storageKey).catch(() => undefined);
    ctx.services.recordEvent(`${kind}.attachment_removed`, "domain-api", {
      [`${kind}SourceId`]: sourceId,
      fileSourceId,
    });
    return { ok: true as const };
  },
});
