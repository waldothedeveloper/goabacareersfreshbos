/**
 * The one set of money rules for documents (invoices, estimates, credit notes), shared by the server
 * (which stores the results) and the editor (which previews them), so both always agree to the cent:
 *
 *  - a unit cost keeps up to 4 decimals; each line amount is qty × unit cost, rounded once to the cent;
 *  - the subtotal is the sum of line amounts;
 *  - the discount (a percent of the subtotal, or a fixed amount) is rounded once, then spread over the
 *    lines in whole cents (largest remainder), so tax is charged on discounted amounts. A line marked
 *    `discountable: false` (a late fee) is left out of the discount: the fee is charged as set;
 *  - tax is worked out and rounded per line and per tax, half away from zero (the second tax can compound);
 *  - the total is subtotal − discount + tax.
 */
import { lineAmountMinor, parseMinor } from "./money";
import type { MoneyInput } from "./money";

export type DocumentMathLine = {
  qty: MoneyInput;
  unitCost: MoneyInput;
  taxRate1?: number | null;
  taxRate2?: number | null;
  compoundedTax?: boolean | null;
  /** False for a line the invoice discount doesn't apply to (a late fee). Default true. */
  discountable?: boolean | null;
};

export type DocumentMath = {
  lineMinor: number[];
  lineDiscountMinor: number[];
  tax1Minor: number[];
  tax2Minor: number[];
  subtotalMinor: number;
  discountMinor: number;
  taxMinor: number;
  totalMinor: number;
};

function finite(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
}

/** Tax on a base in minor units at a percent rate, rounded half away from zero. */
export function lineTaxMinor(baseMinor: number, ratePercent: number): number {
  const v = (baseMinor * ratePercent) / 100;
  return Math.sign(v) * Math.round(Math.abs(v));
}

export function computeDocumentMath(
  lines: DocumentMathLine[],
  opts: { discountPercent?: MoneyInput; discountAmount?: MoneyInput } = {},
): DocumentMath {
  const lineMinor = lines.map((l) => lineAmountMinor(l.qty, l.unitCost));
  const subtotalMinor = lineMinor.reduce((a, b) => a + b, 0);

  // The discount is worked out on, and spread over, the lines it applies to (not a late fee).
  const canDiscount = lines.map((l) => l.discountable !== false);
  const discountableMinor = lineMinor.reduce((a, m, i) => (canDiscount[i] ? a + m : a), 0);
  const discountRate = finite(opts.discountPercent);
  const explicitMinor = Math.abs(parseMinor(opts.discountAmount ?? 0));
  const discountMinor = Math.min(
    Math.max(0, discountableMinor),
    discountRate > 0 ? Math.round((discountableMinor * discountRate) / 100) : explicitMinor,
  );

  // Spread the discount across lines proportionally, in whole cents (largest remainder).
  const lineDiscountMinor = lineMinor.map(() => 0);
  if (discountMinor > 0 && discountableMinor > 0) {
    const exact = lineMinor.map((m, i) =>
      canDiscount[i] ? (m * discountMinor) / discountableMinor : 0,
    );
    const floors = exact.map((x) => Math.floor(x));
    let remaining = discountMinor - floors.reduce((a, b) => a + b, 0);
    const order = exact.map((x, i) => ({ i, r: x - Math.floor(x) })).sort((a, b) => b.r - a.r);
    for (const { i } of order) {
      if (remaining <= 0) break;
      floors[i] += 1;
      remaining -= 1;
    }
    floors.forEach((f, i) => (lineDiscountMinor[i] = f));
  }

  const tax1Minor: number[] = [];
  const tax2Minor: number[] = [];
  lines.forEach((l, i) => {
    const taxable = lineMinor[i] - lineDiscountMinor[i];
    const t1 = lineTaxMinor(taxable, finite(l.taxRate1));
    const t2 = lineTaxMinor(l.compoundedTax ? taxable + t1 : taxable, finite(l.taxRate2));
    tax1Minor.push(t1);
    tax2Minor.push(t2);
  });
  const taxMinor = [...tax1Minor, ...tax2Minor].reduce((a, b) => a + b, 0);

  return {
    lineMinor,
    lineDiscountMinor,
    tax1Minor,
    tax2Minor,
    subtotalMinor,
    discountMinor,
    taxMinor,
    totalMinor: Math.max(0, subtotalMinor - discountMinor + taxMinor),
  };
}
