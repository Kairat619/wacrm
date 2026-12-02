import OpenAI from 'openai';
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

type InputItem = OpenAI.Responses.ResponseInputItem;
type CreateParams = OpenAI.Responses.ResponseCreateParamsNonStreaming;

/** The subset of the SDK client this adapter uses (injectable in tests). */
export interface OpenAiLike {
  responses: {
    create(params: CreateParams): Promise<OpenAI.Responses.Response>;
  };
}

function toProviderError(err: unknown): AgentProviderError {
  if (err instanceof OpenAI.APIConnectionError) {
    return new AgentProviderError(
      `OpenAI connection failed: ${err.message}`,
      true
    );
  }
  if (err instanceof OpenAI.APIError) {
    const status = typeof err.status === 'number' ? err.status : null;
    return new AgentProviderError(
      `OpenAI API error ${status ?? ''}: ${err.message}`,
      isRetryableStatus(status),
      status
    );
  }
  return new AgentProviderError(
    `OpenAI call failed: ${err instanceof Error ? err.message : String(err)}`,
    false
  );
}

function toInputItem(m: AgentHistoryMessage): InputItem {
  if (typeof m.content === 'string' || m.role === 'assistant') {
    const text =
      typeof m.content === 'string'
        ? m.content
        : m.content
            .filter((p) => p.type === 'text')
            .map((p) => (p as { text: string }).text)
            .join('\n');
    return { role: m.role, content: text, type: 'message' };
  }
  return {
    role: 'user',
    type: 'message',
    content: m.content.map((part) =>
      part.type === 'text'
        ? { type: 'input_text' as const, text: part.text }
        : {
            type: 'input_image' as const,
            image_url: `data:${part.mediaType};base64,${part.data}`,
            detail: 'auto' as const,
          }
    ),
  };
}

class OpenAiSession implements AgentSession {
  private readonly input: InputItem[];
  /** Reasoning items can only be replayed with their encrypted content. */
  private readonly keepReasoning: boolean;

  constructor(
    private readonly client: OpenAiLike,
    private readonly args: AgentSessionArgs
  ) {
    this.keepReasoning = args.effort !== null;
    this.input = [
      ...args.history.map(toInputItem),
      {
        role: 'developer',
        content: `<crm_context>\n${args.contextNote}\n</crm_context>`,
        type: 'message',
      },
    ];
  }

  async send(): Promise<AgentTurn> {
    const { args } = this;
    const params: CreateParams = {
      model: args.model,
      instructions: args.system,
      input: this.input,
      tools: args.tools.map((t) => ({
        type: 'function' as const,
        name: t.name,
        description: t.description,
        strict: true,
        parameters: toWireSchema(t.inputSchema),
      })),
      tool_choice: 'auto',
      max_output_tokens: args.maxOutputTokens,
      // Nothing is kept on OpenAI's side between calls; we resend state.
      store: false,
      prompt_cache_key: args.cacheKey,
    };
    if (args.effort) {
      params.reasoning = { effort: args.effort };
      params.include = ['reasoning.encrypted_content'];
    }

    const started = Date.now();
    let res: OpenAI.Responses.Response;
    try {
      res = await this.client.responses.create(params);
    } catch (err) {
      throw toProviderError(err);
    }

    const toolCalls: AgentToolCall[] = [];
    let refused = false;
    for (const item of res.output ?? []) {
      if (item.type === 'function_call') {
        toolCalls.push({
          callId: item.call_id,
          name: item.name,
          input: item.arguments,
        });
      } else if (item.type === 'message') {
        for (const part of item.content ?? []) {
          if (part.type === 'refusal') refused = true;
        }
      }
      if (item.type === 'reasoning' && !this.keepReasoning) continue;
      this.input.push(item as InputItem);
    }

    const truncated =
      res.status === 'incomplete' &&
      res.incomplete_details?.reason === 'max_output_tokens';
    const stop: AgentStop = refused
      ? 'refusal'
      : truncated
        ? 'max_tokens'
        : toolCalls.length > 0
          ? 'tool_calls'
          : res.status === 'completed'
            ? 'final'
            : 'other';

    const usage = res.usage;
    const cached = usage?.input_tokens_details?.cached_tokens ?? 0;
    return {
      text: (res.output_text ?? '').trim(),
      toolCalls: stop === 'tool_calls' ? toolCalls : [],
      stop,
      usage: {
        // OpenAI's input_tokens includes cached ones; report uncached only.
        inputTokens: Math.max(0, (usage?.input_tokens ?? 0) - cached),
        outputTokens: usage?.output_tokens ?? 0,
        cacheReadTokens: cached,
        cacheWriteTokens: 0,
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
    for (const r of results) {
      this.input.push({
        type: 'function_call_output',
        call_id: r.callId,
        output: r.content,
      });
    }
  }
}

export function createOpenAiProvider(opts: {
  apiKey: string;
  timeoutMs: number;
  client?: OpenAiLike;
}): AgentProvider {
  const client: OpenAiLike =
    opts.client ??
    new OpenAI({ apiKey: opts.apiKey, timeout: opts.timeoutMs, maxRetries: 1 });
  return {
    name: 'openai',
    startSession: (args) => new OpenAiSession(client, args),
  };
}
