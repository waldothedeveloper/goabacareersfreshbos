import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { getOrCreatePublicToken, resetRateLimit } from "../services/auth-store";
import { CLIENT_PORTAL_COOKIE_NAME } from "../services/client-portal-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { GENERIC_LINK_MESSAGE } from "./client-portal";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
  vi.useRealTimers();
});

// Each test uses its own client IPs, because the rate limiter is per process.
let ipCounter = 0;
const nextIp = () => `10.9.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

type Sent = { to: string[]; subject: string; text: string };

async function setup(opts: { email?: boolean } = { email: true }) {
  // Work an op leaves running after its response (the Durable Object's ctx.waitUntil).
  const deferred: Array<Promise<unknown>> = [];
  const t = createTestApp({}, { defer: (task) => deferred.push(task) });
  /** Lets the work left after the response finish. */
  const flush = async () => {
    while (deferred.length) await deferred.shift();
  };
  /** While set, the email sender waits on it (a slow mail provider). */
  const gate: { hold: Promise<void> | null } = { hold: null };
  apps.push(t);
  expect(
    (
      await t.request(
        "POST",
        "/api/setup",
        { business: TEST_BUSINESS, owner: TEST_OWNER },
        { "CF-Connecting-IP": nextIp() },
      )
    ).status,
  ).toBe(200);
  // The per-address limit is process-wide; every test starts with a fresh allowance.
  for (const email of [
    "ap@acme.example.com",
    "sam@acme.example.com",
    "billing@globex.example.com",
    "shared@example.com",
  ])
    resetRateLimit(`portal-link-email:${email}`);
  resetRateLimit(`forgot-id:${TEST_OWNER.email}`);
  const staffCookie = t.getCookie();
  expect(staffCookie).toMatch(/^freshbos_session=/);

  const sent: Sent[] = [];
  if (opts.email !== false) {
    const binding: EmailBinding = {
      send: vi.fn(async (m) => {
        if (gate.hold) await gate.hold;
        sent.push({ to: m.to, subject: m.subject, text: m.text });
        return { messageId: `<m${sent.length}@example.com>` };
      }),
    };
    configureEmailBinding(binding);
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
  }

  const addClient = (sourceId: string, values: Partial<typeof schema.clients.$inferInsert>) =>
    t.db
      .insert(schema.clients)
      .values({ sourceId, rawJson: {}, currencyCode: "USD", ...values })
      .run();
  addClient("c-acme", { organization: "Acme Inc.", email: "ap@acme.example.com" });
  addClient("c-globex", { organization: "Globex", email: "billing@globex.example.com" });
  t.db
    .insert(schema.clientContacts)
    .values({
      clientSourceId: "c-acme",
      sourceId: "ct-1",
      firstName: "Sam",
      email: "Sam@Acme.example.com",
      rawJson: {},
    })
    .run();

  const invoice = (sourceId: string, values: Partial<typeof schema.invoices.$inferInsert>) =>
    t.db
      .insert(schema.invoices)
      .values({ sourceId, rawJson: {}, currencyCode: "USD", createDate: "2026-11-01", ...values })
      .run();
  // Acme: one sent, one paid, one draft (hidden), one deleted (hidden).
  invoice("inv-a1", {
    clientSourceId: "c-acme",
    invoiceNumber: "A-001",
    status: "sent",
    amount: "100.00",
    paidAmount: "0",
    outstanding: "100.00",
  });
  invoice("inv-a2", {
    clientSourceId: "c-acme",
    invoiceNumber: "A-002",
    status: "paid",
    v3Status: "paid",
    amount: "50.00",
    paidAmount: "50.00",
    outstanding: "0",
  });
  invoice("inv-a3", {
    clientSourceId: "c-acme",
    invoiceNumber: "A-DRAFT",
    status: "draft",
    amount: "999.00",
    outstanding: "999.00",
  });
  invoice("inv-a4", {
    clientSourceId: "c-acme",
    invoiceNumber: "A-DELETED",
    status: "sent",
    amount: "777.00",
    outstanding: "777.00",
    visibilityState: 1,
  });
  // Globex.
  invoice("inv-g1", {
    clientSourceId: "c-globex",
    invoiceNumber: "G-001",
    status: "sent",
    amount: "5000.00",
    outstanding: "5000.00",
  });

  const estimate = (sourceId: string, values: Partial<typeof schema.estimates.$inferInsert>) =>
    t.db
      .insert(schema.estimates)
      .values({ sourceId, rawJson: {}, currencyCode: "USD", createDate: "2026-10-01", ...values })
      .run();
  estimate("est-a1", {
    clientSourceId: "c-acme",
    estimateNumber: "E-A1",
    status: "sent",
    amount: "300.00",
  });
  estimate("est-a2", {
    clientSourceId: "c-acme",
    estimateNumber: "E-ADRAFT",
    status: "draft",
    amount: "1.00",
  });
  estimate("est-g1", {
    clientSourceId: "c-globex",
    estimateNumber: "E-G1",
    status: "sent",
    amount: "8000.00",
  });

  const payment = (sourceId: string, values: Partial<typeof schema.payments.$inferInsert>) =>
    t.db
      .insert(schema.payments)
      .values({ sourceId, rawJson: {}, currencyCode: "USD", date: "2026-11-05", ...values })
      .run();
  payment("pay-a2", {
    invoiceSourceId: "inv-a2",
    clientSourceId: "c-acme",
    amount: "50.00",
    type: "Check",
  });
  payment("pay-a4", { invoiceSourceId: "inv-a4", clientSourceId: "c-acme", amount: "7.00" });
  payment("pay-g1", {
    invoiceSourceId: "inv-g1",
    clientSourceId: "c-globex",
    amount: "4000.00",
  });
  // A payment that claims the Acme client but is on a Globex invoice must not leak.
  payment("pay-mixed", {
    invoiceSourceId: "inv-g1",
    clientSourceId: "c-acme",
    amount: "123.00",
  });

  const credit = (sourceId: string, values: Partial<typeof schema.creditNotes.$inferInsert>) =>
    t.db
      .insert(schema.creditNotes)
      .values({ sourceId, rawJson: {}, currencyCode: "USD", date: "2026-11-10", ...values })
      .run();
  credit("cr-a1", {
    clientSourceId: "c-acme",
    creditNumber: "CR-A1",
    status: "sent",
    amount: "25.00",
    remainingAmount: "20.00",
  });
  credit("cr-g1", {
    clientSourceId: "c-globex",
    creditNumber: "CR-G1",
    status: "sent",
    amount: "900.00",
    remainingAmount: "900.00",
  });

  /** A browser for the client portal: its own IP and its own cookie jar. */
  const browser = (ip = nextIp()) => {
    let cookie = "";
    const call = async (
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) => {
      const res = await t.app.request(`https://books.example.com${path}`, {
        method,
        headers: {
          "CF-Connecting-IP": ip,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const setCookie = res.headers.get("set-cookie") ?? "";
      const m = setCookie.match(/freshbos_client_portal=([^;]*)/);
      if (m) cookie = m[1] ? `${CLIENT_PORTAL_COOKIE_NAME}=${m[1]}` : "";
      const json = (await res.json().catch(() => ({}))) as any;
      // A browser only ever sees the response; tests then let the background email go out.
      await flush();
      return { status: res.status, json, setCookie };
    };
    return {
      call,
      get cookie() {
        return cookie;
      },
      set cookie(v: string) {
        cookie = v;
      },
      /** The raw portal session token from the cookie. */
      get token() {
        return decodeURIComponent(cookie.split("=")[1] ?? "");
      },
    };
  };

  const tokensIn = (mail: Sent) =>
    [...mail.text.matchAll(/\/portal#token=([A-Za-z0-9_%-]+)/g)].map((m) =>
      decodeURIComponent(m[1]),
    );

  /** Requests a link for `email` and signs in with it. */
  const signIn = async (email: string, b = browser()) => {
    const before = sent.length;
    const req = await b.call("POST", "/api/portal/request-link", { email });
    expect(req.status, JSON.stringify(req.json)).toBe(200);
    expect(sent.length).toBe(before + 1);
    const [token] = tokensIn(sent.at(-1)!);
    const res = await b.call("POST", "/api/portal/verify", { token });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return b;
  };

  return { t, staffCookie, sent, browser, tokensIn, signIn, deferred, flush, gate };
}

describe("client portal sign-in", () => {
  it("answers the same for known and unknown addresses, and only emails real clients", async () => {
    const { t, sent, browser, tokensIn } = await setup();
    const b = browser();
    const unknown = await b.call("POST", "/api/portal/request-link", {
      email: "nobody@example.com",
    });
    const known = await b.call("POST", "/api/portal/request-link", {
      email: "  AP@Acme.example.com ",
    });
    expect(unknown.status).toBe(200);
    expect(known.status).toBe(200);
    expect(unknown.json).toEqual(known.json);
    expect(known.json.message).toBe(GENERIC_LINK_MESSAGE);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual(["ap@acme.example.com"]);
    expect(sent[0].subject).toContain("Acme Inc.");
    const [token] = tokensIn(sent[0]);
    expect(token.length).toBeGreaterThanOrEqual(40);
    expect(sent[0].text).toContain(`https://books.example.com/portal#token=`);

    // The link is never written to the sent-email log or stored in clear.
    const logged = t.sqlite.prepare("SELECT body FROM sent_emails").all() as Array<{
      body: string;
    }>;
    expect(logged.some((r) => r.body?.includes(token))).toBe(false);
    const stored = t.sqlite.prepare("SELECT token_hash FROM client_portal_tokens").all() as Array<{
      token_hash: string;
    }>;
    expect(stored.some((r) => r.token_hash === token)).toBe(false);
  });

  it("rejects malformed addresses", async () => {
    const { browser } = await setup();
    const res = await browser().call("POST", "/api/portal/request-link", { email: "not-an-email" });
    expect(res.status).toBe(400);
  });

  it("signs in from the link with a separate, path-scoped, HttpOnly cookie", async () => {
    const { sent, browser, tokensIn } = await setup();
    const b = browser();
    await b.call("POST", "/api/portal/request-link", { email: "ap@acme.example.com" });
    const [token] = tokensIn(sent[0]);
    const res = await b.call("POST", "/api/portal/verify", { token });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      authenticated: true,
      client: { name: "Acme Inc.", email: "ap@acme.example.com" },
    });
    expect(res.setCookie).toMatch(/^freshbos_client_portal=[^;]+;/);
    expect(res.setCookie).toContain("Path=/api/portal;");
    expect(res.setCookie).toContain("HttpOnly");
    expect(res.setCookie).toContain("SameSite=Lax");
    expect(res.setCookie).toContain("Secure");
    expect(res.setCookie).not.toMatch(/freshbos_session=/);

    const session = await b.call("GET", "/api/portal/session");
    expect(session.json).toMatchObject({ authenticated: true, client: { name: "Acme Inc." } });
  });

  it("links are single-use", async () => {
    const { sent, browser, tokensIn } = await setup();
    const b = browser();
    await b.call("POST", "/api/portal/request-link", { email: "ap@acme.example.com" });
    const [token] = tokensIn(sent[0]);
    expect((await b.call("POST", "/api/portal/verify", { token })).status).toBe(200);
    const other = browser();
    const again = await other.call("POST", "/api/portal/verify", { token });
    expect(again.status).toBe(400);
    expect(other.cookie).toBe("");
  });

  it("links expire after 15 minutes, and a newer link replaces an older one", async () => {
    const { sent, browser, tokensIn } = await setup();
    const b = browser();
    await b.call("POST", "/api/portal/request-link", { email: "ap@acme.example.com" });
    const [first] = tokensIn(sent[0]);
    await b.call("POST", "/api/portal/request-link", { email: "ap@acme.example.com" });
    const [second] = tokensIn(sent[1]);
    expect((await b.call("POST", "/api/portal/verify", { token: first })).status).toBe(400);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 16 * 60 * 1000);
    expect((await b.call("POST", "/api/portal/verify", { token: second })).status).toBe(400);
    expect(b.cookie).toBe("");
  });

  it("rejects made-up and empty tokens", async () => {
    const { browser } = await setup();
    const b = browser();
    for (const token of ["", "x".repeat(43), "short", 42]) {
      expect((await b.call("POST", "/api/portal/verify", { token })).status).toBe(400);
    }
    expect(b.cookie).toBe("");
  });

  it("a contact's address signs in to that contact's client", async () => {
    const { signIn } = await setup();
    const b = await signIn("sam@acme.example.com");
    const docs = await b.call("GET", "/api/portal/documents");
    expect(docs.status).toBe(200);
    expect(docs.json.data.client.name).toBe("Acme Inc.");
  });

  it("an address shared by two clients gets one link per client, each opening only its own", async () => {
    const { t, sent, browser, tokensIn } = await setup();
    t.db
      .update(schema.clients)
      .set({ email: "shared@example.com" })
      .where(eq(schema.clients.sourceId, "c-globex"))
      .run();
    t.db
      .insert(schema.clientContacts)
      .values({
        clientSourceId: "c-acme",
        sourceId: "ct-2",
        email: "shared@example.com",
        rawJson: {},
      })
      .run();
    await browser().call("POST", "/api/portal/request-link", { email: "shared@example.com" });
    expect(sent).toHaveLength(1);
    const tokens = tokensIn(sent[0]);
    expect(tokens).toHaveLength(2);
    const names = [];
    for (const token of tokens) {
      const b = browser();
      await b.call("POST", "/api/portal/verify", { token });
      const docs = await b.call("GET", "/api/portal/documents");
      names.push(docs.json.data.client.name);
      const numbers = docs.json.data.invoices.map((i: any) => i.invoiceNumber);
      if (docs.json.data.client.name === "Globex") expect(numbers).toEqual(["G-001"]);
      else expect(numbers).not.toContain("G-001");
    }
    expect(names.sort((a, b) => a.localeCompare(b))).toEqual(["Acme Inc.", "Globex"]);
  });

  it("deleted clients get no link", async () => {
    const { t, sent, browser } = await setup();
    t.db
      .update(schema.clients)
      .set({ visibilityState: 1 })
      .where(eq(schema.clients.sourceId, "c-acme"))
      .run();
    const res = await browser().call("POST", "/api/portal/request-link", {
      email: "ap@acme.example.com",
    });
    expect(res.json.message).toBe(GENERIC_LINK_MESSAGE);
    expect(sent).toHaveLength(0);
  });

  it("is refused the same way for every address when email isn't configured", async () => {
    const { browser } = await setup({ email: false });
    const b = browser();
    const known = await b.call("POST", "/api/portal/request-link", {
      email: "ap@acme.example.com",
    });
    const unknown = await b.call("POST", "/api/portal/request-link", {
      email: "nobody@example.com",
    });
    expect(known.status).toBe(503);
    expect(unknown.status).toBe(503);
    expect(known.json.error).toBe(unknown.json.error);
  });

  it("rate limits sign-in requests per IP, and quietly per address", async () => {
    const { sent, browser } = await setup();
    // Per address: 3 an hour, then the same generic answer with nothing sent.
    for (let i = 0; i < 5; i++) {
      const res = await browser().call("POST", "/api/portal/request-link", {
        email: "billing@globex.example.com",
      });
      expect(res.status).toBe(200);
      expect(res.json.message).toBe(GENERIC_LINK_MESSAGE);
    }
    expect(sent).toHaveLength(3);

    // Per IP: 5 requests in 15 minutes, whatever the address.
    const b = browser();
    for (let i = 0; i < 5; i++) {
      expect(
        (await b.call("POST", "/api/portal/request-link", { email: `n${i}@example.com` })).status,
      ).toBe(200);
    }
    expect(
      (await b.call("POST", "/api/portal/request-link", { email: "n9@example.com" })).status,
    ).toBe(429);
  });

  it("rate limits link verification per IP", async () => {
    const { browser } = await setup();
    const b = browser();
    let last = 0;
    for (let i = 0; i < 21; i++) {
      last = (await b.call("POST", "/api/portal/verify", { token: "y".repeat(43) })).status;
    }
    expect(last).toBe(429);
  });
});

describe("sign-in emails go out after the response", () => {
  /** Posts without waiting for the background work, then checks the email hadn't been sent yet. */
  async function answeredBeforeSending(path: string, email: string) {
    const ctx = await setup();
    const { t, sent, deferred, flush, gate } = ctx;
    let release!: () => void;
    gate.hold = new Promise<void>((resolve) => (release = resolve));
    const post = (address: string) =>
      t.app.request(`https://books.example.com${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": nextIp() },
        body: JSON.stringify({ email: address }),
      });
    // The sender is stuck until released: the request still answers, the same as for nobody.
    const known = await post(email);
    const unknown = await post("nobody@example.com");
    expect(known.status).toBe(200);
    expect(await known.json()).toEqual(await unknown.json());
    expect(sent).toHaveLength(0);
    expect(deferred).toHaveLength(1);
    release();
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual([email]);
    return ctx;
  }

  it("client portal sign-in links", async () => {
    await answeredBeforeSending("/api/portal/request-link", "ap@acme.example.com");
  });

  it("staff password reset links", async () => {
    const { t } = await answeredBeforeSending("/api/auth/forgot-password", TEST_OWNER.email);
    // The reset email is still logged once it has gone out.
    const logged = t.sqlite
      .prepare("SELECT to_email FROM sent_emails WHERE entity_type = 'auth_password_reset'")
      .all();
    expect(logged).toEqual([{ to_email: TEST_OWNER.email }]);
  });

  it("a failed send is logged, never surfaced", async () => {
    const { t, flush, deferred, gate } = await setup();
    gate.hold = Promise.reject(new Error("provider down"));
    gate.hold.catch(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const res = await t.app.request("https://books.example.com/api/portal/request-link", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": nextIp() },
      body: JSON.stringify({ email: "ap@acme.example.com" }),
    });
    expect(res.status).toBe(200);
    expect(deferred).toHaveLength(1);
    await flush();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Client portal sign-in email failed"),
      expect.anything(),
    );
    warn.mockRestore();
  });
});

describe("client portal documents", () => {
  it("lists only the signed-in client's sent invoices, estimates, payments and credits", async () => {
    const { signIn } = await setup();
    const b = await signIn("ap@acme.example.com");
    const res = await b.call("GET", "/api/portal/documents");
    expect(res.status).toBe(200);
    const data = res.json.data;
    expect(data.client).toEqual({ name: "Acme Inc.", currencyCode: "USD" });
    expect(data.invoices.map((i: any) => i.invoiceNumber).sort()).toEqual(["A-001", "A-002"]);
    expect(data.estimates.map((e: any) => e.estimateNumber)).toEqual(["E-A1"]);
    expect(data.payments).toEqual([
      {
        date: "2026-11-05",
        amount: "50.00",
        currencyCode: "USD",
        type: "Check",
        invoiceNumber: "A-002",
      },
    ]);
    expect(data.credits.map((c: any) => [c.creditNumber, c.remaining])).toEqual([
      ["CR-A1", "20.00"],
    ]);
    expect(data.totals).toEqual({
      outstanding: [{ currencyCode: "USD", amount: "100.00" }],
      credit: [{ currencyCode: "USD", amount: "20.00" }],
    });
    // No internal ids or other clients' data anywhere in the payload.
    const text = JSON.stringify(data);
    for (const leak of [
      "c-acme",
      "inv-a1",
      "G-001",
      "E-G1",
      "CR-G1",
      "4000.00",
      "123.00",
      "A-DRAFT",
      "A-DELETED",
      "E-ADRAFT",
    ]) {
      expect(text).not.toContain(leak);
    }
  });

  it("links each document to its share page, which keeps working on its own", async () => {
    const { t, signIn, browser } = await setup();
    const b = await signIn("ap@acme.example.com");
    const data = (await b.call("GET", "/api/portal/documents")).json.data;
    const a1 = data.invoices.find((i: any) => i.invoiceNumber === "A-001");
    expect(a1.url).toBe(`/view/invoice/${getOrCreatePublicToken(t.sqlite, "invoice", "inv-a1")}`);
    const est = data.estimates[0];
    expect(est.url).toBe(
      `/view/estimate/${getOrCreatePublicToken(t.sqlite, "estimate", "est-a1")}`,
    );

    // The per-document link works without any portal or staff session.
    const anon = browser();
    const token = a1.url.split("/").pop();
    const pub = await anon.call("GET", `/api/public/invoices/${token}`);
    expect(pub.status).toBe(200);
    expect(pub.json.data.invoice.invoiceNumber).toBe("A-001");
  });

  it("gives the client's currency, for totals with nothing in them", async () => {
    const { t, signIn } = await setup();
    t.db
      .update(schema.clients)
      .set({ currencyCode: "EUR" })
      .where(eq(schema.clients.sourceId, "c-acme"))
      .run();
    const b = await signIn("ap@acme.example.com");
    const res = await b.call("GET", "/api/portal/documents");
    expect(res.json.data.client.currencyCode).toBe("EUR");
  });

  it("ignores any client id the caller tries to pass", async () => {
    const { signIn } = await setup();
    const b = await signIn("ap@acme.example.com");
    const res = await b.call(
      "GET",
      "/api/portal/documents?clientSourceId=c-globex&clientId=c-globex",
    );
    expect(res.json.data.client.name).toBe("Acme Inc.");
    expect(JSON.stringify(res.json.data)).not.toContain("G-001");
  });

  it("needs a portal session", async () => {
    const { browser } = await setup();
    const res = await browser().call("GET", "/api/portal/documents");
    expect(res.status).toBe(401);
  });

  it("ends the session when the client is deleted or the address is removed from it", async () => {
    const { t, signIn } = await setup();
    const contact = await signIn("sam@acme.example.com");
    const owner = await signIn("ap@acme.example.com");
    t.db.delete(schema.clientContacts).where(eq(schema.clientContacts.sourceId, "ct-1")).run();
    expect((await contact.call("GET", "/api/portal/documents")).status).toBe(401);
    expect((await owner.call("GET", "/api/portal/documents")).status).toBe(200);

    t.db
      .update(schema.clients)
      .set({ email: "new-ap@acme.example.com" })
      .where(eq(schema.clients.sourceId, "c-acme"))
      .run();
    expect((await owner.call("GET", "/api/portal/documents")).status).toBe(401);
    // Putting the address back doesn't revive the session: it was revoked.
    t.db
      .update(schema.clients)
      .set({ email: "ap@acme.example.com" })
      .where(eq(schema.clients.sourceId, "c-acme"))
      .run();
    expect((await owner.call("GET", "/api/portal/documents")).status).toBe(401);

    const g = await signIn("billing@globex.example.com");
    t.db
      .update(schema.clients)
      .set({ visibilityState: 1 })
      .where(eq(schema.clients.sourceId, "c-globex"))
      .run();
    expect((await g.call("GET", "/api/portal/documents")).status).toBe(401);
  });

  it("logout revokes the session server-side", async () => {
    const { signIn } = await setup();
    const b = await signIn("ap@acme.example.com");
    const stolen = b.cookie;
    const out = await b.call("POST", "/api/portal/logout");
    expect(out.status).toBe(200);
    expect(out.setCookie).toMatch(/freshbos_client_portal=;.*Max-Age=0/);
    b.cookie = stolen;
    expect((await b.call("GET", "/api/portal/documents")).status).toBe(401);
  });

  it("sessions expire", async () => {
    const { signIn } = await setup();
    const b = await signIn("ap@acme.example.com");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
    expect((await b.call("GET", "/api/portal/documents")).status).toBe(401);
  });
});

describe("client and staff sessions are separate", () => {
  it("a client session never opens the staff API", async () => {
    const { signIn } = await setup();
    const b = await signIn("ap@acme.example.com");
    const token = b.token;
    expect(token.length).toBeGreaterThan(20);

    // The portal cookie on staff endpoints.
    expect((await b.call("GET", "/api/resources/invoices")).status).toBe(401);
    expect((await b.call("GET", "/api/clients")).status).toBe(401);
    const session = await b.call("GET", "/api/auth/session");
    expect(session.json.authenticated).toBe(false);
    // The client token presented as a staff cookie or a bearer token.
    for (const headers of <Array<Record<string, string>>>[
      { Cookie: `freshbos_session=${encodeURIComponent(token)}` },
      { Authorization: `Bearer ${token}` },
    ]) {
      expect((await b.call("GET", "/api/resources/invoices", undefined, headers)).status).toBe(401);
      const s = await b.call("GET", "/api/auth/session", undefined, headers);
      expect(s.json.authenticated).toBe(false);
    }
  });

  it("a staff session never opens the client portal", async () => {
    const { staffCookie, browser } = await setup();
    const b = browser();
    b.cookie = staffCookie;
    expect((await b.call("GET", "/api/portal/documents")).status).toBe(401);
    expect((await b.call("GET", "/api/portal/session")).json.authenticated).toBe(false);
    // The staff token under the portal cookie name.
    b.cookie = `${CLIENT_PORTAL_COOKIE_NAME}=${staffCookie.split("=")[1]}`;
    expect((await b.call("GET", "/api/portal/documents")).status).toBe(401);
    // Bearer tokens are never accepted by the portal.
    b.cookie = "";
    const bearer = await b.call("GET", "/api/portal/documents", undefined, {
      Authorization: `Bearer ${decodeURIComponent(staffCookie.split("=")[1])}`,
    });
    expect(bearer.status).toBe(401);
  });

  it("portal logout leaves a staff session in the same browser alone", async () => {
    const { t, staffCookie, signIn } = await setup();
    const b = await signIn("ap@acme.example.com");
    const both = `${staffCookie}; ${b.cookie}`;
    b.cookie = both;
    await b.call("POST", "/api/portal/logout");
    t.setCookie(staffCookie);
    const staff = await t.request("GET", "/api/auth/session");
    expect(staff.json.authenticated).toBe(true);
  });
});
