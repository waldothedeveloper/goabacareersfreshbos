/**
 * Double-entry posting layer used by the ledger reports (General Ledger, Trial
 * Balance, Balance Sheet, Journal Entry).
 *
 * Ledger lines come from two places:
 *  1. `journal_entry_details`: manual journal entries and anything an importer wrote.
 *  2. A deterministic derivation of the app's own transactions (invoices, payments,
 *     expenses, bills, bill payments, other income and credit notes). Each
 *     transaction is turned into balanced debit/credit lines, including sales tax.
 *
 * A transaction that already has lines in `journal_entry_details` (for example
 * because an importer posted it) is not derived a second time.
 *
 * Accounts are looked up by *role* (cash, accounts receivable, revenue, ...) in
 * the business's own chart of accounts. When the chart has no matching account
 * a built-in default account for that role is used, so the books are complete
 * on a fresh install with no chart of accounts at all.
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import {
  bankTransactionMatches,
  bankTransactions,
  billLines,
  billPayments,
  bills,
  creditNoteLines,
  creditNotes,
  expenseCategories,
  expenses,
  expenseTaxes,
  journalEntryAccounts,
  journalEntryDetails,
  manualJournalEntries,
  otherIncomes,
} from "../../db/schema";
import { addMoney, fromMinor, toMinor } from "../../shared/business";
import {
  creditRefunds,
  isOverpaymentCreditType,
  overpaymentInvoiceSourceId,
} from "../../shared/credits";

export type AccountType = "asset" | "liability" | "equity" | "income" | "expense";

export type LedgerLine = {
  sourceId: string;
  entryId: string;
  accountSourceId: string | null;
  accountName: string;
  accountNumber: string;
  accountType: string; // asset | liability | equity | income | expense
  subAccountSourceId: string | null;
  subAccountName: string;
  subAccountNumber: string;
  userEnteredDate: string;
  description: string;
  detailType: string;
  debitAmount: number;
  creditAmount: number;
  currencyCode: string;
  clientSourceId: string | null;
  invoiceSourceId: string | null;
  paymentSourceId: string | null;
  expenseSourceId: string | null;
};

export type LedgerInvoice = {
  sourceId: string;
  clientSourceId: string | null;
  invoiceNumber: string | null;
  status: string | null;
  currencyCode: string;
  amount: number;
  createDate: string | null;
  description: string | null;
  visibilityState: number;
};

export type LedgerInvoiceLine = {
  invoiceSourceId: string;
  currencyCode: string;
  taxName1: string | null;
  taxAmount1: number;
  taxName2: string | null;
  taxAmount2: number;
};

export type LedgerPayment = {
  sourceId: string;
  invoiceSourceId: string | null;
  invoiceNumber: string | null;
  clientSourceId: string | null;
  currencyCode: string;
  amount: number;
  date: string;
  fromCredit?: boolean;
  visibilityState: number;
};

type Role =
  | "cash"
  | "ar"
  | "ap"
  | "salesTax"
  | "clientCredit"
  | "revenue"
  | "otherIncome"
  | "expense"
  | "cogs"
  | "equity"
  | "loan";

type RoleAccount = {
  accountSourceId: string | null;
  accountName: string;
  accountNumber: string;
  accountType: AccountType;
};

const DEFAULT_ROLE_ACCOUNTS: Record<Role, RoleAccount> = {
  cash: { accountSourceId: null, accountName: "Cash", accountNumber: "1000", accountType: "asset" },
  ar: {
    accountSourceId: null,
    accountName: "Accounts Receivable",
    accountNumber: "1200",
    accountType: "asset",
  },
  ap: {
    accountSourceId: null,
    accountName: "Accounts Payable",
    accountNumber: "2000",
    accountType: "liability",
  },
  salesTax: {
    accountSourceId: null,
    accountName: "Sales Taxes Payable",
    accountNumber: "2200",
    accountType: "liability",
  },
  clientCredit: {
    accountSourceId: null,
    accountName: "Client Credits",
    accountNumber: "2300",
    accountType: "liability",
  },
  revenue: {
    accountSourceId: null,
    accountName: "Sales",
    accountNumber: "4000",
    accountType: "income",
  },
  otherIncome: {
    accountSourceId: null,
    accountName: "Other Income",
    accountNumber: "4900",
    accountType: "income",
  },
  cogs: {
    accountSourceId: null,
    accountName: "Cost of Goods Sold",
    accountNumber: "5000",
    accountType: "expense",
  },
  expense: {
    accountSourceId: null,
    accountName: "Expenses",
    accountNumber: "6000",
    accountType: "expense",
  },
  equity: {
    accountSourceId: null,
    accountName: "Owner's Equity",
    accountNumber: "3000",
    accountType: "equity",
  },
  loan: {
    accountSourceId: null,
    accountName: "Loans Payable",
    accountNumber: "2500",
    accountType: "liability",
  },
};

/** Normalise the many spellings an account type can have ("Assets", "Revenue", "COGS", ...). */
export function normalizeAccountType(raw: string | null | undefined): AccountType | null {
  const t = (raw ?? "").trim().toLowerCase();
  if (!t) return null;
  if (t.startsWith("asset")) return "asset";
  if (t.startsWith("liabilit")) return "liability";
  if (t.startsWith("equity")) return "equity";
  if (t.startsWith("income") || t.startsWith("revenue") || t.startsWith("sales")) return "income";
  if (t.startsWith("expense") || t.includes("cost of goods") || t === "cogs") return "expense";
  return null;
}

const ROLE_MATCHERS: Record<Role, { type: AccountType; name: RegExp; exclude?: RegExp }> = {
  cash: { type: "asset", name: /\b(cash|bank|checking|chequing)\b/i },
  ar: { type: "asset", name: /receivable/i },
  ap: { type: "liability", name: /accounts payable|^payable/i, exclude: /tax/i },
  salesTax: { type: "liability", name: /tax/i },
  clientCredit: { type: "liability", name: /credit|deposit|unearned|prepaid/i },
  revenue: { type: "income", name: /sales|revenue|income/i, exclude: /other/i },
  otherIncome: { type: "income", name: /other/i },
  cogs: { type: "expense", name: /cost of goods|cogs/i },
  expense: { type: "expense", name: /expense/i, exclude: /cost of goods|cogs/i },
  equity: { type: "equity", name: /owner|equity|capital/i, exclude: /retained/i },
  loan: { type: "liability", name: /loan/i },
};

type ChartAccount = { sourceId: string; name: string; number: string; type: AccountType | null };

function resolveRoleAccounts(db: DatabaseClient): Record<Role, RoleAccount> {
  const chart: ChartAccount[] = db
    .select()
    .from(journalEntryAccounts)
    .all()
    .map((a) => ({
      sourceId: a.sourceId,
      name: (a.accountName || a.name || "").trim(),
      number: (a.accountNumber || "").trim(),
      type: normalizeAccountType(a.accountType),
    }));
  const resolved = { ...DEFAULT_ROLE_ACCOUNTS };
  for (const role of Object.keys(ROLE_MATCHERS) as Role[]) {
    const m = ROLE_MATCHERS[role];
    const hit = chart.find(
      (a) => a.type === m.type && m.name.test(a.name) && !(m.exclude && m.exclude.test(a.name)),
    );
    if (hit) {
      resolved[role] = {
        accountSourceId: hit.sourceId,
        accountName: hit.name || DEFAULT_ROLE_ACCOUNTS[role].accountName,
        accountNumber: hit.number || DEFAULT_ROLE_ACCOUNTS[role].accountNumber,
        accountType: m.type,
      };
    }
  }
  return resolved;
}

const num = (v: unknown): number => {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string") {
    const x = Number(v.replaceAll(",", "").trim());
    return Number.isFinite(x) ? x : 0;
  }
  if (v && typeof v === "object" && "amount" in (v as Record<string, unknown>)) {
    return num((v as Record<string, unknown>).amount);
  }
  return 0;
};

const sub = (a: number, b: number): number => fromMinor(toMinor(a) - toMinor(b));

export type DerivedLedgerOptions = {
  baseCurrency: string;
  invoices: LedgerInvoice[];
  invoiceLines: LedgerInvoiceLine[];
  payments: LedgerPayment[];
  /** When false, tax recorded on expenses is part of the expense cost instead of a recoverable credit. */
  expenseTaxRecoverable?: boolean;
};

/** Returns every ledger line: stored journal lines plus lines derived from the app's transactions. */
export function loadLedgerLines(db: DatabaseClient, opts: DerivedLedgerOptions): LedgerLine[] {
  const base = opts.baseCurrency.toUpperCase();
  const cur = (c: string | null | undefined) => (c || base).toUpperCase();
  const roles = resolveRoleAccounts(db);
  const result: LedgerLine[] = [];

  const postedInvoices = new Set<string>();
  const postedPayments = new Set<string>();
  const postedExpenses = new Set<string>();
  const postedCreditNotes = new Set<string>();

  // Lines of a deleted manual journal entry stay out of the books (older installs only
  // soft-deleted the header and left its lines behind).
  const deletedManualEntries = new Set(
    db
      .select({
        sourceId: manualJournalEntries.sourceId,
        vis: manualJournalEntries.visibilityState,
      })
      .from(manualJournalEntries)
      .all()
      .filter((m) => m.vis === 1)
      .map((m) => m.sourceId),
  );

  for (const d of db.select().from(journalEntryDetails).all()) {
    if (d.detailType === "manual" && d.entryId && deletedManualEntries.has(d.entryId)) continue;
    const dt = (d.userEnteredDate ?? "").slice(0, 10);
    if (d.paymentSourceId) postedPayments.add(d.paymentSourceId);
    else if (d.invoiceSourceId) postedInvoices.add(d.invoiceSourceId);
    if (d.expenseSourceId) postedExpenses.add(d.expenseSourceId);
    if (d.creditNoteSourceId) postedCreditNotes.add(d.creditNoteSourceId);
    result.push({
      sourceId: d.sourceId,
      entryId: d.entryId ?? d.sourceId,
      accountSourceId: d.accountSourceId,
      accountName: d.accountName || "Account",
      accountNumber: d.accountNumber || "",
      accountType: normalizeAccountType(d.accountType) ?? "asset",
      subAccountSourceId: d.subAccountSourceId,
      subAccountName: d.subAccountName || d.accountName || "General",
      subAccountNumber: d.subAccountNumber || "",
      userEnteredDate: dt,
      description: d.description || d.name || "",
      detailType: d.detailType || "entry",
      debitAmount: num(d.debitAmount),
      creditAmount: num(d.creditAmount),
      currencyCode: cur(d.currencyCode),
      clientSourceId: d.clientSourceId,
      invoiceSourceId: d.invoiceSourceId,
      paymentSourceId: d.paymentSourceId,
      expenseSourceId: d.expenseSourceId,
    });
  }

  type PostArgs = {
    entryId: string;
    role: Role;
    subAccountName?: string;
    date: string;
    description: string;
    detailType: string;
    debit?: number;
    credit?: number;
    currencyCode: string;
    clientSourceId?: string | null;
    invoiceSourceId?: string | null;
    paymentSourceId?: string | null;
    expenseSourceId?: string | null;
  };
  let seq = 0;
  const post = (a: PostArgs) => {
    const debit = a.debit ?? 0;
    const credit = a.credit ?? 0;
    if (toMinor(debit) === 0 && toMinor(credit) === 0) return;
    const acct = roles[a.role];
    seq += 1;
    result.push({
      sourceId: `${a.entryId}-${seq}`,
      entryId: a.entryId,
      accountSourceId: acct.accountSourceId,
      accountName: acct.accountName,
      accountNumber: acct.accountNumber,
      accountType: acct.accountType,
      subAccountSourceId: null,
      subAccountName: a.subAccountName || acct.accountName,
      subAccountNumber: "",
      userEnteredDate: a.date,
      description: a.description,
      detailType: a.detailType,
      debitAmount: debit,
      creditAmount: credit,
      currencyCode: a.currencyCode,
      clientSourceId: a.clientSourceId ?? null,
      invoiceSourceId: a.invoiceSourceId ?? null,
      paymentSourceId: a.paymentSourceId ?? null,
      expenseSourceId: a.expenseSourceId ?? null,
    });
  };

  // ---- Invoices: Dr AR (gross) / Cr Sales (net) / Cr Sales Tax Payable (per tax) ----
  const taxesByInvoice = new Map<string, Map<string, number>>();
  for (const l of opts.invoiceLines) {
    const m = taxesByInvoice.get(l.invoiceSourceId) ?? new Map<string, number>();
    if (l.taxAmount1)
      m.set(l.taxName1 || "Tax", addMoney(m.get(l.taxName1 || "Tax"), l.taxAmount1));
    if (l.taxAmount2)
      m.set(l.taxName2 || "Tax", addMoney(m.get(l.taxName2 || "Tax"), l.taxAmount2));
    taxesByInvoice.set(l.invoiceSourceId, m);
  }
  for (const inv of opts.invoices) {
    if (inv.visibilityState === 1) continue;
    const status = (inv.status ?? "").toLowerCase();
    if (status === "1" || status === "draft") continue;
    if (!inv.createDate || postedInvoices.has(inv.sourceId)) continue;
    const date = inv.createDate.slice(0, 10);
    const entryId = `inv-${inv.sourceId}`;
    const label = `Invoice #${inv.invoiceNumber ?? inv.sourceId}`;
    const taxes = taxesByInvoice.get(inv.sourceId) ?? new Map<string, number>();
    const taxTotal = addMoney(...taxes.values());
    const common = {
      entryId,
      date,
      currencyCode: cur(inv.currencyCode),
      clientSourceId: inv.clientSourceId,
      invoiceSourceId: inv.sourceId,
    };
    post({ ...common, role: "ar", description: label, detailType: "invoice", debit: inv.amount });
    post({
      ...common,
      role: "revenue",
      description: inv.description ? `${label} — ${inv.description}` : label,
      detailType: "sales",
      credit: sub(inv.amount, taxTotal),
    });
    for (const [name, amt] of taxes) {
      post({
        ...common,
        role: "salesTax",
        subAccountName: name,
        description: `${label} — ${name}`,
        detailType: "tax",
        credit: amt,
      });
    }
  }

  // ---- Payments: Dr Cash (or Client Credits when paid from a credit) / Cr AR ----
  for (const pay of opts.payments) {
    if (pay.visibilityState === 1 || !pay.date || postedPayments.has(pay.sourceId)) continue;
    const entryId = `pay-${pay.sourceId}`;
    const ref = pay.invoiceNumber ? ` for Invoice #${pay.invoiceNumber}` : "";
    const common = {
      entryId,
      date: pay.date,
      currencyCode: cur(pay.currencyCode),
      clientSourceId: pay.clientSourceId,
      invoiceSourceId: pay.invoiceSourceId,
      paymentSourceId: pay.sourceId,
    };
    post({
      ...common,
      role: pay.fromCredit ? "clientCredit" : "cash",
      description: `Payment${ref}`,
      detailType: "payment",
      debit: pay.amount,
    });
    post({
      ...common,
      role: "ar",
      description: `Payment applied${ref}`,
      detailType: "payment",
      credit: pay.amount,
    });
  }

  // ---- Expenses: Dr Expense/COGS (net) / Dr Sales Tax (recoverable tax) / Cr Cash (gross) ----
  const cats = new Map(
    db
      .select()
      .from(expenseCategories)
      .all()
      .map((c) => [c.sourceId, c]),
  );
  const taxByExpense = new Map<string, Array<{ name: string; amount: number }>>();
  for (const t of db.select().from(expenseTaxes).all()) {
    const list = taxByExpense.get(t.expenseSourceId) ?? [];
    list.push({ name: t.taxName || "Tax", amount: num(t.taxAmount) });
    taxByExpense.set(t.expenseSourceId, list);
  }
  for (const e of db.select().from(expenses).all()) {
    if (e.visibilityState === 1 || !e.date || postedExpenses.has(e.sourceId)) continue;
    const date = e.date.slice(0, 10);
    const amount = num(e.amount);
    const taxes =
      opts.expenseTaxRecoverable === false
        ? []
        : (taxByExpense.get(e.sourceId) ?? []).filter((t) => t.amount !== 0);
    const taxTotal = addMoney(...taxes.map((t) => t.amount));
    const cat = e.categorySourceId ? cats.get(e.categorySourceId) : undefined;
    const isCogs = Boolean(e.isCogs || cat?.isCogs);
    const entryId = `exp-${e.sourceId}`;
    const label = `Expense${e.vendor ? ` — ${e.vendor}` : ""}`;
    const common = {
      entryId,
      date,
      currencyCode: cur(e.currencyCode),
      clientSourceId: e.clientSourceId,
      expenseSourceId: e.sourceId,
    };
    post({
      ...common,
      role: isCogs ? "cogs" : "expense",
      subAccountName: cat?.category || "Uncategorized",
      description: e.notes ? `${label}: ${e.notes}` : label,
      detailType: "expense",
      debit: sub(amount, taxTotal),
    });
    for (const t of taxes) {
      post({
        ...common,
        role: "salesTax",
        subAccountName: t.name,
        description: `${label} — ${t.name}`,
        detailType: "tax",
        debit: t.amount,
      });
    }
    post({ ...common, role: "cash", description: label, detailType: "expense", credit: amount });
  }

  // ---- Bills: Dr Expense / Cr AP; bill payments: Dr AP / Cr Cash ----
  const linesByBill = new Map<string, string[]>();
  for (const l of db.select().from(billLines).all()) {
    if (!l.description) continue;
    const list = linesByBill.get(l.billSourceId) ?? [];
    list.push(l.description);
    linesByBill.set(l.billSourceId, list);
  }
  for (const b of db.select().from(bills).all()) {
    if (b.visibilityState === 1 || !b.issueDate) continue;
    const status = (b.status ?? "").toLowerCase();
    if (status === "draft") continue;
    const entryId = `bill-${b.sourceId}`;
    const label = `Bill #${b.billNumber ?? b.sourceId}`;
    const desc = linesByBill.get(b.sourceId)?.[0];
    const common = { entryId, date: b.issueDate.slice(0, 10), currencyCode: cur(b.currencyCode) };
    post({
      ...common,
      role: "expense",
      subAccountName: "Bills",
      description: desc ? `${label} — ${desc}` : label,
      detailType: "bill",
      debit: num(b.amount),
    });
    post({ ...common, role: "ap", description: label, detailType: "bill", credit: num(b.amount) });
  }
  for (const bp of db.select().from(billPayments).all()) {
    if (bp.visibilityState === 1 || !bp.date) continue;
    const entryId = `billpay-${bp.sourceId}`;
    const common = { entryId, date: bp.date.slice(0, 10), currencyCode: cur(bp.currencyCode) };
    post({
      ...common,
      role: "ap",
      description: "Bill payment",
      detailType: "bill-payment",
      debit: num(bp.amount),
    });
    post({
      ...common,
      role: "cash",
      description: "Bill payment",
      detailType: "bill-payment",
      credit: num(bp.amount),
    });
  }

  // ---- Other income: Dr Cash / Cr Other Income (net) / Cr Sales Tax ----
  for (const oi of db.select().from(otherIncomes).all()) {
    if (oi.visibilityState === 1 || !oi.date) continue;
    const amount = num(oi.amount);
    const taxes = (
      Array.isArray(oi.taxesJson) ? (oi.taxesJson as Array<Record<string, unknown>>) : []
    )
      .map((t) => ({
        name: String(t.name ?? t.taxName ?? "Tax"),
        amount: num(t.amount ?? t.taxAmount),
      }))
      .filter((t) => t.amount !== 0);
    const taxTotal = addMoney(...taxes.map((t) => t.amount));
    const entryId = `oinc-${oi.sourceId}`;
    const label = `Other income${oi.sourceName ? ` — ${oi.sourceName}` : ""}`;
    const common = { entryId, date: oi.date.slice(0, 10), currencyCode: cur(oi.currencyCode) };
    post({
      ...common,
      role: "cash",
      description: label,
      detailType: "other-income",
      debit: amount,
    });
    post({
      ...common,
      role: "otherIncome",
      subAccountName: oi.categoryName || undefined,
      description: label,
      detailType: "other-income",
      credit: sub(amount, taxTotal),
    });
    for (const t of taxes) {
      post({
        ...common,
        role: "salesTax",
        subAccountName: t.name,
        description: `${label} — ${t.name}`,
        detailType: "tax",
        credit: t.amount,
      });
    }
  }

  // ---- Credit notes: Dr Sales (net) / Dr Sales Tax / Cr Client Credits (gross) ----
  // (Overpayment credits and refunds are handled in the same loop, below.)
  const cnTaxes = new Map<string, Map<string, number>>();
  for (const l of db.select().from(creditNoteLines).all()) {
    const m = cnTaxes.get(l.creditNoteSourceId) ?? new Map<string, number>();
    if (num(l.taxAmount1))
      m.set(l.taxName1 || "Tax", addMoney(m.get(l.taxName1 || "Tax"), num(l.taxAmount1)));
    if (num(l.taxAmount2))
      m.set(l.taxName2 || "Tax", addMoney(m.get(l.taxName2 || "Tax"), num(l.taxAmount2)));
    cnTaxes.set(l.creditNoteSourceId, m);
  }
  // What each invoice was paid beyond its total (minor units): the receivable an overpayment
  // credit moves to Client Credits.
  const invoiceById = new Map(opts.invoices.map((i) => [i.sourceId, i]));
  const paidMinorByInvoice = new Map<string, number>();
  for (const pay of opts.payments) {
    if (pay.visibilityState === 1 || !pay.invoiceSourceId) continue;
    paidMinorByInvoice.set(
      pay.invoiceSourceId,
      (paidMinorByInvoice.get(pay.invoiceSourceId) ?? 0) + toMinor(pay.amount),
    );
  }

  for (const cn of db.select().from(creditNotes).all()) {
    if (cn.visibilityState === 1 || !cn.date) continue;
    const status = (cn.v3Status ?? cn.status ?? "").toLowerCase();
    if (status === "draft") continue;
    const amount = num(cn.amount);
    const label = isOverpaymentCreditType(cn.creditType)
      ? `Overpayment credit #${cn.creditNumber ?? cn.sourceId}`
      : `Credit note #${cn.creditNumber ?? cn.sourceId}`;
    const common = {
      date: cn.date.slice(0, 10),
      currencyCode: cur(cn.currencyCode),
      clientSourceId: cn.clientSourceId,
    };

    // ---- Credit refunds (any credit type): Dr Client Credits / Cr Cash ----
    for (const r of creditRefunds(cn.rawJson)) {
      if (!r.date) continue;
      const entryId = `credit-refund-${cn.sourceId}-${r.id}`;
      const rc = { ...common, entryId, date: r.date.slice(0, 10) };
      post({
        ...rc,
        role: "clientCredit",
        description: `Refund of ${label}`,
        detailType: "credit-refund",
        debit: num(r.amount),
      });
      post({
        ...rc,
        role: "cash",
        description: `Refund of ${label}`,
        detailType: "credit-refund",
        credit: num(r.amount),
      });
    }

    if (postedCreditNotes.has(cn.sourceId)) continue;

    // ---- Overpayment credits: not a sales reduction. The extra cash was received against the
    // invoice (Dr Cash / Cr AR on the payment), which leaves a credit balance in Accounts
    // Receivable; this entry moves it to the Client Credits liability: Dr AR / Cr Client Credits.
    // An overpayment credit with no overpaid invoice behind it (imported, or entered by hand) is
    // money received on account: Dr Cash / Cr Client Credits. ----
    if (isOverpaymentCreditType(cn.creditType)) {
      const entryId = `overpay-${cn.sourceId}`;
      const invId = overpaymentInvoiceSourceId(cn);
      const inv = invId ? invoiceById.get(invId) : undefined;
      const excessMinor =
        inv && inv.visibilityState !== 1
          ? Math.max(0, (paidMinorByInvoice.get(inv.sourceId) ?? 0) - toMinor(inv.amount))
          : 0;
      const arPart = fromMinor(Math.min(toMinor(amount), excessMinor));
      const cashPart = sub(amount, arPart);
      const oc = { ...common, entryId };
      post({
        ...oc,
        role: "ar",
        description: label,
        detailType: "overpayment",
        debit: arPart,
        invoiceSourceId: inv?.sourceId ?? null,
      });
      post({ ...oc, role: "cash", description: label, detailType: "overpayment", debit: cashPart });
      post({
        ...oc,
        role: "clientCredit",
        description: label,
        detailType: "overpayment",
        credit: amount,
      });
      continue;
    }

    const taxes = cnTaxes.get(cn.sourceId) ?? new Map<string, number>();
    const taxTotal = addMoney(...taxes.values());
    const entryId = `credit-${cn.sourceId}`;
    post({
      ...common,
      entryId,
      role: "revenue",
      description: label,
      detailType: "credit-note",
      debit: sub(amount, taxTotal),
    });
    for (const [name, amt] of taxes) {
      post({
        ...common,
        entryId,
        role: "salesTax",
        subAccountName: name,
        description: `${label} — ${name}`,
        detailType: "tax",
        debit: amt,
      });
    }
    post({
      ...common,
      entryId,
      role: "clientCredit",
      description: label,
      detailType: "credit-note",
      credit: amount,
    });
  }

  // ---- Bank transactions marked as owner's equity or a loan (bank reconciliation) ----
  // Money in: Dr Cash / Cr Owner's Equity (or Loans Payable). Money out: the reverse. Transfers
  // between the business's own accounts move cash to cash and post nothing.
  for (const m of db.select().from(bankTransactionMatches).all()) {
    if (m.matchType !== "owner_equity" && m.matchType !== "loan") continue;
    const tx = db
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.sourceId, m.bankTransactionSourceId))
      .get();
    if (!tx?.date) continue;
    const amountMinor = toMinor(tx.amount);
    if (amountMinor === 0) continue;
    const amount = fromMinor(Math.abs(amountMinor));
    const moneyIn = amountMinor < 0;
    const role = m.matchType === "loan" ? "loan" : "equity";
    const label = `${role === "loan" ? "Loan" : "Owner's equity"}${tx.merchant ? ` — ${tx.merchant}` : ""}`;
    const common = {
      entryId: `bank-${tx.sourceId}`,
      date: tx.date.slice(0, 10),
      currencyCode: cur(tx.currencyCode),
      description: label,
      detailType: "bank-transaction",
    };
    post({ ...common, role: "cash", ...(moneyIn ? { debit: amount } : { credit: amount }) });
    post({ ...common, role, ...(moneyIn ? { credit: amount } : { debit: amount }) });
  }

  return result;
}

/** True when a ledger line is on a cash or bank account (an asset named like one). */
export function isCashLine(line: Pick<LedgerLine, "accountType" | "accountName">): boolean {
  return line.accountType === "asset" && ROLE_MATCHERS.cash.name.test(line.accountName);
}

/** True when an expense ledger line is on a cost-of-goods-sold account. */
export function isCogsLine(line: Pick<LedgerLine, "accountType" | "accountName">): boolean {
  return line.accountType === "expense" && ROLE_MATCHERS.cogs.name.test(line.accountName);
}

/** True when the account type is a balance-sheet (permanent) account. */
export function isBalanceSheetType(type: string): boolean {
  return type === "asset" || type === "liability" || type === "equity";
}
