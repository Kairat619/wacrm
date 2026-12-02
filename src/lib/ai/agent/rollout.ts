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
 * Matching any of these keeps the reply a draft for the rep. Deliberately
 * broad: a false positive only means a human answers.
 */
const RISKY: [string, RegExp][] = [
  [
    'payment',
    /(оплат|төле[мйу]|kaspi|каспи|перевод|аудар|карт[аоуы]|счёт|счет|pay|invoice)/iu,
  ],
  [
    'order',
    /(оформ|заказ(ать|ываю|ал)|хочу купить|беру|тапсырыс бер|сатып ал(амын|айын)|аламын|order|buy now)/iu,
  ],
  [
    'discount',
    /(скидк|дешевле|торг|жеңілдік|арзан(да|ырақ)|discount|cheaper|опт)/iu,
  ],
  ['return', /(возврат|вернуть|обмен|қайтар|ауыстыр|refund|return)/iu],
  [
    'complaint',
    /(жалоб|плох|брак|сломал|обман|шағым|нашар|сынық|алдад|complain|broken|scam)/iu,
  ],
  [
    'human',
    /(менеджер|оператор|человек|адам(мен)?|позвон|қоңырау|manager|human|call me)/iu,
  ],
];

export function riskyTopic(text: string): string | null {
  for (const [name, re] of RISKY) if (re.test(text)) return name;
  return null;
}

/** WhatsApp's free-form window is 24 h; leave a margin. */
export const REPLY_WINDOW_MS = 23 * 3_600_000;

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
  if (f.newerInbound)
    return { send: false, reason: 'a newer customer message arrived' };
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
