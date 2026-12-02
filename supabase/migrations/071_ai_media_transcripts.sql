-- ============================================================
-- 071_ai_media_transcripts
--
-- Transcripts of customer voice notes, made by the AI agent (Phase 4)
-- and linked to the original WhatsApp message, so each voice note is
-- transcribed once however many agent runs read it.
--
-- Additive and idempotent. Only touched when AI_AGENT_ENABLED=true; the
-- code works without it (it just doesn't cache).
-- ============================================================
CREATE TABLE IF NOT EXISTS public.ai_media_transcripts (
  message_id   uuid PRIMARY KEY REFERENCES public.messages(id) ON DELETE CASCADE,
  account_id   uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  media_id     text,
  transcript   text NOT NULL,
  model        text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ai_media_transcripts_account
  ON public.ai_media_transcripts (account_id, created_at DESC);

ALTER TABLE public.ai_media_transcripts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_media_transcripts_select ON public.ai_media_transcripts;
CREATE POLICY ai_media_transcripts_select ON public.ai_media_transcripts FOR SELECT
  USING (is_account_member(account_id));
