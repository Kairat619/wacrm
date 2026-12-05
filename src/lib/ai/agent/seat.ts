import type { SupabaseClient } from '@supabase/supabase-js';
import {
  agentForTurn,
  rotationPool,
  type RotationMember,
} from '@/lib/automations/round-robin';
import { aiAgentSendEnabled } from '@/lib/reliability/flags';
import { isBusinessHours } from './rollout';
import type { AgentSettings, AssignmentPolicy } from './settings';

/**
 * The AI's own team seat ("Aigul", migration 074).
 *
 * A chat assigned to the seat is the AI's to answer. Three rules keep a
 * customer from ever being left with nobody:
 *   1. The seat only takes new chats from round-robin while it is *open*
 *      (live sending on, account in live mode, inside its schedule).
 *   2. Whenever the AI can't answer one of the seat's chats live, the
 *      chat is released to a human at once (`releaseSeatChat`).
 *   3. A worker sweep releases any seat chat whose customer has waited
 *      longer than SEAT_SWEEP_AFTER_MS without a reply, whatever the
 *      reason (worker down, kill switch, budget, bug).
 */

/** Postgres undefined table / column: migrations 067 or 074 not applied. */
const MISSING = new Set(['42P01', '42703']);

export const SEAT_SWEEP_AFTER_MS = 2 * 60_000;

export interface SeatInfo {
  userId: string;
  mode: string;
  schedule: 'always' | 'after_hours';
  businessHoursStart: number;
  businessHoursEnd: number;
}

/**
 * Whether the seat can answer chats right now. Unlike `goesLive`, the
 * rollout percentage doesn't apply: the seat's share is its share of the
 * round-robin rotation.
 */
export function seatOpen(
  seat: Pick<
    SeatInfo,
    'mode' | 'schedule' | 'businessHoursStart' | 'businessHoursEnd'
  >,
  now: Date,
  sendEnabled: boolean
): boolean {
  if (!sendEnabled || seat.mode !== 'live') return false;
  if (
    seat.schedule === 'after_hours' &&
    isBusinessHours(now, seat.businessHoursStart, seat.businessHoursEnd)
  ) {
    return false;
  }
  return true;
}

export function seatFromSettings(settings: AgentSettings): SeatInfo | null {
  if (!settings.aiSeatUserId) return null;
  return {
    userId: settings.aiSeatUserId,
    mode: settings.mode,
    schedule: settings.live.schedule,
    businessHoursStart: settings.live.businessHoursStart,
    businessHoursEnd: settings.live.businessHoursEnd,
  };
}

/**
 * The account's seat, read directly (not through `loadAgentSettings`, so
 * it works while AI_AGENT_ENABLED is off: that is exactly when the seat
 * must be closed and its chats released). Null when there is no seat or
 * the migrations aren't applied.
 */
export async function loadSeat(
  db: SupabaseClient,
  accountId: string
): Promise<SeatInfo | null> {
  const { data, error } = await db
    .from('ai_agent_settings')
    .select(
      'ai_seat_user_id, agent_mode, live_schedule, business_hours_start, business_hours_end'
    )
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) {
    if (!MISSING.has(error.code ?? ''))
      console.warn('[ai seat] lookup failed:', error.message);
    return null;
  }
  const row = data as {
    ai_seat_user_id: string | null;
    agent_mode: string;
    live_schedule: 'always' | 'after_hours' | null;
    business_hours_start: number | null;
    business_hours_end: number | null;
  } | null;
  if (!row?.ai_seat_user_id) return null;
  return {
    userId: row.ai_seat_user_id,
    mode: row.agent_mode,
    schedule: row.live_schedule === 'always' ? 'always' : 'after_hours',
    businessHoursStart: row.business_hours_start ?? 9,
    businessHoursEnd: row.business_hours_end ?? 19,
  };
}

export interface SeatRotation {
  /** Leave this user out of the rotation (the seat is closed). */
  skip: string | null;
  /** Give every new chat to this user (the seat is open: night shift). */
  takeAll: string | null;
}

/**
 * For the automations engine's round-robin. While the seat is open (live
 * sending on, account live, outside reps' hours) the AI takes every new
 * chat; while it is closed it sits out of the rotation. No seat: rotate
 * as usual. Never throws.
 */
export async function seatRotation(
  db: SupabaseClient,
  accountId: string,
  now: Date = new Date()
): Promise<SeatRotation> {
  try {
    const seat = await loadSeat(db, accountId);
    if (!seat) return { skip: null, takeAll: null };
    return seatOpen(seat, now, aiAgentSendEnabled())
      ? { skip: null, takeAll: seat.userId }
      : { skip: seat.userId, takeAll: null };
  } catch {
    return { skip: null, takeAll: null };
  }
}

/** The user to leave out of round-robin right now, or null. */
export async function seatToSkipInRotation(
  db: SupabaseClient,
  accountId: string,
  now: Date = new Date()
): Promise<string | null> {
  return (await seatRotation(db, accountId, now)).skip;
}

/**
 * A human to take a chat from the AI, by the account's policy. The seat
 * is never chosen; a `handoff_agent` that is the seat counts as unset.
 */
export async function resolveHumanAssignee(
  db: SupabaseClient,
  args: {
    accountId: string;
    policy: AssignmentPolicy;
    handoffAgentId: string | null;
    aiSeatUserId: string | null;
  }
): Promise<string | null> {
  const { policy, handoffAgentId, aiSeatUserId } = args;
  if (policy === 'queue') return null;
  if (policy === 'handoff_agent') {
    if (handoffAgentId && handoffAgentId !== aiSeatUserId)
      return handoffAgentId;
    // No usable handoff rep: fall through to rotation rather than leave
    // the chat with nobody.
  }
  const { data: profiles } = await db
    .from('profiles')
    .select('user_id, account_role')
    .eq('account_id', args.accountId);
  const members = (
    (profiles ?? []) as {
      user_id: string;
      account_role: RotationMember['role'];
    }[]
  )
    .filter((p) => p.user_id !== aiSeatUserId)
    .map((p) => ({ user_id: p.user_id, role: p.account_role }));
  const pool = rotationPool(members);
  // Turn = handoffs the agent has made before, so leads walk the pool in order.
  const { count } = await db
    .from('ai_agent_runs')
    .select('id', { count: 'exact', head: true })
    .eq('account_id', args.accountId)
    .eq('outcome', 'handoff');
  return agentForTurn(pool, count ?? 0) ?? null;
}

export interface ReleaseArgs {
  accountId: string;
  conversationId: string;
  contactId: string;
  /** user_id for the internal note. */
  noteUserId: string;
  seatUserId: string;
  policy: AssignmentPolicy;
  handoffAgentId: string | null;
  reason: string;
  /** The AI's draft, if any, so the rep can start from it. */
  draftText?: string | null;
  /**
   * Explicit target: a user id, or null for the shared inbox. Omitted:
   * resolved by the account's handoff policy.
   */
  assignTo?: string | null;
  /** Inbox banner text; defaults to "couldn't reply automatically". */
  banner?: string;
  /** Extra lines for the contact note (e.g. the AI's lead summary). */
  noteLines?: string[];
}

/**
 * Move one of the seat's chats to a human. Conditional on the chat still
 * being assigned to the seat, so it never overrides a rep who already
 * took it. Leaves an inbox banner note and a contact note with the reason
 * (and the AI's draft). Returns the new assignee (null = shared queue), or
 * undefined when the chat was no longer the seat's.
 */
export async function releaseSeatChat(
  db: SupabaseClient,
  args: ReleaseArgs
): Promise<string | null | undefined> {
  const human =
    args.assignTo !== undefined
      ? args.assignTo === args.seatUserId
        ? null
        : args.assignTo
      : await resolveHumanAssignee(db, {
          accountId: args.accountId,
          policy: args.policy,
          handoffAgentId: args.handoffAgentId,
          aiSeatUserId: args.seatUserId,
        });
  const summary =
    args.banner ??
    `🤖 Aigul couldn't reply automatically (${args.reason}). Please reply.`;
  const { data, error } = await db
    .from('conversations')
    .update({ assigned_agent_id: human, ai_handoff_summary: summary })
    .eq('id', args.conversationId)
    .eq('account_id', args.accountId)
    .eq('assigned_agent_id', args.seatUserId)
    .select('id');
  if (error) throw new Error(`releasing seat chat failed: ${error.message}`);
  if (!data || data.length === 0) return undefined;

  const note = [
    `🤖 Aigul handed this chat to the team: ${args.reason}.`,
    ...(args.noteLines ?? []),
    args.draftText?.trim()
      ? `AI draft (not sent): ${args.draftText.trim()}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
  const { error: noteErr } = await db.from('contact_notes').insert({
    account_id: args.accountId,
    contact_id: args.contactId,
    user_id: args.noteUserId,
    note_text: note,
  });
  if (noteErr) console.warn('[ai seat] release note failed:', noteErr.message);
  return human;
}

/**
 * Safety net: release every seat chat whose newest message is from the
 * customer and older than SEAT_SWEEP_AFTER_MS. Runs on the worker on a
 * short interval, independent of AI_AGENT_ENABLED. Returns how many chats
 * were released.
 */
export async function sweepSeatChats(
  db: SupabaseClient,
  now: Date = new Date()
): Promise<number> {
  const { data: seats, error } = await db
    .from('ai_agent_settings')
    .select('account_id, ai_seat_user_id, assignment_policy')
    .not('ai_seat_user_id', 'is', null);
  if (error) {
    if (!MISSING.has(error.code ?? ''))
      console.warn('[ai seat] sweep lookup failed:', error.message);
    return 0;
  }
  let released = 0;
  const cutoff = new Date(now.getTime() - SEAT_SWEEP_AFTER_MS).toISOString();
  for (const s of (seats ?? []) as {
    account_id: string;
    ai_seat_user_id: string;
    assignment_policy: AssignmentPolicy;
  }[]) {
    const { data: convs } = await db
      .from('conversations')
      .select('id, contact_id')
      .eq('account_id', s.account_id)
      .eq('assigned_agent_id', s.ai_seat_user_id)
      .lte('last_message_at', cutoff)
      .limit(50);
    const { data: cfg } = await db
      .from('ai_configs')
      .select('handoff_agent_id')
      .eq('account_id', s.account_id)
      .maybeSingle();
    const handoffAgentId =
      (cfg as { handoff_agent_id: string | null } | null)?.handoff_agent_id ??
      null;
    for (const c of (convs ?? []) as { id: string; contact_id: string }[]) {
      const { data: last } = await db
        .from('messages')
        .select('sender_type')
        .eq('conversation_id', c.id)
        .order('created_at', { ascending: false })
        .limit(1);
      const sender = ((last ?? []) as { sender_type: string }[])[0]
        ?.sender_type;
      if (sender !== 'customer') continue;
      const who = await releaseSeatChat(db, {
        accountId: s.account_id,
        conversationId: c.id,
        contactId: c.contact_id,
        noteUserId: s.ai_seat_user_id,
        seatUserId: s.ai_seat_user_id,
        policy: s.assignment_policy,
        handoffAgentId,
        reason: 'no AI reply within 2 minutes',
      });
      if (who !== undefined) released += 1;
    }
  }
  return released;
}

type TriageQuality = 'hot' | 'warm' | 'cold';
const RANK: Record<TriageQuality, number> = { hot: 0, warm: 1, cold: 2 };

/**
 * Morning handover: whenever the seat is closed (reps' hours have begun,
 * or live sending was switched off), hand every chat still on the seat to
 * the team by the AI's verdict (migration 077): hot and warm leads to reps
 * by the account's handoff policy, hot first; cold or ungraded chats to
 * the shared inbox. Each gets a banner and a contact note with the AI's
 * summary. Runs on the worker, independent of AI_AGENT_ENABLED. Returns
 * how many chats were handed over.
 */
export async function handOverSeatChats(
  db: SupabaseClient,
  now: Date = new Date(),
  batch = 100
): Promise<number> {
  const { data: seats, error } = await db
    .from('ai_agent_settings')
    .select(
      'account_id, ai_seat_user_id, assignment_policy, agent_mode, live_schedule, business_hours_start, business_hours_end'
    )
    .not('ai_seat_user_id', 'is', null);
  if (error) {
    if (!MISSING.has(error.code ?? '')) {
      console.warn('[ai seat] handover lookup failed:', error.message);
    }
    return 0;
  }
  let moved = 0;
  for (const s of (seats ?? []) as {
    account_id: string;
    ai_seat_user_id: string;
    assignment_policy: AssignmentPolicy;
    agent_mode: string;
    live_schedule: 'always' | 'after_hours' | null;
    business_hours_start: number | null;
    business_hours_end: number | null;
  }[]) {
    const seat: SeatInfo = {
      userId: s.ai_seat_user_id,
      mode: s.agent_mode,
      schedule: s.live_schedule === 'always' ? 'always' : 'after_hours',
      businessHoursStart: s.business_hours_start ?? 9,
      businessHoursEnd: s.business_hours_end ?? 19,
    };
    if (seatOpen(seat, now, aiAgentSendEnabled())) continue;

    const { data: convs } = await db
      .from('conversations')
      .select('id, contact_id')
      .eq('account_id', s.account_id)
      .eq('assigned_agent_id', seat.userId)
      .limit(batch);
    const list = (convs ?? []) as { id: string; contact_id: string }[];
    if (list.length === 0) continue;

    const { data: triage } = await db
      .from('ai_lead_triage')
      .select('conversation_id, quality, summary')
      .in(
        'conversation_id',
        list.map((c) => c.id)
      );
    const verdict = new Map(
      (
        (triage ?? []) as {
          conversation_id: string;
          quality: TriageQuality;
          summary: string | null;
        }[]
      ).map((t) => [t.conversation_id, t])
    );
    const { data: cfg } = await db
      .from('ai_configs')
      .select('handoff_agent_id')
      .eq('account_id', s.account_id)
      .maybeSingle();
    const handoffAgentId =
      (cfg as { handoff_agent_id: string | null } | null)?.handoff_agent_id ??
      null;

    const ordered = [...list].sort(
      (a, b) =>
        RANK[verdict.get(a.id)?.quality ?? 'cold'] -
        RANK[verdict.get(b.id)?.quality ?? 'cold']
    );
    for (const c of ordered) {
      const v = verdict.get(c.id);
      const quality: TriageQuality = v?.quality ?? 'cold';
      const valuable = quality === 'hot' || quality === 'warm';
      try {
        const who = await releaseSeatChat(db, {
          accountId: s.account_id,
          conversationId: c.id,
          contactId: c.contact_id,
          noteUserId: seat.userId,
          seatUserId: seat.userId,
          policy: s.assignment_policy,
          handoffAgentId,
          // Cold chats go to the shared inbox, not into a rep's rotation.
          assignTo: valuable ? undefined : null,
          reason: valuable
            ? `${quality} lead from the night shift`
            : 'night-shift chat with no clear buying intent',
          banner: valuable
            ? `🌙 Aigul's ${quality} lead from the night: ${v?.summary ?? 'see notes'}`
            : '🌙 Aigul talked to this customer overnight; no clear buying intent.',
          noteLines: v?.summary ? [`AI summary: ${v.summary}`] : [],
        });
        if (who !== undefined) moved += 1;
      } catch (err) {
        console.error('[ai seat] handover failed:', err);
      }
    }
  }
  return moved;
}
