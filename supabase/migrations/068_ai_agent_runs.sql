-- ============================================================
-- 068_ai_agent_runs
--
-- ai_agent_jobs: one queued agent run per inbound customer message
--   (unique on the Meta wamid, so a webhook retry can't run the
--   agent twice). Worker claims with a lease, like media_jobs.
--
--   pending -> running -> done
--                 |  ^
--                 v  |
--              retrying -> failed
--
-- ai_agent_runs: the audit record of one agent run: provider,
--   model, prompt version, per-round usage, every tool call with
--   inputs/outputs, outcome, and the draft text.
--
-- Additive and idempotent. Only touched when AI_AGENT_ENABLED=true.
-- ============================================================
CREATE TABLE IF NOT EXISTS public.ai_agent_jobs (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id     uuid NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  contact_id          uuid NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  inbound_message_id  text NOT NULL,
  config_owner_user_id uuid NOT NULL,
  status              text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'running', 'retrying', 'done', 'failed')),
  attempts            integer NOT NULL DEFAULT 0,
  max_attempts        integer NOT NULL DEFAULT 3,
  next_attempt_at     timestamptz NOT NULL DEFAULT now(),
  locked_by           text,
  locked_until        timestamptz,
  last_error          text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  finished_at         timestamptz,
  CONSTRAINT ai_agent_jobs_account_inbound_key UNIQUE (account_id, inbound_message_id)
);

CREATE INDEX IF NOT EXISTS idx_ai_agent_jobs_claimable
  ON public.ai_agent_jobs (next_attempt_at)
  WHERE status IN ('pending', 'retrying', 'running');

ALTER TABLE public.ai_agent_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ai_agent_jobs FROM anon, authenticated;

CREATE TABLE IF NOT EXISTS public.ai_agent_runs (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id     uuid REFERENCES public.conversations(id) ON DELETE SET NULL,
  job_id              uuid REFERENCES public.ai_agent_jobs(id) ON DELETE SET NULL,
  mode                text NOT NULL CHECK (mode IN ('draft', 'live', 'eval')),
  provider            text NOT NULL CHECK (provider IN ('openai', 'anthropic')),
  model               text NOT NULL,
  prompt_version      text NOT NULL,
  -- 'replied' | 'drafted' | 'handoff' | 'limit' | 'error' | 'skipped'
  outcome             text NOT NULL,
  outcome_detail      text,
  draft_text          text,
  rounds              integer NOT NULL DEFAULT 0,
  -- [{round, request_id, input_tokens, output_tokens, cache_read_tokens, latency_ms}]
  usage               jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- [{round, name, input, ok, output|error, duration_ms}]
  tool_calls          jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- Price/stock results actually quoted to the customer.
  quotes              jsonb NOT NULL DEFAULT '[]'::jsonb,
  cost_usd            numeric(10,5),
  latency_ms          integer,
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ai_agent_runs_account_created
  ON public.ai_agent_runs (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_agent_runs_conversation
  ON public.ai_agent_runs (conversation_id, created_at DESC);

ALTER TABLE public.ai_agent_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_agent_runs_select ON public.ai_agent_runs;
CREATE POLICY ai_agent_runs_select ON public.ai_agent_runs FOR SELECT
  USING (is_account_member(account_id, 'admin'));
