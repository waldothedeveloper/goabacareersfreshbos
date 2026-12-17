/**
 * Receipts emailed in (FreshBooks parity: forwarding a receipt creates an expense). A synthetic MIME
 * message goes through the Worker's `email()` handler and into the inbox, with a fake Workers AI
 * binding standing in for the vision model. No real AI or mail is involved.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { configureAiBinding } from "../ai/decider";
import type { WorkersAiBinding } from "../ai/decider";
import { ensureDefaultExpenseCategories } from "../repositories/expense-categories";
import { createTeamMemberRecord } from "../services/auth-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp } from "../test-utils";
import { opCaller } from "../ops/domain-test-helpers";
import { dmarcPassed, handleReceiptEmail, MAX_EMAIL_BYTES } from "./email-handler";
import type { IncomingEmail } from "./email-handler";
import { ingestReceiptEmail } from "./inbox";
import { REVIEW_FLAG } from "./types";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
const CF_AUTH = "mx.cloudflare.net; spf=pass smtp.mailfrom=example.com; dkim=pass; dmarc=pass";

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

/** A minimal multipart message with one PNG attachment, as Email Routing would hand it over. */
function mime(opts: {
  from?: string;
  auth?: string | null;
  messageId?: string;
  attachment?: Uint8Array | null;
}) {
  const boundary = "freshbos-test-boundary";
  const lines = [
    ...(opts.auth === null ? [] : [`Authentication-Results: ${opts.auth ?? CF_AUTH}`]),
    `From: Sam Tester <${opts.from ?? "sam@example.com"}>`,
    "To: receipts@books.example.com",
    "Subject: Fwd: Your Acme Hardware receipt",
    `Message-ID: <${opts.messageId ?? crypto.randomUUID()}@example.com>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Receipt attached.",
  ];
  if (opts.attachment !== null)
    lines.push(
      `--${boundary}`,
      'Content-Type: image/png; name="receipt.png"',
      'Content-Disposition: attachment; filename="receipt.png"',
      "Content-Transfer-Encoding: base64",
      "",
      base64(opts.attachment ?? PNG),
    );
  lines.push(`--${boundary}--`, "");
  return lines.join("\r\n");
}

function message(raw: string, envelope: { from?: string; to?: string; rawSize?: number } = {}) {
  const bytes = new TextEncoder().encode(raw);
  const rejected: string[] = [];
  const msg: IncomingEmail = {
    from: envelope.from ?? "sam@example.com",
    to: envelope.to ?? "receipts@books.example.com",
    rawSize: envelope.rawSize ?? bytes.byteLength,
    raw: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    setReject(reason) {
      rejected.push(reason);
    },
  };
  return { msg, rejected };
}

function fakeVision(reply: Record<string, unknown> | null = null) {
  const calls: string[] = [];
  const binding: WorkersAiBinding = {
    async run(model) {
      calls.push(model);
      return {
        response: reply ?? {
          vendor: "Acme Hardware",
          date: "2026-11-02",
          total: 54.12,
          tax: 4.12,
          taxName: "Sales tax",
          currency: "USD",
        },
      };
    },
  };
  configureAiBinding(binding);
  return calls;
}

afterEach(() => configureAiBinding(null));

function setup(ai: Record<string, unknown> = { provider: "cloudflare", receiptScanning: true }) {
  const t = createTestApp();
  ensureDefaultExpenseCategories(t.db);
  writeSettingsSection(t.db, "ai", ai);
  const sam = createTeamMemberRecord(
    t.db,
    { email: "sam@example.com", firstName: "Sam", role: "employee" },
    { status: "Active" },
  );
  createTeamMemberRecord(
    t.db,
    { email: "pat@example.com", firstName: "Pat", role: "employee" },
    { status: "Invited" },
  );
  const deliver = (email: Parameters<typeof ingestReceiptEmail>[1]) =>
    ingestReceiptEmail(t.services, email);
  const expenses = () =>
    t.sqlite.prepare("SELECT * FROM expenses ORDER BY id").all() as Array<Record<string, any>>;
  const fileCount = () =>
    (t.sqlite.prepare("SELECT COUNT(*) AS n FROM files").get() as { n: number }).n;
  return { t, sam, deliver, expenses, fileCount };
}

describe("dmarcPassed", () => {
  it("trusts only the first Authentication-Results header, from Cloudflare's MX", () => {
    const h = (value: string) => ({ key: "authentication-results", originalKey: "", value });
    expect(dmarcPassed([h(CF_AUTH)])).toBe(true);
    expect(
      dmarcPassed([h("mx.cloudflare.net; dmarc=fail"), h("mx.cloudflare.net; dmarc=pass")]),
    ).toBe(false);
    expect(dmarcPassed([h("evil.example.com; dmarc=pass")])).toBe(false);
    expect(dmarcPassed([])).toBe(false);
  });
});

describe("receipts emailed in", () => {
  it("turns a team member's emailed receipt into a draft expense to review", async () => {
    const { sam, deliver, expenses, t } = setup();
    const calls = fakeVision();
    const { msg, rejected } = message(mime({}));
    await handleReceiptEmail(msg, { deliver, inboxAddress: "receipts@books.example.com" });
    expect(rejected).toEqual([]);
    // The vision model reads the receipt (the categorizer may then ask Clef for a category).
    expect(calls[0]).toBe("@cf/meta/llama-4-scout-17b-16e-instruct");

    const [exp] = expenses();
    expect(exp).toMatchObject({
      vendor: "Acme Hardware",
      amount: "54.12",
      currency_code: "USD",
      date: "2026-11-02",
      staff_source_id: sam.userSourceId,
      has_receipt: 1,
    });
    const raw = JSON.parse(exp.raw_json);
    expect(raw[REVIEW_FLAG]).toMatchObject({ source: "email", provider: "cloudflare" });
    const tax = t.sqlite
      .prepare("SELECT tax_name, tax_amount FROM expense_taxes WHERE expense_source_id = ?")
      .get(exp.source_id);
    expect(tax).toEqual({ tax_name: "Sales tax", tax_amount: "4.12" });

    // Saving the expense marks it reviewed.
    t.setCookie(
      `freshbos_session=${(await import("../services/auth-store")).createSession(t.sqlite as never, sam.userSourceId).token}`,
    );
    const res = await opCaller(t)("PUT", `/api/expenses/${exp.source_id}`, "expenses.update", {
      sourceId: exp.source_id,
      body: { vendor: "Acme Hardware Store" },
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(expenses()[0].raw_json)[REVIEW_FLAG]).toBeUndefined();
  });

  it("processes the same message only once", async () => {
    const { deliver, expenses } = setup();
    fakeVision();
    const raw = mime({ messageId: "same-id" });
    await handleReceiptEmail(message(raw).msg, { deliver });
    const again = message(raw);
    await handleReceiptEmail(again.msg, { deliver });
    expect(again.rejected).toEqual([]);
    expect(expenses()).toHaveLength(1);
  });

  it("keeps the receipt in Uploads when AI is off", async () => {
    const { deliver, expenses, fileCount } = setup({});
    const { msg, rejected } = message(mime({}));
    await handleReceiptEmail(msg, { deliver });
    expect(rejected).toEqual([]);
    expect(expenses()).toHaveLength(0);
    expect(fileCount()).toBe(1);
  });

  it("keeps the receipt in Uploads when no total could be read", async () => {
    const { deliver, expenses, fileCount } = setup();
    fakeVision({ vendor: "Smudged", total: null });
    await handleReceiptEmail(message(mime({})).msg, { deliver });
    expect(expenses()).toHaveLength(0);
    expect(fileCount()).toBe(1);
  });

  it("refuses strangers, invited members, forged senders, big mail and other addresses", async () => {
    const { deliver, expenses, fileCount } = setup();
    const calls = fakeVision();
    const cases: Array<
      [string, ReturnType<typeof message>, Parameters<typeof handleReceiptEmail>[1]]
    > = [
      ["stranger", message(mime({ from: "jane.roe@example.org" })), { deliver }],
      ["invited", message(mime({ from: "pat@example.com" })), { deliver }],
      [
        "dmarc fail",
        message(mime({ auth: "mx.cloudflare.net; spf=fail; dmarc=fail" })),
        { deliver },
      ],
      ["no auth header", message(mime({ auth: null })), { deliver }],
      ["too large", message(mime({}), { rawSize: MAX_EMAIL_BYTES + 1 }), { deliver }],
      [
        "other address",
        message(mime({}), { to: "sales@books.example.com" }),
        { deliver, inboxAddress: "receipts@books.example.com" },
      ],
      ["no attachment", message(mime({ attachment: null })), { deliver }],
      [
        "not a receipt file",
        message(mime({ attachment: new TextEncoder().encode("<html></html>") })),
        { deliver },
      ],
    ];
    for (const [name, { msg, rejected }, deps] of cases) {
      await handleReceiptEmail(msg, deps);
      expect(rejected, name).toHaveLength(1);
    }
    expect(expenses()).toHaveLength(0);
    expect(fileCount()).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("skips the DMARC check only when told to (local development)", async () => {
    const { deliver, expenses } = setup();
    fakeVision();
    const { msg, rejected } = message(mime({ auth: null }));
    await handleReceiptEmail(msg, { deliver, skipDmarc: true });
    expect(rejected).toEqual([]);
    expect(expenses()).toHaveLength(1);
  });

  it("rejects instead of throwing when delivery fails", async () => {
    const { msg, rejected } = message(mime({}));
    await handleReceiptEmail(msg, {
      deliver: async () => {
        throw new Error("Durable Object unavailable");
      },
    });
    expect(rejected).toHaveLength(1);
  });
});
