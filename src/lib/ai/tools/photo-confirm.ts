import { searchCatalogPage } from '@/lib/sharapat/catalog';
import { foldText } from '@/lib/sharapat/product-search';

/**
 * "Which product is this?" for a customer who points at a picture: a photo,
 * a screenshot, or an item seen in a story or on the live stream. The model
 * can only guess the match, so no price or stock is given until the customer
 * has confirmed it, unless they named the product themselves.
 */

/** What the customer wrote and sent since our last message. */
export interface CustomerTurn {
  text: string;
  /** They sent a photo or video, or refer to a story or live stream. */
  pointsAtPicture: boolean;
}

const PICTURE_WORDS =
  /(?<!\p{L})(?:сторис?\p{L}*|story|stories|эфир\p{L}*|лайв\p{L}*|скрин\p{L}*)/iu;

export function mentionsPicture(text: string): boolean {
  return PICTURE_WORDS.test(text);
}

const LOOKALIKES: Record<string, string> = {
  а: 'a',
  в: 'b',
  е: 'e',
  к: 'k',
  м: 'm',
  н: 'h',
  о: 'o',
  р: 'p',
  с: 's',
  т: 't',
  х: 'x',
};

/** "С-0556", "s 0556" and "S-0556" are the same code to a customer. */
function compactCode(text: string): string {
  return text
    .toLowerCase()
    .replace(/[авекмнорстх]/g, (c) => LOOKALIKES[c])
    .replace(/[\s\-_.]+/g, '');
}

function mentionsSku(text: string, sku: string): boolean {
  // "S-0307 18p" is S-0307 in size 18: the code alone identifies it.
  const code = compactCode(sku.trim().split(/\s+/)[0] ?? '');
  if (code.length < 4 || !/\d/.test(code)) return false;
  const hay = compactCode(text);
  for (let i = hay.indexOf(code); i !== -1; i = hay.indexOf(code, i + 1)) {
    if (!/\d/.test(hay[i + code.length] ?? '')) return true;
  }
  return false;
}

/**
 * Whether the customer's own words identify this product: its SKU, or its
 * name when only one product in the store has it ("Сүмбіле"). A shared name
 * like "Сақина" says nothing about which one. A failed lookup counts as not
 * named, so the customer is asked.
 */
async function customerNamed(
  text: string,
  product: { sku: string; name: string },
  fetchImpl: typeof fetch
): Promise<boolean> {
  if (mentionsSku(text, product.sku)) return true;
  const name = foldText(product.name).trim();
  if (name.length < 4 || !foldText(text).includes(name)) return false;
  try {
    const { total } = await searchCatalogPage({ q: product.name }, fetchImpl);
    return total === 1;
  } catch {
    return false;
  }
}

/** True when the product is a guess from a picture and must be confirmed. */
export async function needsConfirmation(
  turn: CustomerTurn | undefined,
  product: { sku: string; name: string },
  fetchImpl: typeof fetch
): Promise<boolean> {
  if (!turn?.pointsAtPicture) return false;
  return !(await customerNamed(turn.text, product, fetchImpl));
}
