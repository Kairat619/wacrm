import { afterEach, describe, expect, it } from 'vitest';
import { fakeDb, type FakeQuery } from '@/lib/ai/tools/fake-db.test-helper';
import { chatOwnership } from './jobs';
import {
  releaseSeatChat,
  resolveHumanAssignee,
  seatOpen,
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
