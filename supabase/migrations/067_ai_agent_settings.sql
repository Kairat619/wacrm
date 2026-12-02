-- ============================================================
-- 067_ai_agent_settings
--
-- Per-account settings for the AI sales agent (tool-calling path).
-- A separate table rather than new columns on ai_configs, so
-- loadAiConfig() and the existing auto-reply / draft paths read
-- exactly what they read today, whether or not this is applied.
--
-- The agent's provider key reuses ai_configs.api_key when
-- agent_provider matches ai_configs.provider; otherwise
-- agent_api_key holds a separately encrypted key (AES-256-GCM,
-- same ENCRYPTION_KEY). fallback_* is the optional second provider.
--
-- Additive and idempotent. Nothing reads this table unless
-- AI_AGENT_ENABLED=true.
-- ============================================================
CREATE TABLE IF NOT EXISTS public.ai_agent_settings (
  account_id               uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  agent_mode               text NOT NULL DEFAULT 'off'
                             CHECK (agent_mode IN ('off', 'draft', 'live')),
  agent_provider           text NOT NULL DEFAULT 'anthropic'
                             CHECK (agent_provider IN ('openai', 'anthropic')),
  agent_model              text,
  agent_light_model        text,
  agent_api_key            text,
  agent_effort             text CHECK (agent_effort IN ('low', 'medium', 'high')),
  fallback_provider        text CHECK (fallback_provider IN ('openai', 'anthropic')),
  fallback_model           text,
  fallback_api_key         text,
  max_tool_rounds          integer NOT NULL DEFAULT 5 CHECK (max_tool_rounds BETWEEN 1 AND 10),
  daily_budget_usd         numeric(10,2) CHECK (daily_budget_usd >= 0),
  leads_pipeline_id        uuid REFERENCES public.pipelines(id) ON DELETE SET NULL,
  leads_stage_id           uuid REFERENCES public.pipeline_stages(id) ON DELETE SET NULL,
  -- Stages the agent may move a deal into (allow-list). Empty = none.
  allowed_stage_ids        uuid[] NOT NULL DEFAULT '{}',
  -- 'handoff_agent' = ai_configs.handoff_agent_id; 'round_robin' = rotate
  -- admins/agents; 'queue' = leave unassigned in the shared inbox.
  assignment_policy        text NOT NULL DEFAULT 'handoff_agent'
                             CHECK (assignment_policy IN ('handoff_agent', 'round_robin', 'queue')),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.ai_agent_settings ENABLE ROW LEVEL SECURITY;

-- Settings-class: admins read and write; the service role (webhook,
-- worker) bypasses RLS.
DROP POLICY IF EXISTS ai_agent_settings_select ON public.ai_agent_settings;
CREATE POLICY ai_agent_settings_select ON public.ai_agent_settings FOR SELECT
  USING (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS ai_agent_settings_insert ON public.ai_agent_settings;
CREATE POLICY ai_agent_settings_insert ON public.ai_agent_settings FOR INSERT
  WITH CHECK (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS ai_agent_settings_update ON public.ai_agent_settings;
CREATE POLICY ai_agent_settings_update ON public.ai_agent_settings FOR UPDATE
  USING (is_account_member(account_id, 'admin'))
  WITH CHECK (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS ai_agent_settings_delete ON public.ai_agent_settings;
CREATE POLICY ai_agent_settings_delete ON public.ai_agent_settings FOR DELETE
  USING (is_account_member(account_id, 'admin'));
