/**
 * Rough language detection for scoring: Kazakh, Russian, English or a
 * mix. Kazakh is recognized by its own Cyrillic letters (ә ғ қ ң ө ұ ү һ і)
 * and a few very common words; this is a heuristic for aggregate eval
 * metrics, not for anything customer-facing.
 */
export type EvalLanguage = 'kk' | 'ru' | 'en' | 'mixed' | 'unknown';

const KAZAKH_LETTERS = /[әғқңөұүһі]/giu;
const KAZAKH_WORDS =
  /(^|[^\p{L}])(бар|жоқ|қанша|керек|сәлем|рақмет|иә|және|бұл|мен|сіз|бағасы)(?=[^\p{L}]|$)/giu;
const CYRILLIC = /\p{Script=Cyrillic}/gu;
const LATIN = /[a-z]/giu;

export function detectLanguage(text: string): EvalLanguage {
  const t = text.replace(/\[[^\]]*\]/g, ' '); // drop "[Customer photo]"-style markers
  const cyr = (t.match(CYRILLIC) ?? []).length;
  const lat = (t.match(LATIN) ?? []).length;
  if (cyr + lat < 3) return 'unknown';
  const kazakh =
    (t.match(KAZAKH_LETTERS) ?? []).length +
    (t.match(KAZAKH_WORDS) ?? []).length * 3;
  const total = cyr + lat;
  if (lat / total > 0.3 && cyr / total > 0.3) return 'mixed';
  if (lat > cyr) return 'en';
  return kazakh >= 2 ? 'kk' : 'ru';
}

/** Whether a reply's language fits the customer's. */
export function languageFits(
  customer: EvalLanguage,
  reply: EvalLanguage
): boolean {
  if (customer === 'unknown' || reply === 'unknown') return true;
  // A mixed-language customer can be answered in either language or a mix.
  if (customer === 'mixed') return true;
  // A mixed reply fits a Kazakh or Russian customer, not an English one.
  if (reply === 'mixed') return customer !== 'en';
  return customer === reply;
}
