import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDb, type FakeQuery } from '@/lib/ai/tools/fake-db.test-helper';
import {
  AgentProviderError,
  type AgentProvider,
  type AgentSessionArgs,
  type AgentToolResult,
  type AgentTurn,
} from './provider';
import {
  crmWritesAllowed,
  runAgent,
  type ProviderFactory,
  type RunAgentInput,
} from './run-agent';
import type { AgentSettings } from './settings';

vi.mock('@/lib/ai/knowledge', () => ({
  retrieveKnowledge: vi.fn(async () => ['Delivery in Almaty takes 1–2 days.']),
}));

const PID = '8010f633-a75d-4bc9-9581-d07e5382c4c1';

const settings = (over: Partial<AgentSettings> = {}): AgentSettings => ({
  accountId: 'acc',
  mode: 'draft',
  provider: 'anthropic',
  model: null,
  lightModel: null,
  apiKey: null,
  effort: 'low',
  fallback: null,
  maxToolRounds: 3,
  dailyBudgetUsd: null,
  leadsPipelineId: 'pipe',
  leadsStageId: 'stage',
  allowedStageIds: [],
  assignmentPolicy: 'queue',
  crmWritesEnabled: false,
  live: {
    percent: 0,
    schedule: 'after_hours',
    businessHoursStart: 9,
    businessHoursEnd: 19,
  },
  aiSeatUserId: null,
  ...over,
});

function input(
  db: RunAgentInput['db'],
  over: Partial<RunAgentInput> = {}
): RunAgentInput {
  return {
    db,
    accountId: 'acc',
    conversationId: 'conv',
    contactId: 'contact',
    configOwnerUserId: 'owner',
    settings: settings(),
    aiConfig: {
      provider: 'anthropic',
      apiKey: 'sk-ant',
      systemPrompt: 'We sell kazans.',
      handoffAgentId: null,
      embeddingsApiKey: null,
    },
    mode: 'draft',
    ...over,
  };
}

const usage = {
  inputTokens: 1000,
  outputTokens: 100,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

function turn(over: Partial<AgentTurn>): AgentTurn {
  return {
    text: '',
    toolCalls: [],
    stop: 'final',
    usage,
    requestId: 'req',
    model: 'claude-opus-5-5',
    latencyMs: 5,
    ...over,
  };
}

/** A scripted provider: returns the given turns in order, records results. */
function scripted(turns: (AgentTurn | Error)[]) {
  const sent: AgentSessionArgs[] = [];
  const results: AgentToolResult[][] = [];
  const factoryCalls: string[] = [];
  const factory: ProviderFactory = (name) => {
    factoryCalls.push(name);
    const provider: AgentProvider = {
      name,
      startSession(args) {
        sent.push(args);
        return {
          async send() {
            const next = turns.shift();
            if (!next) throw new Error('script exhausted');
            if (next instanceof Error) throw next;
            return next;
          },
          addToolResults(r) {
            results.push(r);
          },
        };
      },
    };
    return provider;
  };
  return { factory, sent, results, factoryCalls };
}

function db(extra: (q: FakeQuery) => unknown = () => undefined) {
  return fakeDb((q) => {
    const r = extra(q);
    if (r) return r as never;
    if (q.table === 'messages') {
      return {
        data: [
          {
            sender_type: 'customer',
            content_text: 'Қазан 32 литр қанша тұрады?',
          },
        ],
      };
    }
    if (q.table === 'contacts') return { data: { name: 'Айгерим' } };
    if (q.table === 'ai_agent_runs' && q.op === 'insert')
      return { data: { id: 'run-1' } };
    return { data: [] };
  });
}

const storeFetch = vi.fn(async (url: string | URL | Request) => {
  const u = String(url);
  const body = u.endsWith('/stock')
    ? { product_id: PID, available_quantity: 0, in_stock: false }
    : u.includes('/products?q=')
      ? { items: [{ id: PID, sku: 'CL32', name: 'Қазан 32 л', price: 45000 }] }
      : {
          id: PID,
          sku: 'CL32',
          name: 'Қазан 32 л',
          price: 45000,
          currency: 'KZT',
          variants: [],
        };
  return new Response(JSON.stringify(body), { status: 200 });
}) as unknown as typeof fetch;

beforeEach(() => {
  delete process.env.SHARAPAT_STOCK_IS_LIVE;
  process.env.SHARAPAT_CATALOG_URL = 'https://store.test/api';
});

afterEach(() => {
  delete process.env.SHARAPAT_CATALOG_URL;
});

describe('crmWritesAllowed', () => {
  it('writes in draft only when the account enabled CRM writes, never in eval or when blocked', () => {
    const off = settings();
    const on = settings({ crmWritesEnabled: true });
    expect(crmWritesAllowed({ mode: 'draft', settings: off })).toBe(false);
    expect(crmWritesAllowed({ mode: 'draft', settings: on })).toBe(true);
    expect(crmWritesAllowed({ mode: 'eval', settings: on })).toBe(false);
    expect(crmWritesAllowed({ mode: 'live', settings: off })).toBe(true);
    expect(
      crmWritesAllowed({ mode: 'draft', settings: on, writesBlocked: true })
    ).toBe(false);
  });
});

describe('runAgent with CRM writes on', () => {
  it('creates the lead for real while the reply stays a draft', async () => {
    const { factory } = scripted([
      turn({
        stop: 'tool_calls',
        toolCalls: [
          {
            callId: 'l',
            name: 'create_or_update_lead',
            input: {
              title: 'Қазан 32 л',
              product_ids: [],
              quantity: 1,
              variant: null,
              city: 'Алматы',
              delivery_needed: true,
              purchase_timing: null,
              notes: null,
              lead_quality: 'warm',
            },
          },
        ],
      }),
      turn({ text: 'Жазып алдым!' }),
    ]);
    const { db: d, queries } = db((q) =>
      q.table === 'deals' && q.op === 'insert'
        ? { data: { id: 'deal-1' } }
        : undefined
    );
    const r = await runAgent(
      input(d, { settings: settings({ crmWritesEnabled: true }) }),
      { providerFactory: factory }
    );
    expect(r.outcome).toBe('drafted');
    const insert = queries.find(
      (q) => q.table === 'deals' && q.op === 'insert'
    );
    expect(insert?.payload).toMatchObject({
      stage_id: 'stage',
      conversation_id: 'conv',
      status: 'open',
    });
  });
});

describe('runAgent', () => {
  it('runs tools, drafts a grounded reply and records the run', async () => {
    const { factory, sent, results } = scripted([
      turn({
        stop: 'tool_calls',
        toolCalls: [
          {
            callId: 'c1',
            name: 'search_products',
            input: { query: 'қазан 32' },
          },
        ],
      }),
      turn({
        stop: 'tool_calls',
        toolCalls: [
          {
            callId: 'c2',
            name: 'get_stock_and_price',
            input: { product_id: PID, variant_id: null, quantity: null },
          },
        ],
      }),
      turn({ text: 'Қазан 32 л — 45 000 ₸. Қай қалаға жеткізу керек?' }),
    ]);
    const { db: d, queries } = db();
    const r = await runAgent(input(d), {
      providerFactory: factory,
      fetchImpl: storeFetch,
    });

    expect(r).toMatchObject({
      outcome: 'drafted',
      rounds: 3,
      detail: null,
      runId: 'run-1',
      unverifiedPrices: [],
    });
    expect(r.draftText).toContain('45 000 ₸');
    expect(r.model).toBe('claude-opus-5-5');
    // Opus 5.5: 3 turns × (1000 in × $4 + 100 out × $20) / 1M
    expect(r.costUsd).toBeCloseTo(0.018, 6);

    expect(sent[0].system).toContain('We sell kazans.');
    expect(sent[0].contextNote).toContain('Айгерим');
    expect(sent[0].contextNote).toContain('Delivery in Almaty');
    expect(sent[0].cacheKey).toBe('wacrm-agent-acc');
    expect(JSON.parse(results[1][0].content)).toMatchObject({
      price: 45000,
      stock_quotable: false,
    });

    const row = queries.find(
      (q) => q.table === 'ai_agent_runs' && q.op === 'insert'
    );
    expect(row?.payload).toMatchObject({
      mode: 'draft',
      outcome: 'drafted',
      prompt_version: 'sales-v6',
      provider: 'anthropic',
    });
    expect((row?.payload as { quotes: unknown[] }).quotes).toHaveLength(1);
    // Draft mode never writes to the CRM.
    expect(
      queries.some((q) => q.op !== 'select' && q.table !== 'ai_agent_runs')
    ).toBe(false);
  });

  it('flags a price no tool returned', async () => {
    const { factory } = scripted([
      turn({ text: 'Бүгін 40 000 ₸ жеңілдікпен!' }),
    ]);
    const r = await runAgent(input(db().db), { providerFactory: factory });
    expect(r.unverifiedPrices).toEqual([40000]);
    expect(r.detail).toBe('unverified_price:40000');
  });

  it('treats a refusal as a handoff', async () => {
    const { factory } = scripted([turn({ stop: 'refusal' })]);
    const r = await runAgent(input(db().db), { providerFactory: factory });
    expect(r).toMatchObject({
      outcome: 'handoff',
      detail: 'model refused',
      draftText: null,
    });
  });

  it('reports a handoff when the model called handoff_to_human', async () => {
    const { factory } = scripted([
      turn({
        stop: 'tool_calls',
        toolCalls: [
          {
            callId: 'h',
            name: 'handoff_to_human',
            input: {
              reason: 'ready_to_buy',
              summary: 'Wants to pay now',
              suggested_next_action: 'Send Kaspi',
            },
          },
        ],
      }),
      turn({ text: 'Менеджер жақында жазады.' }),
    ]);
    const { db: d } = db((q) =>
      q.table === 'conversations'
        ? { data: { assigned_agent_id: null } }
        : undefined
    );
    const r = await runAgent(input(d), { providerFactory: factory });
    expect(r.outcome).toBe('handoff');
  });

  it('stops at the tool round limit', async () => {
    const loop = () =>
      turn({
        stop: 'tool_calls',
        toolCalls: [{ callId: 'x', name: 'get_contact', input: {} }],
      });
    const { factory } = scripted([loop(), loop(), loop(), loop(), loop()]);
    const r = await runAgent(
      input(db().db, { settings: settings({ maxToolRounds: 2 }) }),
      { providerFactory: factory }
    );
    expect(r).toMatchObject({
      outcome: 'limit',
      rounds: 3,
      detail: 'tool round limit (2)',
    });
  });

  it('falls back to the second provider when the first call fails', async () => {
    const { factory, factoryCalls } = scripted([
      new AgentProviderError('overloaded', true, 529),
      turn({ text: 'Hello', model: 'gpt-test' }),
    ]);
    const r = await runAgent(
      input(db().db, {
        settings: settings({
          fallback: { provider: 'openai', model: 'gpt-test', apiKey: 'sk-oa' },
        }),
      }),
      { providerFactory: factory }
    );
    expect(factoryCalls).toEqual(['anthropic', 'openai']);
    expect(r).toMatchObject({
      outcome: 'drafted',
      provider: 'openai',
      model: 'gpt-test',
    });
    // No known price for the fallback model → cost unknown, not zero.
    expect(r.costUsd).toBeNull();
  });

  it('does not fall back on a non-retryable error', async () => {
    const { factory, factoryCalls } = scripted([
      new AgentProviderError('bad key', false, 401),
    ]);
    const r = await runAgent(
      input(db().db, {
        settings: settings({
          fallback: { provider: 'openai', model: 'gpt-test', apiKey: 'k' },
        }),
      }),
      { providerFactory: factory }
    );
    expect(factoryCalls).toEqual(['anthropic']);
    expect(r).toMatchObject({ outcome: 'error', detail: 'bad key' });
  });

  it('refuses to run past the daily budget', async () => {
    const { factory, factoryCalls } = scripted([]);
    const { db: d } = db((q) =>
      q.table === 'ai_agent_runs' && q.op === 'select'
        ? { data: [{ cost_usd: '3.10' }, { cost_usd: 2 }] }
        : undefined
    );
    const r = await runAgent(
      input(d, { settings: settings({ dailyBudgetUsd: 5 }) }),
      { providerFactory: factory }
    );
    expect(r).toMatchObject({
      outcome: 'limit',
      detail: 'daily budget reached ($5.10)',
    });
    expect(factoryCalls).toEqual([]);
  });

  it('needs a key for the chosen provider and a model for OpenAI', async () => {
    const noKey = await runAgent(
      input(db().db, {
        settings: settings({ provider: 'openai', model: 'gpt-x' }),
      }),
      { providerFactory: scripted([]).factory }
    );
    expect(noKey).toMatchObject({
      outcome: 'error',
      detail: 'no openai API key',
    });
    const noModel = await runAgent(
      input(db().db, {
        settings: settings({ provider: 'openai', apiKey: 'k' }),
      }),
      { providerFactory: scripted([]).factory }
    );
    expect(noModel).toMatchObject({
      outcome: 'error',
      detail: 'no model configured for openai',
    });
  });

  it('skips when the conversation has no text', async () => {
    const { db: d } = db((q) =>
      q.table === 'messages' ? { data: [] } : undefined
    );
    const r = await runAgent(input(d), {
      providerFactory: scripted([]).factory,
    });
    expect(r.outcome).toBe('skipped');
  });
});
