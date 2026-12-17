/**
 * Row-level scoping (src/server/services/record-scope.ts, applied in src/server/ops/record-scope.ts).
 *
 * Was a bug (major): an employee could PUT /api/resources/expenses/1 and change the owner's expense,
 * archive anyone's records and list every expense and time entry; contractors saw every project.
 *
 * Expected, from the role descriptions in src/shared/roles.ts:
 *   owner, admin, manager, accountant  every expense
 *   owner, admin, manager              every time entry
 *   employee                           only the expenses and time entries they logged
 *   contractor                         only their own time entries; only assigned projects, read-only
 * Records outside the scope answer 404 over REST, actions and MCP alike.
 */
import { beforeAll, afterAll, describe, expect, it } from "vite-plus/test";
import { recordScopeFor } from "../services/record-scope";
import { resolveMemberPermissions } from "../services/auth-service";
import { resetRateLimit } from "../services/auth-store";
import type { RoleName } from "../services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
const ROLES = ["owner", "admin", "manager", "accountant", "employee", "contractor"] as const;
type Role = (typeof ROLES)[number];

let t: App;
const cookies = {} as Record<Role, string>;
const memberIds = {} as Record<Role, string>;
/** Records created by the owner, and by each member for themselves. */
let ownerExpense: string;
let ownerEntry: string;
let assignedProject: string;
let otherProject: string;
const ownExpense = {} as Partial<Record<Role, string>>;
const ownEntry = {} as Partial<Record<Role, string>>;

function as(role: Role) {
  t.setCookie(cookies[role]);
  return t;
}

async function mcp(role: Role, name: string, args: Record<string, unknown>) {
  const res = await as(role).request(
    "POST",
    "/api/mcp",
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    { Accept: "application/json, text/event-stream" },
  );
  return res.json.result as { isError?: boolean; content: Array<{ text: string }> };
}

beforeAll(async () => {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  cookies.owner = t.getCookie();

  ownerExpense = (
    await t.request("POST", "/api/resources/expenses", { vendor: "Owner Supplies", amount: 50 })
  ).json.data.sourceId;
  ownerEntry = (
    await t.request("POST", "/api/resources/timeEntries", { duration: 3600, note: "Owner work" })
  ).json.data.sourceId;
  assignedProject = (
    await t.request("POST", "/api/resources/projects", { title: "Assigned Project" })
  ).json.data.sourceId;
  otherProject = (await t.request("POST", "/api/resources/projects", { title: "Other Project" }))
    .json.data.sourceId;
  expect([ownerExpense, ownerEntry, assignedProject, otherProject].every(Boolean)).toBe(true);

  for (const role of ROLES.slice(1)) {
    t.setCookie(cookies.owner);
    const invite = await t.request("POST", "/api/team-members", {
      firstName: role[0].toUpperCase() + role.slice(1),
      lastName: "Tester",
      email: `${role}@example.com`,
      role,
      ...(role === "contractor" ? { assignedProjectIds: [assignedProject] } : {}),
    });
    expect(invite.status).toBe(201);
    memberIds[role] = invite.json.data.userSourceId;
    const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
    t.setCookie("");
    expect(
      (
        await t.request("POST", "/api/auth/reset-password", {
          token,
          password: `pw-${crypto.randomUUID()}`,
        })
      ).status,
    ).toBe(200);
    cookies[role] = t.getCookie();
  }
  memberIds.owner = (await as("owner").request("GET", "/api/auth/session")).json.user.sourceId;
  expect(memberIds.owner).toBeTruthy();

  for (const role of ROLES) {
    const exp = await as(role).request("POST", "/api/resources/expenses", {
      vendor: `${role} vendor`,
      amount: 10,
    });
    if (exp.status === 201) ownExpense[role] = exp.json.data.sourceId;
    const entry = await as(role).request("POST", "/api/resources/timeEntries", {
      duration: 600,
      note: `${role} hours`,
    });
    if (entry.status === 201) ownEntry[role] = entry.json.data.sourceId;
  }
});

afterAll(() => t?.close());

/** Status codes per role, in ROLES order. "-" means the role has no access to the module (403). */
type Expect = [
  owner: number,
  admin: number,
  manager: number,
  accountant: number,
  employee: number,
  contractor: number,
];

const CASES: Array<{ name: string; run: (role: Role) => Promise<number>; expect: Expect }> = [
  {
    name: "GET someone else's expense (REST)",
    run: async (role) =>
      (await as(role).request("GET", `/api/resources/expenses/${ownerExpense}`)).status,
    expect: [200, 200, 200, 200, 404, 403],
  },
  {
    name: "GET someone else's expense (/api/expenses)",
    run: async (role) => (await as(role).request("GET", `/api/expenses/${ownerExpense}`)).status,
    expect: [200, 200, 200, 200, 404, 403],
  },
  {
    name: "PUT someone else's expense",
    run: async (role) =>
      (
        await as(role).request("PUT", `/api/resources/expenses/${ownerExpense}`, {
          notes: `edited by ${role}`,
        })
      ).status,
    expect: [200, 200, 200, 200, 404, 403],
  },
  {
    name: "PUT someone else's expense (/api/expenses)",
    run: async (role) =>
      (
        await as(role).request("PUT", `/api/expenses/${ownerExpense}`, {
          notes: `edited by ${role}`,
        })
      ).status,
    expect: [200, 200, 200, 200, 404, 403],
  },
  {
    name: "restore someone else's expense (action)",
    run: async (role) =>
      (
        await as(role).request(
          "POST",
          `/api/resources/expenses/${ownerExpense}/actions/restore`,
          {},
        )
      ).status,
    expect: [200, 200, 200, 200, 404, 403],
  },
  {
    name: "GET own expense",
    run: async (role) =>
      ownExpense[role]
        ? (await as(role).request("GET", `/api/resources/expenses/${ownExpense[role]}`)).status
        : 403,
    expect: [200, 200, 200, 200, 200, 403],
  },
  {
    name: "PUT own expense",
    run: async (role) =>
      ownExpense[role]
        ? (
            await as(role).request("PUT", `/api/resources/expenses/${ownExpense[role]}`, {
              notes: "mine",
            })
          ).status
        : 403,
    expect: [200, 200, 200, 200, 200, 403],
  },
  {
    name: "GET someone else's time entry",
    run: async (role) =>
      (await as(role).request("GET", `/api/resources/timeEntries/${ownerEntry}`)).status,
    expect: [200, 200, 200, 403, 404, 404],
  },
  {
    name: "PUT someone else's time entry",
    run: async (role) =>
      (
        await as(role).request("PUT", `/api/resources/timeEntries/${ownerEntry}`, {
          note: `edited by ${role}`,
        })
      ).status,
    expect: [200, 200, 200, 403, 404, 404],
  },
  {
    name: "stop someone else's timer (action)",
    run: async (role) =>
      (
        await as(role).request(
          "POST",
          `/api/resources/timeEntries/${ownerEntry}/actions/stop_timer`,
          { duration: 1 },
        )
      ).status,
    expect: [200, 200, 200, 403, 404, 404],
  },
  {
    name: "PUT own time entry",
    run: async (role) =>
      ownEntry[role]
        ? (
            await as(role).request("PUT", `/api/resources/timeEntries/${ownEntry[role]}`, {
              note: "mine",
            })
          ).status
        : 403,
    expect: [200, 200, 200, 403, 200, 200],
  },
  {
    name: "GET an assigned project",
    run: async (role) =>
      (await as(role).request("GET", `/api/resources/projects/${assignedProject}`)).status,
    expect: [200, 200, 200, 403, 200, 200],
  },
  {
    name: "GET a project that isn't assigned",
    run: async (role) =>
      (await as(role).request("GET", `/api/resources/projects/${otherProject}`)).status,
    expect: [200, 200, 200, 403, 200, 404],
  },
  {
    name: "PUT an assigned project",
    run: async (role) =>
      (
        await as(role).request("PUT", `/api/resources/projects/${assignedProject}`, {
          description: role,
        })
      ).status,
    expect: [200, 200, 200, 403, 200, 403],
  },
  {
    name: "log time on a project that isn't assigned",
    run: async (role) =>
      (
        await as(role).request("POST", "/api/resources/timeEntries", {
          duration: 60,
          projectSourceId: otherProject,
        })
      ).status,
    expect: [201, 201, 201, 403, 201, 403],
  },
  {
    name: "log time on an assigned project",
    run: async (role) =>
      (
        await as(role).request("POST", "/api/resources/timeEntries", {
          duration: 60,
          projectSourceId: assignedProject,
        })
      ).status,
    expect: [201, 201, 201, 403, 201, 201],
  },
  {
    name: "run AI categorization over every expense",
    run: async (role) => (await as(role).request("GET", "/api/expenses/ai/suggestions")).status,
    expect: [200, 200, 200, 200, 403, 403],
  },
];

describe("own-records scoping, per role", () => {
  for (const c of CASES) {
    it.each(ROLES.map((role, i) => [role, c.expect[i]] as const))(
      `${c.name}: %s → %i`,
      async (role, status) => {
        expect(await c.run(role)).toBe(status);
      },
    );
  }
});

describe("lists only hold records in scope", () => {
  const ids = (rows: Array<Record<string, unknown>>) =>
    rows.map((r) => String(r.sourceId ?? r.source_id));

  it.each(ROLES.filter((r) => r !== "contractor"))("expenses for %s", async (role) => {
    const rest = ids((await as(role).request("GET", "/api/resources/expenses")).json.data);
    const domain = ids((await as(role).request("GET", "/api/expenses")).json.data);
    const everyone = role !== "employee";
    for (const list of [rest, domain]) {
      expect(list).toContain(ownExpense[role]);
      expect(list.includes(ownerExpense)).toBe(everyone);
      if (!everyone) expect(list).toEqual([ownExpense[role]]);
    }
  });

  it.each(["owner", "admin", "manager", "employee", "contractor"] as const)(
    "time entries for %s",
    async (role) => {
      const rows = (await as(role).request("GET", "/api/resources/timeEntries")).json.data as Array<
        Record<string, unknown>
      >;
      const everyone = role === "owner" || role === "admin" || role === "manager";
      expect(ids(rows)).toContain(ownEntry[role]);
      expect(ids(rows).includes(ownerEntry)).toBe(everyone);
      if (!everyone) expect(rows.every((r) => r.identitySourceId === memberIds[role])).toBe(true);
    },
  );

  it("paging counts only visible rows", async () => {
    const page = (await as("employee").request("GET", "/api/resources/expenses?limit=1")).json.data;
    expect(ids(page)).toEqual([ownExpense.employee]);
  });

  it("contractors list only their assigned projects", async () => {
    expect(
      ids((await as("contractor").request("GET", "/api/resources/projects")).json.data),
    ).toEqual([assignedProject]);
    expect(ids((await as("employee").request("GET", "/api/resources/projects")).json.data)).toEqual(
      expect.arrayContaining([assignedProject, otherProject]),
    );
  });

  it("an employee can't find someone else's expense through duplicates", async () => {
    const groups = (await as("employee").request("GET", "/api/expenses/duplicates")).json
      .data as Array<{ expenses: Array<Record<string, unknown>> }>;
    expect(
      groups.flatMap((g) => g.expenses).every((e) => e.staff_source_id === memberIds.employee),
    ).toBe(true);
  });
});

describe("writes stay attributed to the writer", () => {
  it("an employee can't log time as someone else", async () => {
    const res = await as("employee").request("POST", "/api/resources/timeEntries", {
      duration: 60,
      identitySourceId: memberIds.owner,
    });
    expect(res.status).toBe(201);
    expect(res.json.data.identitySourceId).toBe(memberIds.employee);
  });

  it("a manager may still log time for a teammate", async () => {
    const res = await as("manager").request("POST", "/api/resources/timeEntries", {
      duration: 60,
      identitySourceId: memberIds.employee,
    });
    expect(res.json.data.identitySourceId).toBe(memberIds.employee);
  });

  it("the owner's expense was never changed by an out-of-scope role", async () => {
    const exp = (await as("owner").request("GET", `/api/resources/expenses/${ownerExpense}`)).json
      .data;
    expect(exp.notes).not.toMatch(/employee|contractor/);
  });
});

describe("MCP tools use the same scope", () => {
  it("update_expense on someone else's expense fails for an employee", async () => {
    const result = await mcp("employee", "update_expense", {
      sourceId: ownerExpense,
      data: { notes: "via mcp" },
    });
    expect(result.isError).toBe(true);
    const exp = (await as("owner").request("GET", `/api/resources/expenses/${ownerExpense}`)).json
      .data;
    expect(exp.notes).not.toBe("via mcp");
  });

  it("list_expenses shows an employee only their own", async () => {
    const result = await mcp("employee", "list_expenses", {});
    expect(result.isError).toBeFalsy();
    const text = result.content.map((c) => c.text).join("");
    expect(text).toContain("employee vendor");
    expect(text).not.toContain("Owner Supplies");
  });
});

describe("recordScopeFor", () => {
  const scope = (role: RoleName, custom?: unknown) =>
    recordScopeFor({
      role,
      userSourceId: "u1",
      assignedProjectIds: ["p1"],
      permissions: resolveMemberPermissions(role, custom),
    });

  it.each([
    ["owner", "all", "all", "all"],
    ["admin", "all", "all", "all"],
    ["manager", "all", "all", "all"],
    ["accountant", "all", "own", "all"],
    ["employee", "own", "own", "all"],
    ["contractor", "own", "own", "assigned"],
  ] as const)("%s: expenses %s, time %s, projects %s", (role, expenses, timeEntries, projects) => {
    expect(scope(role)).toMatchObject({ expenses, timeEntries, projects });
  });

  it("custom permissions widen the scope through the same flags", () => {
    expect(scope("employee", { capabilities: { canApproveTimeAndExpenses: true } })).toMatchObject({
      expenses: "all",
      timeEntries: "all",
    });
    expect(scope("contractor", { capabilities: { canViewAllTimeEntries: true } })).toMatchObject({
      timeEntries: "all",
      projects: "all",
    });
  });
});
