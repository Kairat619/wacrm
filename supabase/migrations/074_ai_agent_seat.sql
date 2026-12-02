-- ============================================================
-- 074_ai_agent_seat
--
-- The AI sales agent's own seat on the team ("Aigul"): a real member
-- account whose user id is stored here. Chats assigned to that user are
-- the AI's chats: it may answer them live (Phase 6 gates still apply),
-- and when it can't, it hands them to a human at once.
--
--   ai_agent_settings.ai_seat_user_id   the seat's auth user id
--
--   claim_ai_seat_reply_slot(conversation_id, max_replies, seat_user_id)
--     Same as claim_ai_reply_slot, but for a chat assigned to the seat:
--     atomically checks it is still assigned to the seat, the AI is not
--     paused, and the per-chat cap isn't reached, then takes a slot.
--
-- Additive and idempotent. Nothing changes until ai_seat_user_id is set.
-- ============================================================
ALTER TABLE public.ai_agent_settings
  ADD COLUMN IF NOT EXISTS ai_seat_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL;

CREATE OR REPLACE FUNCTION public.claim_ai_seat_reply_slot(
  conversation_id uuid,
  max_replies integer,
  seat_user_id uuid
)
RETURNS boolean AS $$
  WITH claimed AS (
    UPDATE conversations
    SET ai_reply_count = ai_reply_count + 1
    WHERE id = conversation_id
      AND ai_reply_count < max_replies
      AND NOT ai_autoreply_disabled
      AND assigned_agent_id = seat_user_id
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM claimed);
$$ LANGUAGE sql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.claim_ai_seat_reply_slot(uuid, integer, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_ai_seat_reply_slot(uuid, integer, uuid) TO service_role;
