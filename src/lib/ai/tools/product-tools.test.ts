import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetCatalogCacheForTests } from '@/lib/sharapat/catalog';
import { fakeDb } from './fake-db.test-helper';
import {
  getProductDetails,
  getStockAndPrice,
  getStoreLink,
  searchProducts,
} from './product-tools';
import { newRunState, type ToolContext } from './types';

const PID = '8010f633-a75d-4bc9-9581-d07e5382c4c1';
const VID = 'v-1';

const product = (over: Record<string, unknown> = {}) => ({
  id: PID,
  sku: 'CL32F2LB',
  name: 'Қазан',
  slug: 'cl32f2lb',
  unit: 'pcs',
  price: 45000,
  currency: 'KZT',
  category: { name: 'Қазан' },
  variants: [],
  available_quantity: 3,
  in_stock: true,
  ...over,
});

type Route = (url: string) => { status: number; body?: unknown } | 'throw';

function fetchFrom(route: Route) {
  return vi.fn(async (input: string | URL | Request) => {
    const r = route(String(input));
    if (r === 'throw') throw new TypeError('fetch failed');
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status });
  }) as unknown as typeof fetch;
}

function ctx(fetchImpl: typeof fetch): ToolContext {
  return {
    db: fakeDb(() => ({})).db,
    accountId: 'acc',
    conversationId: 'conv',
    contactId: 'contact',
    configOwnerUserId: 'owner',
    settings: {
      leadsPipelineId: null,
      leadsStageId: null,
      allowedStageIds: [],
      assignmentPolicy: 'queue',
    },
    handoffAgentId: null,
    allowWrites: false,
    now: () => new Date('2026-12-02T10:00:00Z'),
    fetchImpl,
    state: newRunState(),
  };
}

const okRoutes: Route = (url) => {
  if (url.includes('/products?q='))
    return { status: 200, body: { items: [product()] } };
  if (url.endsWith('/stock')) {
    return {
      status: 200,
      body: { product_id: PID, available_quantity: 3, in_stock: true },
    };
  }
  if (url.endsWith(`/products/${PID}`)) return { status: 200, body: product() };
  return { status: 404 };
};

beforeEach(() => {
  __resetCatalogCacheForTests();
  delete process.env.SHARAPAT_STOCK_IS_LIVE;
  delete process.env.SHARAPAT_STORE_PRODUCT_URL;
  process.env.SHARAPAT_CATALOG_URL = 'https://store.test/api';
  delete process.env.SHARAPAT_SKLAD_AI_KEY;
  delete process.env.SHARAPAT_SKLAD_AI_URL;
});

afterEach(() => {
  delete process.env.SHARAPAT_STOCK_IS_LIVE;
  delete process.env.SHARAPAT_STORE_PRODUCT_URL;
});

describe('search_products', () => {
  it('returns ids, SKUs and names but never price or stock', async () => {
    const r = await searchProducts.execute(
      { query: 'қазан' },
      ctx(fetchFrom(okRoutes))
    );
    expect(r).toEqual({
      ok: true,
      data: {
        count: 1,
        total_matches: 1,
        products: [{ product_id: PID, sku: 'CL32F2LB', name: 'Қазан' }],
      },
    });
  });

  it('passes the budget to the store', async () => {
    const f = fetchFrom(okRoutes);
    await searchProducts.execute(
      { query: 'қазан', min_price: null, max_price: 50000 },
      ctx(f)
    );
    expect(String(vi.mocked(f).mock.calls[0][0])).toContain('max_price=50000');
  });

  it('is an error, not "nothing found", when the catalog is not configured', async () => {
    delete process.env.SHARAPAT_CATALOG_URL;
    const r = await searchProducts.execute(
      { query: 'қазан' },
      ctx(fetchFrom(okRoutes))
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('live_data_unavailable');
  });

  it('reports the store as unavailable when it is down', async () => {
    const r = await searchProducts.execute(
      { query: 'қазан' },
      ctx(fetchFrom(() => 'throw'))
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('live_data_unavailable');
  });
});

describe('get_stock_and_price', () => {
  const input = { product_id: PID, variant_id: null, quantity: 2 };

  it('quotes price but withholds stock until stock is confirmed live', async () => {
    const c = ctx(fetchFrom(okRoutes));
    const r = await getStockAndPrice.execute(input, c);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data).toMatchObject({
      price: 45000,
      currency: 'KZT',
      price_quotable: true,
      stock_quotable: false,
      as_of: '2026-12-02T10:00:00.000Z',
    });
    expect(r.data).not.toHaveProperty('in_stock');
    expect(r.data).not.toHaveProperty('available_quantity');
    expect(r.data.stock_note).toMatch(/not confirmed live/);
    expect(c.state.quotes).toHaveLength(1);
    expect(c.state.quotes[0]).toMatchObject({
      sku: 'CL32F2LB',
      stockQuotable: false,
    });
  });

  it('never marks a missing price as quotable', async () => {
    const noPrice: Route = (url) =>
      url.endsWith(`/products/${PID}`)
        ? { status: 200, body: product({ price: null }) }
        : okRoutes(url);
    const r = await getStockAndPrice.execute(input, ctx(fetchFrom(noPrice)));
    expect(r.ok && r.data).toMatchObject({
      price: null,
      price_quotable: false,
    });
  });

  it('returns not_found for an unknown product and invalid_input for a bad id', async () => {
    const missing = await getStockAndPrice.execute(
      input,
      ctx(fetchFrom(() => ({ status: 404 })))
    );
    expect(!missing.ok && missing.error.code).toBe('not_found');
    const bad = await getStockAndPrice.execute(
      { ...input, product_id: 'not-a-uuid' },
      ctx(fetchFrom(okRoutes))
    );
    expect(!bad.ok && bad.error.code).toBe('invalid_input');
  });

  describe('with live SharapatSKLAD stock', () => {
    const skladStock =
      (body: unknown, status = 200): Route =>
      (url) =>
        url.includes('/ai/sales-stock/') ? { status, body } : okRoutes(url);
    const live = () => {
      process.env.SHARAPAT_STOCK_IS_LIVE = 'true';
      process.env.SHARAPAT_SKLAD_AI_KEY = 'gw-key';
      process.env.SHARAPAT_SKLAD_AI_URL = 'https://sklad.test/api/';
    };

    it('quotes stock summed over the sales locations, with the gateway key', async () => {
      live();
      const f = fetchFrom(
        skladStock({
          product_id: PID,
          sku: 'CL32F2LB',
          available_quantity: 6,
          in_stock: true,
          by_location: [],
        })
      );
      const c = ctx(f);
      const r = await getStockAndPrice.execute({ ...input, quantity: 8 }, c);
      expect(r.ok && r.data).toMatchObject({
        price: 45000,
        stock_quotable: true,
        in_stock: true,
        enough_for_quantity: false,
      });
      // The model never sees the count, but the team's record keeps it.
      expect(JSON.stringify(r.ok && r.data)).not.toMatch(/quantity":6|left/);
      expect(c.state.quotes[0].availableQuantity).toBe(6);
      const calls = (
        f as unknown as { mock: { calls: [string, RequestInit][] } }
      ).mock.calls;
      const call = calls.find(([u]) => String(u).includes('/ai/sales-stock/'));
      expect(String(call?.[0])).toBe(
        `https://sklad.test/api/ai/sales-stock/${PID}`
      );
      expect(
        (call?.[1].headers as Record<string, string>)['X-AI-Gateway-Key']
      ).toBe('gw-key');
      expect(c.state.quotes[0]).toMatchObject({
        source: 'sharapatsklad',
        stockQuotable: true,
      });
    });

    it('reports zero as out of stock', async () => {
      live();
      const r = await getStockAndPrice.execute(
        input,
        ctx(
          fetchFrom(
            skladStock({
              product_id: PID,
              available_quantity: 0,
              in_stock: false,
            })
          )
        )
      );
      expect(r.ok && r.data).toMatchObject({
        in_stock: false,
      });
    });

    it('gives the number only when few are left', async () => {
      live();
      const stock = async (n: number) => {
        const r = await getStockAndPrice.execute(
          input,
          ctx(
            fetchFrom(
              skladStock({
                product_id: PID,
                available_quantity: n,
                in_stock: true,
              })
            )
          )
        );
        return r.ok ? r.data.only_left : 'error';
      };
      expect(await stock(3)).toBe(3);
      expect(await stock(5)).toBe(5);
      expect(await stock(342)).toBeUndefined();
    });

    it('still quotes the price, but not stock, when SharapatSKLAD fails', async () => {
      live();
      for (const status of [401, 503, 500]) {
        const r = await getStockAndPrice.execute(
          input,
          ctx(fetchFrom(skladStock({}, status)))
        );
        expect(r.ok && r.data).toMatchObject({
          price: 45000,
          price_quotable: true,
          stock_quotable: false,
        });
        expect(r.ok && r.data).not.toHaveProperty('available_quantity');
      }
    });

    it('needs both the switch and the key', async () => {
      process.env.SHARAPAT_STOCK_IS_LIVE = 'true';
      const r = await getStockAndPrice.execute(input, ctx(fetchFrom(okRoutes)));
      expect(r.ok && r.data).toMatchObject({ stock_quotable: false });
    });

    it('never attributes product stock to a variant, and rejects unknown variants', async () => {
      live();
      const withVariant: Route = (url) =>
        url.endsWith(`/products/${PID}`)
          ? {
              status: 200,
              body: product({
                variants: [
                  { id: VID, name: '40 л', sku: 'CL40', price: 52000 },
                ],
              }),
            }
          : skladStock({
              product_id: PID,
              available_quantity: 6,
              in_stock: true,
            })(url);
      const r = await getStockAndPrice.execute(
        { ...input, variant_id: VID },
        ctx(fetchFrom(withVariant))
      );
      expect(r.ok && r.data).toMatchObject({
        sku: 'CL40',
        price: 52000,
        stock_quotable: false,
      });
      const unknown = await getStockAndPrice.execute(
        { ...input, variant_id: 'nope' },
        ctx(fetchFrom(withVariant))
      );
      expect(!unknown.ok && unknown.error.code).toBe('not_found');
    });
  });

  it('refuses to quote when the store itself fails, and records no quote', async () => {
    const c = ctx(
      fetchFrom((url) =>
        url.endsWith(`/products/${PID}`) ? { status: 503 } : okRoutes(url)
      )
    );
    const r = await getStockAndPrice.execute(input, c);
    expect(!r.ok && r.error.code).toBe('live_data_unavailable');
    expect(c.state.quotes).toHaveLength(0);
  });
});

describe('a product guessed from a picture', () => {
  const input = { product_id: PID, variant_id: null, quantity: null };
  /** `total`: how many store products share the name. */
  const quote = async (text: string, pointsAtPicture = true, total = 19) => {
    const c = {
      ...ctx(
        fetchFrom((url) =>
          url.includes('/products?q=')
            ? { status: 200, body: { items: [product()], total } }
            : okRoutes(url)
        )
      ),
      customerTurn: { text, pointsAtPicture },
    };
    const r = await getStockAndPrice.execute(input, c);
    return { data: r.ok ? r.data : {}, quotes: c.state.quotes };
  };

  it('gives no price or stock until the customer confirms it', async () => {
    for (const text of ['[Customer photo] бағасы қанша?', 'Қазан қанша?']) {
      const { data, quotes } = await quote(text);
      expect(data).toMatchObject({
        sku: 'CL32F2LB',
        price_quotable: false,
        needs_customer_confirmation: true,
      });
      expect(data).not.toHaveProperty('price');
      expect(data).not.toHaveProperty('in_stock');
      expect(quotes).toHaveLength(0);
    }
  });

  it('quotes when the customer gave the SKU, however they typed it', async () => {
    for (const text of ['CL32F2LB қанша?', 'cl 32f2lb', 'CL-32F2LB']) {
      expect((await quote(text)).data).toMatchObject({ price: 45000 });
    }
  });

  it('quotes when the customer used a name only one product has', async () => {
    expect((await quote('Қазан қанша?', true, 1)).data).toMatchObject({
      price: 45000,
    });
  });

  it('does not affect plain text questions', async () => {
    expect((await quote('Қазан қанша?', false)).data).toMatchObject({
      price: 45000,
    });
  });
});

describe('get_product_details', () => {
  it('returns attributes without price or stock', async () => {
    const r = await getProductDetails.execute(
      { product_id: PID },
      ctx(fetchFrom(okRoutes))
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data).toMatchObject({
      sku: 'CL32F2LB',
      category: 'Қазан',
      variants: [],
    });
    expect(r.data).not.toHaveProperty('price');
  });
});

describe('get_store_link', () => {
  it('refuses when no store URL template is configured', async () => {
    const r = await getStoreLink.execute(
      { product_id: PID },
      ctx(fetchFrom(okRoutes))
    );
    expect(!r.ok && r.error.code).toBe('not_configured');
  });

  it('builds the link from the product slug', async () => {
    process.env.SHARAPAT_STORE_PRODUCT_URL =
      'https://shop.example.kz/product/{slug}';
    const r = await getStoreLink.execute(
      { product_id: PID },
      ctx(fetchFrom(okRoutes))
    );
    expect(r.ok && r.data.url).toBe('https://shop.example.kz/product/cl32f2lb');
  });
});

describe('stock note wording', () => {
  it('tells the model live stock is confirmed, so it needs no "a rep will confirm"', async () => {
    process.env.SHARAPAT_STOCK_IS_LIVE = 'true';
    process.env.SHARAPAT_SKLAD_AI_KEY = 'gw-key';
    process.env.SHARAPAT_SKLAD_AI_URL = 'https://sklad.test/api';
    const route: Route = (url) =>
      url.includes('/ai/sales-stock/')
        ? {
            status: 200,
            body: { product_id: PID, available_quantity: 6, in_stock: true },
          }
        : okRoutes(url);
    const r = await getStockAndPrice.execute(
      { product_id: PID, variant_id: null, quantity: null },
      ctx(fetchFrom(route))
    );
    expect(r.ok && r.data.stock_note).toMatch(
      /Live warehouse stock: state it plainly/
    );
  });
});
