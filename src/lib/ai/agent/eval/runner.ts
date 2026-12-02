import type { SupabaseClient } from '@supabase/supabase-js';
import { loadAiConfig } from '@/lib/ai/config';
import type { AiConfig } from '@/lib/ai/types';
import { modelPrice } from '../model-config';
import { runAgent, type RunAgentDeps } from '../run-agent';
import type {
  AgentEffort,
  AgentProviderName,
  AgentSettings,
} from '../settings';
import type { EvalCase } from './dataset';
import { scoreRun, type RunScore } from './scoring';

/**
 * Runs eval cases against one or more provider/model targets. Every run
 * uses mode `eval`: CRM tools are dry runs and nothing is ever sent. Runs
 * are saved to ai_agent_runs tagged with the eval set and case id.
 * Calls real models: each run costs money.
 */

export interface EvalTarget {
  label: string;
  provider: AgentProviderName;
  model: string;
  effort: AgentEffort | null;
  apiKey: string;
}

/**
 * "anthropic:claude-opus-5-5@low,openai:gpt-x" → targets. Keys come from
 * `keys` (env) by provider; a target without a key is an error.
 */
export function parseTargets(
  spec: string,
  keys: Partial<Record<AgentProviderName, string>>
): EvalTarget[] {
  return spec
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((item) => {
      const m = item.match(
        /^(anthropic|openai):([^@]+)(?:@(low|medium|high))?$/
      );
      if (!m)
        throw new Error(`bad target "${item}" (use provider:model[@effort])`);
      const provider = m[1] as AgentProviderName;
      const apiKey = keys[provider];
      if (!apiKey)
        throw new Error(`no API key for ${provider} (target ${item})`);
      return {
        label: item,
        provider,
        model: m[2],
        effort: (m[3] as AgentEffort | undefined) ?? null,
        apiKey,
      };
    });
}

/** Rough per-run token profile: ~3 model calls, tools + prompt cached after the first. */
const EST = {
  firstInput: 9_000,
  laterUncached: 1_500,
  laterCached: 9_000,
  output: 600,
  rounds: 3,
};

export function estimateCostUsd(
  cases: number,
  targets: EvalTarget[]
): {
  perTarget: { label: string; usd: number | null }[];
  totalUsd: number | null;
} {
  const perTarget = targets.map((t) => {
    const p = modelPrice(t.model);
    if (!p) return { label: t.label, usd: null };
    const perRun =
      (EST.firstInput * p.input +
        (EST.rounds - 1) *
          (EST.laterUncached * p.input + EST.laterCached * p.cacheRead) +
        EST.rounds * EST.output * p.output) /
      1_000_000;
    return { label: t.label, usd: perRun * cases };
  });
  const known = perTarget.every((t) => t.usd !== null);
  return {
    perTarget,
    totalUsd: known ? perTarget.reduce((a, t) => a + (t.usd ?? 0), 0) : null,
  };
}

export interface EvalRecord {
  score: RunScore;
  runId: string | null;
  draftText: string | null;
  detail: string | null;
}

function evalSettings(accountId: string, t: EvalTarget): AgentSettings {
  return {
    accountId,
    mode: 'draft',
    provider: t.provider,
    model: t.model,
    lightModel: null,
    apiKey: t.apiKey,
    effort: t.effort,
    fallback: null,
    maxToolRounds: 5,
    dailyBudgetUsd: null,
    leadsPipelineId: null,
    leadsStageId: null,
    allowedStageIds: [],
    assignmentPolicy: 'queue',
    crmWritesEnabled: false,
    // Eval never sends.
    live: {
      percent: 0,
      schedule: 'after_hours',
      businessHoursStart: 9,
      businessHoursEnd: 19,
    },
    aiSeatUserId: null,
  };
}

export async function runEval(args: {
  db: SupabaseClient;
  cases: EvalCase[];
  targets: EvalTarget[];
  evalSet: string;
  concurrency?: number;
  deps?: RunAgentDeps;
  onRecord?: (r: EvalRecord) => void | Promise<void>;
}): Promise<EvalRecord[]> {
  const configs = new Map<string, AiConfig | null>();
  const aiConfigFor = async (accountId: string) => {
    if (!configs.has(accountId)) {
      configs.set(
        accountId,
        await loadAiConfig(args.db, accountId, { requireActive: false })
      );
    }
    return configs.get(accountId) ?? null;
  };

  const jobs = args.cases.flatMap((c) => args.targets.map((t) => ({ c, t })));
  const out: EvalRecord[] = [];
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const { c, t } = jobs[next++];
      const cfg = await aiConfigFor(c.accountId);
      const result = await runAgent(
        {
          db: args.db,
          accountId: c.accountId,
          conversationId: c.conversationId,
          contactId: c.contactId,
          configOwnerUserId: c.userId,
          settings: evalSettings(c.accountId, t),
          aiConfig: {
            provider: t.provider,
            apiKey: t.apiKey,
            systemPrompt: cfg?.systemPrompt ?? null,
            handoffAgentId: cfg?.handoffAgentId ?? null,
            embeddingsApiKey: cfg?.embeddingsApiKey ?? null,
          },
          mode: 'eval',
          historyUntil: c.cutoff,
          evalSet: args.evalSet,
          evalCaseId: c.id,
        },
        args.deps
      );
      const record: EvalRecord = {
        score: scoreRun(c, t.label, result),
        runId: result.runId,
        draftText: result.draftText,
        detail: result.detail,
      };
      out.push(record);
      await args.onRecord?.(record);
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, args.concurrency ?? 2) }, () => worker())
  );
  return out;
}
