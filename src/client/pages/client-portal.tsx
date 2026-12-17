// The client portal account (/portal): a client signs in with a one-time email link and sees all of
// their invoices, estimates, payments and credits. Public page: it only calls /api/portal/*, which
// authenticates the client with its own cookie (never a team member session). Each document opens
// on its existing share page, where it can be paid or accepted.
import { useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { todayISO } from "../../shared/business";
import { documentTranslator, normalizeDocumentLanguage } from "../../shared/document-i18n";
import type { DocumentStringKey, Translate } from "../../shared/document-i18n";
import { Loading } from "../components/ui";
import { formatDate, money } from "../lib/format";
import {
  PublicFetchError,
  businessToCompany,
  publicGet,
  publicPost,
} from "./documents/portal-data";
import type { Raw } from "./documents/portal-data";
import { PortalShell } from "./public-portal";
import { ClientComments } from "./documents/client-comments";
import { clientPayError } from "./documents/portal-data";

type Money = { currencyCode: string; amount: string };

type PortalInvoice = {
  token: string;
  payable: boolean;
  payment: { allowPartial: boolean; minimum: string; depositDue: string | null } | null;
  invoiceNumber: string;
  status: string;
  createDate: string;
  dueDate: string;
  amount: string;
  paidAmount: string;
  outstanding: string;
  currencyCode: string;
  url: string;
};
type PortalEstimate = {
  token: string;
  estimateNumber: string;
  status: string;
  isProposal: boolean;
  createDate: string;
  amount: string;
  currencyCode: string;
  url: string;
};
type PortalPayment = {
  date: string;
  amount: string;
  currencyCode: string;
  type: string;
  invoiceNumber: string;
};
type PortalCredit = {
  creditNumber: string;
  date: string;
  description: string;
  amount: string;
  remaining: string;
  currencyCode: string;
  status: string;
};
type PortalDocuments = {
  client: { name: string; currencyCode?: string };
  business: Raw;
  onlinePayment: boolean;
  documentLocale?: { language: string; locale: string };
  totals: { outstanding: Money[]; credit: Money[] };
  invoices: PortalInvoice[];
  estimates: PortalEstimate[];
  payments: PortalPayment[];
  credits: PortalCredit[];
};
type SessionPayload = {
  authenticated: boolean;
  client?: { name: string; email: string };
  business?: Raw;
  error?: string;
};

/** The one-time token from an emailed link (`/portal#token=...`). Kept in the fragment so it never reaches logs. */
function readLinkToken(): string | null {
  if (typeof window === "undefined") return null;
  const hash = window.location.hash.replace(/^#/, "");
  return new URLSearchParams(hash).get("token");
}

function clearLinkToken() {
  window.history.replaceState(null, "", "/portal");
}

/**
 * Before sign-in the client isn't known: the browser's language when Freshbos writes it, else the
 * business's. Once signed in, the dashboard uses the client's own language.
 */
function signedOutTranslator(business?: Raw): Translate {
  const fromBrowser =
    typeof navigator === "undefined"
      ? []
      : [...(navigator.languages ?? []), navigator.language].map(normalizeDocumentLanguage);
  const businessLocale = typeof business?.locale === "string" ? business.locale : null;
  return documentTranslator(
    fromBrowser.find(Boolean) ?? normalizeDocumentLanguage(businessLocale) ?? "en",
  );
}

export function ClientPortalPage() {
  const [linkToken, setLinkToken] = useState<string | null>(() => readLinkToken());
  const [session, setSession] = useState<SessionPayload | null>(null);

  const loadSession = async () => {
    try {
      setSession(await publicGet<SessionPayload>("/api/portal/session"));
    } catch (err) {
      setSession({
        authenticated: false,
        error: err instanceof Error ? err.message : "Couldn't reach the server.",
      });
    }
  };

  useEffect(() => {
    void loadSession();
  }, []);

  const company = businessToCompany(session?.business);
  const t = signedOutTranslator(session?.business);

  if (linkToken) {
    return (
      <PortalShell company={company}>
        <ConfirmLink
          t={t}
          token={linkToken}
          onSignedIn={async () => {
            clearLinkToken();
            setLinkToken(null);
            await loadSession();
          }}
          onCancel={() => {
            clearLinkToken();
            setLinkToken(null);
          }}
        />
      </PortalShell>
    );
  }
  if (!session) return <Loading />;
  if (!session.authenticated) {
    return (
      <PortalShell company={company}>
        <RequestLinkForm t={t} />
      </PortalShell>
    );
  }
  return <Dashboard onSignedOut={loadSession} fallbackT={t} />;
}

function Card({ children, narrow }: { children: ReactNode; narrow?: boolean }) {
  return (
    <div
      className="card pad"
      style={{ maxWidth: narrow ? 460 : undefined, margin: narrow ? "48px auto" : undefined }}
    >
      {children}
    </div>
  );
}

function RequestLinkForm({ t }: { t: Translate }) {
  const [email, setEmail] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!email.trim()) {
      setError(t("enterEmailError"));
      return;
    }
    setState("sending");
    try {
      const res = await publicPost("/api/portal/request-link", { email: email.trim() });
      if (!res.ok) {
        setState("idle");
        setError(
          res.status === 429
            ? t("tooManyAttempts")
            : res.status === 400
              ? t("enterEmailError")
              : t("signInLinkError"),
        );
        return;
      }
      setState("sent");
    } catch {
      setState("idle");
      setError(t("signInLinkError"));
    }
  };

  if (state === "sent") {
    return (
      <Card narrow>
        <h2 style={{ marginTop: 0 }}>{t("checkYourEmail")}</h2>
        <p className="muted">{t("signInLinkSent")}</p>
        <button type="button" className="link-btn" onClick={() => setState("idle")}>
          {t("useDifferentAddress")}
        </button>
      </Card>
    );
  }

  return (
    <Card narrow>
      <form onSubmit={submit} noValidate>
        <h2 style={{ marginTop: 0 }}>{t("signInTitle")}</h2>
        <p className="muted" style={{ marginTop: 0 }}>
          {t("signInIntro")}
        </p>
        {error ? (
          <div className="form-error" role="alert" style={{ color: "#b42318", marginBottom: 12 }}>
            {error}
          </div>
        ) : null}
        <div className="field">
          <label htmlFor="portal-email">{t("emailLabel")}</label>
          <input
            id="portal-email"
            type="email"
            className="input"
            autoComplete="email"
            autoFocus
            placeholder="jane@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        <button
          type="submit"
          className="btn primary"
          disabled={state === "sending"}
          style={{ width: "100%" }}
        >
          {state === "sending" ? t("sending") : t("sendSignInLink")}
        </button>
      </form>
    </Card>
  );
}

/** Signing in is a deliberate click, so a mail scanner that opens the link can't use it up. */
function ConfirmLink({
  t,
  token,
  onSignedIn,
  onCancel,
}: {
  t: Translate;
  token: string;
  onSignedIn: () => Promise<void>;
  onCancel: () => void;
}) {
  const [state, setState] = useState<"idle" | "working" | "failed">("idle");
  const [error, setError] = useState("");

  const confirm = async () => {
    setState("working");
    try {
      const res = await publicPost("/api/portal/verify", { token });
      if (res.ok) {
        await onSignedIn();
        return;
      }
      setError(res.status === 429 ? t("tooManyAttempts") : t("invalidSignInLink"));
    } catch {
      setError(t("signInError"));
    }
    setState("failed");
  };

  return (
    <Card narrow>
      {state === "failed" ? (
        <>
          <h2 style={{ marginTop: 0 }}>{t("linkDidntWork")}</h2>
          <p className="muted">{error}</p>
          <button type="button" className="btn primary" onClick={onCancel}>
            {t("requestNewLink")}
          </button>
        </>
      ) : (
        <>
          <h2 style={{ marginTop: 0 }}>{t("signInTitle")}</h2>
          <p className="muted">{t("continueToAccount")}</p>
          <button
            type="button"
            className="btn primary"
            disabled={state === "working"}
            onClick={confirm}
            style={{ width: "100%" }}
          >
            {state === "working" ? t("signingIn") : t("continue")}
          </button>
        </>
      )}
    </Card>
  );
}

type Tab = "invoices" | "estimates" | "payments" | "credits";

type CommentTarget = { kind: "invoice" | "estimate"; token: string; number: string };

function Dashboard({
  onSignedOut,
  fallbackT,
}: {
  onSignedOut: () => Promise<void>;
  fallbackT: Translate;
}) {
  const [docs, setDocs] = useState<PortalDocuments | null>(null);
  const [error, setError] = useState(false);
  const [commentsFor, setCommentsFor] = useState<CommentTarget | null>(null);
  const [tab, setTab] = useState<Tab>("invoices");
  const [checkoutResult] = useState(() => readCheckoutResult());

  useEffect(() => {
    if (checkoutResult) window.history.replaceState(null, "", "/portal");
    publicGet<{ data: PortalDocuments }>("/api/portal/documents")
      .then((res) => setDocs(res.data))
      .catch((err) => {
        if (err instanceof PublicFetchError && err.status === 401) void onSignedOut();
        else setError(true);
      });
  }, []);

  const signOut = async () => {
    await publicPost("/api/portal/logout", {}).catch(() => undefined);
    await onSignedOut();
  };

  const company = businessToCompany(docs?.business);
  const t = docs ? documentTranslator(docs.documentLocale?.language) : fallbackT;
  const locale = docs?.documentLocale?.locale;
  const actions = (
    <button type="button" className="btn" onClick={signOut}>
      {t("signOut")}
    </button>
  );

  if (error) {
    return (
      <PortalShell company={company} actions={actions}>
        <Card narrow>
          <h2 style={{ marginTop: 0 }}>{t("accountLoadError")}</h2>
          <p className="muted">{t("accountLoadErrorDetail")}</p>
        </Card>
      </PortalShell>
    );
  }
  if (!docs) return <Loading />;

  const tabs: Array<[Tab, string, number]> = [
    ["invoices", t("invoicesTab"), docs.invoices.length],
    ["estimates", t("estimatesTab"), docs.estimates.length],
    ["payments", t("paymentsTab"), docs.payments.length],
    ["credits", t("creditsTab"), docs.credits.length],
  ];
  const openComments = (target: CommentTarget) => {
    setCommentsFor(target);
    requestAnimationFrame(() =>
      document.getElementById("portal-comments")?.scrollIntoView({ behavior: "smooth" }),
    );
  };

  return (
    <PortalShell company={company} actions={actions}>
      <h1 style={{ margin: "0 0 4px", fontSize: 22, color: "#0f172a" }}>{docs.client.name}</h1>
      <p className="muted" style={{ margin: "0 0 16px" }}>
        {t("yourDocumentsFrom", { business: company.name || t("theSender") })}
      </p>
      {checkoutResult ? (
        <div
          className="card pad"
          role="status"
          style={{
            marginBottom: 16,
            borderColor: checkoutResult === "success" ? "#16a34a" : undefined,
          }}
        >
          {checkoutResult === "success" ? t("portalCheckoutSuccess") : t("portalCheckoutCancelled")}
        </div>
      ) : null}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
          gap: 12,
          marginBottom: 16,
        }}
      >
        <Stat
          label={t("outstanding")}
          values={docs.totals.outstanding}
          locale={locale}
          currencyCode={docs.client.currencyCode}
        />
        <Stat
          label={t("availableCredit")}
          values={docs.totals.credit}
          locale={locale}
          currencyCode={docs.client.currencyCode}
        />
      </div>
      <div className="tabs portal-tabs" role="tablist" style={{ marginBottom: 12 }}>
        {tabs.map(([key, label, count]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            className={`tab${tab === key ? " active" : ""}`}
            onClick={() => {
              setTab(key);
              setCommentsFor(null);
            }}
          >
            {label} ({count})
          </button>
        ))}
      </div>
      <div className="card" style={{ overflow: "hidden" }}>
        <div className="table-wrap">
          {tab === "invoices" ? (
            <InvoiceTable
              rows={docs.invoices}
              onlinePayment={docs.onlinePayment}
              t={t}
              locale={locale}
              onComments={openComments}
            />
          ) : null}
          {tab === "estimates" ? (
            <EstimateTable rows={docs.estimates} t={t} locale={locale} onComments={openComments} />
          ) : null}
          {tab === "payments" ? <PaymentTable rows={docs.payments} t={t} locale={locale} /> : null}
          {tab === "credits" ? <CreditTable rows={docs.credits} t={t} locale={locale} /> : null}
        </div>
      </div>
      {commentsFor ? (
        <div id="portal-comments">
          <h2 style={{ margin: "20px 0 0", fontSize: 17 }}>
            {t(commentsFor.kind === "invoice" ? "invoiceNo" : "estimateNo", {
              number: commentsFor.number,
            })}
          </h2>
          <ClientComments
            key={`${commentsFor.kind}:${commentsFor.token}`}
            t={t}
            locale={locale}
            business={company.name || t("theSender")}
            listUrl={`/api/portal/comments?kind=${commentsFor.kind}&token=${encodeURIComponent(commentsFor.token)}`}
            postUrl="/api/portal/comments"
            extraBody={{ kind: commentsFor.kind, token: commentsFor.token }}
          />
        </div>
      ) : null}
      <SavedCardSection t={t} locale={locale} />
    </PortalShell>
  );
}

function Stat({
  label,
  values,
  locale,
  currencyCode,
}: {
  label: string;
  values: Money[];
  locale?: string;
  /** The client's currency: a zero total is shown in it. */
  currencyCode?: string;
}) {
  return (
    <div className="card stat-card pad">
      <div className="label">{label}</div>
      <div className="value">
        {values.length === 0
          ? money(0, currencyCode, locale)
          : values.map((v) => (
              <div key={v.currencyCode}>{money(v.amount, v.currencyCode, locale)}</div>
            ))}
      </div>
    </div>
  );
}

function Empty({ cols, children }: { cols: number; children: ReactNode }) {
  return (
    <tr>
      <td colSpan={cols} className="muted" style={{ textAlign: "center", padding: 24 }}>
        {children}
      </td>
    </tr>
  );
}

const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1).replaceAll("_", " ") : "");

const ESTIMATE_STATUS_KEYS: Record<string, DocumentStringKey> = {
  sent: "statusSent",
  viewed: "statusViewed",
  accepted: "statusAccepted",
  declined: "statusDeclined",
  invoiced: "statusInvoiced",
};

function invoiceBadge(
  inv: PortalInvoice,
  today: string,
  t: Translate,
): { paid: boolean; label: string; tone: string } {
  const outstanding = Number(inv.outstanding);
  const total = Number(inv.amount);
  if (inv.status.toLowerCase() === "paid" || (total > 0 && outstanding <= 0))
    return { paid: true, label: t("badgePaid"), tone: "green" };
  if (inv.dueDate && inv.dueDate.slice(0, 10) < today)
    return { paid: false, label: t("badgeOverdue"), tone: "red" };
  if (outstanding < total) return { paid: false, label: t("badgePartial"), tone: "amber" };
  return { paid: false, label: t("badgeDue"), tone: "blue" };
}

function CommentsButton({ t, onClick }: { t: Translate; onClick: () => void }) {
  return (
    <button type="button" className="btn" onClick={onClick} style={{ marginRight: 6 }}>
      {t("comments")}
    </button>
  );
}

/** `?checkout=success|cancelled` from Stripe's redirect back to the portal. */
function readCheckoutResult(): "success" | "cancelled" | null {
  if (typeof window === "undefined") return null;
  const v = new URLSearchParams(window.location.search).get("checkout");
  return v === "success" || v === "cancelled" ? v : null;
}

/** Amounts in minor units, so sums are exact. */
const toMinor = (v: string) => Math.round(Number(v) * 100);
const fromMinor = (m: number) => (m / 100).toFixed(2);

/**
 * The invoice list, with checkboxes to pay several outstanding invoices in one Checkout (FreshBooks:
 * "Pay Outstanding Invoices"). Each selected invoice pays its balance, or what its own rules allow
 * (the deposit still due, or a partial amount); the server checks every amount again.
 */
function InvoiceTable({
  rows,
  onlinePayment,
  t,
  locale,
  onComments,
}: {
  rows: PortalInvoice[];
  onlinePayment: boolean;
  t: Translate;
  locale?: string;
  onComments: (target: CommentTarget) => void;
}) {
  const today = todayISO();
  const payableRows = onlinePayment ? rows.filter((r) => r.payable) : [];
  const canSelect = payableRows.length > 0;
  // token -> amount to pay
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const chosen = payableRows.filter((r) => r.token in selected);
  const currencies = [...new Set(chosen.map((r) => r.currencyCode))];
  const mixed = currencies.length > 1;
  const totalMinor = chosen.reduce((sum, r) => sum + toMinor(selected[r.token] || "0"), 0);
  const allSelected = canSelect && chosen.length === payableRows.length;

  const toggle = (inv: PortalInvoice, on: boolean) => {
    setError(null);
    setSelected((prev) => {
      const next = { ...prev };
      if (on) next[inv.token] = inv.outstanding;
      else delete next[inv.token];
      return next;
    });
  };
  const setAmount = (token: string, amount: string) =>
    setSelected((prev) => ({ ...prev, [token]: amount }));

  const invalid = (inv: PortalInvoice): boolean => {
    const amount = toMinor(selected[inv.token] || "0");
    const outstanding = toMinor(inv.outstanding);
    if (amount === outstanding && amount > 0) return false;
    if (inv.payment?.depositDue && amount === toMinor(inv.payment.depositDue)) return false;
    return !(
      inv.payment?.allowPartial &&
      amount >= toMinor(inv.payment.minimum) &&
      amount > 0 &&
      amount <= outstanding
    );
  };

  const pay = async () => {
    setError(null);
    setPaying(true);
    try {
      const res = await publicPost<{ url?: string }>("/api/portal/checkout", {
        invoices: chosen.map((r) => ({ token: r.token, amount: selected[r.token] })),
      });
      if (res.ok && res.data.url) {
        window.location.assign(res.data.url);
        return;
      }
      setError(clientPayError(t, res));
    } catch {
      setError(t("payError"));
    }
    setPaying(false);
  };

  const amountControl = (inv: PortalInvoice) => {
    if (!(inv.token in selected) || !inv.payment) return null;
    const value = selected[inv.token];
    if (inv.payment.allowPartial) {
      return (
        <input
          type="number"
          className="input"
          aria-label={`${t("amountToPay")} (${inv.invoiceNumber})`}
          min={inv.payment.minimum}
          max={inv.outstanding}
          step="0.01"
          value={value}
          onChange={(e) => setAmount(inv.token, e.target.value)}
          style={{ width: 120, marginTop: 4, textAlign: "right" }}
        />
      );
    }
    if (inv.payment.depositDue) {
      return (
        <select
          className="input"
          aria-label={`${t("amountToPay")} (${inv.invoiceNumber})`}
          value={value}
          onChange={(e) => setAmount(inv.token, e.target.value)}
          style={{ marginTop: 4 }}
        >
          <option value={inv.outstanding}>
            {t("portalFullOption", { amount: money(inv.outstanding, inv.currencyCode, locale) })}
          </option>
          <option value={inv.payment.depositDue}>
            {t("portalDepositOption", {
              amount: money(inv.payment.depositDue, inv.currencyCode, locale),
            })}
          </option>
        </select>
      );
    }
    return null;
  };

  return (
    <>
      {canSelect ? (
        <div className="pad" style={{ borderBottom: "1px solid var(--border, #e5e7eb)" }}>
          <strong>{t("portalPayOutstanding")}</strong>
          <p className="muted" style={{ margin: "4px 0 8px" }}>
            {t("portalSelectToPay")}
          </p>
          {chosen.length > 0 ? (
            <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
              <span>{t("portalSelectedCount", { count: chosen.length })}</span>
              <button
                type="button"
                className="btn primary"
                disabled={paying || mixed || chosen.some(invalid)}
                onClick={pay}
              >
                {paying
                  ? t("openingCheckout")
                  : t("payAmount", {
                      amount: mixed ? "" : money(fromMinor(totalMinor), currencies[0], locale),
                    })}
              </button>
            </div>
          ) : null}
          {mixed ? (
            <div role="alert" style={{ color: "#b42318", marginTop: 8 }}>
              {t("portalOneCurrency")}
            </div>
          ) : null}
          {error ? (
            <div role="alert" style={{ color: "#b42318", marginTop: 8 }}>
              {error}
            </div>
          ) : null}
        </div>
      ) : null}
      <table className="tbl">
        <thead>
          <tr>
            {canSelect ? (
              <th style={{ width: 32 }}>
                <input
                  type="checkbox"
                  aria-label={t("portalSelectAll")}
                  checked={allSelected}
                  onChange={(e) => {
                    setError(null);
                    setSelected(
                      e.target.checked
                        ? Object.fromEntries(payableRows.map((r) => [r.token, r.outstanding]))
                        : {},
                    );
                  }}
                />
              </th>
            ) : null}
            <th>{t("invoice")}</th>
            <th>{t("date")}</th>
            <th>{t("dueDate")}</th>
            <th>{t("status")}</th>
            <th style={{ textAlign: "right" }}>{t("total")}</th>
            <th style={{ textAlign: "right" }}>{t("outstanding")}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? <Empty cols={canSelect ? 8 : 7}>{t("noInvoicesYet")}</Empty> : null}
          {rows.map((inv) => {
            const badge = invoiceBadge(inv, today, t);
            const selectable = canSelect && inv.payable;
            return (
              <tr key={inv.url}>
                {canSelect ? (
                  <td>
                    {selectable ? (
                      <input
                        type="checkbox"
                        aria-label={t("portalSelectInvoice", { number: inv.invoiceNumber })}
                        checked={inv.token in selected}
                        onChange={(e) => toggle(inv, e.target.checked)}
                      />
                    ) : null}
                  </td>
                ) : null}
                <td>{inv.invoiceNumber || "—"}</td>
                <td>{formatDate(inv.createDate, locale)}</td>
                <td>{formatDate(inv.dueDate, locale)}</td>
                <td>
                  <span className={`badge ${badge.tone}`}>{badge.label}</span>
                </td>
                <td style={{ textAlign: "right" }}>
                  {money(inv.amount, inv.currencyCode, locale)}
                </td>
                <td style={{ textAlign: "right" }}>
                  {money(inv.outstanding, inv.currencyCode, locale)}
                  {amountControl(inv)}
                </td>
                <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                  <CommentsButton
                    t={t}
                    onClick={() =>
                      onComments({ kind: "invoice", token: inv.token, number: inv.invoiceNumber })
                    }
                  />
                  <a className="btn" href={inv.url}>
                    {badge.paid ? t("view") : t("viewAndPay")}
                  </a>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}

type SavedCardPayload = {
  data: {
    brand: string;
    last4: string;
    expMonth: number | null;
    expYear: number | null;
  } | null;
  autoBill: boolean;
};

/** The card saved for automatic payments, which the client can remove. Hidden when there is none. */
function SavedCardSection({ t, locale }: { t: Translate; locale?: string }) {
  const [card, setCard] = useState<SavedCardPayload | null>(null);
  const [state, setState] = useState<"idle" | "removing" | "removed">("idle");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    publicGet<SavedCardPayload>("/api/portal/saved-card")
      .then(setCard)
      .catch(() => setCard(null));
  }, []);

  if (state === "removed") {
    return (
      <div className="card pad" role="status" style={{ marginTop: 16 }}>
        {t("cardRemoved")}
      </div>
    );
  }
  if (!card?.data) return null;
  const { brand, last4, expMonth, expYear } = card.data;
  const brandName = brand && brand !== "card" ? brand.charAt(0).toUpperCase() + brand.slice(1) : "";
  const name = last4 ? t("cardEnding", { brand: brandName || "Card", last4 }) : brandName;
  let expires = "";
  if (expMonth && expYear) {
    const date = new Date(Date.UTC(expYear, expMonth - 1, 1));
    expires = t("cardExpires", {
      date: new Intl.DateTimeFormat(locale || undefined, {
        month: "2-digit",
        year: "numeric",
        timeZone: "UTC",
      }).format(date),
    });
  }

  const remove = async () => {
    if (!window.confirm(t("removeCardConfirm"))) return;
    setError(null);
    setState("removing");
    try {
      const res = await fetch("/api/portal/saved-card", {
        method: "DELETE",
        headers: { Accept: "application/json" },
      });
      if (res.ok) {
        setState("removed");
        return;
      }
    } catch {
      // shown below
    }
    setError(t("removeCardError"));
    setState("idle");
  };

  return (
    <div className="card pad" style={{ marginTop: 16 }}>
      <div className="label" style={{ fontWeight: 600, marginBottom: 4 }}>
        {t("savedCard")}
      </div>
      <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
        <span>
          <strong>{name}</strong>
          {expires ? <span className="muted"> · {expires}</span> : null}
        </span>
        <button type="button" className="btn" disabled={state === "removing"} onClick={remove}>
          {state === "removing" ? t("removingCard") : t("removeCard")}
        </button>
      </div>
      <p className="muted" style={{ margin: "8px 0 0" }}>
        {card.autoBill ? t("savedCardAutoBill") : t("savedCardNoAutoBill")}
      </p>
      {error ? (
        <div role="alert" style={{ color: "#b42318", marginTop: 8 }}>
          {error}
        </div>
      ) : null}
    </div>
  );
}

function EstimateTable({
  rows,
  t,
  locale,
  onComments,
}: {
  rows: PortalEstimate[];
  t: Translate;
  locale?: string;
  onComments: (target: CommentTarget) => void;
}) {
  return (
    <table className="tbl">
      <thead>
        <tr>
          <th>{t("estimate")}</th>
          <th>{t("date")}</th>
          <th>{t("status")}</th>
          <th style={{ textAlign: "right" }}>{t("total")}</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {rows.length === 0 ? <Empty cols={5}>{t("noEstimatesYet")}</Empty> : null}
        {rows.map((est) => {
          const statusKey = ESTIMATE_STATUS_KEYS[est.status.toLowerCase()];
          return (
            <tr key={est.url}>
              <td>
                {est.estimateNumber || "—"}
                {est.isProposal ? <span className="muted"> ({t("proposal")})</span> : null}
              </td>
              <td>{formatDate(est.createDate, locale)}</td>
              <td>
                <span className="badge gray">
                  {statusKey ? t(statusKey) : cap(est.status) || t("statusSent")}
                </span>
              </td>
              <td style={{ textAlign: "right" }}>{money(est.amount, est.currencyCode, locale)}</td>
              <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                <CommentsButton
                  t={t}
                  onClick={() =>
                    onComments({ kind: "estimate", token: est.token, number: est.estimateNumber })
                  }
                />
                <a className="btn" href={est.url}>
                  {t("view")}
                </a>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function PaymentTable({
  rows,
  t,
  locale,
}: {
  rows: PortalPayment[];
  t: Translate;
  locale?: string;
}) {
  return (
    <table className="tbl">
      <thead>
        <tr>
          <th>{t("date")}</th>
          <th>{t("invoice")}</th>
          <th>{t("method")}</th>
          <th style={{ textAlign: "right" }}>{t("amount")}</th>
        </tr>
      </thead>
      <tbody>
        {rows.length === 0 ? <Empty cols={4}>{t("noPaymentsYet")}</Empty> : null}
        {rows.map((p, i) => (
          <tr key={`${p.date}-${i}`}>
            <td>{formatDate(p.date, locale)}</td>
            <td>{p.invoiceNumber || "—"}</td>
            <td>{p.type || "—"}</td>
            <td style={{ textAlign: "right" }}>{money(p.amount, p.currencyCode, locale)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function CreditTable({ rows, t, locale }: { rows: PortalCredit[]; t: Translate; locale?: string }) {
  return (
    <table className="tbl">
      <thead>
        <tr>
          <th>{t("credit")}</th>
          <th>{t("date")}</th>
          <th>{t("description")}</th>
          <th style={{ textAlign: "right" }}>{t("amount")}</th>
          <th style={{ textAlign: "right" }}>{t("remaining")}</th>
        </tr>
      </thead>
      <tbody>
        {rows.length === 0 ? <Empty cols={5}>{t("noCredits")}</Empty> : null}
        {rows.map((c, i) => (
          <tr key={`${c.creditNumber}-${i}`}>
            <td>{c.creditNumber || "—"}</td>
            <td>{formatDate(c.date, locale)}</td>
            <td>{c.description || "—"}</td>
            <td style={{ textAlign: "right" }}>{money(c.amount, c.currencyCode, locale)}</td>
            <td style={{ textAlign: "right" }}>{money(c.remaining, c.currencyCode, locale)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
