import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetCatalogCacheForTests } from './catalog';
import {
  __resetCategoryCacheForTests,
  foldText,
  searchProductsForAgent,
} from './product-search';

const CATALOG = [
  { id: '1', sku: 'S-0318', name: 'Сақина', price: 14000 },
  { id: '2', sku: 'S-0307 18p', name: 'Сақина', price: 6000 },
  { id: '3', sku: 'S-0010', name: 'Сырға жемчуг', price: 16000 },
  { id: '4', sku: 'JC28E6Q', name: 'Қазан', price: 35000 },
  { id: '5', sku: 'CL32F2LB', name: 'Қазан', price: 45000 },
  { id: '6', sku: 'B-1', name: 'PHILIPS 500', price: 20000, cat: 'blender' },
];

/** Behaves like the store: whole-text match on name or SKU, exact letters. */
const store = vi.fn(async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.pathname.endsWith('/categories')) {
    return Response.json([
      { slug: 'blender', name: 'Блендер' },
      { slug: 'misc', name: 'Басқа бұйымдар' },
    ]);
  }
  const q = url.searchParams.get('q')?.toLowerCase();
  const slug = url.searchParams.get('category_slug');
  const max = Number(url.searchParams.get('max_price') ?? Infinity);
  const items = CATALOG.filter(
    (p) =>
      (!q || `${p.name}\n${p.sku}`.toLowerCase().includes(q)) &&
      (!slug || p.cat === slug) &&
      p.price <= max
  );
  return Response.json({ items, total: items.length });
}) as unknown as typeof fetch;

const ids = async (q: string, filter = {}) =>
  (await searchProductsForAgent(q, filter, store)).products.map((p) => p.id);

beforeEach(() => {
  process.env.SHARAPAT_CATALOG_URL = 'https://store.test/api';
  __resetCatalogCacheForTests();
  __resetCategoryCacheForTests();
});
afterEach(() => {
  delete process.env.SHARAPAT_CATALOG_URL;
});

describe('searchProductsForAgent', () => {
  it.each([
    'сақина',
    'сакина',
    'сақиналар',
    'Сакиналар барма',
    'кольцо',
    'күміс сақина',
  ])('finds rings for "%s"', async (q) => {
    expect((await ids(q)).sort()).toEqual(['1', '2']);
  });

  it('finds earrings and pots in Russian and in Russian letters', async () => {
    expect(await ids('серьги')).toEqual(['3']);
    expect(await ids('сырга')).toEqual(['3']);
    expect((await ids('казан')).sort()).toEqual(['4', '5']);
  });

  it('puts the asked size first', async () => {
    expect((await ids('қазан 32'))[0]).toBe('5');
    expect((await ids('кольцо 18'))[0]).toBe('2');
  });

  it('still finds an exact SKU', async () => {
    expect(await ids('S-0010')).toEqual(['3']);
  });

  it('applies the budget', async () => {
    expect(await ids('сакина', { maxPrice: 10000 })).toEqual(['2']);
  });

  it('falls back to the category when names do not say what it is', async () => {
    expect(await ids('блендеры есть?')).toEqual(['6']);
  });

  it('finds nothing rather than something unrelated', async () => {
    expect(await ids('велосипед')).toEqual([]);
  });
});

describe('foldText', () => {
  it('writes Kazakh letters the way a Russian keyboard does', () => {
    expect(foldText('Білезік')).toBe('билезик');
    expect(foldText('бiлезiк')).toBe('билезик');
    expect(foldText('Lite 32')).toBe('lite 32');
  });
});
