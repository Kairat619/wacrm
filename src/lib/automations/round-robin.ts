/**
 * Agent pool + pick logic for the `assign_conversation` step's round-robin
 * mode. Kept free of I/O so the rules are testable on their own; the engine
 * supplies the rows.
 */

import { derivePresence, type StoredPresence } from '@/lib/presence';

export type RotationRole = 'owner' | 'admin' | 'agent' | 'viewer';

export interface RotationMember {
  user_id: string;
  role: RotationRole;
}

/**
 * Who rotation targets when the step names no one explicitly. Owners are
 * excluded on purpose — an owner is an account holder, not a queue worker,
 * and the previous implementation handing them every conversation is the
 * bug this replaces. Viewers cannot reply at all, so they are out too.
 */
const DEFAULT_ROTATION_ROLES: readonly RotationRole[] = ['admin', 'agent'];

/**
 * The members a round-robin step rotates between, in a stable order.
 *
 * `configuredIds` (the step's `agent_ids`) wins when it names at least one
 * current member — that is the author saying "these three people". Otherwise
 * every admin/agent in the account takes part. An account whose only member
 * is its owner falls back to that owner: assigning to someone beats leaving
 * the conversation unassigned.
 */
export function rotationPool(
  members: RotationMember[],
  configuredIds?: string[],
): string[] {
  const byId = new Map(members.map((m) => [m.user_id, m]));

  if (configuredIds?.length) {
    const configured = configuredIds.filter((id) => byId.has(id));
    if (configured.length > 0) return [...new Set(configured)];
  }

  const eligible = members
    .filter((m) => DEFAULT_ROTATION_ROLES.includes(m.role))
    .map((m) => m.user_id)
    .sort();
  if (eligible.length > 0) return eligible;

  return members.map((m) => m.user_id).sort();
}

/**
 * The agent whose turn it is: the step's `turn`-th assignment goes to
 * `pool[turn % pool.length]`, so consecutive leads walk the pool in order.
 *
 * This replaced a "fewest open conversations" pick, which was fair only
 * on paper. Agents rarely close threads, so open counts are backlog, not
 * workload — and the member with the smallest backlog took every lead
 * until they caught up with the next one. In production one agent with
 * 156 open threads received 40 leads in a row while colleagues sat on
 * 197–792. A turn counter hands out leads strictly in order, whatever
 * anyone's history.
 */
export function agentForTurn(pool: string[], turn: number): string | undefined {
  if (pool.length === 0) return undefined;
  const index = ((Math.trunc(turn) % pool.length) + pool.length) % pool.length;
  return pool[index];
}

/**
 * A rep with this many overdue chats (customer waiting longer than the
 * account's reply target) is skipped for new leads until they catch up.
 * On a busy live-sale evening one rep fell 47 chats behind while new leads
 * kept arriving in their turn; the team answers faster when new leads go
 * to whoever is keeping up.
 */
export const BUSY_AT_OVERDUE = 5;

/** Customer messages older than this no longer count towards a backlog. */
export const BACKLOG_WINDOW_MS = 6 * 60 * 60_000;

export interface PresenceSample {
  user_id: string;
  status: StoredPresence;
  last_seen_at: string;
}

/**
 * Members with the CRM open right now: a heartbeat within the offline
 * threshold, whether active or idle ('away'). A rep watching the live
 * stream in another tab is away but still working, so away counts.
 */
export function presentMemberIds(
  rows: readonly PresenceSample[],
  now: number
): Set<string> {
  return new Set(
    rows
      .filter(
        (r) => derivePresence(r.status, r.last_seen_at, now) !== 'offline'
      )
      .map((r) => r.user_id)
  );
}

export interface BacklogSample {
  assigned_agent_id: string | null;
  last_inbound_at: string | null;
  last_reply_at: string | null;
}

/**
 * Overdue chats per rep: the customer wrote last, more than
 * `targetMinutes` ago and within BACKLOG_WINDOW_MS. A reply from anyone on
 * the team clears it, so colleagues covering a chat take it off the count.
 */
export function overdueCounts(
  rows: readonly BacklogSample[],
  now: number,
  targetMinutes: number
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const r of rows) {
    if (!r.assigned_agent_id || !r.last_inbound_at) continue;
    const inbound = new Date(r.last_inbound_at).getTime();
    if (Number.isNaN(inbound)) continue;
    if (r.last_reply_at && new Date(r.last_reply_at).getTime() >= inbound) {
      continue;
    }
    const waited = now - inbound;
    if (waited <= targetMinutes * 60_000 || waited > BACKLOG_WINDOW_MS)
      continue;
    counts.set(r.assigned_agent_id, (counts.get(r.assigned_agent_id) ?? 0) + 1);
  }
  return counts;
}

export interface RotationPick {
  agentId: string | undefined;
  /** How many pool members had the CRM open. */
  present: number;
  /** How many of those were skipped for a backlog. */
  busy: number;
  /** Why this agent: the normal turn, or a fallback. */
  reason: 'turn' | 'nobody_online' | 'all_busy';
}

/**
 * Round-robin that only hands leads to reps who can answer them:
 *   1. members of the pool with the CRM open;
 *   2. of those, the ones with fewer than BUSY_AT_OVERDUE overdue chats,
 *      taken in turn;
 *   3. if every present rep is behind, the one furthest from it (ties go
 *      in turn order);
 *   4. if nobody is online, the whole pool in turn, as before, so a lead
 *      is never left unassigned.
 */
export function pickRotationAgent(
  pool: readonly string[],
  turn: number,
  present: ReadonlySet<string>,
  overdue: ReadonlyMap<string, number>
): RotationPick {
  const online = pool.filter((id) => present.has(id));
  if (online.length === 0) {
    return {
      agentId: agentForTurn([...pool], turn),
      present: 0,
      busy: 0,
      reason: 'nobody_online',
    };
  }
  const ready = online.filter((id) => (overdue.get(id) ?? 0) < BUSY_AT_OVERDUE);
  const busy = online.length - ready.length;
  if (ready.length > 0) {
    return {
      agentId: agentForTurn(ready, turn),
      present: online.length,
      busy,
      reason: 'turn',
    };
  }
  const start =
    ((Math.trunc(turn) % online.length) + online.length) % online.length;
  const ordered = [...online.slice(start), ...online.slice(0, start)];
  const least = ordered.reduce((best, id) =>
    (overdue.get(id) ?? 0) < (overdue.get(best) ?? 0) ? id : best
  );
  return { agentId: least, present: online.length, busy, reason: 'all_busy' };
}
