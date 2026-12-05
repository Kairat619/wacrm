import { afterEach, describe, expect, it } from 'vitest';
import { fakeDb, type FakeQuery } from '@/lib/ai/tools/fake-db.test-helper';
import { chatOwnership } from './jobs';
import {
  handOverSeatChats,
  releaseSeatChat,
  resolveHumanAssignee,
  seatOpen,
  seatRotation,
  seatToSkipInRotation,
  sweepSeatChats,
} from './seat';

const SEAT = 'aigul-user';
// 06:00 UTC = 11:00 Almaty (business hours); 15:00 UTC = 20:00 (after hours).
const MORNING = new Date('2026-12-02T06:00:00Z');
const EVENING = new Date('2026-12-02T15:00:00Z');

const seat = (
  over: Partial<{ mode: string; schedule: 'always' | 'after_hours' }> = {}
) => ({
  mode: 'live',
  schedule: 'after_hours' as const,
  businessHoursStart: 10,
  businessHoursEnd: 18,
  ...over,
});

afterEach(() => {
  delete process.env.AI_AGENT_ENABLED;
  delete process.env.AI_AGENT_SEND_ENABLED;
});

describe('seatOpen', () => {
  it('is open only with sending on, live mode, and inside its schedule', () => {
    expect(seatOpen(seat(), EVENING, true)).toBe(true);
    expect(seatOpen(seat(), MORNING, true)).toBe(false);
    expect(seatOpen(seat({ schedule: 'always' }), MORNING, true)).toBe(true);
    expect(seatOpen(seat(), EVENING, false)).toBe(false);
    expect(seatOpen(seat({ mode: 'draft' }), EVENING, true)).toBe(false);
  });
});

describe('chatOwnership', () => {
  const s = { aiSeatUserId: SEAT };
  it('tells the seat apart from a human rep', () => {
    expect(chatOwnership(s, SEAT, false)).toBe('seat');
    expect(chatOwnership(s, 'rep-1', false)).toBe('human');
    expect(chatOwnership(s, null, false)).toBe('none');
    // Paused always means a human is in charge, even on the seat.
    expect(chatOwnership(s, SEAT, true)).toBe('human');
    expect(chatOwnership({ aiSeatUserId: null }, 'rep-1', false)).toBe('human');
  });
});

const profiles = {
  data: [
    { user_id: SEAT, account_role: 'agent' },
    { user_id: 'rep-b', account_role: 'agent' },
    { user_id: 'rep-a', account_role: 'admin' },
    { user_id: 'owner', account_role: 'owner' },
  ],
};

describe('resolveHumanAssignee', () => {
  it('never picks the seat in rotation', async () => {
    const picks = new Set<string | null>();
    for (let turn = 0; turn < 6; turn++) {
      const { db } = fakeDb((q) =>
        q.table === 'profiles'
          ? profiles
          : q.table === 'ai_agent_runs'
            ? { count: turn }
            : {}
      );
      picks.add(
        await resolveHumanAssignee(db, {
          accountId: 'acc',
          policy: 'round_robin',
          handoffAgentId: null,
          aiSeatUserId: SEAT,
        })
      );
    }
    expect([...picks].sort()).toEqual(['rep-a', 'rep-b']);
  });

  it('uses the handoff rep unless that is the seat; queue means nobody', async () => {
    const { db } = fakeDb((q) =>
      q.table === 'profiles' ? profiles : { count: 0 }
    );
    expect(
      await resolveHumanAssignee(db, {
        accountId: 'acc',
        policy: 'handoff_agent',
        handoffAgentId: 'rep-z',
        aiSeatUserId: SEAT,
      })
    ).toBe('rep-z');
    expect(
      await resolveHumanAssignee(db, {
        accountId: 'acc',
        policy: 'handoff_agent',
        handoffAgentId: SEAT,
        aiSeatUserId: SEAT,
      })
    ).toBe('rep-a');
    expect(
      await resolveHumanAssignee(db, {
        accountId: 'acc',
        policy: 'queue',
        handoffAgentId: 'rep-z',
        aiSeatUserId: SEAT,
      })
    ).toBeNull();
  });
});

describe('releaseSeatChat', () => {
  const args = {
    accountId: 'acc',
    conversationId: 'conv',
    contactId: 'contact',
    noteUserId: SEAT,
    seatUserId: SEAT,
    policy: 'handoff_agent' as const,
    handoffAgentId: 'rep-z',
    reason: 'kept for a human: payment',
    draftText: 'Kaspi арқылы төлеуге болады.',
  };

  it('moves the chat only if it is still the seat’s, and leaves a note with the draft', async () => {
    const { db, queries } = fakeDb((q) =>
      q.table === 'conversations' ? { data: [{ id: 'conv' }] } : {}
    );
    expect(await releaseSeatChat(db, args)).toBe('rep-z');
    const update = queries.find((q) => q.table === 'conversations');
    expect(update).toMatchObject({
      op: 'update',
      payload: { assigned_agent_id: 'rep-z' },
      filters: { assigned_agent_id: SEAT, id: 'conv' },
    });
    const note = queries.find((q) => q.table === 'contact_notes')?.payload as {
      note_text: string;
    };
    expect(note.note_text).toContain('kept for a human: payment');
    expect(note.note_text).toContain(
      'AI draft (not sent): Kaspi арқылы төлеуге болады.'
    );
  });

  it('does nothing when a rep already took the chat', async () => {
    const { db, queries } = fakeDb((q) =>
      q.table === 'conversations' ? { data: [] } : {}
    );
    expect(await releaseSeatChat(db, args)).toBeUndefined();
    expect(queries.some((q) => q.table === 'contact_notes')).toBe(false);
  });
});

describe('sweepSeatChats', () => {
  it('releases seat chats where the customer is still waiting, and only those', async () => {
    const { db, queries } = fakeDb((q: FakeQuery) => {
      if (q.table === 'ai_agent_settings') {
        return {
          data: [
            {
              account_id: 'acc',
              ai_seat_user_id: SEAT,
              assignment_policy: 'queue',
            },
          ],
        };
      }
      if (q.table === 'conversations' && q.op === 'select') {
        return {
          data: [
            { id: 'waiting', contact_id: 'k1' },
            { id: 'answered', contact_id: 'k2' },
          ],
        };
      }
      if (q.table === 'ai_configs') return { data: { handoff_agent_id: null } };
      if (q.table === 'messages') {
        return {
          data: [
            {
              sender_type:
                q.filters.conversation_id === 'waiting' ? 'customer' : 'agent',
            },
          ],
        };
      }
      if (q.table === 'conversations' && q.op === 'update')
        return { data: [{ id: q.filters.id }] };
      return {};
    });
    expect(await sweepSeatChats(db, new Date('2026-12-02T10:00:00Z'))).toBe(1);
    const released = queries.filter(
      (q) => q.table === 'conversations' && q.op === 'update'
    );
    expect(released).toHaveLength(1);
    expect(released[0]).toMatchObject({
      filters: { id: 'waiting' },
      payload: { assigned_agent_id: null },
    });
    const list = queries.find(
      (q) => q.table === 'conversations' && q.op === 'select'
    );
    expect(list?.filters['last_message_at<=']).toBe('2026-12-02T09:58:00.000Z');
  });

  it('is a no-op before migration 074', async () => {
    const { db } = fakeDb(() => ({
      error: { code: '42703', message: 'column does not exist' },
    }));
    expect(await sweepSeatChats(db)).toBe(0);
  });
});

describe('seatToSkipInRotation', () => {
  const row = (over: Record<string, unknown> = {}) => ({
    data: {
      ai_seat_user_id: SEAT,
      agent_mode: 'live',
      live_schedule: 'always',
      business_hours_start: 10,
      business_hours_end: 18,
      ...over,
    },
  });

  it('keeps the seat out of round-robin while it cannot answer', async () => {
    // Sending off (the default) → closed → skip the seat.
    expect(
      await seatToSkipInRotation(fakeDb(() => row()).db, 'acc', EVENING)
    ).toBe(SEAT);
    process.env.AI_AGENT_ENABLED = 'true';
    process.env.AI_AGENT_SEND_ENABLED = 'true';
    expect(
      await seatToSkipInRotation(fakeDb(() => row()).db, 'acc', EVENING)
    ).toBeNull();
    expect(
      await seatToSkipInRotation(
        fakeDb(() => row({ agent_mode: 'draft' })).db,
        'acc',
        EVENING
      )
    ).toBe(SEAT);
    expect(
      await seatToSkipInRotation(
        fakeDb(() => row({ live_schedule: 'after_hours' })).db,
        'acc',
        MORNING
      )
    ).toBe(SEAT);
  });

  it('rotates as usual without a seat or before the migration', async () => {
    expect(
      await seatToSkipInRotation(
        fakeDb(() => row({ ai_seat_user_id: null })).db,
        'acc'
      )
    ).toBeNull();
    expect(
      await seatToSkipInRotation(
        fakeDb(() => ({ error: { code: '42P01', message: 'missing' } })).db,
        'acc'
      )
    ).toBeNull();
  });
});

describe('night shift: seatRotation', () => {
  const settingsRow = (over: Record<string, unknown> = {}) => ({
    data: {
      ai_seat_user_id: SEAT,
      agent_mode: 'live',
      live_schedule: 'after_hours',
      business_hours_start: 10,
      business_hours_end: 22,
      ...over,
    },
  });
  // 18:00 UTC = 23:00 Almaty (night); 06:00 UTC = 11:00 (reps' hours).
  const NIGHT = new Date('2026-12-05T18:00:00Z');
  const DAY = new Date('2026-12-05T06:00:00Z');

  it('gives Aigul every new chat at night, and none during reps’ hours', async () => {
    process.env.AI_AGENT_ENABLED = 'true';
    process.env.AI_AGENT_SEND_ENABLED = 'true';
    expect(
      await seatRotation(fakeDb(() => settingsRow()).db, 'acc', NIGHT)
    ).toEqual({
      skip: null,
      takeAll: SEAT,
    });
    expect(
      await seatRotation(fakeDb(() => settingsRow()).db, 'acc', DAY)
    ).toEqual({
      skip: SEAT,
      takeAll: null,
    });
  });

  it('never takes chats while sending is off or the account is in draft', async () => {
    expect(
      await seatRotation(fakeDb(() => settingsRow()).db, 'acc', NIGHT)
    ).toEqual({
      skip: SEAT,
      takeAll: null,
    });
    process.env.AI_AGENT_ENABLED = 'true';
    process.env.AI_AGENT_SEND_ENABLED = 'true';
    expect(
      await seatRotation(
        fakeDb(() => settingsRow({ agent_mode: 'draft' })).db,
        'acc',
        NIGHT
      )
    ).toEqual({ skip: SEAT, takeAll: null });
  });
});

describe('morning handover: handOverSeatChats', () => {
  const MORNING_ALMATY = new Date('2026-12-05T05:30:00Z'); // 10:30 local
  const world = (over: (q: FakeQuery) => unknown = () => undefined) =>
    fakeDb((q) => {
      const r = over(q);
      if (r) return r as never;
      if (q.table === 'ai_agent_settings') {
        return {
          data: [
            {
              account_id: 'acc',
              ai_seat_user_id: SEAT,
              assignment_policy: 'round_robin',
              agent_mode: 'live',
              live_schedule: 'after_hours',
              business_hours_start: 10,
              business_hours_end: 22,
            },
          ],
        };
      }
      if (q.table === 'conversations' && q.op === 'select') {
        return {
          data: [
            { id: 'cold-chat', contact_id: 'k1' },
            { id: 'hot-chat', contact_id: 'k2' },
            { id: 'ungraded', contact_id: 'k3' },
          ],
        };
      }
      if (q.table === 'ai_lead_triage') {
        return {
          data: [
            {
              conversation_id: 'hot-chat',
              quality: 'hot',
              summary: 'Lead quality: hot · Products: S-0662 · City: Алматы',
            },
            {
              conversation_id: 'cold-chat',
              quality: 'cold',
              summary: 'just looking',
            },
          ],
        };
      }
      if (q.table === 'ai_configs') return { data: { handoff_agent_id: null } };
      if (q.table === 'profiles') {
        return {
          data: [
            { user_id: SEAT, account_role: 'agent' },
            { user_id: 'rep-1', account_role: 'agent' },
          ],
        };
      }
      if (q.table === 'ai_agent_runs') return { count: 0 };
      if (q.table === 'conversations' && q.op === 'update')
        return { data: [{ id: q.filters.id }] };
      return {};
    });

  it('hands hot/warm leads to reps (hot first) and the rest to the shared inbox', async () => {
    process.env.AI_AGENT_ENABLED = 'true';
    process.env.AI_AGENT_SEND_ENABLED = 'true';
    const { db, queries } = world();
    expect(await handOverSeatChats(db, MORNING_ALMATY)).toBe(3);

    const moves = queries.filter(
      (q) => q.table === 'conversations' && q.op === 'update'
    );
    expect(moves.map((m) => m.filters.id)).toEqual([
      'hot-chat',
      'cold-chat',
      'ungraded',
    ]);
    expect(moves[0].payload).toMatchObject({ assigned_agent_id: 'rep-1' });
    expect(
      (moves[0].payload as { ai_handoff_summary: string }).ai_handoff_summary
    ).toContain(
      "Aigul's hot lead from the night: Lead quality: hot · Products: S-0662"
    );
    expect(moves[1].payload).toMatchObject({ assigned_agent_id: null });
    expect(moves[2].payload).toMatchObject({ assigned_agent_id: null });
    // Only chats still on the seat are moved.
    expect(moves.every((m) => m.filters.assigned_agent_id === SEAT)).toBe(true);
  });

  it('does nothing at night while the seat is open', async () => {
    process.env.AI_AGENT_ENABLED = 'true';
    process.env.AI_AGENT_SEND_ENABLED = 'true';
    const { db, queries } = world();
    expect(await handOverSeatChats(db, new Date('2026-12-05T18:00:00Z'))).toBe(
      0
    );
    expect(queries.some((q) => q.table === 'conversations')).toBe(false);
  });

  it('hands everything over when sending is switched off, even at night', async () => {
    const { db } = world();
    expect(await handOverSeatChats(db, new Date('2026-12-05T18:00:00Z'))).toBe(
      3
    );
  });
});
