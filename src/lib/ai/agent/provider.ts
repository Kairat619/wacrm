import type { AgentEffort, AgentProviderName } from './settings';
import type { PropertySchema } from '@/lib/ai/tools/schema';
import type { ToolDefinition } from '@/lib/ai/tools/types';

/**
 * Provider-neutral contract between the agent loop and one LLM provider.
 * Each adapter keeps the provider's own conversation state (Claude content
 * blocks incl. thinking, OpenAI output items) inside its session, so the
 * loop never edits or re-encodes earlier turns: it only appends.
 */

export type AgentContentPart =
  | { type: 'text'; text: string }
  | {
      type: 'image';
      /** image/jpeg | image/png | image/webp | image/gif */
      mediaType: string;
      /** Base64 without a data: prefix. */
      data: string;
    };

export interface AgentHistoryMessage {
  role: 'user' | 'assistant';
  /** Plain text, or text + image parts (customer photos, Phase 4). */
  content: string | AgentContentPart[];
}

/** The text of a history message, images left out. */
export function historyText(message: AgentHistoryMessage): string {
  if (typeof message.content === 'string') return message.content;
  return message.content
    .filter(
      (p): p is Extract<AgentContentPart, { type: 'text' }> => p.type === 'text'
    )
    .map((p) => p.text)
    .join('\n');
}

export interface AgentToolCall {
  /** Provider's id for this call (Claude tool_use id / OpenAI call_id). */
  callId: string;
  name: string;
  /** Parsed object or raw JSON string; validated by the registry. */
  input: unknown;
}

export interface AgentToolResult {
  callId: string;
  /** JSON string returned to the model. */
  content: string;
  isError: boolean;
}

export type AgentStop =
  'final' | 'tool_calls' | 'refusal' | 'max_tokens' | 'other';

export interface AgentUsage {
  /** Uncached input tokens (cache reads/writes are counted separately). */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface AgentTurn {
  text: string;
  toolCalls: AgentToolCall[];
  stop: AgentStop;
  usage: AgentUsage;
  requestId: string | null;
  /** Model that actually served the turn (may differ after a fallback). */
  model: string;
  latencyMs: number;
}

export interface AgentSessionArgs {
  model: string;
  /** Stable instructions: identical across runs so prompt caches hit. */
  system: string;
  /** Per-run operator context (CRM facts, knowledge). Not customer text. */
  contextNote: string;
  history: AgentHistoryMessage[];
  tools: ToolDefinition[];
  effort: AgentEffort | null;
  maxOutputTokens: number;
  timeoutMs: number;
  /** Stable per-account key for provider-side prompt caching. */
  cacheKey: string;
}

export interface AgentSession {
  send(): Promise<AgentTurn>;
  addToolResults(results: AgentToolResult[]): void;
}

export interface AgentProvider {
  name: AgentProviderName;
  startSession(args: AgentSessionArgs): AgentSession;
}

/** Thrown by adapters. `retryable` drives fallback and job retry. */
export class AgentProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status: number | null = null
  ) {
    super(message);
    this.name = 'AgentProviderError';
  }
}

export function isRetryableStatus(status: number | null | undefined): boolean {
  return (
    status == null ||
    status === 408 ||
    status === 409 ||
    status === 429 ||
    status >= 500
  );
}

// ------------------------------------------------------------------
// Tool schemas on the wire
// ------------------------------------------------------------------

const DROPPED_KEYS = new Set([
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'maxItems',
]);

function hint(schema: Record<string, unknown>): string {
  const parts: string[] = [];
  if (schema.minLength != null) parts.push(`min ${schema.minLength} chars`);
  if (schema.maxLength != null) parts.push(`max ${schema.maxLength} chars`);
  if (schema.minimum != null) parts.push(`min ${schema.minimum}`);
  if (schema.maximum != null) parts.push(`max ${schema.maximum}`);
  if (schema.maxItems != null) parts.push(`max ${schema.maxItems} items`);
  return parts.length ? `(${parts.join(', ')})` : '';
}

/**
 * The schema as sent to a provider's strict tool mode. Strict modes don't
 * accept length/number limits, so those move into the description as a
 * hint; `validateToolInput` still enforces them server-side.
 */
export function toWireSchema(schema: PropertySchema): Record<string, unknown> {
  const src = schema as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(src)) {
    if (DROPPED_KEYS.has(key)) continue;
    if (key === 'properties' && value && typeof value === 'object') {
      out.properties = Object.fromEntries(
        Object.entries(value as Record<string, PropertySchema>).map(
          ([k, v]) => [k, toWireSchema(v)]
        )
      );
    } else if (key === 'items' && value && typeof value === 'object') {
      out.items = toWireSchema(value as PropertySchema);
    } else if (key === 'enum' || key === 'required') {
      out[key] = [...(value as readonly string[])];
    } else if (key === 'type' && Array.isArray(value)) {
      out.type = [...value];
    } else {
      out[key] = value;
    }
  }
  const h = hint(src);
  if (h) {
    out.description = src.description ? `${src.description} ${h}` : h;
  }
  return out;
}
