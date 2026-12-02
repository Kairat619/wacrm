import Anthropic from '@anthropic-ai/sdk';
import {
  AgentProviderError,
  isRetryableStatus,
  toWireSchema,
  type AgentProvider,
  type AgentSession,
  type AgentSessionArgs,
  type AgentStop,
  type AgentToolCall,
  type AgentHistoryMessage,
  type AgentToolResult,
  type AgentTurn,
} from '../provider';

type MessageParam = Anthropic.Beta.BetaMessageParam;
type CreateParams = Anthropic.Beta.MessageCreateParamsNonStreaming;

/**
 * Models that accept the server-side refusal fallback (`fallbacks:
 * "default"`). On a policy decline the API re-runs the turn on a fallback
 * model inside the same call. Other models (e.g. Haiku) get no fallback;
 * a refusal there becomes a handoff in the agent loop.
 */
const SERVER_FALLBACK_MODELS = new Set([
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-opus-5',
  'claude-fable-5-1',
  'claude-fable-5-2',
]);
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** The subset of the SDK client this adapter uses (injectable in tests). */
export interface AnthropicLike {
  beta: {
    messages: {
      create(params: CreateParams): Promise<Anthropic.Beta.BetaMessage>;
    };
  };
}

type ContentBlock = Anthropic.Beta.BetaContentBlockParam;

function toBlocks(
  content: AgentHistoryMessage['content']
): string | ContentBlock[] {
  if (typeof content === 'string') return content;
  return content.map((part): ContentBlock =>
    part.type === 'text'
      ? { type: 'text', text: part.text }
      : {
          type: 'image',
          source: {
            type: 'base64',
            media_type: part.mediaType as
              'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif',
            data: part.data,
          },
        }
  );
}

function asBlockArray(content: MessageParam['content']): ContentBlock[] {
  return typeof content === 'string'
    ? [{ type: 'text', text: content }]
    : (content as ContentBlock[]);
}

function toMessages(args: AgentSessionArgs): MessageParam[] {
  const history = [...args.history];
  // The first message must come from the user.
  while (history.length && history[0].role !== 'user') history.shift();
  const messages: MessageParam[] = history.map((m) => ({
    role: m.role,
    content: toBlocks(m.content),
  }));
  const note = {
    type: 'text' as const,
    text: `<crm_context>\n${args.contextNote}\n</crm_context>`,
  };
  const last = messages[messages.length - 1];
  if (last && last.role === 'user') {
    last.content = [...asBlockArray(last.content), note];
  } else {
    messages.push({ role: 'user', content: [note] });
  }
  return messages;
}

function mapStop(reason: string | null | undefined): AgentStop {
  switch (reason) {
    case 'tool_use':
      return 'tool_calls';
    case 'end_turn':
    case 'stop_sequence':
      return 'final';
    case 'refusal':
      return 'refusal';
    case 'max_tokens':
      return 'max_tokens';
    default:
      return 'other';
  }
}

function toProviderError(err: unknown): AgentProviderError {
  if (err instanceof Anthropic.APIConnectionError) {
    return new AgentProviderError(
      `Claude connection failed: ${err.message}`,
      true
    );
  }
  if (err instanceof Anthropic.APIError) {
    const status = typeof err.status === 'number' ? err.status : null;
    return new AgentProviderError(
      `Claude API error ${status ?? ''}: ${err.message}`,
      isRetryableStatus(status),
      status
    );
  }
  return new AgentProviderError(
    `Claude call failed: ${err instanceof Error ? err.message : String(err)}`,
    false
  );
}

class AnthropicSession implements AgentSession {
  private readonly messages: MessageParam[];

  constructor(
    private readonly client: AnthropicLike,
    private readonly args: AgentSessionArgs
  ) {
    this.messages = toMessages(args);
  }

  async send(): Promise<AgentTurn> {
    const { args } = this;
    const params: CreateParams = {
      model: args.model,
      max_tokens: args.maxOutputTokens,
      // Top-level breakpoint: caches tools + system + history so later
      // rounds of the same run (and repeat runs) read from cache.
      cache_control: { type: 'ephemeral' },
      system: args.system,
      messages: this.messages,
      tools: args.tools.map((t) => ({
        name: t.name,
        description: t.description,
        strict: true,
        input_schema: toWireSchema(
          t.inputSchema
        ) as Anthropic.Beta.BetaTool.InputSchema,
      })),
      // Forced tool choice is rejected on current models; steer by prompt.
      tool_choice: { type: 'auto' },
    };
    if (args.effort) params.output_config = { effort: args.effort };
    if (SERVER_FALLBACK_MODELS.has(args.model)) {
      params.betas = [FALLBACK_BETA];
      params.fallbacks = 'default';
    }

    const started = Date.now();
    let res: Anthropic.Beta.BetaMessage;
    try {
      res = await this.client.beta.messages.create(params);
    } catch (err) {
      throw toProviderError(err);
    }

    // Append the whole content unchanged (thinking, tool_use, fallback
    // blocks): never edit earlier turns.
    this.messages.push({ role: 'assistant', content: res.content });

    const stop = mapStop(res.stop_reason);
    const toolCalls: AgentToolCall[] = [];
    const text: string[] = [];
    for (const block of res.content) {
      if (block.type === 'text') text.push(block.text);
      else if (block.type === 'tool_use') {
        toolCalls.push({
          callId: block.id,
          name: block.name,
          input: block.input,
        });
      }
    }
    const usage = res.usage;
    return {
      text: text.join('').trim(),
      // A refused or truncated turn's tool calls may be cut off: never run them.
      toolCalls: stop === 'tool_calls' ? toolCalls : [],
      stop,
      usage: {
        inputTokens: usage?.input_tokens ?? 0,
        outputTokens: usage?.output_tokens ?? 0,
        cacheReadTokens: usage?.cache_read_input_tokens ?? 0,
        cacheWriteTokens: usage?.cache_creation_input_tokens ?? 0,
      },
      requestId:
        (res as unknown as { _request_id?: string | null })._request_id ??
        res.id ??
        null,
      model: res.model ?? args.model,
      latencyMs: Date.now() - started,
    };
  }

  addToolResults(results: AgentToolResult[]): void {
    if (results.length === 0) return;
    // All results of one turn go back in a single user message.
    this.messages.push({
      role: 'user',
      content: results.map((r) => ({
        type: 'tool_result' as const,
        tool_use_id: r.callId,
        content: r.content,
        is_error: r.isError,
      })),
    });
  }
}

export function createAnthropicProvider(opts: {
  apiKey: string;
  timeoutMs: number;
  client?: AnthropicLike;
}): AgentProvider {
  const client: AnthropicLike =
    opts.client ??
    new Anthropic({
      apiKey: opts.apiKey,
      timeout: opts.timeoutMs,
      maxRetries: 1,
    });
  return {
    name: 'anthropic',
    startSession: (args) => new AnthropicSession(client, args),
  };
}
