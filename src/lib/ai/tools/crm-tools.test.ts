import { describe, expect, it } from 'vitest';
import {
  AI_BLOCK_END,
  AI_BLOCK_START,
  addConversationNote,
  createFollowupTask,
  createOrUpdateLead,
  handoffToHuman,
  leadValue,
  mergeLeadBlock,
  setContactName,
  updateDealStage,
} from './crm-tools';
import type { QuoteRecord } from './types';
import {
  fakeDb,
  type FakeQuery,
  type FakeResponse,
} from './fake-db.test-helper';
import { newRunState, type ToolContext } from './types';

const NOW = new Date('2026-12-02T10:00:00Z');
const STAGE_A = '11111111-1111-1111-1111-111111111111';
const STAGE_B = '22222222-2222-2222-2222-222222222222';

function ctx(
  respond: (q: FakeQuery) => FakeResponse,
  over: Partial<ToolContext> = {}
) {
  const { db, queries } = fakeDb(respond);
  const c: ToolContext = {
    db,
    accountId: 'acc',
    conversationId: 'conv',
    contactId: 'contact',
    configOwnerUserId: 'owner',
    settings: {
      leadsPipelineId: 'pipe',
      leadsStageId: STAGE_A,
      allowedStageIds: [STAGE_B],
      assignmentPolicy: 'handoff_agent',
    },
    handoffAgentId: 'rep-1',
    allowWrites: true,
    now: () => NOW,
    fetchImpl: fetch,
    state: newRunState(),
    ...over,
  };
  return { c, queries };
}

const writes = (qs: FakeQuery[]) => qs.filter((q) => q.op !== 'select');

const leadInput = {
  title: 'Қазан ×2',
  product_ids: ['p1'],
  quantity: 2,
  variant: null,
  city: 'Алматы',
  delivery_needed: true,
  purchase_timing: null,
  notes: null,
  lead_quality: 'hot' as const,
};

describe('leadValue', () => {
  const q = (productId: string, price: number | null): QuoteRecord => ({
    productId,
    variantId: null,
    sku: productId,
    price,
    currency: 'KZT',
    inStock: null,
    availableQuantity: null,
    stockQuotable: false,
    asOf: 'now',
    source: 'store-bff',
  });

  it('sums quoted prices times quantity, using the latest quote', () => {
    expect(
      leadValue(['a', 'b'], 2, [q('a', 100), q('b', 50), q('a', 120)])
    ).toBe(340);
    expect(leadValue(['a'], null, [q('a', 100)])).toBe(100);
  });

  it('is null unless every product has a quoted price', () => {
    expect(leadValue(['a', 'b'], 1, [q('a', 100)])).toBeNull();
    expect(leadValue(['a'], 1, [q('a', null)])).toBeNull();
    expect(leadValue([], 1, [q('a', 100)])).toBeNull();
  });

  it('is stored on the created deal', async () => {
    const { c, queries } = ctx((qq) => {
      if (qq.table === 'deals' && qq.op === 'select') return { data: [] };
      if (qq.table === 'deals' && qq.op === 'insert')
        return { data: { id: 'd' } };
      return {};
    });
    c.state.quotes.push(q('p1', 45000));
    await createOrUpdateLead.execute({ ...leadInput, product_ids: ['p1'] }, c);
    expect(
      writes(queries).find((w) => w.table === 'deals')?.payload
    ).toMatchObject({ value: 90000 });
  });
});

describe('mergeLeadBlock', () => {
  const block = `${AI_BLOCK_START}\nQuantity: 2\n${AI_BLOCK_END}`;

  it('appends to rep notes without touching them', () => {
    expect(mergeLeadBlock('Called, wants red', block)).toBe(
      `Called, wants red\n\n${block}`
    );
  });

  it('replaces only the previous AI block', () => {
    const before = `rep top\n${AI_BLOCK_START}\nold\n${AI_BLOCK_END}\nrep bottom`;
    expect(mergeLeadBlock(before, block)).toBe(`rep top\n${block}\nrep bottom`);
  });
});

describe('create_or_update_lead', () => {
  it('creates a deal in the configured pipeline, linked to the conversation', async () => {
    const { c, queries } = ctx((q) => {
      if (q.table === 'deals' && q.op === 'select') return { data: [] };
      if (q.table === 'accounts') return { data: { default_currency: 'KZT' } };
      if (q.table === 'deals' && q.op === 'insert')
        return { data: { id: 'deal-1' } };
      return {};
    });
    const r = await createOrUpdateLead.execute(leadInput, c);
    expect(r).toEqual({ ok: true, data: { lead_id: 'deal-1', created: true } });
    const insert = writes(queries).find((w) => w.table === 'deals')!;
    expect(insert.payload).toMatchObject({
      account_id: 'acc',
      pipeline_id: 'pipe',
      stage_id: STAGE_A,
      conversation_id: 'conv',
      contact_id: 'contact',
      currency: 'KZT',
      status: 'open',
    });
    expect((insert.payload as { notes: string }).notes).toContain(
      'City: Алматы'
    );
  });

  it('updates the open deal instead of creating a duplicate', async () => {
    const { c, queries } = ctx((q) =>
      q.table === 'deals' && q.op === 'select'
        ? {
            data: [
              {
                id: 'deal-1',
                pipeline_id: 'pipe',
                stage_id: STAGE_A,
                notes: 'rep note',
              },
            ],
          }
        : {}
    );
    const r = await createOrUpdateLead.execute(leadInput, c);
    expect(r).toEqual({
      ok: true,
      data: { lead_id: 'deal-1', created: false },
    });
    const w = writes(queries).filter((x) => x.table === 'deals');
    expect(w).toHaveLength(1);
    expect(w[0].op).toBe('update');
    expect(
      (w[0].payload as { notes: string }).notes.startsWith('rep note')
    ).toBe(true);
  });

  it('refuses to create when no pipeline is configured', async () => {
    const { c } = ctx(() => ({ data: [] }), {
      settings: {
        leadsPipelineId: null,
        leadsStageId: null,
        allowedStageIds: [],
        assignmentPolicy: 'queue',
      },
    });
    const r = await createOrUpdateLead.execute(leadInput, c);
    expect(!r.ok && r.error.code).toBe('not_configured');
  });

  it('writes nothing in dry-run mode', async () => {
    const { c, queries } = ctx(() => ({ data: [] }), { allowWrites: false });
    const r = await createOrUpdateLead.execute(leadInput, c);
    expect(r.ok && r.data.dry_run).toBe(true);
    expect(writes(queries)).toHaveLength(0);
  });

  it('turns a database error into an internal tool error', async () => {
    const { c } = ctx(() => ({ error: { message: 'boom' } }));
    const r = await createOrUpdateLead.execute(leadInput, c);
    expect(!r.ok && r.error.code).toBe('internal');
  });
});

describe('set_contact_name', () => {
  it('never overwrites an existing name', async () => {
    const { c, queries } = ctx(() => ({ data: { name: 'Айгерим' } }));
    const r = await setContactName.execute({ name: 'Aigerim' }, c);
    expect(r.ok && r.data.saved).toBe(false);
    expect(writes(queries)).toHaveLength(0);
  });

  it('fills an empty name', async () => {
    const { c, queries } = ctx(() => ({ data: { name: null } }));
    await setContactName.execute({ name: 'Aigerim' }, c);
    expect(writes(queries)[0]).toMatchObject({
      table: 'contacts',
      payload: { name: 'Aigerim' },
    });
  });
});

describe('add_conversation_note', () => {
  it('writes one note per run', async () => {
    const { c, queries } = ctx(() => ({}));
    const input = {
      summary: 'Wants a 32 l kazan',
      customer_intent: 'price_check',
      verified_product_facts: ['45 000 ₸'],
    };
    expect((await addConversationNote.execute(input, c)).ok).toBe(true);
    const second = await addConversationNote.execute(input, c);
    expect(!second.ok && second.error.code).toBe('limit_reached');
    expect(writes(queries)).toHaveLength(1);
    expect(
      (writes(queries)[0].payload as { note_text: string }).note_text
    ).toContain('• 45 000 ₸');
  });
});

describe('update_deal_stage', () => {
  const openDeal = {
    data: [
      { id: 'deal-1', pipeline_id: 'pipe', stage_id: STAGE_A, notes: null },
    ],
  };

  it('rejects stages outside the allow-list', async () => {
    const { c } = ctx(() => openDeal);
    const r = await updateDealStage.execute(
      { stage_id: STAGE_A.replace('1', '3') },
      c
    );
    expect(!r.ok && r.error.code).toBe('not_allowed');
  });

  it('rejects an allowed stage from another pipeline', async () => {
    const { c } = ctx((q) =>
      q.table === 'pipeline_stages'
        ? { data: { pipeline_id: 'other' } }
        : openDeal
    );
    const r = await updateDealStage.execute({ stage_id: STAGE_B }, c);
    expect(!r.ok && r.error.code).toBe('not_allowed');
  });

  it('moves the deal when allowed', async () => {
    const { c, queries } = ctx((q) =>
      q.table === 'pipeline_stages'
        ? { data: { pipeline_id: 'pipe' } }
        : openDeal
    );
    const r = await updateDealStage.execute({ stage_id: STAGE_B }, c);
    expect(r.ok && r.data.changed).toBe(true);
    expect(writes(queries)[0].payload).toEqual({ stage_id: STAGE_B });
  });
});

describe('create_followup_task', () => {
  it('schedules relative to now', async () => {
    const { c, queries } = ctx(() => ({}));
    const r = await createFollowupTask.execute(
      { due_in_hours: 24, task_type: 'check_in', note: 'Ask about size' },
      c
    );
    expect(r.ok && r.data.scheduled_at).toBe('2026-12-03T10:00:00.000Z');
    expect(writes(queries)[0].table).toBe('ai_followups');
  });

  it('reports an existing pending follow-up', async () => {
    const { c } = ctx(() => ({
      error: { code: '23505', message: 'duplicate' },
    }));
    const r = await createFollowupTask.execute(
      { due_in_hours: 24, task_type: 'check_in', note: 'Ask about size' },
      c
    );
    expect(!r.ok && r.error.code).toBe('already_pending');
  });
});

describe('handoff_to_human', () => {
  const input = {
    reason: 'ready_to_buy',
    summary: 'Wants 2 kazans',
    suggested_next_action: 'Send Kaspi link',
  };

  it('pauses the AI and assigns the configured handoff rep', async () => {
    const { c, queries } = ctx((q) =>
      q.table === 'conversations' && q.op === 'select'
        ? { data: { assigned_agent_id: null } }
        : {}
    );
    const r = await handoffToHuman.execute(input, c);
    expect(r.ok && r.data).toMatchObject({ handed_off: true, assigned: true });
    expect(writes(queries)[0].payload).toMatchObject({
      ai_autoreply_disabled: true,
      assigned_agent_id: 'rep-1',
    });
    expect(c.state.handedOff).toBe(true);
  });

  it('leaves the rep a handoff packet and cancels pending follow-ups', async () => {
    const { c, queries } = ctx((q) => {
      if (q.table === 'conversations' && q.op === 'select') {
        return { data: { assigned_agent_id: null } };
      }
      if (q.table === 'deals') {
        return {
          data: [
            {
              id: 'deal-7',
              pipeline_id: 'pipe',
              stage_id: STAGE_A,
              notes: null,
            },
          ],
        };
      }
      return {};
    });
    c.state.quotes.push({
      productId: 'p1',
      variantId: null,
      sku: 'CL32',
      price: 45000,
      currency: 'KZT',
      inStock: null,
      availableQuantity: null,
      stockQuotable: false,
      asOf: '2026-12-02T10:00:00.000Z',
      source: 'store-bff',
    });
    await handoffToHuman.execute(input, c);
    const note = writes(queries).find((q) => q.table === 'contact_notes');
    const text = (note?.payload as { note_text: string }).note_text;
    expect(text).toContain('AI handoff: ready to buy');
    expect(text).toContain('Suggested next step: Send Kaspi link');
    expect(text).toContain('Lead: deal-7');
    expect(text).toContain('• CL32: 45000 KZT, stock not confirmed');
    expect(
      writes(queries).find((q) => q.table === 'ai_followups')?.payload
    ).toMatchObject({
      status: 'cancelled',
      cancel_reason: 'human_takeover',
    });
  });

  it('writes no packet in dry-run mode', async () => {
    const { c, queries } = ctx(
      (q) =>
        q.table === 'conversations'
          ? { data: { assigned_agent_id: null } }
          : {},
      { allowWrites: false }
    );
    await handoffToHuman.execute(input, c);
    expect(writes(queries)).toHaveLength(0);
  });

  it('moves a chat off the AI seat to a human, never back to the seat', async () => {
    const SEAT = 'aigul-user';
    const { c, queries } = ctx(
      (q) => {
        if (q.table === 'conversations' && q.op === 'select') {
          return { data: { assigned_agent_id: SEAT } };
        }
        if (q.table === 'profiles') {
          return {
            data: [
              { user_id: SEAT, account_role: 'agent' },
              { user_id: 'rep-2', account_role: 'agent' },
            ],
          };
        }
        if (q.table === 'ai_agent_runs') return { count: 0 };
        return {};
      },
      {
        aiSeatUserId: SEAT,
        settings: {
          leadsPipelineId: null,
          leadsStageId: null,
          allowedStageIds: [],
          assignmentPolicy: 'round_robin',
        },
      }
    );
    const r = await handoffToHuman.execute(input, c);
    expect(r.ok && r.data).toMatchObject({ assigned_to: 'rep-2' });
    expect(writes(queries)[0].payload).toMatchObject({
      ai_autoreply_disabled: true,
      assigned_agent_id: 'rep-2',
    });
  });

  it('never replaces a human who already owns the thread', async () => {
    const { c, queries } = ctx((q) =>
      q.table === 'conversations' && q.op === 'select'
        ? { data: { assigned_agent_id: 'rep-9' } }
        : {}
    );
    await handoffToHuman.execute(input, c);
    expect(writes(queries)[0].payload).not.toHaveProperty('assigned_agent_id');
  });

  it('rotates through admins and agents under round_robin', async () => {
    const { c, queries } = ctx(
      (q) => {
        if (q.table === 'conversations' && q.op === 'select')
          return { data: { assigned_agent_id: null } };
        if (q.table === 'profiles') {
          return {
            data: [
              { user_id: 'b', account_role: 'agent' },
              { user_id: 'a', account_role: 'admin' },
              { user_id: 'o', account_role: 'owner' },
            ],
          };
        }
        if (q.table === 'ai_agent_runs') return { count: 3 };
        return {};
      },
      {
        settings: {
          leadsPipelineId: null,
          leadsStageId: null,
          allowedStageIds: [],
          assignmentPolicy: 'round_robin',
        },
      }
    );
    await handoffToHuman.execute(input, c);
    // pool is [a, b]; turn 3 -> b
    expect(writes(queries)[0].payload).toMatchObject({
      assigned_agent_id: 'b',
    });
  });
});

describe('lead quality (night-shift triage)', () => {
  it('saves the verdict and a one-line summary for the morning handover', async () => {
    const { c, queries } = ctx((q) =>
      q.table === 'deals' && q.op === 'select'
        ? { data: [] }
        : q.table === 'deals'
          ? { data: { id: 'deal-1' } }
          : {}
    );
    await createOrUpdateLead.execute({ ...leadInput, lead_quality: 'warm' }, c);
    const triage = writes(queries).find((w) => w.table === 'ai_lead_triage');
    expect(triage?.payload).toMatchObject({
      conversation_id: 'conv',
      account_id: 'acc',
      quality: 'warm',
    });
    const summary = (triage?.payload as { summary: string }).summary;
    expect(summary).toContain('Lead quality: warm');
    expect(summary).toContain('City: Алматы');
    expect(summary).not.toContain('[AI lead summary]');
  });

  it('saves nothing in dry-run mode', async () => {
    const { c, queries } = ctx(() => ({ data: [] }), { allowWrites: false });
    await createOrUpdateLead.execute(leadInput, c);
    expect(writes(queries).some((w) => w.table === 'ai_lead_triage')).toBe(
      false
    );
  });
});
