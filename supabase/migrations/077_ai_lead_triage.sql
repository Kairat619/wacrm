-- ============================================================
-- 077_ai_lead_triage
--
-- The AI agent's verdict on each conversation it qualifies: how valuable
-- the lead is, plus a one-line summary. Aigul (the AI seat) works the
-- night shift; at the start of business hours her chats are handed over
-- by this verdict: hot and warm leads to reps by round-robin, cold chats
-- to the shared inbox.
--
--   quality  'hot'  ready to buy soon (product, quantity, city or timing known)
--            'warm' interested in a specific product, still deciding
--            'cold' browsing, no clear product or intent
--
-- One row per conversation (latest verdict wins). Additive and idempotent.
-- ============================================================
CREATE TABLE IF NOT EXISTS public.ai_lead_triage (
  conversation_id uuid PRIMARY KEY REFERENCES public.conversations(id) ON DELETE CASCADE,
  account_id      uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  quality         text NOT NULL CHECK (quality IN ('hot', 'warm', 'cold')),
  summary         text,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ai_lead_triage_account
  ON public.ai_lead_triage (account_id, updated_at DESC);

ALTER TABLE public.ai_lead_triage ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_lead_triage_select ON public.ai_lead_triage;
CREATE POLICY ai_lead_triage_select ON public.ai_lead_triage FOR SELECT
  USING (is_account_member(account_id));
