-- ============================================================
-- 076_guard_conversation_reassignment
--
-- Agents may no longer move a conversation another rep owns.
--
-- Round-robin hands leads out evenly, but any agent could then reassign
-- a colleague's lead to themselves from the inbox. In production about
-- 200 rotation leads over 21 days changed hands this way, mostly moving
-- to one rep, so the rotation looked unfair.
--
-- Rule (mirrors canReassignConversation in src/lib/auth/roles.ts):
--   * admins / owners: may reassign anything
--   * agents: may claim an unassigned conversation, hand off or release
--     one they own, or take one over from the AI seat
--   * everything else that changes assigned_agent_id is rejected
-- Server-side writers (automations, AI agent, webhooks) use the service
-- role, where auth.uid() is NULL, and are not affected.
--
-- Additive and idempotent. Depends on 017 (is_account_member) and 074
-- (ai_agent_settings.ai_seat_user_id).
-- ============================================================

CREATE OR REPLACE FUNCTION public.guard_conversation_reassignment()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid  UUID := auth.uid();
  v_seat UUID;
BEGIN
  IF NEW.assigned_agent_id IS NOT DISTINCT FROM OLD.assigned_agent_id THEN
    RETURN NEW;
  END IF;

  -- Service role: automations, AI agent, background jobs.
  IF v_uid IS NULL THEN
    RETURN NEW;
  END IF;

  -- Unassigned, or the caller's own conversation.
  IF OLD.assigned_agent_id IS NULL OR OLD.assigned_agent_id = v_uid THEN
    RETURN NEW;
  END IF;

  IF is_account_member(OLD.account_id, 'admin') THEN
    RETURN NEW;
  END IF;

  -- Chats parked on the AI seat count as unowned.
  SELECT ai_seat_user_id INTO v_seat
  FROM ai_agent_settings
  WHERE account_id = OLD.account_id;
  IF v_seat IS NOT NULL AND OLD.assigned_agent_id = v_seat THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'conversation_owned_by_another_agent'
    USING ERRCODE = '42501',
          HINT = 'Only an admin can reassign a conversation another rep owns.';
END;
$$;

ALTER FUNCTION public.guard_conversation_reassignment() OWNER TO postgres;

DROP TRIGGER IF EXISTS guard_conversation_reassignment ON public.conversations;
CREATE TRIGGER guard_conversation_reassignment
  BEFORE UPDATE OF assigned_agent_id ON public.conversations
  FOR EACH ROW EXECUTE FUNCTION public.guard_conversation_reassignment();
