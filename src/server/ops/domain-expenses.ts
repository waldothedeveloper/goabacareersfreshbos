/** Expenses: /api/expenses, /api/expenses/duplicates and /api/expenses/:sourceId. */
import { z } from "zod";
import {
  createTypedResource,
  deleteTypedResource,
  inTransaction,
  updateTypedResource,
} from "../repositories/resources";
import { REVIEW_FLAG } from "../receipts/types";
import { assertTransactionUnlocked } from "../repositories/lock-date";
import { actorOf, asClientError, PathId } from "./domain-shared";
import { ownExpensesSql } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

const idField = z.string().trim().max(100).nullable().optional();
const moneyField = z.union([z.string().trim().max(32), z.number().finite()]);
const textField = (max: number) => z.string().max(max).nullable().optional();

/**
 * Writable expense fields. Unknown keys (sourceId, rawJson, internal flags, ...) are dropped, so
 * clients can only set what the expense forms actually edit.
 */
export const ExpenseWriteSchema = z.object({
  vendor: textField(200),
  notes: textField(5000),
  description: textField(5000),
  amount: moneyField.optional(),
  currencyCode: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{3}$/, "currencyCode must be a 3-letter currency code")
    .transform((v) => v.toUpperCase())
    .optional(),
  date: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}/, "date must be YYYY-MM-DD")
    .optional(),
  categorySourceId: idField,
  clientSourceId: idField,
  projectSourceId: idField,
  invoiceSourceId: idField,
  taxName1: textField(100),
  taxAmount1: moneyField.nullable().optional(),
  taxPercent1: moneyField.nullable().optional(),
  taxName2: textField(100),
  taxAmount2: moneyField.nullable().optional(),
  taxPercent2: moneyField.nullable().optional(),
  markupPercent: moneyField.nullable().optional(),
  billable: z.boolean().optional(),
  /** true (default): `amount` is the total paid, tax included; false: `amount` is the pre-tax subtotal. */
  taxInclusive: z.boolean().optional(),
  /** A stored file (from /api/files/upload) to attach as the receipt; null detaches the receipt. */
  receiptFileSourceId: idField,
  hasReceipt: z.boolean().optional(),
  isDuplicate: z.boolean().optional(),
  status: z.number().int().optional(),
  visibilityState: z.number().int().min(0).max(2).optional(),
});

/** Active expenses grouped by date + amount + currency; groups with more than one entry (or a flagged duplicate). */
export const duplicates = defineOp({
  access: "session",
  run: (ctx) => {
    const own = ownExpensesSql(ctx, "e");
    const activeExpenses = ctx.sqlite
      .prepare(
        `SELECT e.*, c.category AS category_name
         FROM expenses e
         LEFT JOIN expense_categories c ON c.source_id = e.category_source_id
         WHERE COALESCE(e.visibility_state, 0) = 0${own ? ` AND ${own.clause}` : ""}
         ORDER BY e.date DESC, e.updated_at DESC`,
      )
      .all(...(own?.params ?? [])) as Array<Record<string, unknown>>;

    const bySignature = new Map<string, Array<Record<string, unknown>>>();
    for (const exp of activeExpenses) {
      const key = `${exp.date ?? ""}|${Number(exp.amount ?? 0).toFixed(2)}|${exp.currency_code ?? ""}`;
      const list = bySignature.get(key) ?? [];
      list.push(exp);
      bySignature.set(key, list);
    }

    const groups: Array<{
      key: string;
      date: string;
      amount: string;
      currencyCode: string;
      vendor: string | null;
      expenses: Array<Record<string, unknown>>;
    }> = [];
    for (const [key, list] of bySignature.entries()) {
      if (list.length > 1 || list.some((item) => Boolean(item.is_duplicate))) {
        const first = list[0];
        groups.push({
          key,
          date: String(first.date ?? ""),
          amount: Number(first.amount ?? 0).toFixed(2),
          currencyCode: String(first.currency_code ?? ""),
          vendor: (first.vendor as string | null) ?? null,
          expenses: list,
        });
      }
    }
    return { data: groups, count: groups.length };
  },
});

export const ListExpensesInput = z.object({
  vendor: z.string().max(200).optional(),
  category: z.string().max(200).optional(),
  receipt: z.string().max(10).optional(),
  q: z.string().max(200).optional(),
  includeArchived: z.boolean().optional(),
});

export const list = defineOp({
  access: "session",
  input: ListExpensesInput,
  run: (ctx, { vendor, category, receipt, q, includeArchived }) => {
    const { sqlite } = ctx;
    const params: unknown[] = [];
    const clauses: string[] = [];
    const own = ownExpensesSql(ctx, "e");
    if (own) {
      clauses.push(own.clause);
      params.push(...own.params);
    }
    if (!includeArchived) clauses.push("(COALESCE(e.visibility_state, 0) = 0)");
    if (vendor) {
      clauses.push("e.vendor LIKE ?");
      params.push(`%${vendor}%`);
    }
    if (category) {
      clauses.push("e.category_source_id = ?");
      params.push(category);
    }
    if (receipt === "true") clauses.push("e.has_receipt = 1");
    if (receipt === "false") clauses.push("(e.has_receipt IS NULL OR e.has_receipt = 0)");
    if (q) {
      clauses.push("(e.vendor LIKE ? OR e.notes LIKE ? OR c.category LIKE ? OR e.amount LIKE ?)");
      params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
    }
    const rows = sqlite
      .prepare(
        `SELECT
          e.*,
          c.category AS category_name,
          ea.source_id AS attachment_source_id,
          ea.file_source_id AS file_source_id,
          f.original_filename,
          f.media_type,
          f.storage_status,
          ${STAFF_NAME_SQL} AS staff_name
        FROM expenses e
        LEFT JOIN expense_categories c ON c.source_id = e.category_source_id
        LEFT JOIN users u ON u.source_id = e.staff_source_id
        LEFT JOIN expense_attachments ea ON ea.expense_source_id = e.source_id
        LEFT JOIN files f ON f.source_id = ea.file_source_id
        ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
        ORDER BY e.date DESC, e.updated_at DESC`,
      )
      .all(...params);
    return { data: rows };
  },
});

export const create = defineOp({
  access: "session",
  input: ExpenseWriteSchema,
  run: async (ctx, body) => {
    const created = await asClientError(() =>
      // Settings → Accounting → Lock Date: an expense dated in the locked period is rolled back.
      inTransaction(ctx.db, () => {
        const row = createTypedResource(ctx.db, "expenses", body, { actor: actorOf(ctx) }) as
          | Record<string, unknown>
          | undefined;
        assertTransactionUnlocked(ctx.db, "expenses", row ? String(row.sourceId) : null);
        return row;
      }),
    );
    ctx.services.recordEvent("expenses.create", "domain-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      sourceId: (created as Record<string, unknown> | undefined)?.sourceId ?? null,
    });
    ctx.setStatus(201);
    return { ok: true as const, data: created };
  },
});

/** Name of the member who logged the expense (users joined as `u`), or NULL when unknown (imports). */
const STAFF_NAME_SQL = `COALESCE(NULLIF(TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), ''), u.email)`;

/** The expense row, or 404 when it doesn't exist or is outside the member's scope (someone else's). */
function findExpense(ctx: OpContext, sourceId: string): Record<string, unknown> {
  const own = ownExpensesSql(ctx, "e");
  const expense = ctx.sqlite
    .prepare(
      `SELECT e.*, ${STAFF_NAME_SQL} AS staff_name FROM expenses e LEFT JOIN users u ON u.source_id = e.staff_source_id WHERE e.source_id = ?${own ? ` AND ${own.clause}` : ""}`,
    )
    .get(sourceId, ...(own?.params ?? [])) as Record<string, unknown> | undefined;
  if (!expense) throw new OpError(404, "Expense not found");
  return expense;
}

export const ExpenseRefInput = z.object({ sourceId: PathId });

export const get = defineOp({
  access: "session",
  input: ExpenseRefInput,
  run: (ctx, { sourceId }) => {
    const { sqlite } = ctx;
    const expense = findExpense(ctx, sourceId);
    const category = sqlite
      .prepare(
        "SELECT * FROM expense_categories WHERE source_id = (SELECT category_source_id FROM expenses WHERE source_id = ?)",
      )
      .get(sourceId);
    const taxes = sqlite
      .prepare("SELECT * FROM expense_taxes WHERE expense_source_id = ? ORDER BY slot")
      .all(sourceId);
    const attachments = sqlite
      .prepare(
        `SELECT ea.*, f.original_filename, f.local_path, f.media_type AS file_media_type,
          f.byte_length, f.sha256, f.storage_status, f.source_bucket, f.source_key, f.source_filename
         FROM expense_attachments ea
         LEFT JOIN files f ON f.source_id = ea.file_source_id
         WHERE ea.expense_source_id = ?`,
      )
      .all(sourceId);
    return { data: { expense, category, taxes, attachments } };
  },
});

export const UpdateExpenseInput = z.object({ sourceId: PathId, body: ExpenseWriteSchema });

export const update = defineOp({
  access: "session",
  input: UpdateExpenseInput,
  run: async (ctx, { sourceId, body }) => {
    findExpense(ctx, sourceId);
    assertTransactionUnlocked(ctx.db, "expenses", sourceId);
    const updated = await asClientError(() =>
      inTransaction(ctx.db, () => {
        const row = updateTypedResource(ctx.db, "expenses", sourceId, body);
        assertTransactionUnlocked(ctx.db, "expenses", sourceId);
        return row;
      }),
    );
    // An expense made from an emailed receipt waits for review until someone saves it.
    ctx.sqlite
      .prepare(
        `UPDATE expenses SET raw_json = json_remove(raw_json, '$.${REVIEW_FLAG}') WHERE source_id = ? AND json_extract(raw_json, '$.${REVIEW_FLAG}') IS NOT NULL`,
      )
      .run(sourceId);
    ctx.services.recordEvent("expenses.update", "domain-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      sourceId,
      fields: Object.keys(body),
    });
    return { ok: true as const, data: updated };
  },
});

export const remove = defineOp({
  access: "session",
  input: ExpenseRefInput,
  run: (ctx, { sourceId }) => {
    findExpense(ctx, sourceId);
    assertTransactionUnlocked(ctx.db, "expenses", sourceId);
    deleteTypedResource(ctx.db, "expenses", sourceId);
    ctx.services.recordEvent("expenses.delete", "domain-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      sourceId,
    });
    return { ok: true as const };
  },
});
