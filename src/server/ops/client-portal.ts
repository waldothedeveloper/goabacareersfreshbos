/**
 * Client portal accounts: a client signs in with a one-time email link and sees all of their own
 * invoices, estimates, payments and credits in one place (FreshBooks' client account,
 * https://support.freshbooks.com/hc/en-us/articles/115011425548).
 *
 * Security model:
 * - Every op is `access: "public"` as far as staff auth goes, and authenticates the CLIENT itself
 *   from the `freshbos_client_portal` cookie (client-portal-store.ts). A client session never becomes
 *   `ctx.session`, so it never passes staff RBAC, and a staff session never opens the portal.
 * - The client comes only from the session row on the server. No op takes a client id as input, and
 *   every query is filtered by that id.
 * - The session is re-checked on every request: the client must still exist and the session's
 *   email must still be the client's email or one of its contacts' emails.
 * - Sign-in requests always get the same answer, whether or not the address belongs to a client.
 *   The email goes out after the response, so both answers take the same time. Links are
 *   single-use, expire in 15 minutes, are stored hashed, and are not written to the sent-email log.
 * - The per-document share links (/view/invoice/:token) keep working on their own; the portal links
 *   to them.
 */
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  clientContacts,
  clients,
  creditNotes,
  estimates,
  invoices,
  payments,
  sentEmails,
} from "../../db/schema";
import { documentTranslator } from "../../shared/document-i18n";
import { clientDocumentLocale } from "../document-locale";
import { APP_NAME } from "../../shared/app-info";
import { runAfterResponse } from "../app-context";
import { formatMinor, parseMinor } from "../../shared/money";
import { getOrCreatePublicToken, rateLimit } from "../services/auth-store";
import {
  CLIENT_PORTAL_INVITE_TTL_MS,
  CLIENT_PORTAL_COOKIE_NAME,
  CLIENT_PORTAL_COOKIE_PATH,
  CLIENT_PORTAL_SESSION_TTL_MS,
  consumeClientPortalLinkToken,
  createClientPortalLinkToken,
  createClientPortalSession,
  getClientPortalSession,
  parseClientPortalCookie,
  revokeClientPortalSession,
} from "../services/client-portal-store";
import type { ClientPortalSession } from "../services/client-portal-store";
import {
  createEmailTransport,
  EMAIL_NOT_CONFIGURED_MESSAGE,
  isEmailConfigured,
  resolveEmailTransportConfig,
} from "../services/email-service";
import { getBusinessProfile } from "../settings-store";
import { emailLinkBase } from "./session";
import { invoicePaymentChoices } from "./public";
import {
  getStripeCheckoutConfig,
  invoiceOutstandingMinor,
  isInvoiceDraft,
  isInvoicePayable,
  publicBusiness,
  publicRateLimit,
} from "./public-shared";
import { sessionOf } from "./domain-shared";
import { assertVisible } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

const FIFTEEN_MIN = 15 * 60 * 1000;
const ONE_HOUR = 60 * 60 * 1000;
/** At most this many client accounts get a link for one address. */
const MAX_CLIENTS_PER_EMAIL = 10;

export const GENERIC_LINK_MESSAGE =
  "If that address belongs to a client account, we've emailed a sign-in link. It works once and expires in 15 minutes.";
const INVALID_LINK = "This sign-in link is invalid, expired or already used. Request a new one.";

type ClientRow = typeof clients.$inferSelect;

const lc = (v: unknown) =>
  String(v ?? "")
    .trim()
    .toLowerCase();

export function normalizeEmail(value: unknown): string | null {
  const email = lc(value);
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function isDeleted(row: { visibilityState: number | null }): boolean {
  return row.visibilityState === 1;
}

export function clientDisplayName(client: ClientRow): string {
  return (
    client.organization?.trim() ||
    [client.firstName, client.lastName].filter(Boolean).join(" ").trim() ||
    client.email ||
    "Client"
  );
}

/** Client ids (not deleted) whose own email, or one of whose contacts' emails, is `email`. */
export function clientsForEmail(ctx: Pick<OpContext, "db">, email: string): ClientRow[] {
  const byClientEmail = ctx.db
    .select()
    .from(clients)
    .where(sql`lower(trim(${clients.email})) = ${email}`)
    .all();
  const contactClientIds = ctx.db
    .select({ clientSourceId: clientContacts.clientSourceId })
    .from(clientContacts)
    .where(sql`lower(trim(${clientContacts.email})) = ${email}`)
    .all()
    .map((r) => r.clientSourceId);
  const byContact = contactClientIds.length
    ? ctx.db.select().from(clients).where(inArray(clients.sourceId, contactClientIds)).all()
    : [];
  const seen = new Set<string>();
  const out: ClientRow[] = [];
  for (const c of [...byClientEmail, ...byContact]) {
    if (isDeleted(c) || seen.has(c.sourceId)) continue;
    seen.add(c.sourceId);
    out.push(c);
  }
  return out;
}

/** The client, if it still exists and `email` still belongs to it. */
function activeClientFor(
  ctx: Pick<OpContext, "db">,
  clientSourceId: string,
  email: string,
): ClientRow | null {
  const client = ctx.db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
  if (!client || isDeleted(client)) return null;
  if (lc(client.email) === email) return client;
  const contact = ctx.db
    .select({ id: clientContacts.id })
    .from(clientContacts)
    .where(
      and(
        eq(clientContacts.clientSourceId, clientSourceId),
        sql`lower(trim(${clientContacts.email})) = ${email}`,
      ),
    )
    .get();
  return contact ? client : null;
}

// ---------------------------------------------------------------------------
// Cookie
// ---------------------------------------------------------------------------

function isHttps(ctx: Pick<OpContext, "env" | "request">): boolean {
  if (ctx.env.appUrl?.startsWith("https://")) return true;
  try {
    if (new URL(ctx.request.url).protocol === "https:") return true;
  } catch {
    // ignore
  }
  return ctx.request.forwardedProto === "https";
}

function setPortalCookie(ctx: OpContext, value: string, maxAgeSeconds: number) {
  ctx.appendHeader(
    "Set-Cookie",
    `${CLIENT_PORTAL_COOKIE_NAME}=${value}; Path=${CLIENT_PORTAL_COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${isHttps(ctx) ? "; Secure" : ""}`,
  );
}

const clearPortalCookie = (ctx: OpContext) => setPortalCookie(ctx, "", 0);

export type PortalAuth = { session: ClientPortalSession; client: ClientRow; token: string };

/** The signed-in client, or null. Only the portal cookie counts: never a bearer token or staff cookie. */
function portalAuth(ctx: OpContext): PortalAuth | null {
  const token = parseClientPortalCookie(ctx.request.cookie);
  if (!token) return null;
  const session = getClientPortalSession(ctx.sqlite, token);
  if (!session) return null;
  const client = activeClientFor(ctx, session.clientSourceId, session.email);
  if (!client) {
    // The client was deleted or this address was removed from it: end the session for good.
    revokeClientPortalSession(ctx.sqlite, token);
    return null;
  }
  return { session, client, token };
}

export function requirePortalAuth(ctx: OpContext): PortalAuth {
  const auth = portalAuth(ctx);
  if (!auth) {
    if (parseClientPortalCookie(ctx.request.cookie)) clearPortalCookie(ctx);
    throw new OpError(401, "Please sign in to your client account.");
  }
  return auth;
}

// ---------------------------------------------------------------------------
// Ops
// ---------------------------------------------------------------------------

export const RequestLinkInput = z.object({
  email: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" ? v : "")),
});

/**
 * POST /api/portal/request-link { email }: emails a one-time sign-in link to a client. The answer
 * is the same whether or not the address belongs to a client.
 */
export const requestLink = defineOp({
  access: "public",
  input: RequestLinkInput,
  run: (ctx, input) => {
    const generic = { ok: true as const, message: GENERIC_LINK_MESSAGE };
    const email = normalizeEmail(input.email);
    if (!email) throw new OpError(400, "Enter a valid email address.");

    if (!rateLimit(`portal-link-ip:${ctx.request.clientIp}`, 5, FIFTEEN_MIN))
      throw new OpError(429, "Too many sign-in requests. Try again in a few minutes.");
    // Per address: quietly stop sending, so the limit says nothing about whether the account exists.
    if (!rateLimit(`portal-link-email:${email}`, 3, ONE_HOUR)) return generic;

    // Install-wide problems are reported the same way for every address.
    if (!isEmailConfigured(ctx.db)) throw new OpError(503, EMAIL_NOT_CONFIGURED_MESSAGE);
    const base = emailLinkBase(ctx.env, ctx.request, false);
    if (!base) {
      console.warn(
        `[${APP_NAME}] Client portal sign-in requested but APP_URL is not set, so no link can be emailed.`,
      );
      throw new OpError(503, "Client sign-in links are not available: APP_URL is not set.");
    }

    const matches = clientsForEmail(ctx, email).slice(0, MAX_CLIENTS_PER_EMAIL);
    if (matches.length === 0) return generic;

    const links = matches.map((client) => {
      const { token } = createClientPortalLinkToken(ctx.sqlite, client.sourceId, email);
      return { client, url: `${base}/portal#token=${encodeURIComponent(token)}` };
    });
    const businessName = getBusinessProfile(ctx.db).name || APP_NAME;
    const linkText =
      links.length === 1
        ? links[0].url
        : links.map((l) => `${clientDisplayName(l.client)}:\n${l.url}`).join("\n\n");
    // In the (first) client's language, like the documents they're sent.
    const t = documentTranslator(clientDocumentLocale(ctx.db, links[0].client.sourceId).language);
    const body = [
      t("emailGreetingNoName"),
      t(links.length === 1 ? "portalSignInIntro" : "portalSignInIntroMany", {
        business: businessName,
      }),
      linkText,
      t("portalSignInExpiry"),
      businessName,
    ].join("\n\n");

    // Sent after the response, so a request for a real client answers as fast as one for an
    // unknown address. Straight through the transport, not sendEmail(): the sign-in link must not
    // be stored in the sent-email log, where staff could read and use it.
    const config = resolveEmailTransportConfig(ctx.db);
    const transport = createEmailTransport(config);
    const from = config.from;
    if (transport && from) {
      runAfterResponse(ctx.services, "Client portal sign-in email", () =>
        transport.send({
          from,
          fromName: config.fromName,
          replyTo: config.replyTo,
          to: [email],
          cc: [],
          subject: t("portalSignInSubject", { business: businessName }),
          body,
        }),
      );
    }
    for (const { client } of links) {
      ctx.services.recordEvent("client_portal.link_requested", "client-portal", {
        clientSourceId: client.sourceId,
      });
    }
    return generic;
  },
});

export const VerifyLinkInput = z.object({
  token: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" ? v.trim() : "")),
});

/** POST /api/portal/verify { token }: trades a sign-in link for a client session cookie. */
export const verifyLink = defineOp({
  access: "public",
  input: VerifyLinkInput,
  run: (ctx, { token }) => {
    if (!rateLimit(`portal-verify-ip:${ctx.request.clientIp}`, 20, FIFTEEN_MIN))
      throw new OpError(429, "Too many attempts. Try again in a few minutes.");
    if (!token) throw new OpError(400, INVALID_LINK);
    const consumed = consumeClientPortalLinkToken(ctx.sqlite, token);
    if (!consumed) throw new OpError(400, INVALID_LINK);
    const client = activeClientFor(ctx, consumed.clientSourceId, consumed.email);
    if (!client) throw new OpError(400, INVALID_LINK);

    // A stale portal session in this browser is replaced, never reused.
    const previous = parseClientPortalCookie(ctx.request.cookie);
    if (previous) revokeClientPortalSession(ctx.sqlite, previous);
    const created = createClientPortalSession(
      ctx.sqlite,
      client.sourceId,
      consumed.email,
      ctx.request.userAgent,
    );
    setPortalCookie(
      ctx,
      encodeURIComponent(created.token),
      Math.floor(CLIENT_PORTAL_SESSION_TTL_MS / 1000),
    );
    ctx.services.recordEvent("client_portal.login", "client-portal", {
      clientSourceId: client.sourceId,
    });
    return sessionPayload(ctx, { client, email: consumed.email });
  },
});

function sessionPayload(ctx: OpContext, who: { client: ClientRow; email: string } | null) {
  if (!who)
    return { ok: true as const, authenticated: false as const, business: publicBusiness(ctx) };
  return {
    ok: true as const,
    authenticated: true as const,
    client: { name: clientDisplayName(who.client), email: who.email },
    business: publicBusiness(ctx),
  };
}

/** GET /api/portal/session: who is signed in to the client portal (if anyone). */
export const portalSession = defineOp({
  access: "public",
  run: (ctx) => {
    publicRateLimit(ctx, "portal-session");
    const auth = portalAuth(ctx);
    if (!auth && parseClientPortalCookie(ctx.request.cookie)) clearPortalCookie(ctx);
    return sessionPayload(ctx, auth ? { client: auth.client, email: auth.session.email } : null);
  },
});

/** POST /api/portal/logout: ends the client portal session. Never touches a staff session. */
export const portalLogout = defineOp({
  access: "public",
  run: (ctx) => {
    const token = parseClientPortalCookie(ctx.request.cookie);
    if (token) revokeClientPortalSession(ctx.sqlite, token);
    clearPortalCookie(ctx);
    return { ok: true as const, authenticated: false as const };
  },
});

const isDraftStatus = (...values: Array<string | null | undefined>) =>
  values.some((v) => lc(v) === "draft");

function addTo(map: Map<string, number>, currency: string, minor: number) {
  if (minor === 0) return;
  map.set(currency, (map.get(currency) ?? 0) + minor);
}

const totalsList = (map: Map<string, number>) =>
  [...map.entries()]
    .filter(([, minor]) => minor !== 0)
    .map(([currencyCode, minor]) => ({ currencyCode, amount: formatMinor(minor) }));

/**
 * GET /api/portal/documents: the signed-in client's invoices, estimates, payments and credits.
 * Drafts and deleted records are never shown. Each invoice and estimate links to its share page.
 */
export const portalDocuments = defineOp({
  access: "public",
  run: (ctx) => {
    publicRateLimit(ctx, "portal-docs", 60);
    const { client } = requirePortalAuth(ctx);
    const { db, sqlite } = ctx;
    const clientId = client.sourceId;
    const fallbackCurrency = client.currencyCode || getBusinessProfile(db).currency || "USD";

    const invoiceRows = db
      .select()
      .from(invoices)
      .where(eq(invoices.clientSourceId, clientId))
      .orderBy(desc(invoices.createDate), desc(invoices.id))
      .all()
      .filter((inv) => !isDeleted(inv) && !isInvoiceDraft(inv));
    const outstanding = new Map<string, number>();
    const onlinePayment = Boolean(getStripeCheckoutConfig(ctx));
    const invoiceList = invoiceRows.map((inv) => {
      const currencyCode = inv.currencyCode || fallbackCurrency;
      const outstandingMinor = Math.max(0, invoiceOutstandingMinor(inv));
      addTo(outstanding, currencyCode, outstandingMinor);
      const token = getOrCreatePublicToken(sqlite, "invoice", inv.sourceId);
      const payable = onlinePayment && isInvoicePayable(inv);
      const choices = payable ? invoicePaymentChoices(ctx, inv) : null;
      return {
        // The share token identifies the invoice when paying several at once.
        token,
        payable,
        // What may be paid on it: the balance, the deposit still due, or (partial payments on) an amount between.
        payment: choices
          ? {
              allowPartial: choices.allowPartial,
              minimum: formatMinor(choices.minimumMinor),
              depositDue: choices.depositDueMinor > 0 ? formatMinor(choices.depositDueMinor) : null,
            }
          : null,
        invoiceNumber: inv.invoiceNumber ?? "",
        status: inv.v3Status ?? inv.displayStatus ?? inv.status ?? "",
        createDate: inv.createDate ?? "",
        dueDate: inv.dueDate ?? "",
        amount: formatMinor(parseMinor(inv.amount)),
        paidAmount: formatMinor(parseMinor(inv.paidAmount)),
        outstanding: formatMinor(outstandingMinor),
        currencyCode,
        url: `/view/invoice/${token}`,
      };
    });

    const estimateList = db
      .select()
      .from(estimates)
      .where(eq(estimates.clientSourceId, clientId))
      .orderBy(desc(estimates.createDate), desc(estimates.id))
      .all()
      .filter(
        (est) =>
          !isDeleted(est) &&
          !isDraftStatus(est.status, est.uiStatus, est.displayStatus, est.v3Status),
      )
      .map((est) => ({
        token: getOrCreatePublicToken(sqlite, "estimate", est.sourceId),
        estimateNumber: est.estimateNumber ?? "",
        status: est.uiStatus ?? est.v3Status ?? est.displayStatus ?? est.status ?? "",
        isProposal: Boolean(est.isProposal),
        createDate: est.createDate ?? "",
        amount: formatMinor(parseMinor(est.amount)),
        currencyCode: est.currencyCode || fallbackCurrency,
        url: `/view/estimate/${getOrCreatePublicToken(sqlite, "estimate", est.sourceId)}`,
      }));

    // Payments on this client's visible invoices, plus payments recorded against the client directly.
    const invoiceNumbers = new Map(invoiceRows.map((inv) => [inv.sourceId, inv.invoiceNumber]));
    const invoiceIds = [...invoiceNumbers.keys()];
    const paymentRows = db
      .select()
      .from(payments)
      .where(
        and(
          sql`${payments.visibilityState} IS NOT 1`,
          or(
            invoiceIds.length ? inArray(payments.invoiceSourceId, invoiceIds) : sql`0`,
            and(
              sql`coalesce(${payments.invoiceSourceId}, '') = ''`,
              eq(payments.clientSourceId, clientId),
            ),
          ),
        ),
      )
      .orderBy(desc(payments.date), desc(payments.id))
      .all();
    const paymentList = paymentRows.map((p) => ({
      date: p.date ?? "",
      amount: formatMinor(parseMinor(p.amount)),
      currencyCode: p.currencyCode || fallbackCurrency,
      type: p.type ?? "",
      invoiceNumber: p.invoiceSourceId ? (invoiceNumbers.get(p.invoiceSourceId) ?? "") : "",
    }));

    const creditBalance = new Map<string, number>();
    const creditList = db
      .select()
      .from(creditNotes)
      .where(eq(creditNotes.clientSourceId, clientId))
      .orderBy(desc(creditNotes.date), desc(creditNotes.id))
      .all()
      .filter((c) => !isDeleted(c) && !isDraftStatus(c.status, c.displayStatus, c.v3Status))
      .map((c) => {
        const currencyCode = c.currencyCode || fallbackCurrency;
        const remainingMinor = Math.max(0, parseMinor(c.remainingAmount));
        addTo(creditBalance, currencyCode, remainingMinor);
        return {
          creditNumber: c.creditNumber ?? "",
          date: c.date ?? "",
          description: c.description ?? "",
          amount: formatMinor(parseMinor(c.amount)),
          remaining: formatMinor(remainingMinor),
          currencyCode,
          status: c.v3Status ?? c.displayStatus ?? c.status ?? "",
        };
      });

    return {
      ok: true as const,
      data: {
        // currencyCode: what an empty total (no balance, no credit) is shown in.
        client: { name: clientDisplayName(client), currencyCode: fallbackCurrency },
        business: publicBusiness(ctx),
        onlinePayment,
        // The client's language, for the portal's words (see shared/document-i18n.ts).
        documentLocale: clientDocumentLocale(db, clientId),
        totals: { outstanding: totalsList(outstanding), credit: totalsList(creditBalance) },
        invoices: invoiceList,
        estimates: estimateList,
        payments: paymentList,
        credits: creditList,
      },
    };
  },
});

export const PortalInviteInput = z.object({ sourceId: z.string().min(1).max(200) });

/**
 * POST /api/clients/:sourceId/portal-invite: emails the client a one-time link to their client
 * account (FreshBooks invites clients to create an account from the documents they're sent). Owners
 * and admins only. The link works once and expires in 7 days; the email is sent straight through the
 * transport, and the copy kept in the client's email history has the link left out, so nobody on
 * the team can sign in as the client.
 */
export const portalInvite = defineOp({
  access: "session",
  input: PortalInviteInput,
  run: async (ctx, { sourceId }) => {
    const auth = sessionOf(ctx);
    if (auth.member.role !== "owner" && auth.member.role !== "admin")
      throw new OpError(403, "Only owners and admins can send portal invites");
    const client = ctx.db.select().from(clients).where(eq(clients.sourceId, sourceId)).get();
    if (!client || isDeleted(client)) throw new OpError(404, "Client not found");
    assertVisible(ctx, "clients", client);
    const email = normalizeEmail(client.email);
    if (!email)
      throw new OpError(400, "Add an email address to this client before sending a portal invite.");
    if (!isEmailConfigured(ctx.db)) throw new OpError(503, EMAIL_NOT_CONFIGURED_MESSAGE);
    const base = emailLinkBase(ctx.env, ctx.request, false);
    if (!base)
      throw new OpError(
        503,
        "Set APP_URL first: portal invites link to your Freshbos address, and it isn't known yet.",
      );
    const config = resolveEmailTransportConfig(ctx.db);
    const transport = createEmailTransport(config);
    if (!transport || !config.from) throw new OpError(503, EMAIL_NOT_CONFIGURED_MESSAGE);

    const businessName = getBusinessProfile(ctx.db).name || APP_NAME;
    const t = documentTranslator(clientDocumentLocale(ctx.db, client.sourceId).language);
    const { token } = createClientPortalLinkToken(
      ctx.sqlite,
      client.sourceId,
      email,
      CLIENT_PORTAL_INVITE_TTL_MS,
    );
    const firstName = client.firstName?.trim();
    const compose = (link: string) =>
      [
        firstName ? t("emailGreeting", { name: firstName }) : t("emailGreetingNoName"),
        t("portalInviteIntro", { business: businessName }),
        `${t("portalInviteLink")}\n${link}`,
        `${t("portalInviteLater")}\n${base}/portal`,
        businessName,
      ].join("\n\n");
    const subject = t("portalInviteSubject", { business: businessName });
    const sentAt = new Date().toISOString();
    let status: "sent" | "failed" = "sent";
    let errorMessage: string | null = null;
    try {
      await transport.send({
        from: config.from,
        fromName: config.fromName,
        replyTo: config.replyTo,
        to: [email],
        cc: [],
        subject,
        body: compose(`${base}/portal#token=${encodeURIComponent(token)}`),
      });
    } catch (err) {
      status = "failed";
      errorMessage = err instanceof Error ? err.message : String(err);
    }
    const emailSourceId = `email-${crypto.randomUUID()}`;
    ctx.db
      .insert(sentEmails)
      .values({
        sourceId: emailSourceId,
        clientSourceId: client.sourceId,
        entityType: "client_portal_invite",
        entitySourceId: client.sourceId,
        toEmail: email,
        ccEmail: null,
        subject,
        body: compose("[one-time sign-in link, not stored]"),
        status,
        sentAt,
        rawJson: {
          id: emailSourceId,
          entity_type: "client_portal_invite",
          status,
          sent_at: sentAt,
          provider: transport.provider,
          delivery_detail:
            status === "sent" ? `Delivered via ${transport.label}` : `Error: ${errorMessage}`,
        },
      })
      .run();
    if (status === "failed")
      throw new OpError(502, `The invite couldn't be delivered: ${errorMessage}`);
    ctx.services.recordEvent("client_portal.invite_sent", "domain-api", {
      userSourceId: auth.userSourceId,
      clientSourceId: client.sourceId,
    });
    return { ok: true as const, email };
  },
});

export const clientPortalOps = {
  "clients.portalInvite": portalInvite,
  "portal.requestLink": requestLink,
  "portal.verify": verifyLink,
  "portal.session": portalSession,
  "portal.logout": portalLogout,
  "portal.documents": portalDocuments,
} as const;
