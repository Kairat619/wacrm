-- ============================================================
-- 070_ai_agent_crm_writes
--
-- Lets the AI agent update the CRM (leads, notes, follow-ups, handoff)
-- while it still only drafts customer replies (Phase 3). Off by
-- default; sending to customers remains a separate switch (agent_mode
-- = 'live', Phase 6).
--
-- Additive and idempotent. The code treats a missing column as false.
-- ============================================================
ALTER TABLE public.ai_agent_settings
  ADD COLUMN IF NOT EXISTS crm_writes_enabled boolean NOT NULL DEFAULT false;
