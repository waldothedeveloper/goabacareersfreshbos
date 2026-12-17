/**
 * Shared business-profile contract used by client and server.
 * The server exposes it at GET /api/business-profile (see CONTRACTS in the fix plan).
 * Never put real business data here: defaults must be neutral/empty.
 */
import { DEFAULT_DOCUMENT_BRAND } from "./document-style";
import type { DocumentBrand } from "./document-style";

export type BusinessProfile = {
  name: string;
  email: string;
  phone: string;
  address1: string;
  address2: string;
  city: string;
  province: string;
  postalCode: string;
  /** ISO 3166-1 alpha-2, e.g. "US", "CA", "GB". Empty when not configured. */
  country: string;
  /** ISO 4217 base currency, e.g. "USD". */
  currency: string;
  /** BCP 47 locale used for number/date formatting, e.g. "en-US". */
  locale: string;
  /** IANA timezone, e.g. "America/New_York". */
  timezone: string;
  /** Tax / VAT / GST registration number shown on documents. Empty when none. */
  taxNumber: string;
  logoUrl: string;
  /** Month (1-12) the fiscal year starts in (from Settings → fiscal year end). Read-only here. */
  fiscalYearStartMonth: number;
  /** Document defaults from Settings → Brand Appearance and the tax-number toggle. Read-only here. */
  documentBrand: DocumentBrand;
};

export const EMPTY_BUSINESS_PROFILE: BusinessProfile = {
  name: "",
  email: "",
  phone: "",
  address1: "",
  address2: "",
  city: "",
  province: "",
  postalCode: "",
  country: "",
  currency: "USD",
  locale: "en-US",
  timezone: "UTC",
  taxNumber: "",
  logoUrl: "",
  fiscalYearStartMonth: 1,
  documentBrand: DEFAULT_DOCUMENT_BRAND,
};

/** Today's date (YYYY-MM-DD) in the given IANA timezone. Use instead of new Date().toISOString().slice(0,10). */
export function todayISO(timeZone: string = "UTC", now: Date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    return `${get("year")}-${get("month")}-${get("day")}`;
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/** Convert a decimal amount to integer minor units (cents) safely. */
export function toMinor(amount: number | string | null | undefined, decimals = 2): number {
  const n = typeof amount === "string" ? Number(amount) : (amount ?? 0);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10 ** decimals);
}

/** Convert integer minor units back to a decimal number. */
export function fromMinor(minor: number, decimals = 2): number {
  return minor / 10 ** decimals;
}

/** Add decimal money values without float drift. */
export function addMoney(...amounts: Array<number | string | null | undefined>): number {
  return fromMinor(amounts.reduce<number>((sum, a) => sum + toMinor(a), 0));
}
