/**
 * Uncached, per-product reads from the SharapatStore BFF for the AI agent:
 * `GET /products/{id}` (details + price) and `GET /products/{id}/stock`.
 * Unlike `searchCatalog`, nothing here is cached: a quote must come from a
 * request made during the agent run.
 *
 * Whether `/stock` reflects the warehouse in real time is not confirmed
 * yet, so `stockIsLive()` defaults to false and the agent is told not to
 * state availability until SHARAPAT_STOCK_IS_LIVE=true.
 */
import { catalogBaseUrl } from './catalog';

const TIMEOUT_MS = 8_000;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class StoreUnavailableError extends Error {}
export class StoreNotFoundError extends Error {}

export function isProductId(value: string): boolean {
  return UUID_RE.test(value);
}

export function stockIsLive(): boolean {
  return process.env.SHARAPAT_STOCK_IS_LIVE === 'true';
}

export interface StoreVariant {
  id: string;
  name: string;
  sku: string;
  price: number | null;
  availableQuantity: number | null;
  inStock: boolean | null;
}

export interface StoreProduct {
  id: string;
  sku: string;
  name: string;
  slug: string;
  unit: string;
  price: number | null;
  currency: string;
  category: string | null;
  description: string | null;
  shortDescription: string | null;
  highlights: string[];
  specifications: unknown[];
  materials: string | null;
  sizeInfo: string | null;
  colorInfo: string | null;
  variants: StoreVariant[];
}

export interface StoreStock {
  productId: string;
  availableQuantity: number | null;
  inStock: boolean | null;
}

function num(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function strOrNull(value: unknown): string | null {
  return str(value) || null;
}

function bool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

export function toStoreVariant(raw: unknown): StoreVariant | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id);
  if (!id) return null;
  return {
    id,
    name: str(r.name) || str(r.title),
    sku: str(r.sku),
    price: num(r.price),
    availableQuantity: num(r.available_quantity),
    inStock: bool(r.in_stock),
  };
}

export function toStoreProduct(raw: unknown): StoreProduct | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id);
  const name = str(r.name);
  if (!id || !name) return null;
  const category =
    r.category && typeof r.category === 'object'
      ? strOrNull((r.category as Record<string, unknown>).name)
      : null;
  return {
    id,
    sku: str(r.sku),
    name,
    slug: str(r.slug),
    unit: str(r.unit) || 'pcs',
    price: num(r.price),
    currency: str(r.currency) || 'KZT',
    category,
    description: strOrNull(r.description),
    shortDescription: strOrNull(r.short_description),
    highlights: Array.isArray(r.highlights)
      ? r.highlights.filter((h): h is string => typeof h === 'string')
      : [],
    specifications: Array.isArray(r.specifications) ? r.specifications : [],
    materials: strOrNull(r.materials),
    sizeInfo: strOrNull(r.size_info),
    colorInfo: strOrNull(r.color_info),
    variants: Array.isArray(r.variants)
      ? r.variants
          .map(toStoreVariant)
          .filter((v): v is StoreVariant => v !== null)
      : [],
  };
}

async function getJson(
  path: string,
  fetchImpl: typeof fetch
): Promise<unknown> {
  const base = catalogBaseUrl();
  if (!base) throw new StoreUnavailableError('catalog lookup is switched off');
  let res: Response;
  try {
    res = await fetchImpl(`${base}${path}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: 'no-store',
    });
  } catch (err) {
    throw new StoreUnavailableError(
      `store request failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (res.status === 404 || res.status === 422) {
    throw new StoreNotFoundError(`store responded ${res.status}`);
  }
  if (!res.ok) throw new StoreUnavailableError(`store responded ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new StoreUnavailableError('store returned invalid JSON');
  }
}

export async function fetchStoreProduct(
  productId: string,
  fetchImpl: typeof fetch = fetch
): Promise<StoreProduct> {
  const product = toStoreProduct(
    await getJson(`/products/${encodeURIComponent(productId)}`, fetchImpl)
  );
  if (!product) throw new StoreUnavailableError('store returned no product');
  return product;
}

export async function fetchStoreStock(
  productId: string,
  fetchImpl: typeof fetch = fetch
): Promise<StoreStock> {
  const raw = await getJson(
    `/products/${encodeURIComponent(productId)}/stock`,
    fetchImpl
  );
  if (!raw || typeof raw !== 'object') {
    throw new StoreUnavailableError('store returned no stock');
  }
  const r = raw as Record<string, unknown>;
  return {
    productId: str(r.product_id) || productId,
    availableQuantity: num(r.available_quantity),
    inStock: bool(r.in_stock),
  };
}

/**
 * Public product page for a slug, from SHARAPAT_STORE_PRODUCT_URL (e.g.
 * `https://shop.example.kz/product/{slug}`). Null when unset, so the agent
 * never makes up a link.
 */
export function storeProductUrl(slug: string): string | null {
  const template = process.env.SHARAPAT_STORE_PRODUCT_URL?.trim();
  if (!template || !template.includes('{slug}') || !slug) return null;
  return template.replace('{slug}', encodeURIComponent(slug));
}
