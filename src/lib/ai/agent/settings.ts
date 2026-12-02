import type { SupabaseClient } from '@supabase/supabase-js';
import { aiAgentEnabled } from '@/lib/reliability/flags';
import { decrypt } from '@/lib/whatsapp/encryption';

export type AgentMode = 'off' | 'draft' | 'live';
export type AgentProviderName = 'openai' | 'anthropic';
export type AgentEffort = 'low' | 'medium' | 'high';
export type AssignmentPolicy = 'handoff_agent' | 'round_robin' | 'queue';

export interface AgentSettings {
  accountId: string;
  mode: Exclude<AgentMode, 'off'>;
  provider: AgentProviderName;
  model: string | null;
  lightModel: string | null;
  /** Decrypted; null means "reuse ai_configs.api_key". */
  apiKey: string | null;
  effort: AgentEffort | null;
  fallback: {
    provider: AgentProviderName;
    model: string | null;
    apiKey: string;
  } | null;
  maxToolRounds: number;
  dailyBudgetUsd: number | null;
  leadsPipelineId: string | null;
  leadsStageId: string | null;
  allowedStageIds: string[];
  assignmentPolicy: AssignmentPolicy;
  /**
   * Phase 3: let the agent update the CRM (leads, notes, follow-ups,
   * handoff) while customer replies stay drafts. Migration 070; a
   * missing column reads as false.
   */
  crmWritesEnabled: boolean;
  /** Phase 6 rollout (migration 073). Missing columns → nothing goes live. */
  live: {
    percent: number;
    schedule: 'always' | 'after_hours';
    businessHoursStart: number;
    businessHoursEnd: number;
  };
  /**
   * The AI's own team seat ("Aigul", migration 074): chats assigned to
   * this user are the AI's to answer. Null: no seat.
   */
  aiSeatUserId: string | null;
}

interface Row {
  account_id: string;
  agent_mode: AgentMode;
  agent_provider: AgentProviderName;
  agent_model: string | null;
  agent_light_model: string | null;
  agent_api_key: string | null;
  agent_effort: AgentEffort | null;
  fallback_provider: AgentProviderName | null;
  fallback_model: string | null;
  fallback_api_key: string | null;
  max_tool_rounds: number;
  daily_budget_usd: number | string | null;
  leads_pipeline_id: string | null;
  leads_stage_id: string | null;
  allowed_stage_ids: string[] | null;
  assignment_policy: AssignmentPolicy;
  crm_writes_enabled?: boolean | null;
  live_percent?: number | null;
  live_schedule?: 'always' | 'after_hours' | null;
  business_hours_start?: number | null;
  business_hours_end?: number | null;
  ai_seat_user_id?: string | null;
}

/** Postgres "relation does not exist": migration 067 not applied yet. */
const UNDEFINED_TABLE = '42P01';

function decryptOrNull(value: string | null, label: string, accountId: string) {
  if (!value) return null;
  try {
    return decrypt(value);
  } catch {
    console.error(
      `[ai agent] ${label} for account ${accountId} could not be decrypted — check ENCRYPTION_KEY.`
    );
    return null;
  }
}

export function toAgentSettings(row: Row): AgentSettings | null {
  if (row.agent_mode === 'off') return null;
  const fallbackKey = decryptOrNull(
    row.fallback_api_key,
    'fallback key',
    row.account_id
  );
  const budget =
    row.daily_budget_usd == null ? null : Number(row.daily_budget_usd);
  return {
    accountId: row.account_id,
    mode: row.agent_mode,
    provider: row.agent_provider,
    model: row.agent_model,
    lightModel: row.agent_light_model,
    apiKey: decryptOrNull(row.agent_api_key, 'agent key', row.account_id),
    effort: row.agent_effort,
    fallback:
      row.fallback_provider && fallbackKey
        ? {
            provider: row.fallback_provider,
            model: row.fallback_model,
            apiKey: fallbackKey,
          }
        : null,
    maxToolRounds: row.max_tool_rounds,
    dailyBudgetUsd: Number.isFinite(budget) ? budget : null,
    leadsPipelineId: row.leads_pipeline_id,
    leadsStageId: row.leads_stage_id,
    allowedStageIds: row.allowed_stage_ids ?? [],
    assignmentPolicy: row.assignment_policy,
    crmWritesEnabled: row.crm_writes_enabled === true,
    live: {
      percent: Math.max(0, Math.min(100, Number(row.live_percent ?? 0) || 0)),
      schedule: row.live_schedule === 'always' ? 'always' : 'after_hours',
      businessHoursStart: row.business_hours_start ?? 9,
      businessHoursEnd: row.business_hours_end ?? 19,
    },
    aiSeatUserId: row.ai_seat_user_id ?? null,
  };
}

/**
 * The account's agent settings, or null when the agent must not run:
 * the global flag is off, the account has no row, its mode is `off`, or
 * migration 067 isn't applied yet. Never throws, so a caller on the
 * inbound path can't be broken by this lookup.
 */
export async function loadAgentSettings(
  db: SupabaseClient,
  accountId: string
): Promise<AgentSettings | null> {
  if (!aiAgentEnabled()) return null;
  try {
    const { data, error } = await db
      .from('ai_agent_settings')
      .select('*')
      .eq('account_id', accountId)
      .maybeSingle();
    if (error) {
      if (error.code === UNDEFINED_TABLE) {
        console.warn(
          '[ai agent] AI_AGENT_ENABLED is on but migration 067 is not applied — agent stays off.'
        );
      } else {
        console.error('[ai agent] settings lookup failed:', error.message);
      }
      return null;
    }
    return data ? toAgentSettings(data as Row) : null;
  } catch (err) {
    console.error('[ai agent] settings lookup threw:', err);
    return null;
  }
}
