import { describe, expect, it, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import { toWireSchema, type AgentSessionArgs } from '../provider';
import { toolDefinitions } from '@/lib/ai/tools/registry';
import {
  createAnthropicProvider,
  type AnthropicLike,
} from './anthropic-messages';
import { createOpenAiProvider, type OpenAiLike } from './openai-responses';

const baseArgs = (over: Partial<AgentSessionArgs> = {}): AgentSessionArgs => ({
  model: 'claude-opus-5-5',
  system: 'SYSTEM',
  contextNote: 'Customer name on file: unknown.',
  history: [
    { role: 'assistant', content: 'stale bot greeting' },
    { role: 'user', content: 'Қазан бар ма?' },
  ],
  tools: toolDefinitions(),
  effort: 'low',
  maxOutputTokens: 1000,
  timeoutMs: 1000,
  cacheKey: 'wacrm-agent-acc',
  ...over,
});

describe('toWireSchema', () => {
  it('moves length and number limits into the description', () => {
    const wire = toWireSchema({
      type: 'object',
      properties: {
        q: {
          type: 'string',
          description: 'Query.',
          minLength: 2,
          maxLength: 80,
        },
        n: { type: ['integer', 'null'], minimum: 1, maximum: 5 },
        ids: {
          type: 'array',
          items: { type: 'string', maxLength: 3 },
          maxItems: 2,
        },
      },
      required: ['q', 'n', 'ids'],
      additionalProperties: false,
    }) as {
      properties: Record<string, Record<string, unknown>>;
      additionalProperties: boolean;
    };
    expect(wire.additionalProperties).toBe(false);
    expect(wire.properties.q).toEqual({
      type: 'string',
      description: 'Query. (min 2 chars, max 80 chars)',
    });
    expect(wire.properties.n).toEqual({
      type: ['integer', 'null'],
      description: '(min 1, max 5)',
    });
    expect(wire.properties.ids.items).toEqual({
      type: 'string',
      description: '(max 3 chars)',
    });
    expect(JSON.stringify(wire)).not.toMatch(
      /minLength|maxLength|minimum|maximum|maxItems/
    );
  });
});

function fakeAnthropic(responses: Partial<Anthropic.Beta.BetaMessage>[]) {
  const calls: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  const client: AnthropicLike = {
    beta: {
      messages: {
        create: vi.fn(async (params) => {
          // Snapshot: the adapter keeps mutating its message list.
          calls.push(JSON.parse(JSON.stringify(params)));
          return {
            id: 'msg_1',
            model: params.model,
            usage: {
              input_tokens: 100,
              output_tokens: 20,
              cache_read_input_tokens: 50,
              cache_creation_input_tokens: 0,
            },
            ...responses.shift(),
          } as Anthropic.Beta.BetaMessage;
        }),
      },
    },
  };
  return { client, calls };
}

describe('Claude adapter', () => {
  it('sends customer photos as base64 image blocks, then the CRM note', async () => {
    const { client, calls } = fakeAnthropic([
      { stop_reason: 'end_turn', content: [] },
    ]);
    await createAnthropicProvider({ apiKey: 'k', timeoutMs: 1, client })
      .startSession(
        baseArgs({
          history: [
            {
              role: 'user',
              content: [
                { type: 'image', mediaType: 'image/jpeg', data: 'QUJD' },
                { type: 'text', text: '[Customer photo] осы' },
              ],
            },
          ],
        })
      )
      .send();
    const content = calls[0].messages[0].content as { type: string }[];
    expect(content[0]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' },
    });
    expect(content[1]).toEqual({ type: 'text', text: '[Customer photo] осы' });
    expect(content[2].type).toBe('text');
    expect(JSON.stringify(content[2])).toContain('<crm_context>');
  });

  it('sends strict tools with auto choice, effort, caching and server fallback', async () => {
    const { client, calls } = fakeAnthropic([
      {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Сәлеметсіз бе!' }] as never,
      },
    ]);
    const session = createAnthropicProvider({
      apiKey: 'k',
      timeoutMs: 1000,
      client,
    }).startSession(baseArgs());
    const turn = await session.send();

    const p = calls[0];
    expect(p.tool_choice).toEqual({ type: 'auto' });
    expect(
      p.tools?.every((t) => (t as { strict?: boolean }).strict === true)
    ).toBe(true);
    expect(p.output_config).toEqual({ effort: 'low' });
    expect(p.cache_control).toEqual({ type: 'ephemeral' });
    expect(p.fallbacks).toBe('default');
    expect(p.betas).toEqual(['server-side-fallback-2026-07-01']);
    // Leading assistant turn dropped; CRM note appended to the last user turn.
    expect(p.messages[0].role).toBe('user');
    expect(JSON.stringify(p.messages[0].content)).toContain('<crm_context>');

    expect(turn).toMatchObject({
      text: 'Сәлеметсіз бе!',
      stop: 'final',
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 },
    });
  });

  it('skips server fallback on models without it', async () => {
    const { client, calls } = fakeAnthropic([
      { stop_reason: 'end_turn', content: [] },
    ]);
    await createAnthropicProvider({ apiKey: 'k', timeoutMs: 1, client })
      .startSession(baseArgs({ model: 'claude-haiku-5-5', effort: null }))
      .send();
    expect(calls[0].fallbacks).toBeUndefined();
    expect(calls[0].output_config).toBeUndefined();
  });

  it('returns tool calls, then appends content and results unchanged', async () => {
    const toolTurn = [
      { type: 'thinking', thinking: '', signature: 'sig' },
      {
        type: 'tool_use',
        id: 'tu_1',
        name: 'search_products',
        input: { query: 'қазан' },
      },
    ];
    const { client, calls } = fakeAnthropic([
      { stop_reason: 'tool_use', content: toolTurn as never },
      {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'done' }] as never,
      },
    ]);
    const session = createAnthropicProvider({
      apiKey: 'k',
      timeoutMs: 1,
      client,
    }).startSession(baseArgs());
    const first = await session.send();
    expect(first.stop).toBe('tool_calls');
    expect(first.toolCalls).toEqual([
      { callId: 'tu_1', name: 'search_products', input: { query: 'қазан' } },
    ]);

    session.addToolResults([
      { callId: 'tu_1', content: '{"count":0}', isError: false },
    ]);
    await session.send();
    const msgs = calls[1].messages;
    expect(msgs[msgs.length - 2]).toEqual({
      role: 'assistant',
      content: toolTurn,
    });
    expect(msgs[msgs.length - 1]).toEqual({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'tu_1',
          content: '{"count":0}',
          is_error: false,
        },
      ],
    });
  });

  it('never returns tool calls from a refused turn', async () => {
    const { client } = fakeAnthropic([
      {
        stop_reason: 'refusal',
        content: [
          { type: 'tool_use', id: 'x', name: 'handoff_to_human', input: {} },
        ] as never,
      },
    ]);
    const turn = await createAnthropicProvider({
      apiKey: 'k',
      timeoutMs: 1,
      client,
    })
      .startSession(baseArgs())
      .send();
    expect(turn.stop).toBe('refusal');
    expect(turn.toolCalls).toEqual([]);
  });

  it('wraps unknown failures as non-retryable provider errors', async () => {
    const client: AnthropicLike = {
      beta: {
        messages: { create: vi.fn().mockRejectedValue(new Error('boom')) },
      },
    };
    await expect(
      createAnthropicProvider({ apiKey: 'k', timeoutMs: 1, client })
        .startSession(baseArgs())
        .send()
    ).rejects.toMatchObject({ name: 'AgentProviderError', retryable: false });
  });
});

function fakeOpenAi(responses: Partial<OpenAI.Responses.Response>[]) {
  const calls: OpenAI.Responses.ResponseCreateParamsNonStreaming[] = [];
  const client: OpenAiLike = {
    responses: {
      create: vi.fn(async (params) => {
        calls.push(JSON.parse(JSON.stringify(params)));
        return {
          id: 'resp_1',
          model: params.model,
          status: 'completed',
          output_text: '',
          usage: {
            input_tokens: 120,
            output_tokens: 10,
            total_tokens: 130,
            input_tokens_details: { cached_tokens: 100 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
          ...responses.shift(),
        } as OpenAI.Responses.Response;
      }),
    },
  };
  return { client, calls };
}

describe('OpenAI adapter', () => {
  it('sends customer photos as input_image data URLs', async () => {
    const { client, calls } = fakeOpenAi([{ output: [], output_text: 'ok' }]);
    await createOpenAiProvider({ apiKey: 'k', timeoutMs: 1, client })
      .startSession(
        baseArgs({
          model: 'gpt-test',
          history: [
            {
              role: 'user',
              content: [
                { type: 'image', mediaType: 'image/png', data: 'QUJD' },
                { type: 'text', text: '[Customer photo]' },
              ],
            },
          ],
        })
      )
      .send();
    const first = (calls[0].input as { content: unknown }[])[0];
    expect(first.content).toEqual([
      {
        type: 'input_image',
        image_url: 'data:image/png;base64,QUJD',
        detail: 'auto',
      },
      { type: 'input_text', text: '[Customer photo]' },
    ]);
  });

  it('uses the Responses API with strict function tools and no server-side storage', async () => {
    const { client, calls } = fakeOpenAi([
      { output: [], output_text: 'Hello' },
    ]);
    const turn = await createOpenAiProvider({
      apiKey: 'k',
      timeoutMs: 1,
      client,
    })
      .startSession(baseArgs({ model: 'gpt-test', effort: 'low' }))
      .send();
    const p = calls[0];
    expect(p.instructions).toBe('SYSTEM');
    expect(p.store).toBe(false);
    expect(p.tool_choice).toBe('auto');
    expect(p.reasoning).toEqual({ effort: 'low' });
    expect(p.include).toEqual(['reasoning.encrypted_content']);
    expect(
      (p.tools ?? []).every((t) => (t as { strict?: boolean }).strict === true)
    ).toBe(true);
    const input = p.input as { role?: string }[];
    expect(input[input.length - 1].role).toBe('developer');
    // input_tokens includes cached ones; the adapter reports uncached only.
    expect(turn.usage).toMatchObject({ inputTokens: 20, cacheReadTokens: 100 });
    expect(turn).toMatchObject({ text: 'Hello', stop: 'final' });
  });

  it('parses function calls and sends function_call_output back', async () => {
    const { client, calls } = fakeOpenAi([
      {
        output: [
          { type: 'reasoning', id: 'rs_1', summary: [] },
          {
            type: 'function_call',
            call_id: 'call_1',
            name: 'search_products',
            arguments: '{"query":"қазан"}',
            id: 'fc_1',
            status: 'completed',
          },
        ] as never,
      },
      { output: [], output_text: 'ok' },
    ]);
    const session = createOpenAiProvider({
      apiKey: 'k',
      timeoutMs: 1,
      client,
    }).startSession(baseArgs({ model: 'gpt-test', effort: null }));
    const first = await session.send();
    expect(first.stop).toBe('tool_calls');
    expect(first.toolCalls).toEqual([
      { callId: 'call_1', name: 'search_products', input: '{"query":"қазан"}' },
    ]);
    session.addToolResults([
      { callId: 'call_1', content: '{"count":0}', isError: false },
    ]);
    await session.send();
    const input = calls[1].input as { type?: string }[];
    // Without effort there is no encrypted reasoning, so reasoning items are not replayed.
    expect(input.some((i) => i.type === 'reasoning')).toBe(false);
    expect(input.slice(-2).map((i) => i.type)).toEqual([
      'function_call',
      'function_call_output',
    ]);
  });

  it('reports refusals and truncation', async () => {
    const { client } = fakeOpenAi([
      {
        output: [
          {
            type: 'message',
            id: 'm',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'refusal', refusal: 'no' }],
          },
        ] as never,
      },
      {
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [],
      },
    ]);
    const session = createOpenAiProvider({
      apiKey: 'k',
      timeoutMs: 1,
      client,
    }).startSession(baseArgs({ model: 'gpt-test' }));
    expect((await session.send()).stop).toBe('refusal');
    expect((await session.send()).stop).toBe('max_tokens');
  });
});
