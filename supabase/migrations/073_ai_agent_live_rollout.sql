-- ============================================================
-- 073_ai_agent_live_rollout
--
-- Phase 6: controlled live sending for the AI sales agent.
--
-- ai_agent_settings
--   live_percent          share of conversations (stable by id) that get
--                         live replies when agent_mode = 'live'. Default 0:
--                         nothing is sent until this is raised.
--   live_schedule         'always' | 'after_hours' (outside business hours)
--   business_hours_start  local hour (Asia/Almaty, UTC+5), inclusive
--   business_hours_end    local hour, exclusive
--
-- ai_agent_runs
--   sent_at / sent_message_id  set when the reply went to the customer
--   send_blocked_reason        why a live reply stayed a draft
--
-- Live sending also needs AI_AGENT_SEND_ENABLED=true (global kill switch).
-- Additive and idempotent.
-- ============================================================
ALTER TABLE public.ai_agent_settings
  ADD COLUMN IF NOT EXISTS live_percent smallint NOT NULL DEFAULT 0
    CHECK (live_percent BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS live_schedule text NOT NULL DEFAULT 'after_hours'
    CHECK (live_schedule IN ('always', 'after_hours')),
  ADD COLUMN IF NOT EXISTS business_hours_start smallint NOT NULL DEFAULT 9
    CHECK (business_hours_start BETWEEN 0 AND 23),
  ADD COLUMN IF NOT EXISTS business_hours_end smallint NOT NULL DEFAULT 19
    CHECK (business_hours_end BETWEEN 1 AND 24);

ALTER TABLE public.ai_agent_runs
  ADD COLUMN IF NOT EXISTS sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS sent_message_id text,
  ADD COLUMN IF NOT EXISTS send_blocked_reason text;

CREATE INDEX IF NOT EXISTS idx_ai_agent_runs_sent
  ON public.ai_agent_runs (account_id, sent_at DESC)
  WHERE sent_at IS NOT NULL;
