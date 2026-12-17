/**
 * Applies the row-level rules of src/server/services/record-scope.ts to op input and output.
 * Used by the generic resources ops, the expense ops and the AI ops; the MCP tools run those same
 * ops, so REST, actions and MCP all get one behaviour.
 *
 * Records outside a member's scope answer 404 (not 403), so IDs of other people's records leak nothing.
 */
import { eq } from "drizzle-orm";
import { users } from "../../db/schema";
import {
  canSeeProject,
  canSeeRow,
  isUnscoped,
  ownsExpense,
  recordScopeFor,
  SCOPED_RESOURCES,
} from "../services/record-scope";
import type { RecordScope } from "../services/record-scope";
import { sessionOf } from "./domain-shared";
import { OpError } from "./types";
import type { OpContext } from "./types";

export function scopeOf(ctx: OpContext): RecordScope {
  const { member } = sessionOf(ctx);
  const user = ctx.db
    .select({ identityUuid: users.identityUuid })
    .from(users)
    .where(eq(users.sourceId, member.userSourceId))
    .get();
  return recordScopeFor(member, [user?.identityUuid]);
}

function expenseOwnedLookup(ctx: OpContext, scope: RecordScope) {
  const cache = new Map<string, boolean>();
  return (expenseSourceId: string) => {
    let owned = cache.get(expenseSourceId);
    if (owned === undefined) {
      const row = ctx.sqlite
        .prepare("SELECT staff_source_id FROM expenses WHERE source_id = ?")
        .get(expenseSourceId) as Record<string, unknown> | undefined;
      owned = Boolean(row) && ownsExpense(scope, row!);
      cache.set(expenseSourceId, owned);
    }
    return owned;
  };
}

/** Drops the rows of `resource` the member may not see. */
export function filterVisible<T>(ctx: OpContext, resource: string, rows: T): T {
  if (!SCOPED_RESOURCES.has(resource) || !Array.isArray(rows)) return rows;
  const scope = scopeOf(ctx);
  if (isUnscoped(scope)) return rows;
  const owned = expenseOwnedLookup(ctx, scope);
  return rows.filter((row) =>
    canSeeRow(scope, resource, row as Record<string, unknown>, owned),
  ) as T;
}

/** 404 when the record exists but is outside the member's scope. */
export function assertVisible(ctx: OpContext, resource: string, row: unknown): void {
  if (!SCOPED_RESOURCES.has(resource) || !row || typeof row !== "object") return;
  const scope = scopeOf(ctx);
  if (isUnscoped(scope)) return;
  if (!canSeeRow(scope, resource, row as Record<string, unknown>, expenseOwnedLookup(ctx, scope))) {
    throw new OpError(404, "Not found");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bodyValue(body: Record<string, unknown>, ...keys: string[]): string | null | undefined {
  for (const k of keys) {
    if (body[k] !== undefined) return body[k] === null || body[k] === "" ? null : String(body[k]);
  }
  return undefined;
}

/**
 * Checks (and where needed rewrites) the body of a create or update on a scoped resource:
 * - members limited to their own time see only their own entries, so they can't log time for
 *   someone else: the entry is always theirs.
 * - contractors can only log time on projects they're assigned to, and can't create or edit projects.
 * - child rows of an expense (taxes, attachments) need the expense to be in scope.
 * Returns the body to use.
 */
export function scopeWriteBody(
  ctx: OpContext,
  resource: string,
  body: Record<string, unknown>,
): Record<string, unknown> {
  if (!SCOPED_RESOURCES.has(resource)) return body;
  const scope = scopeOf(ctx);
  if (isUnscoped(scope)) return body;
  // The repository also accepts the body wrapped as { time_entry: {...} }: check what it will use.
  const wrapped = resource === "timeEntries" && isRecord(body.time_entry);
  const out: Record<string, unknown> = wrapped
    ? { ...(body.time_entry as Record<string, unknown>) }
    : { ...body };

  if (
    (resource === "projects" || resource === "projectServices") &&
    scope.projects === "assigned"
  ) {
    throw new OpError(403, "Your role can view its assigned projects but not change them");
  }

  if (resource === "timeEntries") {
    if (scope.timeEntries === "own") {
      delete out.identity_id;
      out.identitySourceId = scope.userSourceId;
    }
    const projectId = bodyValue(out, "projectSourceId", "project_id");
    if (projectId && !canSeeProject(scope, projectId)) {
      throw new OpError(403, "You can only log time on projects you're assigned to");
    }
  }

  if (resource === "expenseTaxes" || resource === "expenseAttachments") {
    const expenseId = bodyValue(out, "expenseSourceId", "expense_source_id");
    if (expenseId && !expenseOwnedLookup(ctx, scope)(expenseId))
      throw new OpError(404, "Expense not found");
  }

  return out;
}

/** For ops that work across every expense (AI categorization): only members who see all expenses. */
export function requireAllExpenses(ctx: OpContext): void {
  if (scopeOf(ctx).expenses !== "all") {
    throw new OpError(
      403,
      "This works on every expense in the business, so it's limited to roles that can see them all",
    );
  }
}

/** SQL fragment + params limiting `alias`.staff_source_id to the member's own expenses, or null for everyone. */
export function ownExpensesSql(
  ctx: OpContext,
  alias: string,
): { clause: string; params: string[] } | null {
  const scope = scopeOf(ctx);
  if (scope.expenses === "all") return null;
  const ids = [...scope.ownerIds];
  return { clause: `${alias}.staff_source_id IN (${ids.map(() => "?").join(", ")})`, params: ids };
}
