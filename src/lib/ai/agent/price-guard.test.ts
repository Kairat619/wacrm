import { describe, expect, it } from 'vitest';
import { moneyAmounts, unverifiedAmounts } from './price-guard';
import type { QuoteRecord } from '@/lib/ai/tools/types';

const quote = (price: number | null): QuoteRecord => ({
  productId: 'p',
  variantId: null,
  sku: 'S',
  price,
  currency: 'KZT',
  inStock: null,
  availableQuantity: null,
  stockQuotable: false,
  asOf: '2026-12-02T00:00:00.000Z',
  source: 'store-bff',
});

describe('moneyAmounts', () => {
  it('finds amounts in common Kazakh, Russian and English forms', () => {
    expect(moneyAmounts('Бағасы 45 000 ₸, екеуі 90 000 тг')).toEqual([
      45000, 90000,
    ]);
    expect(moneyAmounts('Цена 45000 тенге')).toEqual([45000]);
    expect(moneyAmounts('KZT 1,250 only')).toEqual([1250]);
    expect(moneyAmounts('32 литр, 2 дана')).toEqual([]);
  });
});

describe('unverifiedAmounts', () => {
  it('accepts quoted prices and whole-quantity totals', () => {
    expect(
      unverifiedAmounts('45 000 ₸, 2 дана — 90 000 ₸', [quote(45000)])
    ).toEqual([]);
  });

  it('flags any amount no tool result backs', () => {
    expect(unverifiedAmounts('Скидкамен 40 000 ₸', [quote(45000)])).toEqual([
      40000,
    ]);
    expect(unverifiedAmounts('Бағасы 45 000 ₸', [])).toEqual([45000]);
    expect(unverifiedAmounts('Бағасы 45 000 ₸', [quote(null)])).toEqual([
      45000,
    ]);
  });
});
