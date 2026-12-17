/**
 * Row-level scoping: which expenses, time entries and projects a member may see and change.
 *
 * The module flags in ROLE_DEFINITIONS decide which *kinds* of record a role can open
 * (checkApiEndpointPermission). This decides which *rows*, following the role descriptions:
 *
 * - Expenses: everyone who approves expenses or keeps the books (owner, admin, manager, accountant)
 *   sees every expense. Anyone else (employee) sees and changes only the expenses they logged.
 * - Time entries: everyone who may view all time entries or approve time (owner, admin, manager)
 *   sees every entry. Anyone else (employee, contractor) sees and changes only their own hours.
 * - Projects: contractors see only the projects they are assigned to (Team → member → projects),
 *   read-only. Everyone else with the projects module sees every project.
 *
 * Custom permissions widen the scope through the same flags: granting an employee
 * canApproveTimeAndExpenses or canViewAllTimeEntries lets them see everyone's records.
 *
 * The rules are applied by src/server/ops/record-scope.ts, which the generic resources ops, the
 * expense ops and (through those ops) the MCP tools all call.
 */
import type { TeamMemberRecord } from "./auth-service";

export type RecordScope = {
  expenses: "all" | "own";
  timeEntries: "all" | "own";
  projects: "all" | "assigned";
  /** IDs that mark a record as this member's (their user id, and their identity UUID if any). */
  ownerIds: ReadonlySet<string>;
  /** The member's own user id: what new records they create are attributed to. */
  userSourceId: string;
  assignedProjectIds: ReadonlySet<string>;
};

type ScopeMember = Pick<
  TeamMemberRecord,
  "role" | "userSourceId" | "assignedProjectIds" | "permissions"
>;

export function recordScopeFor(
  member: ScopeMember,
  extraOwnerIds: Array<string | null | undefined> = [],
): RecordScope {
  const { capabilities: caps, modules } = member.permissions;
  const ownerIds = new Set(
    [member.userSourceId, ...extraOwnerIds].filter((v): v is string => Boolean(v)),
  );
  return {
    expenses: caps.canApproveTimeAndExpenses || modules.accounting ? "all" : "own",
    timeEntries: caps.canViewAllTimeEntries || caps.canApproveTimeAndExpenses ? "all" : "own",
    projects: member.role === "contractor" && !caps.canViewAllTimeEntries ? "assigned" : "all",
    ownerIds,
    userSourceId: member.userSourceId,
    assignedProjectIds: new Set(member.assignedProjectIds.map(String)),
  };
}

/** True when the member sees every record of every scoped kind (no filtering needed). */
export function isUnscoped(scope: RecordScope): boolean {
  return scope.expenses === "all" && scope.timeEntries === "all" && scope.projects === "all";
}

/** Resources whose rows are filtered by a scope. Others are governed by module checks only. */
export const SCOPED_RESOURCES = new Set([
  "expenses",
  "expenseTaxes",
  "expenseAttachments",
  "timeEntries",
  "projects",
  "projectServices",
]);

type Row = Record<string, unknown>;

function field(row: Row, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = row[k];
    if (v !== undefined && v !== null && v !== "") return String(v);
  }
  return null;
}

export function ownsExpense(scope: RecordScope, row: Row): boolean {
  if (scope.expenses === "all") return true;
  const staff = field(row, "staffSourceId", "staff_source_id");
  return staff !== null && scope.ownerIds.has(staff);
}

export function ownsTimeEntry(scope: RecordScope, row: Row): boolean {
  if (scope.timeEntries === "all") return true;
  const identity = field(row, "identitySourceId", "identity_source_id");
  return identity !== null && scope.ownerIds.has(identity);
}

export function canSeeProject(scope: RecordScope, projectSourceId: string | null): boolean {
  if (scope.projects === "all") return true;
  return projectSourceId !== null && scope.assignedProjectIds.has(projectSourceId);
}

/**
 * Whether a row of `resource` is visible. `expenseOwned(id)` answers for child rows of an expense
 * (taxes, attachments), which carry only the expense id.
 */
export function canSeeRow(
  scope: RecordScope,
  resource: string,
  row: Row,
  expenseOwned: (expenseSourceId: string) => boolean,
): boolean {
  switch (resource) {
    case "expenses":
      return ownsExpense(scope, row);
    case "expenseTaxes":
    case "expenseAttachments": {
      if (scope.expenses === "all") return true;
      const id = field(row, "expenseSourceId", "expense_source_id");
      return id !== null && expenseOwned(id);
    }
    case "timeEntries":
      return ownsTimeEntry(scope, row);
    case "projects":
      return canSeeProject(scope, field(row, "sourceId", "source_id"));
    case "projectServices":
      return canSeeProject(scope, field(row, "projectSourceId", "project_source_id"));
    default:
      return true;
  }
}
