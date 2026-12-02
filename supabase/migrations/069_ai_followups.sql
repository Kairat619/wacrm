-- ============================================================
-- 069_ai_followups
--
-- Follow-ups the AI agent schedules for an inactive customer. At most
-- one pending follow-up per conversation (partial unique index).
-- Cancelled when the customer replies, opts out, buys, or a human
-- takes over; the sender re-checks those conditions before sending.
--
-- Additive and idempotent. Only touched when AI_AGENT_ENABLED=true.
-- ============================================================
CREATE TABLE IF NOT EXISTS public.ai_followups (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id   uuid NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  contact_id        uuid NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  task_type         text NOT NULL CHECK (task_type IN ('check_in', 'restock', 'quote_reminder')),
  due_at            timestamptz NOT NULL,
  note              text NOT NULL,
  status            text NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'sent', 'cancelled', 'failed')),
  -- 'customer_replied' | 'opted_out' | 'purchased' | 'human_takeover' | 'superseded'
  cancel_reason     text,
  run_id            uuid REFERENCES public.ai_agent_runs(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS ai_followups_one_pending_per_conversation
  ON public.ai_followups (conversation_id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_ai_followups_due
  ON public.ai_followups (due_at)
  WHERE status = 'pending';

ALTER TABLE public.ai_followups ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_followups_select ON public.ai_followups;
CREATE POLICY ai_followups_select ON public.ai_followups FOR SELECT
  USING (is_account_member(account_id));
