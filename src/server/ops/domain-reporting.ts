/**
 * Read-only views: dashboard aggregate, reports, document PDFs/HTML and the migration check.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { estimates, invoices } from "../../db/schema";
import {
  AS_OF_REPORTS,
  baseReportType,
  isIsoDate,
  KNOWN_REPORT_TYPES,
  monthlyProfitLoss,
  runReport,
  summarizeUnbilledTime,
} from "../repositories/reports";
import { summarizeDashboard } from "../repositories/resources";
import {
  DOCUMENT_CSP,
  generateClientStatementPdfBuffer,
  generateEstimatePdfBuffer,
  generateInvoicePdfBuffer,
  renderClientStatementHtml,
  renderEstimatePdfHtml,
  renderInvoicePdfHtml,
} from "../services/pdf-service";
import { PathId } from "./domain-shared";
import { loadDocumentLogo } from "../services/document-assets";
import { defineOp, OpError } from "./types";

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

export const DashboardInput = z.object({
  /** ISO currency code; default: the business base currency. */
  currency: z.string().trim().max(10).optional(),
  /** Calendar year for the period widgets (P&L by month, spending by category, unbilled time). */
  year: z.number().int().min(1900).max(9999).optional(),
});

/** GET /api/dashboard?year=&currency=: every dashboard widget in one aggregate. */
export const dashboard = defineOp({
  access: "session",
  input: DashboardInput,
  run: ({ db }, { currency, year }) => {
    const summary = summarizeDashboard(db, currency || undefined, { year });
    // Profit and loss and unbilled time come from the report engine, so the dashboard
    // matches the Profit and Loss and Time Entry Details reports (and invoicing from time).
    const thisYear = monthlyProfitLoss(db, summary.year, summary.currency);
    return {
      ...summary,
      profitAndLoss: {
        [String(summary.year)]: thisYear,
        [String(summary.year - 1)]: monthlyProfitLoss(db, summary.year - 1, summary.currency),
        months: thisYear,
      },
      unbilledTime: summarizeUnbilledTime(db, { year }),
    };
  },
});

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

const reportParam = z.string().max(40).optional();

export const ReportInput = z.object({
  type: z.string().min(1).max(100),
  start: reportParam,
  end: reportParam,
  currency: reportParam,
  /** "accrual" (default) or "cash". */
  method: reportParam,
  asOf: reportParam,
});

export const report = defineOp({
  access: "session",
  input: ReportInput,
  run: ({ db }, { type, ...params }) => {
    if (!KNOWN_REPORT_TYPES.has(baseReportType(type)))
      throw new OpError(404, `Unknown report type: ${type}`);
    for (const key of ["start", "end", "asOf"] as const) {
      const value = params[key]?.trim();
      if (value && !isIsoDate(value)) throw new OpError(400, `${key} must be a date (YYYY-MM-DD)`);
    }
    const start = params.start?.trim();
    const end = (params.end || params.asOf)?.trim();
    // Point-in-time reports ignore the start date.
    if (start && end && start > end && !AS_OF_REPORTS.has(baseReportType(type)))
      throw new OpError(400, "The start date must be on or before the end date");
    return runReport(db, type, params);
  },
});

// ---------------------------------------------------------------------------
// Documents: printable HTML (with a strict CSP) or a PDF download
// ---------------------------------------------------------------------------

export type DocumentResult =
  | { kind: "pdf"; bytes: Uint8Array; filename: string }
  | { kind: "html"; html: string; csp: string };

export const DocumentInput = z.object({
  sourceId: PathId,
  /** true for a PDF (?format=pdf, ?download=1 or Accept: application/pdf), else printable HTML. */
  binary: z.boolean(),
  /** Auto-open the print dialog in the HTML view (?print=1). */
  print: z.boolean().optional(),
});

/** A plain Uint8Array copy (not a Node Buffer view into a shared pool) so it crosses Workers RPC cleanly. */
const toBytes = (buf: Uint8Array) => new Uint8Array(buf);

export const invoiceDocument = defineOp({
  access: "session",
  input: DocumentInput,
  run: async ({ db, storage }, { sourceId, binary, print }): Promise<DocumentResult> => {
    if (binary) {
      const pdf = generateInvoicePdfBuffer(db, sourceId, {
        logo: await loadDocumentLogo(db, storage),
      });
      if (!pdf) throw new OpError(404, "Invoice not found");
      const inv =
        db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get() ??
        db.select().from(invoices).where(eq(invoices.invoiceNumber, sourceId)).get();
      return {
        kind: "pdf",
        bytes: toBytes(pdf),
        filename: `Invoice-${inv?.invoiceNumber || sourceId}.pdf`,
      };
    }
    const html = renderInvoicePdfHtml(db, sourceId, { print: Boolean(print) });
    if (!html) throw new OpError(404, "Invoice not found");
    return { kind: "html", html, csp: DOCUMENT_CSP };
  },
});

export const estimateDocument = defineOp({
  access: "session",
  input: DocumentInput,
  run: async ({ db, storage }, { sourceId, binary, print }): Promise<DocumentResult> => {
    if (binary) {
      const pdf = generateEstimatePdfBuffer(db, sourceId, {
        logo: await loadDocumentLogo(db, storage),
      });
      if (!pdf) throw new OpError(404, "Estimate not found");
      const est =
        db.select().from(estimates).where(eq(estimates.sourceId, sourceId)).get() ??
        db.select().from(estimates).where(eq(estimates.estimateNumber, sourceId)).get();
      return {
        kind: "pdf",
        bytes: toBytes(pdf),
        filename: `Estimate-${est?.estimateNumber || sourceId}.pdf`,
      };
    }
    const html = renderEstimatePdfHtml(db, sourceId, { print: Boolean(print) });
    if (!html) throw new OpError(404, "Estimate not found");
    return { kind: "html", html, csp: DOCUMENT_CSP };
  },
});

export const StatementInput = DocumentInput.extend({
  start: z.string().max(40).optional(),
  end: z.string().max(40).optional(),
});

export const clientStatement = defineOp({
  access: "session",
  input: StatementInput,
  run: async (
    { db, storage },
    { sourceId, binary, print, start, end },
  ): Promise<DocumentResult> => {
    if (binary) {
      const pdf = generateClientStatementPdfBuffer(
        db,
        sourceId,
        { start, end },
        { logo: await loadDocumentLogo(db, storage) },
      );
      if (!pdf) throw new OpError(404, "Client not found");
      return { kind: "pdf", bytes: toBytes(pdf), filename: `Statement-${sourceId}.pdf` };
    }
    const html = renderClientStatementHtml(db, sourceId, { start, end, print: Boolean(print) });
    if (!html) throw new OpError(404, "Client not found");
    return { kind: "html", html, csp: DOCUMENT_CSP };
  },
});
