import type { SupabaseClient } from '@supabase/supabase-js';
import { detectLanguage, type EvalLanguage } from './language';

/**
 * Evaluation cases from real past conversations: the agent is replayed as
 * of a customer message that a human rep then answered, and the rep's
 * reply is kept as the reference. Cases hold ids and the reference text
 * only; the agent reads the conversation itself, up to the cutoff.
 * Treat the output file as customer data: keep it out of git.
 */

export interface EvalCase {
  id: string;
  accountId: string;
  conversationId: string;
  contactId: string;
  userId: string;
  /** created_at of the customer message being answered. */
  cutoff: string;
  language: EvalLanguage;
  kind: 'text' | 'image' | 'voice';
  /** What the human rep actually replied (for side-by-side review). */
  reference: string;
}

export interface CaseMessage {
  sender_type: 'customer' | 'agent' | 'bot';
  content_type: string;
  content_text: string | null;
  created_at: string;
}

/**
 * The last customer message in a conversation that a human answered
 * next (not the bot), with that answer. Null when there is none.
 */
export function pickCutoff(
  messages: CaseMessage[]
): { customer: CaseMessage; reply: CaseMessage } | null {
  for (let i = messages.length - 2; i >= 0; i--) {
    const m = messages[i];
    if (m.sender_type !== 'customer') continue;
    // Consecutive customer messages: answer the last one of the burst.
    const next = messages[i + 1];
    if (next.sender_type === 'customer') continue;
    if (
      next.sender_type === 'agent' &&
      next.content_type === 'text' &&
      next.content_text?.trim()
    ) {
      return { customer: m, reply: next };
    }
  }
  return null;
}

function kindOf(m: CaseMessage): EvalCase['kind'] {
  if (m.content_type === 'image') return 'image';
  if (m.content_type === 'audio') return 'voice';
  return 'text';
}

/**
 * Choose `limit` cases, keeping photos and voice notes represented (up to
 * a quarter each when available) and spreading across languages; the
 * rest are the most recent.
 */
export function selectCases(all: EvalCase[], limit: number): EvalCase[] {
  const byRecent = [...all].sort((a, b) => b.cutoff.localeCompare(a.cutoff));
  const chosen = new Map<string, EvalCase>();
  const take = (pred: (c: EvalCase) => boolean, max: number) => {
    for (const c of byRecent) {
      if (chosen.size >= limit || max <= 0) break;
      if (!chosen.has(c.id) && pred(c)) {
        chosen.set(c.id, c);
        max -= 1;
      }
    }
  };
  const quarter = Math.ceil(limit / 4);
  take((c) => c.kind === 'image', quarter);
  take((c) => c.kind === 'voice', quarter);
  for (const lang of ['kk', 'ru', 'en', 'mixed'] as const) {
    take((c) => c.language === lang, Math.ceil(limit / 8));
  }
  take(() => true, limit);
  return [...chosen.values()];
}

export async function buildEvalCases(
  db: SupabaseClient,
  opts: { accountId: string; days: number; limit: number; scan?: number }
): Promise<EvalCase[]> {
  const since = new Date(Date.now() - opts.days * 86_400_000).toISOString();
  const { data: convs, error } = await db
    .from('conversations')
    .select('id, contact_id, user_id')
    .eq('account_id', opts.accountId)
    .gte('last_message_at', since)
    .order('last_message_at', { ascending: false })
    .limit(opts.scan ?? opts.limit * 4);
  if (error) throw new Error(`listing conversations failed: ${error.message}`);

  const cases: EvalCase[] = [];
  for (const c of (convs ?? []) as {
    id: string;
    contact_id: string;
    user_id: string;
  }[]) {
    const { data: msgs, error: mErr } = await db
      .from('messages')
      .select('sender_type, content_type, content_text, created_at')
      .eq('conversation_id', c.id)
      .order('created_at', { ascending: true })
      .limit(80);
    if (mErr) throw new Error(`loading messages failed: ${mErr.message}`);
    const picked = pickCutoff((msgs ?? []) as CaseMessage[]);
    if (!picked) continue;
    cases.push({
      id: `${c.id}@${picked.customer.created_at}`,
      accountId: opts.accountId,
      conversationId: c.id,
      contactId: c.contact_id,
      userId: c.user_id,
      cutoff: picked.customer.created_at,
      language: detectLanguage(picked.customer.content_text ?? ''),
      kind: kindOf(picked.customer),
      reference: picked.reply.content_text!.trim(),
    });
  }
  return selectCases(cases, opts.limit);
}
