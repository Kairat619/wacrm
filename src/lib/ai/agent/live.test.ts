import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeDb, type FakeQuery } from '@/lib/ai/tools/fake-db.test-helper';
import {
  enqueueAgentDraftIfEnabled,
  processAgentJob,
  type AgentJobRow,
} from './jobs';

const h = vi.hoisted(() => ({ runAgent: vi.fn(), sendText: vi.fn() }));
vi.mock('./run-agent', () => ({ runAgent: h.runAgent }));
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: h.sendText }));
vi.mock('@/lib/ai/config', () => ({
  loadAiConfig: vi.fn(async () => ({
    provider: 'anthropic',
    apiKey: 'k',
    systemPrompt: null,
    handoffAgentId: null,
    embeddingsApiKey: null,
    autoReplyMaxPerConversation: 3,
  })),
}));

const liveRow = {
  account_id: 'acc',
  agent_mode: 'live',
  agent_provider: 'anthropic',
  agent_model: null,
  agent_light_model: null,
  agent_api_key: null,
  agent_effort: null,
  fallback_provider: null,
  fallback_model: null,
  fallback_api_key: null,
  max_tool_rounds: 5,
  daily_budget_usd: null,
  leads_pipeline_id: null,
  leads_stage_id: null,
  allowed_stage_ids: [],
  assignment_policy: 'queue',
  crm_writes_enabled: false,
  live_percent: 100,
  live_schedule: 'always',
  business_hours_start: 9,
  business_hours_end: 19,
};

const job: AgentJobRow = {
  id: 'job-1',
  account_id: 'acc',
  conversation_id: 'conv',
  contact_id: 'contact',
  inbound_message_id: 'wamid.1',
  config_owner_user_id: 'owner',
  status: 'running',
  attempts: 0,
  max_attempts: 3,
};

const NOW = new Date('2026-12-02T10:01:00Z');

function world(over: (q: FakeQuery) => unknown = () => undefined) {
  process.env.AI_AGENT_ENABLED = 'true';
  process.env.AI_AGENT_SEND_ENABLED = 'true';
  return fakeDb((q) => {
    const r = over(q);
    if (r) return r as never;
    if (q.table === 'conversations')
      return {
        data: { assigned_agent_id: null, ai_autoreply_disabled: false },
      };
    if (q.table === 'messages') {
      return {
        data: [
          {
            message_id: 'wamid.1',
            content_text: 'Қазан бар ма?',
            created_at: '2026-12-02T10:00:00Z',
          },
        ],
      };
    }
    if (q.table === 'ai_agent_settings') return { data: liveRow };
    if (q.table === 'rpc:claim_ai_reply_slot') return { data: true };
    if (q.table === 'ai_agent_runs' && q.op === 'select') return { data: [] };
    if (q.table === 'automations') return { data: [] };
    return {};
  });
}

const replied = {
  outcome: 'replied',
  detail: null,
  draftText: 'Иә, бар!',
  unverifiedPrices: [],
  runId: 'run-1',
};

afterEach(() => {
  delete process.env.AI_AGENT_ENABLED;
  delete process.env.AI_AGENT_SEND_ENABLED;
  h.runAgent.mockReset();
  h.sendText.mockReset();
});

const runUpdates = (queries: FakeQuery[]) =>
  queries
    .filter((q) => q.table === 'ai_agent_runs' && q.op === 'update')
    .map((q) => q.payload);

describe('live replies', () => {
  it('runs in live mode, claims a reply slot and sends', async () => {
    h.runAgent.mockResolvedValue({ ...replied });
    h.sendText.mockResolvedValue({ whatsapp_message_id: 'wamid.out' });
    const { db, queries } = world();
    const out = await processAgentJob(db, job, {
      now: () => NOW,
      sendText: h.sendText,
    });

    expect(h.runAgent.mock.calls[0][0]).toMatchObject({ mode: 'live' });
    expect(
      queries.find((q) => q.table === 'rpc:claim_ai_reply_slot')?.payload
    ).toEqual({
      conversation_id: 'conv',
      max_replies: 3,
    });
    expect(h.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv',
        text: 'Иә, бар!',
        aiGenerated: true,
      })
    );
    expect(runUpdates(queries)).toContainEqual(
      expect.objectContaining({
        sent_message_id: 'wamid.out',
        sent_at: NOW.toISOString(),
      })
    );
    expect(out.kind === 'ran' && out.result.detail).toBe('sent');
  });

  it('stays a draft when the send switch is off', async () => {
    h.runAgent.mockResolvedValue({ ...replied, outcome: 'drafted' });
    const { db } = world();
    delete process.env.AI_AGENT_SEND_ENABLED;
    await processAgentJob(db, job, { now: () => NOW, sendText: h.sendText });
    expect(h.runAgent.mock.calls[0][0]).toMatchObject({ mode: 'draft' });
    expect(h.sendText).not.toHaveBeenCalled();
  });

  it('does not send when the reply slot is gone (cap, or a human took over)', async () => {
    h.runAgent.mockResolvedValue({ ...replied });
    const { db, queries } = world((q) =>
      q.table === 'rpc:claim_ai_reply_slot' ? { data: false } : undefined
    );
    await processAgentJob(db, job, { now: () => NOW, sendText: h.sendText });
    expect(h.sendText).not.toHaveBeenCalled();
    expect(runUpdates(queries)).toContainEqual({
      send_blocked_reason: 'reply cap reached, or a human took over',
    });
  });

  it('keeps risky topics for a human', async () => {
    h.runAgent.mockResolvedValue({ ...replied });
    const { db, queries } = world((q) =>
      q.table === 'messages'
        ? {
            data: [
              {
                message_id: 'wamid.1',
                content_text: 'Как оплатить через Kaspi?',
                created_at: '2026-12-02T10:00:00Z',
              },
            ],
          }
        : undefined
    );
    await processAgentJob(db, job, { now: () => NOW, sendText: h.sendText });
    expect(h.sendText).not.toHaveBeenCalled();
    expect(runUpdates(queries)).toContainEqual({
      send_blocked_reason: 'kept for a human: payment',
    });
  });

  it('never sends twice for the same job', async () => {
    h.runAgent.mockResolvedValue({ ...replied });
    const { db } = world((q) =>
      q.table === 'ai_agent_runs' &&
      q.op === 'select' &&
      q.filters['sent_at:not.is'] === null
        ? { data: [{ id: 'earlier-run' }] }
        : undefined
    );
    await processAgentJob(
      db,
      { ...job, attempts: 1 },
      { now: () => NOW, sendText: h.sendText }
    );
    expect(h.sendText).not.toHaveBeenCalled();
  });

  it('records a failed send and does not retry it', async () => {
    h.runAgent.mockResolvedValue({ ...replied });
    h.sendText.mockRejectedValue(new Error('Meta 131047'));
    const { db, queries } = world();
    await processAgentJob(db, job, { now: () => NOW, sendText: h.sendText });
    expect(runUpdates(queries)).toContainEqual({
      send_blocked_reason: 'send failed: Meta 131047',
    });
    const jobUpdate = queries.find(
      (q) => q.table === 'ai_agent_jobs' && q.op === 'update'
    );
    expect(jobUpdate?.payload).toMatchObject({ status: 'done' });
  });

  it('sends the handoff notice only while the thread is assigned as the handoff left it', async () => {
    h.runAgent.mockResolvedValue({
      ...replied,
      outcome: 'handoff',
      draftText: 'Менеджер жақында жазады.',
    });
    h.sendText.mockResolvedValue({ whatsapp_message_id: 'w2' });
    const handoffRun = {
      data: {
        tool_calls: [
          {
            name: 'handoff_to_human',
            ok: true,
            output: { handed_off: true, assigned_to: 'rep-1' },
          },
        ],
      },
    };
    let convReads = 0;
    const same = world((q) => {
      if (
        q.table === 'ai_agent_runs' &&
        q.op === 'select' &&
        q.filters.id === 'run-1'
      )
        return handoffRun;
      if (q.table === 'conversations') {
        convReads += 1;
        // First read: before the run (unowned). Later: assigned by the handoff.
        return {
          data:
            convReads === 1
              ? { assigned_agent_id: null, ai_autoreply_disabled: false }
              : { assigned_agent_id: 'rep-1' },
        };
      }
      return undefined;
    });
    await processAgentJob(same.db, job, {
      now: () => NOW,
      sendText: h.sendText,
    });
    expect(h.sendText).toHaveBeenCalledTimes(1);
    // The notice doesn't take a reply slot: the AI already paused this thread.
    expect(
      same.queries.some((q) => q.table === 'rpc:claim_ai_reply_slot')
    ).toBe(false);

    h.sendText.mockClear();
    convReads = 0;
    const moved = world((q) => {
      if (
        q.table === 'ai_agent_runs' &&
        q.op === 'select' &&
        q.filters.id === 'run-1'
      )
        return handoffRun;
      if (q.table === 'conversations') {
        convReads += 1;
        return {
          data:
            convReads === 1
              ? { assigned_agent_id: null, ai_autoreply_disabled: false }
              : { assigned_agent_id: 'rep-9' },
        };
      }
      return undefined;
    });
    await processAgentJob(moved.db, job, {
      now: () => NOW,
      sendText: h.sendText,
    });
    expect(h.sendText).not.toHaveBeenCalled();
    expect(runUpdates(moved.queries)).toContainEqual({
      send_blocked_reason: 'the thread changed hands after the handoff',
    });
  });
});

describe('one reply per message', () => {
  const args = {
    accountId: 'acc',
    conversationId: 'conv',
    contactId: 'contact',
    configOwnerUserId: 'owner',
    inboundMessageId: 'wamid.1',
  };

  it('reports live when this chat is in the live rollout, so the one-shot bot stands down', async () => {
    const { db } = world();
    expect(await enqueueAgentDraftIfEnabled(db, args, NOW)).toBe('live');
  });

  it('reports draft when the chat is outside the rollout or sending is off', async () => {
    const outside = world((q) =>
      q.table === 'ai_agent_settings'
        ? { data: { ...liveRow, live_percent: 0 } }
        : undefined
    );
    expect(await enqueueAgentDraftIfEnabled(outside.db, args, NOW)).toBe(
      'draft'
    );
    const off = world();
    delete process.env.AI_AGENT_SEND_ENABLED;
    expect(await enqueueAgentDraftIfEnabled(off.db, args, NOW)).toBe('draft');
  });

  it('never goes live for a rep-owned chat, even inside the rollout', async () => {
    const owned = world((q) =>
      q.table === 'conversations'
        ? { data: { assigned_agent_id: 'rep-1', ai_autoreply_disabled: false } }
        : undefined
    );
    // The one-shot bot keeps its own rules; the agent only drafts here.
    expect(await enqueueAgentDraftIfEnabled(owned.db, args, NOW)).toBe('draft');

    h.runAgent.mockResolvedValue({ ...replied });
    await processAgentJob(owned.db, job, {
      now: () => NOW,
      sendText: h.sendText,
    });
    expect(h.runAgent.mock.calls[0][0]).toMatchObject({
      mode: 'draft',
      writesBlocked: true,
    });
    expect(h.sendText).not.toHaveBeenCalled();
    expect(
      owned.queries.some((q) => q.table === 'rpc:claim_ai_reply_slot')
    ).toBe(false);
  });
});

describe("Aigul's seat", () => {
  const SEAT = 'aigul-user';
  const seatRow = { ...liveRow, ai_seat_user_id: SEAT };
  const seatWorld = (over: (q: FakeQuery) => unknown = () => undefined) =>
    world((q) => {
      const r = over(q);
      if (r) return r;
      if (q.table === 'ai_agent_settings') return { data: seatRow };
      if (q.table === 'conversations' && q.op === 'select') {
        return {
          data: { assigned_agent_id: SEAT, ai_autoreply_disabled: false },
        };
      }
      if (q.table === 'conversations' && q.op === 'update')
        return { data: [{ id: 'conv' }] };
      if (q.table === 'rpc:claim_ai_seat_reply_slot') return { data: true };
      if (q.table === 'profiles') {
        return {
          data: [
            { user_id: SEAT, account_role: 'agent' },
            { user_id: 'rep-1', account_role: 'agent' },
          ],
        };
      }
      return undefined;
    });
  const released = (qs: FakeQuery[]) =>
    qs.find(
      (q) =>
        q.table === 'conversations' &&
        q.op === 'update' &&
        q.filters.assigned_agent_id === SEAT
    );

  it('answers its own chats live, through the seat reply slot, as Aigul', async () => {
    h.runAgent.mockResolvedValue({ ...replied });
    h.sendText.mockResolvedValue({ whatsapp_message_id: 'w-seat' });
    const { db, queries } = seatWorld();
    await processAgentJob(db, job, { now: () => NOW, sendText: h.sendText });

    expect(h.runAgent.mock.calls[0][0]).toMatchObject({
      mode: 'live',
      writesBlocked: false,
    });
    expect(
      queries.find((q) => q.table === 'rpc:claim_ai_seat_reply_slot')?.payload
    ).toEqual({
      conversation_id: 'conv',
      max_replies: 3,
      seat_user_id: SEAT,
    });
    expect(queries.some((q) => q.table === 'rpc:claim_ai_reply_slot')).toBe(
      false
    );
    expect(h.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ userId: SEAT, aiGenerated: true })
    );
    expect(released(queries)).toBeUndefined();
  });

  it('hands the chat to a human at once when sending is off', async () => {
    h.runAgent.mockResolvedValue({ ...replied, outcome: 'drafted' });
    const { db, queries } = seatWorld();
    delete process.env.AI_AGENT_SEND_ENABLED;
    const out = await processAgentJob(db, job, {
      now: () => NOW,
      sendText: h.sendText,
    });

    expect(h.runAgent.mock.calls[0][0]).toMatchObject({ mode: 'draft' });
    expect(h.sendText).not.toHaveBeenCalled();
    // The account's policy is 'queue': the chat goes to the shared inbox.
    expect(released(queries)?.payload).toMatchObject({
      assigned_agent_id: null,
    });
    const note = queries.find((q) => q.table === 'contact_notes')?.payload as {
      note_text: string;
    };
    expect(note.note_text).toContain('live replies are off right now');
    expect(note.note_text).toContain('AI draft (not sent): Иә, бар!');
    expect(out.kind === 'ran' && out.result.detail).toContain(
      'released to a human'
    );
  });

  it('keeps the chat when the customer writes again: the next job answers', async () => {
    let ran = false;
    h.runAgent.mockImplementation(async () => {
      ran = true;
      return { ...replied };
    });
    const { db, queries } = seatWorld((q) =>
      q.table === 'messages'
        ? {
            data: [
              {
                message_id: ran ? 'wamid.2' : 'wamid.1',
                content_text: 'Қазан бар ма?',
                created_at: '2026-12-02T10:00:00Z',
              },
            ],
          }
        : undefined
    );
    await processAgentJob(db, job, { now: () => NOW, sendText: h.sendText });
    expect(h.sendText).not.toHaveBeenCalled();
    expect(released(queries)).toBeUndefined();
    // Stickers and videos never count as the newer message.
    expect(
      queries
        .filter((q) => q.table === 'messages')
        .every((q) => Array.isArray(q.filters.content_type))
    ).toBe(true);
  });

  it('hands the chat to a human and tells the customer when the reply is held back', async () => {
    h.runAgent.mockResolvedValue({ ...replied });
    h.sendText.mockResolvedValue({ whatsapp_message_id: 'w-notice' });
    const { db, queries } = seatWorld((q) =>
      q.table === 'messages'
        ? {
            data: [
              {
                message_id: 'wamid.1',
                content_text: 'Скидка будет?',
                created_at: '2026-12-02T10:00:00Z',
              },
            ],
          }
        : undefined
    );
    await processAgentJob(db, job, { now: () => NOW, sendText: h.sendText });
    // Only the fixed notice goes out, never the held-back reply.
    expect(h.sendText).toHaveBeenCalledTimes(1);
    expect(h.sendText.mock.calls[0][0].text).toContain('Менеджер');
    expect(h.sendText.mock.calls[0][0].text).not.toContain('Иә, бар!');
    expect(released(queries)).toBeDefined();
    expect(
      (
        queries.find((q) => q.table === 'contact_notes')?.payload as {
          note_text: string;
        }
      ).note_text
    ).toContain('kept for a human: discount');
  });

  it('sends no notice when the send itself failed', async () => {
    h.runAgent.mockResolvedValue({ ...replied });
    h.sendText.mockRejectedValue(new Error('Meta 131047'));
    const { db, queries } = seatWorld();
    await processAgentJob(db, job, { now: () => NOW, sendText: h.sendText });
    expect(h.sendText).toHaveBeenCalledTimes(1);
    expect(released(queries)).toBeDefined();
  });

  it('reports live for its own chats only while the seat is open', async () => {
    const args = {
      accountId: 'acc',
      conversationId: 'conv',
      contactId: 'contact',
      configOwnerUserId: 'owner',
      inboundMessageId: 'wamid.1',
    };
    expect(await enqueueAgentDraftIfEnabled(seatWorld().db, args, NOW)).toBe(
      'live'
    );
    const closed = seatWorld();
    delete process.env.AI_AGENT_SEND_ENABLED;
    expect(await enqueueAgentDraftIfEnabled(closed.db, args, NOW)).toBe(
      'draft'
    );
  });
});
