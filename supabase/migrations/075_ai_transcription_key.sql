-- ============================================================
-- 075_ai_transcription_key
--
-- Optional OpenAI key used only to transcribe customers' voice messages
-- for the AI sales agent (Claude has no speech-to-text). Stored
-- AES-256-GCM-encrypted like the other keys; never returned to clients.
--
-- Additive and idempotent. The settings page and the agent read it with
-- a separate, tolerant lookup, so nothing breaks before this is applied.
-- ============================================================
ALTER TABLE public.ai_configs
  ADD COLUMN IF NOT EXISTS transcription_api_key text;
