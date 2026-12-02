import type { QuoteRecord } from '@/lib/ai/tools/types';

/**
 * Code-level check for the "zero incorrect prices" rule: every amount in
 * the reply that is written as money (followed or preceded by ₸, тг,
 * тенге, теңге, KZT) must equal a price returned by get_stock_and_price
 * in this run, or a whole multiple of one (a quantity total).
 *
 * Returns the amounts that could not be matched. An empty array means the
 * reply passes.
 */

const CURRENCY = String.raw`(?:₸|тг\.?|тенге|теңге|kzt)`;
// A number with optional thousands separators (space, nbsp, thin space, comma, dot).
const NUMBER = String.raw`\d{1,3}(?:[   .,]\d{3})+|\d+`;
const AFTER = new RegExp(`(${NUMBER})\\s*${CURRENCY}`, 'giu');
const BEFORE = new RegExp(`${CURRENCY}\\s*(${NUMBER})`, 'giu');

function toAmount(raw: string): number {
  return Number(raw.replace(/[   .,]/g, ''));
}

export function moneyAmounts(text: string): number[] {
  const found: number[] = [];
  for (const re of [AFTER, BEFORE]) {
    for (const m of text.matchAll(re)) {
      const n = toAmount(m[1]);
      if (Number.isFinite(n) && n > 0) found.push(n);
    }
  }
  return [...new Set(found)];
}

const MAX_MULTIPLE = 1000;

export function unverifiedAmounts(
  text: string,
  quotes: QuoteRecord[]
): number[] {
  const prices = quotes
    .map((q) => q.price)
    .filter((p): p is number => typeof p === 'number' && p > 0);
  return moneyAmounts(text).filter(
    (amount) =>
      !prices.some((p) => {
        const k = amount / p;
        return Number.isInteger(k) && k >= 1 && k <= MAX_MULTIPLE;
      })
  );
}
