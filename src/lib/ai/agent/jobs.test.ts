import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeDb, type FakeQuery } from '@/lib/ai/tools/fake-db.test-helper';
import {
  claimAgentJobs,
  enqueueAgentDraftIfEnabled,
  processAgentJob,
  type AgentJobRow,
} from './jobs';

const h = vi.hoisted(() => ({ runAgent: vi.fn() }));
vi.mock('./run-agent', () => ({ runAgent: h.runAgent }));
vi.mock('@/lib/ai/config', () => ({
  loadAiConfig: vi.fn(async () => ({
    provider: 'anthropic',
    apiKey: 'k',
    systemPrompt: null,
    handoffAgentId: null,
    embeddingsApiKey: null,
  })),
}));

const settingsRow = {
  account_id: 'acc',
  agent_mode: 'draft',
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

afterEach(() => {
  delete process.env.AI_AGENT_ENABLED;
  h.runAgent.mockReset();
});

const args = {
  accountId: 'acc',
  conversationId: 'conv',
  contactId: 'contact',
  configOwnerUserId: 'owner',
  inboundMessageId: 'wamid.1',
};

describe('enqueueAgentDraftIfEnabled', () => {
  it('does nothing, and touches no table, while the flag is off', async () => {
    const { db, queries } = fakeDb(() => ({ data: settingsRow }));
    expect(await enqueueAgentDraftIfEnabled(db, args)).toBe('none');
    expect(queries).toHaveLength(0);
  });

  it('queues one job per inbound message when on and no human owns the thread', async () => {
    process.env.AI_AGENT_ENABLED = 'true';
    const { db, queries } = fakeDb((q) =>
      q.table === 'ai_agent_settings'
        ? { data: settingsRow }
        : q.table === 'conversations'
          ? { data: { assigned_agent_id: null, ai_autoreply_disabled: false } }
          : {}
    );
    expect(await enqueueAgentDraftIfEnabled(db, args)).toBe('draft');
    const insert = queries.find((q) => q.table === 'ai_agent_jobs');
    expect(insert?.payload).toMatchObject({
      inbound_message_id: 'wamid.1',
      conversation_id: 'conv',
    });
    // The customer replied, so their pending follow-up is cancelled.
    const cancel = queries.find((q) => q.table === 'ai_followups');
    expect(cancel).toMatchObject({
      op: 'update',
      payload: { status: 'cancelled', cancel_reason: 'customer_replied' },
      filters: { conversation_id: 'conv', status: 'pending' },
    });
  });

  it('still drafts for threads a human owns or the AI paused, and never throws', async () => {
    process.env.AI_AGENT_ENABLED = 'true';
    for (const conv of [
      { assigned_agent_id: 'rep', ai_autoreply_disabled: false },
      { assigned_agent_id: null, ai_autoreply_disabled: true },
    ]) {
      const owned = fakeDb((q) =>
        q.table === 'ai_agent_settings' ? { data: settingsRow } : { data: conv }
      );
      expect(await enqueueAgentDraftIfEnabled(owned.db, args)).toBe('draft');
      expect(owned.queries.some((q) => q.table === 'ai_agent_jobs')).toBe(true);
    }
    const broken = fakeDb((q) =>
      q.table === 'ai_agent_settings'
        ? { data: settingsRow }
        : q.table === 'conversations'
          ? { data: { assigned_agent_id: null, ai_autoreply_disabled: false } }
          : { error: { message: 'db down' } }
    );
    expect(await enqueueAgentDraftIfEnabled(broken.db, args)).toBe('none');
  });
});

describe('claimAgentJobs', () => {
  it('claims only rows its conditional update wins', async () => {
    let updates = 0;
    const { db, queries } = fakeDb((q) => {
      if (q.op === 'select' && q.filters.status === 'running')
        return { data: [] };
      if (q.op === 'select') {
        return {
          data: [
            { id: 'a', conversation_id: 'c1' },
            { id: 'b', conversation_id: 'c2' },
          ],
        };
      }
      updates += 1;
      // Another worker took 'b' between listing and claiming.
      return { data: updates === 1 ? [{ ...job, id: 'a' }] : [] };
    });
    const claimed = await claimAgentJobs(
      db,
      'w1',
      2,
      new Date('2026-12-02T10:00:00Z')
    );
    expect(claimed.map((j) => j.id)).toEqual(['a']);
    const update = queries.find((q) => q.op === 'update');
    expect(update?.payload).toMatchObject({
      status: 'running',
      locked_by: 'w1',
      locked_until: '2026-12-02T10:05:00.000Z',
    });
  });

  it('runs one job per conversation at a time', async () => {
    const claimedIds: string[] = [];
    const { db } = fakeDb((q) => {
      if (q.op === 'select' && q.filters.status === 'running') {
        return { data: [{ conversation_id: 'busy' }] };
      }
      if (q.op === 'select') {
        return {
          data: [
            { id: 'a', conversation_id: 'busy' },
            { id: 'b', conversation_id: 'c1' },
            { id: 'c', conversation_id: 'c1' },
            { id: 'd', conversation_id: 'c2' },
          ],
        };
      }
      claimedIds.push(String(q.filters.id));
      return { data: [{ ...job, id: q.filters.id }] };
    });
    const claimed = await claimAgentJobs(db, 'w1', 5);
    // 'a': its conversation already has a running job; 'c': same as 'b'.
    expect(claimed.map((j) => j.id)).toEqual(['b', 'd']);
    expect(claimedIds).toEqual(['b', 'd']);
  });
});

describe('earlier-attempt write guard', () => {
  it('blocks writes on a retry when an earlier attempt wrote', async () => {
    h.runAgent.mockResolvedValue({ outcome: 'drafted', detail: null });
    process.env.AI_AGENT_ENABLED = 'true';
    const { db } = fakeDb((q) => {
      if (q.table === 'conversations') {
        return {
          data: { assigned_agent_id: null, ai_autoreply_disabled: false },
        };
      }
      if (q.table === 'messages') return { data: [{ message_id: 'wamid.1' }] };
      if (q.table === 'ai_agent_settings') return { data: settingsRow };
      if (q.table === 'ai_agent_runs') {
        return {
          data: [
            {
              tool_calls: [
                { name: 'search_products', ok: true, output: {} },
                {
                  name: 'create_or_update_lead',
                  ok: true,
                  output: { lead_id: 'd1', created: true },
                },
              ],
            },
          ],
        };
      }
      return {};
    });
    await processAgentJob(db, { ...job, attempts: 1 });
    expect(h.runAgent.mock.calls[0][0]).toMatchObject({ writesBlocked: true });
  });

  it('allows writes when earlier attempts only ran dry or read', async () => {
    h.runAgent.mockResolvedValue({ outcome: 'drafted', detail: null });
    const { db } = fakeDb((q) =>
      q.table === 'ai_agent_runs'
        ? {
            data: [
              {
                tool_calls: [
                  {
                    name: 'add_conversation_note',
                    ok: true,
                    output: { dry_run: true },
                  },
                ],
              },
            ],
          }
        : q.table === 'conversations'
          ? { data: { assigned_agent_id: null, ai_autoreply_disabled: false } }
          : q.table === 'messages'
            ? { data: [{ message_id: 'wamid.1' }] }
            : q.table === 'ai_agent_settings'
              ? { data: settingsRow }
              : {}
    );
    process.env.AI_AGENT_ENABLED = 'true';
    await processAgentJob(db, { ...job, attempts: 1 });
    expect(h.runAgent.mock.calls[0][0]).toMatchObject({ writesBlocked: false });
  });
});

describe('processAgentJob', () => {
  function jobDb(over: (q: FakeQuery) => unknown = () => undefined) {
    process.env.AI_AGENT_ENABLED = 'true';
    return fakeDb((q) => {
      const r = over(q);
      if (r) return r as never;
      if (q.table === 'conversations')
        return {
          data: { assigned_agent_id: null, ai_autoreply_disabled: false },
        };
      if (q.table === 'messages') return { data: [{ message_id: 'wamid.1' }] };
      if (q.table === 'ai_agent_settings') return { data: settingsRow };
      return {};
    });
  }

  it('drafts for the rep, with CRM writes blocked, when a rep owns the chat', async () => {
    h.runAgent.mockResolvedValue({ outcome: 'drafted', detail: null });
    const { db, queries } = jobDb((q) =>
      q.table === 'conversations'
        ? { data: { assigned_agent_id: 'rep', ai_autoreply_disabled: false } }
        : undefined
    );
    const out = await processAgentJob(db, job);
    expect(out.kind).toBe('ran');
    expect(h.runAgent.mock.calls[0][0]).toMatchObject({
      mode: 'draft',
      writesBlocked: true,
    });
    expect(queries.find((q) => q.op === 'update')?.payload).toMatchObject({
      status: 'done',
    });
  });

  it('skips when a newer customer message arrived', async () => {
    const { db } = jobDb((q) =>
      q.table === 'messages' ? { data: [{ message_id: 'wamid.2' }] } : undefined
    );
    expect(await processAgentJob(db, job)).toEqual({
      kind: 'skipped',
      reason: 'a newer message arrived',
    });
  });

  it('always runs in draft mode, and retries an errored run', async () => {
    h.runAgent.mockResolvedValue({ outcome: 'error', detail: 'overloaded' });
    const { db, queries } = jobDb((q) =>
      q.table === 'ai_agent_settings'
        ? { data: { ...settingsRow, agent_mode: 'live' } }
        : undefined
    );
    await processAgentJob(db, job, {
      now: () => new Date('2026-12-02T10:00:00Z'),
    });
    expect(h.runAgent.mock.calls[0][0]).toMatchObject({
      mode: 'draft',
      jobId: 'job-1',
    });
    expect(queries.find((q) => q.op === 'update')?.payload).toMatchObject({
      status: 'retrying',
      attempts: 1,
      next_attempt_at: '2026-12-02T10:00:30.000Z',
    });
  });

  it('marks the job failed after the last attempt', async () => {
    h.runAgent.mockResolvedValue({ outcome: 'error', detail: 'x' });
    const { db, queries } = jobDb();
    await processAgentJob(db, { ...job, attempts: 2 });
    expect(queries.find((q) => q.op === 'update')?.payload).toMatchObject({
      status: 'failed',
      attempts: 3,
    });
  });
});
