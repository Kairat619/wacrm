import { describe, expect, it } from 'vitest';
import {
  BUSY_AT_OVERDUE,
  agentForTurn,
  overdueCounts,
  pickRotationAgent,
  presentMemberIds,
  rotationPool,
  type RotationMember,
} from './round-robin';

const MEMBERS: RotationMember[] = [
  { user_id: 'owner-1', role: 'owner' },
  { user_id: 'agent-a', role: 'agent' },
  { user_id: 'agent-b', role: 'agent' },
  { user_id: 'agent-c', role: 'agent' },
  { user_id: 'viewer-1', role: 'viewer' },
];

describe('rotationPool', () => {
  it('leaves owners and viewers out by default', () => {
    expect(rotationPool(MEMBERS)).toEqual(['agent-a', 'agent-b', 'agent-c']);
  });

  it('includes admins alongside agents', () => {
    const pool = rotationPool([
      ...MEMBERS,
      { user_id: 'admin-1', role: 'admin' },
    ]);
    expect(pool).toContain('admin-1');
    expect(pool).not.toContain('owner-1');
  });

  it('honours an explicit member list, owners included', () => {
    expect(rotationPool(MEMBERS, ['agent-b', 'owner-1'])).toEqual([
      'agent-b',
      'owner-1',
    ]);
  });

  it('drops configured ids that are no longer members', () => {
    expect(rotationPool(MEMBERS, ['agent-a', 'departed'])).toEqual(['agent-a']);
  });

  it('falls back to the default pool when the list names nobody current', () => {
    expect(rotationPool(MEMBERS, ['departed'])).toEqual([
      'agent-a',
      'agent-b',
      'agent-c',
    ]);
  });

  it('falls back to the owner in an account with no other members', () => {
    expect(rotationPool([{ user_id: 'owner-1', role: 'owner' }])).toEqual([
      'owner-1',
    ]);
  });
});

describe('agentForTurn', () => {
  const pool = ['agent-a', 'agent-b', 'agent-c'];

  it('walks the pool in order and wraps around', () => {
    const picked = [0, 1, 2, 3, 4, 5].map((turn) => agentForTurn(pool, turn));
    expect(picked).toEqual([
      'agent-a',
      'agent-b',
      'agent-c',
      'agent-a',
      'agent-b',
      'agent-c',
    ]);
  });

  it('gives every member an equal share over a long run', () => {
    const counts = new Map<string, number>();
    for (let turn = 0; turn < 300; turn++) {
      const agent = agentForTurn(pool, turn)!;
      counts.set(agent, (counts.get(agent) ?? 0) + 1);
    }
    expect([...counts.values()]).toEqual([100, 100, 100]);
  });

  it('returns undefined for an empty pool', () => {
    expect(agentForTurn([], 7)).toBeUndefined();
  });
});

describe('presentMemberIds', () => {
  const now = Date.parse('2026-12-05T15:00:00Z');
  const ago = (ms: number) => new Date(now - ms).toISOString();

  it('counts online and away reps with a fresh heartbeat, not stale ones', () => {
    const present = presentMemberIds(
      [
        { user_id: 'active', status: 'online', last_seen_at: ago(10_000) },
        { user_id: 'idle', status: 'away', last_seen_at: ago(20_000) },
        { user_id: 'gone', status: 'online', last_seen_at: ago(10 * 60_000) },
      ],
      now
    );
    expect([...present].sort()).toEqual(['active', 'idle']);
  });
});

describe('overdueCounts', () => {
  const now = Date.parse('2026-12-05T15:00:00Z');
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();

  it('counts chats where the customer has waited past the target', () => {
    const counts = overdueCounts(
      [
        // waiting 20 min, no reply: overdue
        {
          assigned_agent_id: 'a',
          last_inbound_at: ago(20),
          last_reply_at: null,
        },
        // waiting 3 min: within the 5-minute target
        {
          assigned_agent_id: 'a',
          last_inbound_at: ago(3),
          last_reply_at: ago(30),
        },
        // answered after the customer wrote
        {
          assigned_agent_id: 'a',
          last_inbound_at: ago(40),
          last_reply_at: ago(35),
        },
        // waiting 15 min since the last reply: overdue
        {
          assigned_agent_id: 'b',
          last_inbound_at: ago(15),
          last_reply_at: ago(60),
        },
        // older than the backlog window
        {
          assigned_agent_id: 'b',
          last_inbound_at: ago(7 * 60),
          last_reply_at: null,
        },
        // unassigned
        {
          assigned_agent_id: null,
          last_inbound_at: ago(20),
          last_reply_at: null,
        },
      ],
      now,
      5
    );
    expect(Object.fromEntries(counts)).toEqual({ a: 1, b: 1 });
  });
});

describe('pickRotationAgent', () => {
  const pool = ['agent-a', 'agent-b', 'agent-c', 'agent-d'];
  const none = new Map<string, number>();

  it('rotates only between reps who are online', () => {
    const present = new Set(['agent-a', 'agent-b', 'agent-d']);
    const picked = [0, 1, 2, 3, 4, 5].map(
      (turn) => pickRotationAgent(pool, turn, present, none).agentId
    );
    expect(picked).toEqual([
      'agent-a',
      'agent-b',
      'agent-d',
      'agent-a',
      'agent-b',
      'agent-d',
    ]);
    expect(picked).not.toContain('agent-c');
  });

  it('skips a rep who is behind on replies', () => {
    const present = new Set(pool);
    const overdue = new Map([['agent-b', BUSY_AT_OVERDUE]]);
    const picked = [0, 1, 2].map((turn) =>
      pickRotationAgent(pool, turn, present, overdue)
    );
    expect(picked.map((p) => p.agentId)).toEqual([
      'agent-a',
      'agent-c',
      'agent-d',
    ]);
    expect(picked[0]).toMatchObject({ present: 4, busy: 1, reason: 'turn' });
  });

  it('keeps giving leads to a rep just under the limit', () => {
    const present = new Set(['agent-a']);
    const overdue = new Map([['agent-a', BUSY_AT_OVERDUE - 1]]);
    expect(pickRotationAgent(pool, 3, present, overdue).agentId).toBe(
      'agent-a'
    );
  });

  it('gives the lead to the least-behind rep when everyone online is busy', () => {
    const present = new Set(['agent-a', 'agent-b', 'agent-c']);
    const overdue = new Map([
      ['agent-a', 9],
      ['agent-b', 6],
      ['agent-c', 12],
    ]);
    expect(pickRotationAgent(pool, 0, present, overdue)).toEqual({
      agentId: 'agent-b',
      present: 3,
      busy: 3,
      reason: 'all_busy',
    });
  });

  it('falls back to the whole pool when nobody is online', () => {
    const picked = [0, 1, 2, 3].map((turn) =>
      pickRotationAgent(pool, turn, new Set(), none)
    );
    expect(picked.map((p) => p.agentId)).toEqual(pool);
    expect(picked[0].reason).toBe('nobody_online');
  });

  it('ignores presence of people outside the pool', () => {
    const present = new Set(['owner-1']);
    expect(pickRotationAgent(pool, 1, present, none)).toMatchObject({
      agentId: 'agent-b',
      reason: 'nobody_online',
    });
  });
});
