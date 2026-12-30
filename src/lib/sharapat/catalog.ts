/**
 * Product lookup against the SharapatSKLAD storefront catalog
 * (store-bff `GET /api/products?q=`). The storefront is public, so no
 * credentials are involved: this reads the same names, SKUs and prices a
 * customer sees on the site. Used only to draft text for a rep, who
 * always presses Send themselves.
 *
 * The storefront is this deployment's own (SHARAPAT_CATALOG_URL). There is
 * deliberately no built-in default: a deployment that sets none has the
 * lookup off instead of reading another company's catalog.
 */

const TIMEOUT_MS = 8_000;
const CACHE_MS = 60_000;
const CACHE_MAX = 200;

export interface CatalogProduct {
  id: string;
  sku: string;
  name: string;
  price: number | null;
  currency: string;
  inStock: boolean | null;
  quantity: number | null;
  imageUrl: string | null;
}

/** Base URL, or null when the lookup is off (`SHARAPAT_CATALOG_URL` unset or `off`). */
export function catalogBaseUrl(): string | null {
  const raw = process.env.SHARAPAT_CATALOG_URL?.trim();
  if (!raw || raw === 'off') return null;
  return raw.replace(/\/+$/, '');
}

function num(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Map one storefront item; null when it lacks an id or a name. */
export function toCatalogProduct(raw: unknown): CatalogProduct | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id);
  const name = str(r.name);
  if (!id || !name) return null;
  return {
    id,
    sku: str(r.sku),
    name,
    price: num(r.price),
    currency: str(r.currency) || 'KZT',
    inStock: typeof r.in_stock === 'boolean' ? r.in_stock : null,
    quantity: num(r.available_quantity),
    imageUrl: str(r.image_url) || null,
  };
}

export interface CatalogFilter {
  /** Matched by the store as one piece of text; null lists a category. */
  q: string | null;
  categorySlug?: string;
  minPrice?: number | null;
  maxPrice?: number | null;
  pageSize?: number;
}

export interface CatalogPage {
  items: CatalogProduct[];
  /** All matches in the store, not just this page. */
  total: number;
}

const cache = new Map<string, { at: number; page: CatalogPage }>();

export function __resetCatalogCacheForTests(): void {
  cache.clear();
}

export async function searchCatalog(
  query: string,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now()
): Promise<CatalogProduct[]> {
  return (await searchCatalogPage({ q: query }, fetchImpl, now)).items;
}

export async function searchCatalogPage(
  filter: CatalogFilter,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now()
): Promise<CatalogPage> {
  const base = catalogBaseUrl();
  const q = filter.q?.trim().slice(0, 80) ?? '';
  if (!base || (q.length < 2 && !filter.categorySlug)) {
    return { items: [], total: 0 };
  }

  const params: string[] = [];
  if (q) params.push(`q=${encodeURIComponent(q)}`);
  if (filter.categorySlug)
    params.push(`category_slug=${encodeURIComponent(filter.categorySlug)}`);
  if (filter.minPrice != null) params.push(`min_price=${filter.minPrice}`);
  if (filter.maxPrice != null) params.push(`max_price=${filter.maxPrice}`);
  params.push(`page_size=${filter.pageSize ?? 8}`);
  const url = `${base}/products?${params.join('&')}`;

  const key = `${q.toLowerCase()}|${params.slice(q ? 1 : 0).join('&')}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.page;

  const res = await fetchImpl(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`catalog responded ${res.status}`);
  const body = (await res.json()) as { items?: unknown[]; total?: unknown };
  const items = (body.items ?? [])
    .map(toCatalogProduct)
    .filter((p): p is CatalogProduct => p !== null);

  if (cache.size >= CACHE_MAX) cache.clear();
  const page = { items, total: num(body.total) ?? items.length };
  cache.set(key, { at: now, page });
  return page;
}

/**
 * One line for the composer: "Name (SKU) — 5 500 ₸". Stock is left out
 * on purpose: the storefront count can lag the warehouse, so the rep
 * confirms availability in their own words.
 */
export function formatProductLine(
  product: Pick<CatalogProduct, 'name' | 'sku' | 'price' | 'currency'>,
  locale = 'ru-RU'
): string {
  const sku = product.sku ? ` (${product.sku})` : '';
  if (product.price == null) return `${product.name}${sku}`;
  const amount = new Intl.NumberFormat(locale, {
    maximumFractionDigits: 0,
  }).format(product.price);
  const unit = product.currency === 'KZT' ? '₸' : product.currency;
  return `${product.name}${sku} — ${amount} ${unit}`;
}
