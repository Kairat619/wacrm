/**
 * Product search for the AI sales agent, on top of `searchCatalog`.
 *
 * The storefront matches the whole query as one piece of text against the
 * product name and SKU, in the exact spelling of the catalog. Customers
 * write "сакина" for "сақина", "сақиналар", "кольцо" or "қазан 32", and all
 * of those find nothing. This tries the query as written, then the catalog's
 * own words for it, and ranks what comes back by how much of the original
 * query each product matches.
 */
import {
  catalogBaseUrl,
  searchCatalogPage,
  type CatalogFilter,
  type CatalogProduct,
} from './catalog';

const MAX_RESULTS = 12;
/** Fetched per term so ranking has something to choose from. */
const POOL_SIZE = 60;
const MAX_TERMS = 3;
const CATEGORY_CACHE_MS = 10 * 60_000;
const TIMEOUT_MS = 8_000;

const FOLD: Record<string, string> = {
  ә: 'а',
  ғ: 'г',
  қ: 'к',
  ң: 'н',
  ө: 'о',
  ұ: 'у',
  ү: 'у',
  һ: 'х',
  і: 'и',
  ё: 'е',
};

/** Lower-case, with Kazakh letters written the way a Russian keyboard does. */
export function foldText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[әғқңөұүһіё]/g, (c) => FOLD[c])
    .replace(/(?<=[а-я])i|i(?=[а-я])/g, 'и');
}

/**
 * Word beginnings customers use (folded) → the word used in catalog names.
 * Longest beginning wins.
 */
const SYNONYMS: [string[], string][] = [
  [['сакина', 'жузик', 'кольц', 'колечк', 'перстен'], 'сақина'],
  [['сырга', 'серьг', 'сережк', 'сереж'], 'сырға'],
  [['алка', 'цепоч', 'цепь', 'колье', 'ожерель', 'кулон', 'подвеск'], 'алқа'],
  [['билезик', 'блезик', 'браслет'], 'білезік'],
  [['казан'], 'қазан'],
  [['мантоварк', 'мантышниц', 'мантницу', 'мантниц'], 'мантоварка'],
  [['сулги', 'полотенц'], 'сүлгі'],
  [['корпе', 'одеял'], 'көрпе'],
  [['жастык', 'подушк'], 'жастық'],
  [['дастархан', 'скатерт'], 'дастархан'],
  [['орамал', 'платок', 'платк', 'косынк'], 'орамал'],
  [['носк', 'наски', 'шулык'], 'наски'],
  [['трус', 'труси'], 'труси'],
  [['тапишке', 'тапочк', 'тапк'], 'тәпішке'],
  [['жемчуг', 'маржан', 'инжу'], 'жемчуг'],
  [['набор', 'комплект', 'жиынтык'], 'набор'],
];

const words = (text: string): string[] =>
  foldText(text)
    .split(/[^\p{L}\p{N}-]+/u)
    .filter(Boolean);

function synonymFor(word: string): string | null {
  let best: { len: number; term: string } | null = null;
  for (const [starts, term] of SYNONYMS) {
    for (const s of starts) {
      if (word.startsWith(s) && (!best || s.length > best.len)) {
        best = { len: s.length, term };
      }
    }
  }
  return best?.term ?? null;
}

interface Category {
  slug: string;
  /** Folded, plural endings removed. */
  stems: string[];
}

/** Words in category names that say nothing about the product. */
const GENERIC = /^(буйым|тауар|курал|баска|other|усак)/;
const PLURAL = /(лар|лер|дар|дер|тар|тер)(ы|и)?$/;

function categoryStems(name: string): string[] {
  return words(name)
    .flatMap((w) => w.split('-'))
    .map((w) => (w.length >= 6 ? w.replace(PLURAL, '') : w))
    .filter((w) => w.length >= 4 && !GENERIC.test(w));
}

let categoryCache: { base: string; at: number; items: Category[] } | null =
  null;

export function __resetCategoryCacheForTests(): void {
  categoryCache = null;
}

/** The store's categories. Best-effort: search still works without them. */
async function loadCategories(
  fetchImpl: typeof fetch,
  now: number
): Promise<Category[]> {
  const base = catalogBaseUrl();
  if (!base) return [];
  if (
    categoryCache?.base === base &&
    now - categoryCache.at < CATEGORY_CACHE_MS
  ) {
    return categoryCache.items;
  }
  try {
    const res = await fetchImpl(`${base}/categories`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return [];
    const body: unknown = await res.json();
    const items = (Array.isArray(body) ? body : [])
      .map((raw: unknown) => {
        const r = (raw ?? {}) as Record<string, unknown>;
        return {
          slug: typeof r.slug === 'string' ? r.slug : '',
          stems: typeof r.name === 'string' ? categoryStems(r.name) : [],
        };
      })
      .filter((c) => c.slug && c.stems.length > 0);
    categoryCache = { base, at: now, items };
    return items;
  } catch {
    return [];
  }
}

/** How many of the query's other words (sizes, SKU parts, style) it matches. */
function score(p: CatalogProduct, queryWords: string[]): number {
  const text = foldText(`${p.name} ${p.sku}`);
  let n = 0;
  for (const w of queryWords) {
    if (/^\d+$/.test(w)) {
      // A size or litre count: "18" matches "18p" and "CL32F2", not "S-0318".
      if (new RegExp(`(?<!\\d)${w}(?!\\d)`).test(text)) n += 1;
    } else if (w.length >= 3 && text.includes(w)) {
      n += 1;
    }
  }
  return n;
}

export interface ProductSearchResult {
  products: CatalogProduct[];
  /** Matches in the store for the best term, which can exceed `products`. */
  total: number;
}

export async function searchProductsForAgent(
  query: string,
  filter: Pick<CatalogFilter, 'minPrice' | 'maxPrice'> = {},
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now()
): Promise<ProductSearchResult> {
  const page = (q: string | null, categorySlug?: string) =>
    searchCatalogPage(
      { q, categorySlug, pageSize: POOL_SIZE, ...filter },
      fetchImpl,
      now
    );

  const queryWords = words(query);
  const exact = await page(query);
  let pools = [exact];

  if (exact.items.length === 0) {
    const terms = new Set<string>();
    for (const w of queryWords) {
      const term = synonymFor(w);
      if (term) terms.add(term);
    }
    // No word we know: try each longer word on its own.
    if (terms.size === 0 && queryWords.length > 1) {
      for (const w of query.split(/[^\p{L}\p{N}-]+/u)) {
        if (w.length >= 4) terms.add(w);
      }
    }
    pools = await Promise.all(
      [...terms].slice(0, MAX_TERMS).map((t) => page(t))
    );

    if (pools.every((p) => p.items.length === 0)) {
      const categories = await loadCategories(fetchImpl, now);
      const candidates = [...queryWords, ...[...terms].map(foldText)];
      const slugs = categories
        .filter((c) =>
          c.stems.some((s) => candidates.some((w) => w.startsWith(s)))
        )
        .map((c) => c.slug)
        .slice(0, MAX_TERMS);
      pools = await Promise.all(slugs.map((slug) => page(null, slug)));
    }
  }

  const seen = new Set<string>();
  const products = pools
    .flatMap((p) => p.items)
    .filter((p) => !seen.has(p.id) && Boolean(seen.add(p.id)))
    .map((p, i) => ({ p, i, s: score(p, queryWords) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, MAX_RESULTS)
    .map(({ p }) => p);
  return { products, total: Math.max(0, ...pools.map((p) => p.total)) };
}
