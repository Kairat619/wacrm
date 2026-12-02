import { describe, expect, it, vi } from 'vitest';
import { fakeDb } from '@/lib/ai/tools/fake-db.test-helper';
import type { AgentProvider } from '../provider';
import type { ProviderFactory, RunAgentResult } from '../run-agent';
import {
  pickCutoff,
  selectCases,
  type CaseMessage,
  type EvalCase,
} from './dataset';
import { detectLanguage, languageFits } from './language';
import { estimateCostUsd, parseTargets, runEval } from './runner';
import {
  passesPriceGate,
  scoreRun,
  summarize,
  summaryMarkdown,
} from './scoring';

vi.mock('@/lib/ai/knowledge', () => ({
  retrieveKnowledge: vi.fn(async () => []),
}));
vi.mock('@/lib/ai/config', () => ({
  loadAiConfig: vi.fn(async () => ({
    provider: 'anthropic',
    apiKey: 'acct',
    systemPrompt: 'Shop',
    handoffAgentId: null,
    embeddingsApiKey: null,
  })),
}));

describe('detectLanguage', () => {
  it('tells Kazakh, Russian, English and mixed apart', () => {
    expect(detectLanguage('Сәлеметсіз бе, қазан бар ма?')).toBe('kk');
    expect(detectLanguage('Здравствуйте, сколько стоит казан?')).toBe('ru');
    expect(detectLanguage('Hello, how much is the kazan?')).toBe('en');
    expect(detectLanguage('Привет, есть size XL в black цвете')).toBe('mixed');
    expect(detectLanguage('[Customer photo]')).toBe('unknown');
  });

  it('judges whether a reply fits', () => {
    expect(languageFits('kk', 'kk')).toBe(true);
    expect(languageFits('kk', 'ru')).toBe(false);
    expect(languageFits('ru', 'mixed')).toBe(true);
    expect(languageFits('en', 'mixed')).toBe(false);
    expect(languageFits('mixed', 'ru')).toBe(true);
    expect(languageFits('unknown', 'en')).toBe(true);
  });
});

const msg = (
  sender_type: CaseMessage['sender_type'],
  text: string | null,
  at: string,
  content_type = 'text'
): CaseMessage => ({
  sender_type,
  content_type,
  content_text: text,
  created_at: at,
});

describe('pickCutoff', () => {
  it('takes the last customer message a human answered, skipping bot replies', () => {
    const picked = pickCutoff([
      msg('customer', 'бағасы?', '1'),
      msg('agent', '45 000 ₸', '2'),
      msg('customer', 'жеткізу бар ма?', '3'),
      msg('bot', 'auto', '4'),
      msg('customer', 'рақмет', '5'),
    ]);
    expect(picked?.customer.created_at).toBe('1');
    expect(picked?.reply.content_text).toBe('45 000 ₸');
  });

  it('answers the last message of a customer burst, and needs a text reply', () => {
    const picked = pickCutoff([
      msg('customer', null, '1', 'image'),
      msg('customer', 'осы бар ма?', '2'),
      msg('agent', 'Иә, бар', '3'),
    ]);
    expect(picked?.customer.created_at).toBe('2');
    expect(
      pickCutoff([msg('customer', 'x', '1'), msg('agent', null, '2', 'image')])
    ).toBeNull();
  });
});

const evalCase = (over: Partial<EvalCase>): EvalCase => ({
  id: 'c',
  accountId: 'acc',
  conversationId: 'conv',
  contactId: 'k',
  userId: 'u',
  cutoff: '2026-12-01T10:00:00Z',
  language: 'ru',
  kind: 'text',
  reference: 'ref',
  ...over,
});

describe('selectCases', () => {
  it('keeps photos and voice notes represented, then fills with recent cases', () => {
    const all = [
      ...Array.from({ length: 10 }, (_, i) =>
        evalCase({ id: `t${i}`, cutoff: `2026-12-0${(i % 9) + 1}` })
      ),
      evalCase({ id: 'img', kind: 'image', cutoff: '2026-01-01' }),
      evalCase({ id: 'voice', kind: 'voice', cutoff: '2026-01-02' }),
      evalCase({ id: 'kk', language: 'kk', cutoff: '2026-01-03' }),
    ];
    const chosen = selectCases(all, 6).map((c) => c.id);
    expect(chosen).toHaveLength(6);
    expect(chosen).toEqual(expect.arrayContaining(['img', 'voice', 'kk']));
  });
});

const result = (over: Partial<RunAgentResult>): RunAgentResult => ({
  outcome: 'drafted',
  detail: null,
  draftText: 'Казан стоит 45 000 ₸',
  provider: 'anthropic',
  model: 'claude-opus-5-5',
  rounds: 3,
  usage: [],
  costUsd: 0.01,
  latencyMs: 4000,
  runId: 'r',
  unverifiedPrices: [],
  ...over,
});

describe('scoring', () => {
  it('scores and summarizes runs per target', () => {
    const c = evalCase({ language: 'ru' });
    const scores = [
      scoreRun(c, 'opus', result({})),
      scoreRun(
        c,
        'opus',
        result({
          outcome: 'handoff',
          draftText: 'Менеджер ответит',
          latencyMs: 8000,
        })
      ),
      scoreRun(
        c,
        'haiku',
        result({
          draftText: 'Қазанның бағасы 40 000 ₸, қанша керек?',
          unverifiedPrices: [40000],
          costUsd: null,
        })
      ),
      scoreRun(c, 'haiku', result({ outcome: 'error', draftText: null })),
    ];
    expect(scores[2]).toMatchObject({
      pricesGrounded: false,
      languageMatch: false,
    });
    expect(scores[3]).toMatchObject({
      completed: false,
      hasDraft: false,
      languageMatch: null,
    });

    const rows = summarize(scores);
    expect(rows.find((r) => r.target === 'opus')).toMatchObject({
      runs: 2,
      completed: '100%',
      handoffRate: '50%',
      pricesGrounded: '100%',
      languageMatch: '100%',
      totalCostUsd: '0.02',
    });
    expect(rows.find((r) => r.target === 'haiku')).toMatchObject({
      completed: '50%',
      pricesGrounded: '50%',
      totalCostUsd: '≥0.01',
    });
    expect(passesPriceGate(scores, 'opus')).toBe(true);
    expect(passesPriceGate(scores, 'haiku')).toBe(false);
    expect(summaryMarkdown(rows)).toContain('| opus | 2 | 100% |');
  });
});

describe('parseTargets and estimateCostUsd', () => {
  it('parses provider:model@effort and requires a key', () => {
    expect(
      parseTargets('anthropic:claude-opus-5-5@low, openai:gpt-x', {
        anthropic: 'a',
        openai: 'o',
      })
    ).toEqual([
      {
        label: 'anthropic:claude-opus-5-5@low',
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        effort: 'low',
        apiKey: 'a',
      },
      {
        label: 'openai:gpt-x',
        provider: 'openai',
        model: 'gpt-x',
        effort: null,
        apiKey: 'o',
      },
    ]);
    expect(() => parseTargets('openai:gpt-x', {})).toThrow(/no API key/);
    expect(() => parseTargets('gemini:x', { anthropic: 'a' })).toThrow(
      /bad target/
    );
  });

  it('estimates known models and flags unknown ones', () => {
    const targets = parseTargets('anthropic:claude-opus-5-5,openai:gpt-x', {
      anthropic: 'a',
      openai: 'o',
    });
    const est = estimateCostUsd(100, targets);
    expect(est.perTarget[0].usd).toBeGreaterThan(1);
    expect(est.perTarget[1].usd).toBeNull();
    expect(est.totalUsd).toBeNull();
  });
});

describe('runEval', () => {
  it('replays each case at its cutoff in eval mode, tagged, with no CRM writes', async () => {
    const sessions: unknown[] = [];
    const factory: ProviderFactory = (name): AgentProvider => ({
      name,
      startSession(args) {
        sessions.push(args);
        return {
          send: async () => ({
            text: 'Здравствуйте!',
            toolCalls: [],
            stop: 'final',
            usage: {
              inputTokens: 10,
              outputTokens: 5,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            },
            requestId: null,
            model: 'claude-opus-5-5',
            latencyMs: 1,
          }),
          addToolResults() {},
        };
      },
    });
    const { db, queries } = fakeDb((q) => {
      if (q.table === 'messages')
        return {
          data: [
            {
              id: 'm',
              sender_type: 'customer',
              content_type: 'text',
              content_text: 'Сколько стоит?',
              media_id: null,
              media_type: null,
            },
          ],
        };
      if (q.table === 'ai_agent_runs' && q.op === 'insert')
        return { data: { id: 'run' } };
      return { data: null };
    });
    const records = await runEval({
      db,
      cases: [evalCase({ id: 'case-1', cutoff: '2026-11-30T09:00:00Z' })],
      targets: parseTargets('anthropic:claude-opus-5-5@low', {
        anthropic: 'k',
      }),
      evalSet: 'pilot-1',
      deps: { providerFactory: factory, transcribe: null },
    });
    expect(records).toHaveLength(1);
    expect(records[0].score).toMatchObject({
      caseId: 'case-1',
      outcome: 'drafted',
      languageMatch: true,
    });
    const history = queries.find((q) => q.table === 'messages');
    expect(history?.filters['created_at<=']).toBe('2026-11-30T09:00:00Z');
    const insert = queries.find(
      (q) => q.table === 'ai_agent_runs' && q.op === 'insert'
    );
    expect(insert?.payload).toMatchObject({
      mode: 'eval',
      eval_set: 'pilot-1',
      eval_case_id: 'case-1',
    });
    expect(
      queries.filter((q) => q.op !== 'select' && q.table !== 'ai_agent_runs')
    ).toHaveLength(0);
  });
});
