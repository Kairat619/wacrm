import type { SupabaseClient } from '@supabase/supabase-js';
import type { AgentSettings } from '@/lib/ai/agent/settings';
import type { CustomerTurn } from './photo-confirm';
import type { ObjectSchema } from './schema';

/** A price/stock result the agent is allowed to quote, recorded for audit. */
export interface QuoteRecord {
  productId: string;
  variantId: string | null;
  sku: string;
  price: number | null;
  currency: string;
  inStock: boolean | null;
  availableQuantity: number | null;
  stockQuotable: boolean;
  asOf: string;
  source: string;
}

export interface ToolCallRecord {
  name: string;
  input: unknown;
  ok: boolean;
  output?: unknown;
  error?: ToolError;
  durationMs: number;
}

/** Mutable per-run state shared by every tool call in one agent run. */
export interface RunState {
  quotes: QuoteRecord[];
  toolCalls: ToolCallRecord[];
  notesWritten: number;
  handedOff: boolean;
}

export function newRunState(): RunState {
  return { quotes: [], toolCalls: [], notesWritten: 0, handedOff: false };
}

export interface ToolContext {
  /** Service-role client. Every query is still scoped to `accountId`. */
  db: SupabaseClient;
  accountId: string;
  conversationId: string;
  contactId: string;
  /** Owner of the account's WhatsApp config; `user_id` for rows we insert. */
  configOwnerUserId: string;
  settings: Pick<
    AgentSettings,
    'leadsPipelineId' | 'leadsStageId' | 'allowedStageIds' | 'assignmentPolicy'
  >;
  /** ai_configs.handoff_agent_id, used by the `handoff_agent` policy. */
  handoffAgentId: string | null;
  /**
   * The AI's own team seat (Aigul). A chat assigned to it counts as
   * unowned for handoff, and the seat is never picked as the human.
   */
  aiSeatUserId?: string | null;
  /**
   * False in draft/eval runs: write tools validate and look things up,
   * then report what they would have done without changing anything.
   */
  allowWrites: boolean;
  /** What the customer sent since our last message. */
  customerTurn?: CustomerTurn;
  now: () => Date;
  fetchImpl: typeof fetch;
  state: RunState;
}

export type ToolErrorCode =
  | 'invalid_input'
  | 'unknown_tool'
  | 'not_found'
  | 'not_configured'
  | 'not_allowed'
  | 'live_data_unavailable'
  | 'already_pending'
  | 'limit_reached'
  | 'internal';

export interface ToolError {
  code: ToolErrorCode;
  /** Written for the model: what happened and what to do instead. */
  message: string;
}

export type ToolResult =
  { ok: true; data: Record<string, unknown> } | { ok: false; error: ToolError };

export function toolError(code: ToolErrorCode, message: string): ToolResult {
  return { ok: false, error: { code, message } };
}

export function toolOk(data: Record<string, unknown>): ToolResult {
  return { ok: true, data };
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: ObjectSchema;
  /** `write` tools change CRM data and honour `allowWrites`. */
  kind: 'read' | 'write';
}

export interface AgentTool extends ToolDefinition {
  execute: (
    input: Record<string, unknown>,
    ctx: ToolContext
  ) => Promise<ToolResult>;
}
