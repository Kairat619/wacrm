import type { SupabaseClient } from '@supabase/supabase-js';
import { retrieveKnowledge } from '@/lib/ai/knowledge';
import { buildAgentHistory, currentCustomerTurn } from './history';
import { createMediaLoader, type MediaLoader } from './media';
import { historyText } from './provider';
import {
  createOpenAiTranscriber,
  loadTranscriptionKey,
  openAiKeyFor,
  type Transcriber,
} from './transcribe';
import type { AiConfig } from '@/lib/ai/types';
import { executeToolCall, toolDefinitions } from '@/lib/ai/tools/registry';
import { newRunState, type ToolContext } from '@/lib/ai/tools/types';
import { agentLimits, DEFAULT_AGENT_MODEL, turnCostUsd } from './model-config';
import { unverifiedAmounts } from './price-guard';
import { isBusinessHours } from './rollout';
import {
  buildAgentSystemPrompt,
  buildContextNote,
  PROMPT_VERSION,
} from './prompt';
import {
  AgentProviderError,
  type AgentProvider,
  type AgentSessionArgs,
  type AgentToolResult,
  type AgentTurn,
} from './provider';
import { createAnthropicProvider } from './providers/anthropic-messages';
import { createOpenAiProvider } from './providers/openai-responses';
import type { AgentProviderName, AgentSettings } from './settings';

export type RunMode = 'draft' | 'live' | 'eval';

export type RunOutcome =
  'drafted' | 'replied' | 'handoff' | 'limit' | 'error' | 'skipped';

export interface RunAgentInput {
  db: SupabaseClient;
  accountId: string;
  conversationId: string;
  contactId: string;
  configOwnerUserId: string;
  settings: AgentSettings;
  aiConfig: Pick<
    AiConfig,
    | 'provider'
    | 'apiKey'
    | 'systemPrompt'
    | 'handoffAgentId'
    | 'embeddingsApiKey'
  >;
  mode: RunMode;
  jobId?: string | null;
  /** Persist the run to ai_agent_runs (default true). */
  persist?: boolean;
  /**
   * Force dry-run CRM tools, e.g. for a retried job whose earlier attempt
   * already wrote, so a retry can never duplicate a lead, note or task.
   */
  writesBlocked?: boolean;
  /** Evaluation: replay the conversation as it was at this ISO time. */
  historyUntil?: string;
  /** Evaluation: tags saved on the run (migration 072). */
  evalSet?: string;
  evalCaseId?: string;
}

/**
 * Whether CRM write tools really write in this run. `eval` never does;
 * `draft` does only when the account enabled CRM writes (Phase 3);
 * `live` always does. Customer sending is separate and not built yet.
 */
export function crmWritesAllowed(
  input: Pick<RunAgentInput, 'mode' | 'settings' | 'writesBlocked'>
): boolean {
  if (input.writesBlocked || input.mode === 'eval') return false;
  return input.mode === 'live' || input.settings.crmWritesEnabled;
}

export type ProviderFactory = (
  name: AgentProviderName,
  apiKey: string,
  timeoutMs: number
) => AgentProvider;

export interface RunAgentDeps {
  providerFactory?: ProviderFactory;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  /** Attachment bytes (default: R2 mirror, then Meta). */
  loadMedia?: MediaLoader;
  /** Voice-note transcriber; null disables, undefined uses OpenAI if keyed. */
  transcribe?: Transcriber | null;
}

export interface UsageRecord {
  round: number;
  provider: AgentProviderName;
  model: string;
  requestId: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  latencyMs: number;
  stop: AgentTurn['stop'];
}

export interface RunAgentResult {
  outcome: RunOutcome;
  detail: string | null;
  draftText: string | null;
  provider: AgentProviderName;
  model: string;
  rounds: number;
  usage: UsageRecord[];
  costUsd: number | null;
  latencyMs: number;
  runId: string | null;
  /** Money amounts in the draft that no tool result backs. */
  unverifiedPrices: number[];
}

export const defaultProviderFactory: ProviderFactory = (
  name,
  apiKey,
  timeoutMs
) =>
  name === 'anthropic'
    ? createAnthropicProvider({ apiKey, timeoutMs })
    : createOpenAiProvider({ apiKey, timeoutMs });

interface Target {
  provider: AgentProviderName;
  model: string;
  apiKey: string;
}

function primaryTarget(input: RunAgentInput): Target | string {
  const { settings, aiConfig } = input;
  const model = settings.model ?? DEFAULT_AGENT_MODEL[settings.provider];
  if (!model) return `no model configured for ${settings.provider}`;
  const apiKey =
    settings.apiKey ??
    (aiConfig.provider === settings.provider ? aiConfig.apiKey : null);
  if (!apiKey) return `no ${settings.provider} API key`;
  return { provider: settings.provider, model, apiKey };
}

function fallbackTarget(settings: AgentSettings): Target | null {
  const fb = settings.fallback;
  if (!fb) return null;
  const model = fb.model ?? DEFAULT_AGENT_MODEL[fb.provider];
  return model ? { provider: fb.provider, model, apiKey: fb.apiKey } : null;
}

async function spentTodayUsd(
  db: SupabaseClient,
  accountId: string,
  now: Date
): Promise<number> {
  const start = new Date(now);
  start.setUTCHours(0, 0, 0, 0);
  const { data, error } = await db
    .from('ai_agent_runs')
    .select('cost_usd')
    .eq('account_id', accountId)
    .gte('created_at', start.toISOString());
  if (error) throw new Error(`budget lookup failed: ${error.message}`);
  return ((data ?? []) as { cost_usd: number | string | null }[]).reduce(
    (sum, r) => sum + (Number(r.cost_usd) || 0),
    0
  );
}

async function contactName(
  db: SupabaseClient,
  accountId: string,
  contactId: string
): Promise<string | null> {
  const { data } = await db
    .from('contacts')
    .select('name')
    .eq('id', contactId)
    .eq('account_id', accountId)
    .maybeSingle();
  return (data as { name: string | null } | null)?.name ?? null;
}

function resultContent(
  result: Awaited<ReturnType<typeof executeToolCall>>
): string {
  return JSON.stringify(result.ok ? result.data : { error: result.error });
}

/**
 * One agent run for the latest customer message: build context, loop
 * model ↔ tools within limits, apply code-level checks, record the run.
 * Never sends a WhatsApp message (Phase 2 is draft-only). Never throws:
 * failures become an `error` outcome.
 */
export async function runAgent(
  input: RunAgentInput,
  deps: RunAgentDeps = {}
): Promise<RunAgentResult> {
  const now = deps.now ?? (() => new Date());
  const factory = deps.providerFactory ?? defaultProviderFactory;
  const started = now().getTime();
  const state = newRunState();
  const usage: UsageRecord[] = [];
  let cost: number | null = 0;
  let rounds = 0;

  const primary = primaryTarget(input);
  let target: Target | null = typeof primary === 'string' ? null : primary;
  const limits = agentLimits(target?.provider ?? input.settings.provider);

  const finish = async (
    outcome: RunOutcome,
    detail: string | null,
    draftText: string | null
  ): Promise<RunAgentResult> => {
    const unverifiedPrices = draftText
      ? unverifiedAmounts(draftText, state.quotes)
      : [];
    const result: RunAgentResult = {
      outcome,
      detail:
        unverifiedPrices.length > 0
          ? [detail, `unverified_price:${unverifiedPrices.join(',')}`]
              .filter(Boolean)
              .join('; ')
          : detail,
      draftText,
      provider: target?.provider ?? input.settings.provider,
      model: target?.model ?? input.settings.model ?? 'unknown',
      rounds,
      usage,
      costUsd: cost,
      latencyMs: now().getTime() - started,
      runId: null,
      unverifiedPrices,
    };
    if (input.persist !== false) {
      result.runId = await persistRun(input, result, state);
    }
    return result;
  };

  try {
    if (!target) return await finish('error', primary as string, null);

    if (input.settings.dailyBudgetUsd != null) {
      const spent = await spentTodayUsd(input.db, input.accountId, now());
      if (spent >= input.settings.dailyBudgetUsd) {
        return await finish(
          'limit',
          `daily budget reached ($${spent.toFixed(2)})`,
          null
        );
      }
    }

    // Voice notes: the dedicated transcription key from AI settings wins;
    // otherwise any OpenAI key the account already has.
    const openAiKey =
      deps.transcribe !== undefined
        ? null
        : openAiKeyFor(
            input.settings,
            input.aiConfig,
            await loadTranscriptionKey(input.db, input.accountId)
          );
    const history = await buildAgentHistory(
      input.db,
      input.conversationId,
      {
        accountId: input.accountId,
        loadMedia:
          deps.loadMedia ?? createMediaLoader(input.db, input.accountId),
        transcribe:
          deps.transcribe !== undefined
            ? deps.transcribe
            : openAiKey
              ? createOpenAiTranscriber({
                  apiKey: openAiKey,
                  timeoutMs: limits.requestTimeoutMs,
                })
              : null,
      },
      undefined,
      input.historyUntil
    );
    if (history.length === 0)
      return await finish('skipped', 'no messages', null);

    const lastCustomer = [...history].reverse().find((m) => m.role === 'user');
    const [knowledge, name] = await Promise.all([
      retrieveKnowledge(
        input.db,
        input.accountId,
        { embeddingsApiKey: input.aiConfig.embeddingsApiKey },
        lastCustomer ? historyText(lastCustomer) : ''
      ).catch(() => [] as string[]),
      contactName(input.db, input.accountId, input.contactId),
    ]);

    const ctx: ToolContext = {
      db: input.db,
      accountId: input.accountId,
      conversationId: input.conversationId,
      contactId: input.contactId,
      configOwnerUserId: input.configOwnerUserId,
      settings: input.settings,
      handoffAgentId: input.aiConfig.handoffAgentId,
      aiSeatUserId: input.settings.aiSeatUserId,
      allowWrites: crmWritesAllowed(input),
      customerTurn: currentCustomerTurn(history),
      now,
      fetchImpl: deps.fetchImpl ?? fetch,
      state,
    };

    const sessionArgs = (t: Target): AgentSessionArgs => ({
      model: t.model,
      system: buildAgentSystemPrompt(input.aiConfig.systemPrompt),
      contextNote: buildContextNote({
        now: now(),
        contactName: name,
        knowledge,
        repHours: {
          start: input.settings.live.businessHoursStart,
          end: input.settings.live.businessHoursEnd,
          online: isBusinessHours(
            now(),
            input.settings.live.businessHoursStart,
            input.settings.live.businessHoursEnd
          ),
        },
      }),
      history,
      tools: toolDefinitions(),
      effort: input.settings.effort,
      maxOutputTokens: limits.maxOutputTokens,
      timeoutMs: limits.requestTimeoutMs,
      cacheKey: `wacrm-agent-${input.accountId}`,
    });

    let session = factory(
      target.provider,
      target.apiKey,
      limits.requestTimeoutMs
    ).startSession(sessionArgs(target));
    const deadline = started + limits.runTimeoutMs;
    const maxCalls = input.settings.maxToolRounds + 1;

    while (rounds < maxCalls) {
      if (now().getTime() > deadline) {
        return await finish('limit', 'run time limit', null);
      }
      rounds += 1;

      let turn: AgentTurn;
      try {
        turn = await session.send();
      } catch (err) {
        const fb = fallbackTarget(input.settings);
        // Switch provider only before any tool ran: provider state can't be
        // carried across, and tools must not run twice.
        const canSwitch =
          err instanceof AgentProviderError &&
          err.retryable &&
          rounds === 1 &&
          fb &&
          fb.provider !== target.provider;
        if (!canSwitch || !fb) throw err;
        console.warn(
          `[ai agent] ${target.provider} failed (${(err as Error).message}); retrying on ${fb.provider}.`
        );
        target = fb;
        session = factory(
          fb.provider,
          fb.apiKey,
          limits.requestTimeoutMs
        ).startSession(sessionArgs(fb));
        turn = await session.send();
      }

      usage.push({
        round: rounds,
        provider: target.provider,
        model: turn.model,
        requestId: turn.requestId,
        ...turn.usage,
        latencyMs: turn.latencyMs,
        stop: turn.stop,
      });
      const turnCost = turnCostUsd(target.model, turn.usage);
      cost = cost === null || turnCost === null ? null : cost + turnCost;

      if (turn.stop === 'refusal') {
        return await finish('handoff', 'model refused', null);
      }
      if (turn.stop === 'max_tokens') {
        return await finish(
          'handoff',
          'output limit reached',
          turn.text || null
        );
      }
      if (turn.stop !== 'tool_calls') {
        const text = turn.text || null;
        if (state.handedOff) return await finish('handoff', null, text);
        return await finish(
          input.mode === 'live' ? 'replied' : 'drafted',
          null,
          text
        );
      }

      const results: AgentToolResult[] = [];
      for (const call of turn.toolCalls) {
        const result = await executeToolCall(call.name, call.input, ctx);
        results.push({
          callId: call.callId,
          content: resultContent(result),
          isError: !result.ok,
        });
      }
      session.addToolResults(results);

      if (cost !== null && cost > limits.maxRunCostUsd) {
        return await finish(
          'limit',
          `run cost limit ($${cost.toFixed(3)})`,
          null
        );
      }
    }
    return await finish(
      'limit',
      `tool round limit (${input.settings.maxToolRounds})`,
      null
    );
  } catch (err) {
    console.error('[ai agent] run failed:', err);
    return finish(
      'error',
      err instanceof Error ? err.message.slice(0, 300) : 'unknown error',
      null
    );
  }

  // Hoisted helper used by `finish`. Saving the audit row must never turn
  // a finished run into a failure, so it only logs.
  async function persistRun(
    inp: RunAgentInput,
    result: RunAgentResult,
    runState: typeof state
  ): Promise<string | null> {
    try {
      const { data, error } = await inp.db
        .from('ai_agent_runs')
        .insert({
          account_id: inp.accountId,
          conversation_id: inp.conversationId,
          job_id: inp.jobId ?? null,
          mode: inp.mode,
          provider: result.provider,
          model: result.model,
          prompt_version: PROMPT_VERSION,
          outcome: result.outcome,
          outcome_detail: result.detail,
          draft_text: result.draftText,
          rounds: result.rounds,
          usage: result.usage,
          tool_calls: runState.toolCalls,
          quotes: runState.quotes,
          cost_usd: result.costUsd,
          latency_ms: result.latencyMs,
          // Only on eval runs, so live/draft inserts work without 072.
          ...(inp.evalSet
            ? { eval_set: inp.evalSet, eval_case_id: inp.evalCaseId ?? null }
            : {}),
        })
        .select('id')
        .single();
      if (error) throw new Error(error.message);
      return (data as { id: string }).id;
    } catch (err) {
      console.error('[ai agent] saving run failed:', err);
      return null;
    }
  }
}
