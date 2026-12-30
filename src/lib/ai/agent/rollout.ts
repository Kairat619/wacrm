import type { RunAgentResult } from './run-agent';
import type { AgentSettings } from './settings';

/**
 * Phase 6 rollout rules: which conversations get live AI replies, and the
 * code-level gate every live reply must pass before it is sent. Pure so
 * each rule is unit-tested; the worker supplies the facts.
 */

/** Kazakhstan (Asia/Almaty) has been UTC+5 year-round since 2024. */
const LOCAL_UTC_OFFSET_HOURS = 5;

/** Stable 0–99 bucket for a conversation (FNV-1a), so a chat stays in or out. */
export function rolloutBucket(conversationId: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < conversationId.length; i++) {
    h ^= conversationId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % 100;
}

export function localHour(now: Date): number {
  return (now.getUTCHours() + LOCAL_UTC_OFFSET_HOURS) % 24;
}

export function isBusinessHours(
  now: Date,
  start: number,
  end: number
): boolean {
  const h = localHour(now);
  return start <= end ? h >= start && h < end : h >= start || h < end;
}

/**
 * Whether this conversation gets a live reply right now: account in `live`
 * mode, global send switch on, inside the rollout percentage, and (for
 * `after_hours`) outside business hours.
 */
export function goesLive(
  settings: Pick<AgentSettings, 'mode' | 'live'>,
  conversationId: string,
  now: Date,
  sendEnabled: boolean
): boolean {
  if (!sendEnabled || settings.mode !== 'live') return false;
  if (rolloutBucket(conversationId) >= settings.live.percent) return false;
  if (
    settings.live.schedule === 'after_hours' &&
    isBusinessHours(
      now,
      settings.live.businessHoursStart,
      settings.live.businessHoursEnd
    )
  ) {
    return false;
  }
  return true;
}

/**
 * Topics that stay with humans in the first rollout (plan §11 Phase 6):
 * paying, ordering, discounts, returns, complaints, asking for a person.
 * Matching any of these keeps the reply a draft for the rep (and, in the
 * AI's own chats, sends the customer a short "a rep will reply" notice).
 *
 * Words are matched whole or from their beginning, not anywhere inside
 * another word: "оптимальный" is not "опт", and "5 адамға" (for 5 people)
 * is not a request for a person. Kazakh typed on a Russian keyboard
 * ("толем", "женилдик") counts too.
 */
const START = String.raw`(?<!\p{L})`;
const END = String.raw`(?!\p{L})`;
const topic = (parts: string[]) =>
  new RegExp(`${START}(?:${parts.join('|')})`, 'iu');

const RISKY: [string, RegExp][] = [
  [
    'payment',
    topic([
      '(?:пред|за)?оплат',
      'т[өо]ле[мйу]',
      'kaspi',
      'каспи',
      'перевод(?!ч)',
      'перевести',
      'аударым',
      'аудар[аы]',
      '(?:на|номер) карт',
      'картаға',
      'картага',
      'картой',
      'сч[её]т на',
      'реквизит',
      `pay(?:ment|ing)?${END}`,
      'invoice',
    ]),
  ],
  [
    'order',
    topic([
      'оформ',
      'заказ(?:ать|ываю|ал)',
      'хочу купить',
      // Russian "I'll take it"; Kazakh "тапсырыс беру үшін" is a question.
      `беру${END}(?!\\s+(?:үшін|ушин|керек|мүмкін))`,
      'тапсырыс\\s+бер(?:ем|ей|г[іи]м|сем)',
      'сатып ал(?:ам|ай|ғым|гым)',
      `ала(?:мын|мыз|йын|йық|йык)${END}`,
      `order${END}`,
      'buy now',
    ]),
  ],
  [
    'discount',
    topic([
      'скидк',
      'дешевле',
      `торг${END}`,
      'же[ңн][іи]лд[іи]к',
      'арзандат',
      `опт(?:ом|ов\\p{L}*)?${END}`,
      'көтерме',
      'discount',
      'cheaper',
    ]),
  ],
  [
    'return',
    topic([
      'возврат',
      'вернуть',
      `обмен(?:ять)?${END}`,
      '[қк]айтар',
      'ауыстыр',
      'айырбаста',
      'refund',
      `return${END}`,
    ]),
  ],
  [
    'complaint',
    topic([
      'жалоб',
      'плох(?:ое|ого) качеств',
      'брак',
      'слома',
      'обман',
      'ша[ғг]ым',
      'сапасы нашар',
      'сапасыз',
      'сын(?:ық|ған|ган|ып)',
      'алда[дп]',
      'complain',
      'broken',
      'scam',
    ]),
  ],
  [
    'human',
    topic([
      'менеджер',
      'оператор',
      'жив(?:ой|ым) человек',
      'с человеком',
      'адаммен',
      'тірі адам',
      '(?:по|пере)?звон',
      '[қк]о[ңн]ырау',
      'manager',
      `human${END}`,
      'call me',
    ]),
  ],
];

export function riskyTopic(text: string): string | null {
  for (const [name, re] of RISKY) if (re.test(text)) return name;
  return null;
}

/** WhatsApp's free-form window is 24 h; leave a margin. */
export const REPLY_WINDOW_MS = 23 * 3_600_000;

/** Not a failure: the newer message has its own job, which answers both. */
export const NEWER_MESSAGE = 'a newer customer message arrived';

export interface SendFacts {
  result: Pick<RunAgentResult, 'outcome' | 'draftText' | 'unverifiedPrices'>;
  /** Text of the customer message being answered. */
  customerText: string;
  /** When that customer message arrived. */
  customerAt: Date;
  now: Date;
  /** A newer customer message arrived while the agent was running. */
  newerInbound: boolean;
  /** The account has active message-level automations (they reply instead). */
  automationsActive: boolean;
}

export type SendDecision =
  | { send: true; kind: 'reply' | 'handoff_notice' }
  | { send: false; reason: string };

/**
 * The code-level gate in front of every live reply. Order matters only
 * for the reason reported; any failure keeps the reply as a draft.
 */
export function sendDecision(f: SendFacts): SendDecision {
  const text = f.result.draftText?.trim() ?? '';
  if (!text) return { send: false, reason: 'no reply text' };
  if (f.result.outcome !== 'replied' && f.result.outcome !== 'handoff') {
    return { send: false, reason: `outcome ${f.result.outcome}` };
  }
  if (f.result.unverifiedPrices.length > 0) {
    return { send: false, reason: 'unverified price in reply' };
  }
  // A handoff already paused the AI on this chat, so the newer message won't
  // get its own reply: the "a rep will reply" notice must still go out.
  if (f.newerInbound && f.result.outcome !== 'handoff')
    return { send: false, reason: NEWER_MESSAGE };
  if (f.automationsActive)
    return { send: false, reason: 'automations reply on this account' };
  if (f.now.getTime() - f.customerAt.getTime() > REPLY_WINDOW_MS) {
    return { send: false, reason: '24h window closing' };
  }
  if (f.result.outcome === 'handoff')
    return { send: true, kind: 'handoff_notice' };
  const topic = riskyTopic(f.customerText);
  if (topic) return { send: false, reason: `kept for a human: ${topic}` };
  if (text.length > 1000) return { send: false, reason: 'reply too long' };
  return { send: true, kind: 'reply' };
}

/**
 * Kazakh typed without its own letters ("Осыны аламын") looks Russian to a
 * letter count, so Russian needs a common Russian word to be recognised.
 */
const RUSSIAN =
  /(?<!\p{L})(?:я|вы|мне|вас|это|эту|этот|есть|можно|сколько|как|какой|какая|какие|хочу|беру|цена|стоит|где|когда|будет|нет|для|или|на|не|и|в|с|добрый|здравствуйте|пожалуйста|спасибо|скидк\p{L}*|оплат\p{L}*|закаж\p{L}*|заказ(?:ать|ываю))(?!\p{L})/iu;

function noticeLanguage(text: string): 'kk' | 'ru' | 'en' {
  if (/[әғқңөұүһі]/iu.test(text)) return 'kk';
  if (/\p{Script=Cyrillic}/u.test(text))
    return RUSSIAN.test(text) ? 'ru' : 'kk';
  return (text.match(/[a-z]{2,}/gi) ?? []).length >= 2 ? 'en' : 'kk';
}

/**
 * The fixed message a customer gets when the AI passes its chat to a rep
 * without having replied. Written here, not by the model: it promises
 * nothing beyond a rep reading the chat. Kazakh unless the customer clearly
 * wrote Russian or English.
 */
export function waitForRepNotice(
  customerText: string,
  live: Pick<AgentSettings['live'], 'businessHoursStart' | 'businessHoursEnd'>,
  now: Date
): string {
  const online = isBusinessHours(
    now,
    live.businessHoursStart,
    live.businessHoursEnd
  );
  const opens = `${String(live.businessHoursStart).padStart(2, '0')}:00`;
  switch (noticeLanguage(customerText)) {
    case 'ru':
      return online
        ? 'Ваше сообщение получили 😊 Менеджер скоро ответит.'
        : `Ваше сообщение получили 😊 Менеджер ответит, когда начнётся рабочее время (${opens}).`;
    case 'en':
      return online
        ? 'We got your message 😊 A sales rep will reply soon.'
        : `We got your message 😊 A sales rep will reply when we open (${opens}).`;
    default:
      return online
        ? 'Хабарламаңызды алдық 😊 Менеджеріміз жақында жауап береді.'
        : `Хабарламаңызды алдық 😊 Менеджеріміз жұмыс уақыты басталғанда жауап береді (${opens}).`;
  }
}
