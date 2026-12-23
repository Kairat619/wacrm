-- Run in the Supabase SQL editor AFTER the new version is live on both the web
-- and the worker service. The previous version stops sending messages once this
-- has run. Migrations 088 to 095 in one transaction: if any part fails, nothing
-- changes.
BEGIN;
SET LOCAL lock_timeout = '15s';

-- ===== 088_one_pending_wait_per_contact_step.sql =====
WITH ranked AS (
  SELECT id,
         row_number() OVER (
           PARTITION BY automation_id, contact_id, parked_step_id
           ORDER BY created_at DESC, id DESC
         ) AS newest_first
  FROM automation_pending_executions
  WHERE status = 'pending'
    AND contact_id IS NOT NULL
    AND parked_step_id IS NOT NULL
),
retired AS (
  UPDATE automation_pending_executions p
  SET status = 'superseded'
  FROM ranked
  WHERE p.id = ranked.id
    AND ranked.newest_first > 1
  RETURNING p.log_id
)
UPDATE automation_logs
SET error_message = 'superseded by a newer run of this automation for the same contact'
WHERE id IN (SELECT log_id FROM retired WHERE log_id IS NOT NULL);

CREATE UNIQUE INDEX IF NOT EXISTS uq_automation_pending_wait_per_contact_step
  ON automation_pending_executions (automation_id, contact_id, parked_step_id)
  WHERE status = 'pending';

-- ===== 089_messages_agent_insert_only.sql =====
DROP POLICY IF EXISTS "Service role can insert messages" ON messages;
DROP POLICY IF EXISTS messages_modify ON messages;
DROP POLICY IF EXISTS messages_insert_own_agent ON messages;

CREATE POLICY messages_insert_own_agent ON messages
  FOR INSERT TO authenticated
  WITH CHECK (
    sender_type = 'agent'
    AND sender_id = auth.uid()
    AND EXISTS (
      SELECT 1 FROM conversations c
      WHERE c.id = messages.conversation_id
        AND is_account_member(c.account_id, 'agent')
    )
  );

REVOKE UPDATE, DELETE ON messages FROM anon, authenticated;

-- ===== 090_whatsapp_config_identity_server_only.sql =====
REVOKE INSERT, UPDATE ON whatsapp_config FROM anon, authenticated;
GRANT UPDATE (mirror_inbound_media) ON whatsapp_config TO authenticated;

-- ===== 091_private_storage_buckets.sql =====
UPDATE storage.buckets
SET public = FALSE
WHERE id IN ('avatars', 'flow-media', 'chat-media');

CREATE OR REPLACE FUNCTION public.storage_media_proxy_url(url TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT regexp_replace(
    url,
    '^https?://[^/?#]+/storage/v1/object/public/(avatars|flow-media|chat-media)/((?:account-)?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/[^?#]+)([?#].*)?$',
    '/api/media/\1/\2'
  );
$$;

CREATE OR REPLACE FUNCTION public.normalize_storage_media_urls()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_TABLE_NAME = 'messages' THEN
    NEW.media_url := public.storage_media_proxy_url(NEW.media_url);
  ELSIF TG_TABLE_NAME = 'profiles' THEN
    NEW.avatar_url := public.storage_media_proxy_url(NEW.avatar_url);
  ELSIF TG_TABLE_NAME = 'message_templates' THEN
    NEW.header_media_url := public.storage_media_proxy_url(NEW.header_media_url);
  ELSIF TG_TABLE_NAME = 'flow_nodes'
        AND jsonb_typeof(NEW.config -> 'media_url') = 'string' THEN
    NEW.config := jsonb_set(
      NEW.config,
      '{media_url}',
      to_jsonb(public.storage_media_proxy_url(NEW.config ->> 'media_url'))
    );
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS normalize_storage_media_urls ON public.messages;
CREATE TRIGGER normalize_storage_media_urls
  BEFORE INSERT OR UPDATE OF media_url ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.normalize_storage_media_urls();

DROP TRIGGER IF EXISTS normalize_storage_media_urls ON public.profiles;
CREATE TRIGGER normalize_storage_media_urls
  BEFORE INSERT OR UPDATE OF avatar_url ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.normalize_storage_media_urls();

DROP TRIGGER IF EXISTS normalize_storage_media_urls ON public.message_templates;
CREATE TRIGGER normalize_storage_media_urls
  BEFORE INSERT OR UPDATE OF header_media_url ON public.message_templates
  FOR EACH ROW EXECUTE FUNCTION public.normalize_storage_media_urls();

DROP TRIGGER IF EXISTS normalize_storage_media_urls ON public.flow_nodes;
CREATE TRIGGER normalize_storage_media_urls
  BEFORE INSERT OR UPDATE OF config ON public.flow_nodes
  FOR EACH ROW EXECUTE FUNCTION public.normalize_storage_media_urls();

UPDATE public.messages
SET media_url = public.storage_media_proxy_url(media_url)
WHERE media_url LIKE '%/storage/v1/object/public/%'
  AND media_url IS DISTINCT FROM public.storage_media_proxy_url(media_url);

UPDATE public.profiles
SET avatar_url = public.storage_media_proxy_url(avatar_url)
WHERE avatar_url LIKE '%/storage/v1/object/public/%'
  AND avatar_url IS DISTINCT FROM public.storage_media_proxy_url(avatar_url);

UPDATE public.message_templates
SET header_media_url = public.storage_media_proxy_url(header_media_url)
WHERE header_media_url LIKE '%/storage/v1/object/public/%'
  AND header_media_url IS DISTINCT FROM public.storage_media_proxy_url(header_media_url);

UPDATE public.flow_nodes
SET config = jsonb_set(
  config,
  '{media_url}',
  to_jsonb(public.storage_media_proxy_url(config ->> 'media_url'))
)
WHERE jsonb_typeof(config -> 'media_url') = 'string'
  AND config ->> 'media_url' LIKE '%/storage/v1/object/public/%'
  AND config ->> 'media_url' IS DISTINCT FROM public.storage_media_proxy_url(config ->> 'media_url');

-- ===== 092_guard_automation_loops.sql =====
CREATE OR REPLACE FUNCTION public.automation_steps_check_parent()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_parent_automation UUID;
  v_cursor UUID;
  v_steps INTEGER := 0;
BEGIN
  IF NEW.parent_step_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.parent_step_id = NEW.id THEN
    RAISE EXCEPTION 'automation step % cannot be its own parent', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT automation_id INTO v_parent_automation
  FROM automation_steps
  WHERE id = NEW.parent_step_id;

  IF v_parent_automation IS NULL THEN
    RAISE EXCEPTION 'parent step % does not exist', NEW.parent_step_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_parent_automation <> NEW.automation_id THEN
    RAISE EXCEPTION 'parent step % belongs to a different automation', NEW.parent_step_id
      USING ERRCODE = 'check_violation';
  END IF;

  v_cursor := NEW.parent_step_id;
  WHILE v_cursor IS NOT NULL LOOP
    IF v_cursor = NEW.id THEN
      RAISE EXCEPTION 'automation step % would create a parent cycle', NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
    v_steps := v_steps + 1;
    IF v_steps > 10000 THEN
      RAISE EXCEPTION 'automation step parent chain is too deep'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT parent_step_id INTO v_cursor
    FROM automation_steps
    WHERE id = v_cursor;
  END LOOP;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.automation_steps_check_parent() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS automation_steps_check_parent ON public.automation_steps;
CREATE TRIGGER automation_steps_check_parent
  BEFORE INSERT OR UPDATE ON public.automation_steps
  FOR EACH ROW
  EXECUTE FUNCTION public.automation_steps_check_parent();

CREATE OR REPLACE FUNCTION public.claimable_automation_executions(
  p_now TIMESTAMPTZ,
  p_total_limit INTEGER,
  p_per_account_limit INTEGER
)
RETURNS SETOF automation_pending_executions
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH ranked AS (
    SELECT id,
      ROW_NUMBER() OVER (PARTITION BY account_id ORDER BY run_at, id) AS rn
    FROM automation_pending_executions
    WHERE status = 'pending'
      AND run_at <= p_now
  )
  SELECT pe.*
  FROM automation_pending_executions pe
  JOIN ranked r ON r.id = pe.id
  WHERE r.rn <= GREATEST(p_per_account_limit, 1)
  ORDER BY r.rn, pe.run_at, pe.id
  LIMIT GREATEST(p_total_limit, 0);
$$;

REVOKE ALL ON FUNCTION public.claimable_automation_executions(TIMESTAMPTZ, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claimable_automation_executions(TIMESTAMPTZ, INTEGER, INTEGER) TO service_role;

-- ===== 093_same_account_row_links.sql =====
DO $$
DECLARE
  v_mismatched INTEGER;
BEGIN
  SELECT count(*) INTO v_mismatched
  FROM public.conversations c
  JOIN public.contacts ct ON ct.id = c.contact_id
  WHERE ct.account_id <> c.account_id;

  IF v_mismatched > 0 THEN
    RAISE EXCEPTION '% conversation(s) point to a contact of another account, so nothing was changed', v_mismatched
      USING ERRCODE = 'check_violation',
        HINT = 'List them with: SELECT c.id, c.account_id, c.contact_id FROM conversations c JOIN contacts ct ON ct.id = c.contact_id WHERE ct.account_id <> c.account_id; then point each one to a contact of its own account, or delete it together with its messages, and run this migration again.';
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_id_account
  ON public.contacts(id, account_id);

ALTER TABLE public.conversations
  DROP CONSTRAINT IF EXISTS conversations_contact_id_fkey;
ALTER TABLE public.conversations
  ADD CONSTRAINT conversations_contact_id_fkey
  FOREIGN KEY (contact_id, account_id)
  REFERENCES public.contacts(id, account_id) ON DELETE CASCADE;

UPDATE public.deals d
SET contact_id = NULL
FROM public.contacts ct
WHERE d.contact_id = ct.id
  AND ct.account_id <> d.account_id;

ALTER TABLE public.deals
  DROP CONSTRAINT IF EXISTS deals_contact_id_fkey;
ALTER TABLE public.deals
  ADD CONSTRAINT deals_contact_id_fkey
  FOREIGN KEY (contact_id, account_id)
  REFERENCES public.contacts(id, account_id) ON DELETE SET NULL (contact_id);

DELETE FROM public.contact_tags xt
USING public.contacts c, public.tags tg
WHERE xt.contact_id = c.id
  AND xt.tag_id = tg.id
  AND c.account_id <> tg.account_id;

CREATE OR REPLACE FUNCTION public.contact_tags_same_account()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_contact_account UUID;
  v_tag_account UUID;
BEGIN
  SELECT account_id INTO v_contact_account FROM contacts WHERE id = NEW.contact_id;
  SELECT account_id INTO v_tag_account FROM tags WHERE id = NEW.tag_id;
  IF v_contact_account IS NULL OR v_tag_account IS NULL OR v_contact_account <> v_tag_account THEN
    RAISE EXCEPTION 'contact % and tag % belong to different accounts', NEW.contact_id, NEW.tag_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.contact_tags_same_account() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS contact_tags_same_account ON public.contact_tags;
CREATE TRIGGER contact_tags_same_account
  BEFORE INSERT OR UPDATE ON public.contact_tags
  FOR EACH ROW
  EXECUTE FUNCTION public.contact_tags_same_account();

DELETE FROM public.contact_custom_values ccv
USING public.contacts c, public.custom_fields cf
WHERE ccv.contact_id = c.id
  AND ccv.custom_field_id = cf.id
  AND c.account_id <> cf.account_id;

CREATE OR REPLACE FUNCTION public.contact_custom_values_same_account()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_contact_account UUID;
  v_field_account UUID;
BEGIN
  SELECT account_id INTO v_contact_account FROM contacts WHERE id = NEW.contact_id;
  SELECT account_id INTO v_field_account FROM custom_fields WHERE id = NEW.custom_field_id;
  IF v_contact_account IS NULL OR v_field_account IS NULL OR v_contact_account <> v_field_account THEN
    RAISE EXCEPTION 'contact % and custom field % belong to different accounts', NEW.contact_id, NEW.custom_field_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.contact_custom_values_same_account() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS contact_custom_values_same_account ON public.contact_custom_values;
CREATE TRIGGER contact_custom_values_same_account
  BEFORE INSERT OR UPDATE ON public.contact_custom_values
  FOR EACH ROW
  EXECUTE FUNCTION public.contact_custom_values_same_account();

UPDATE public.messages m
SET reply_to_message_id = NULL
FROM public.messages r
WHERE m.reply_to_message_id = r.id
  AND r.conversation_id <> m.conversation_id;

CREATE OR REPLACE FUNCTION public.messages_reply_same_conversation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_conversation UUID;
BEGIN
  IF NEW.reply_to_message_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT conversation_id INTO v_conversation FROM messages WHERE id = NEW.reply_to_message_id;
  IF v_conversation IS NULL OR v_conversation <> NEW.conversation_id THEN
    RAISE EXCEPTION 'reply target % is not in this conversation', NEW.reply_to_message_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.messages_reply_same_conversation() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS messages_reply_same_conversation ON public.messages;
CREATE TRIGGER messages_reply_same_conversation
  BEFORE INSERT OR UPDATE ON public.messages
  FOR EACH ROW
  EXECUTE FUNCTION public.messages_reply_same_conversation();

-- ===== 094_former_admin_access.sql =====
CREATE OR REPLACE FUNCTION public.stop_access_of_former_admin()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.account_invitations
  WHERE account_id = OLD.account_id
    AND created_by_user_id = OLD.user_id
    AND accepted_at IS NULL;

  UPDATE public.webhook_endpoints
  SET is_active = false
  WHERE account_id = OLD.account_id
    AND created_by = OLD.user_id
    AND is_active;

  UPDATE public.api_keys
  SET revoked_at = NOW()
  WHERE account_id = OLD.account_id
    AND created_by = OLD.user_id
    AND revoked_at IS NULL;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.stop_access_of_former_admin() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS stop_access_of_former_admin ON public.profiles;
CREATE TRIGGER stop_access_of_former_admin
  AFTER UPDATE OF account_id, account_role ON public.profiles
  FOR EACH ROW
  WHEN (
    OLD.account_role IN ('owner', 'admin')
    AND (
      NEW.account_id IS DISTINCT FROM OLD.account_id
      OR NEW.account_role NOT IN ('owner', 'admin')
    )
  )
  EXECUTE FUNCTION public.stop_access_of_former_admin();

REVOKE UPDATE ON TABLE public.account_invitations FROM anon, authenticated;

REVOKE SELECT ON TABLE public.account_invitations FROM anon, authenticated;
GRANT SELECT (
  id, account_id, role, created_by_user_id, label,
  created_at, expires_at, accepted_at, accepted_by_user_id
) ON TABLE public.account_invitations TO authenticated;

CREATE OR REPLACE FUNCTION public.require_invitation_maker()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF (SELECT auth.role()) = 'authenticated'
     AND NEW.created_by_user_id IS DISTINCT FROM (SELECT auth.uid())
  THEN
    RAISE EXCEPTION 'an invitation can only be created in your own name'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.accepted_at IS NOT NULL OR NEW.accepted_by_user_id IS NOT NULL THEN
    RAISE EXCEPTION 'a new invitation cannot start out accepted'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.expires_at > NOW() + INTERVAL '366 days' THEN
    RAISE EXCEPTION 'an invitation cannot last longer than a year'
      USING ERRCODE = 'check_violation';
  END IF;

  PERFORM 1
  FROM public.profiles
  WHERE user_id = NEW.created_by_user_id
    AND account_id = NEW.account_id
    AND account_role IN ('owner', 'admin')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'an invitation must be created by an owner or admin of the account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.require_invitation_maker() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS require_invitation_maker ON public.account_invitations;
CREATE TRIGGER require_invitation_maker
  BEFORE INSERT ON public.account_invitations
  FOR EACH ROW
  EXECUTE FUNCTION public.require_invitation_maker();

CREATE OR REPLACE FUNCTION public.require_api_key_maker()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF (SELECT auth.role()) = 'authenticated'
     AND NEW.created_by IS DISTINCT FROM (SELECT auth.uid())
  THEN
    RAISE EXCEPTION 'an API key can only be created in your own name'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  PERFORM 1
  FROM public.profiles
  WHERE user_id = NEW.created_by
    AND account_id = NEW.account_id
    AND account_role IN ('owner', 'admin')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'an API key must be created by an owner or admin of the account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.require_api_key_maker() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS require_api_key_maker ON public.api_keys;
CREATE TRIGGER require_api_key_maker
  BEFORE INSERT ON public.api_keys
  FOR EACH ROW
  EXECUTE FUNCTION public.require_api_key_maker();

CREATE OR REPLACE FUNCTION public.keep_api_key_stopped()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NULL THEN
    RAISE EXCEPTION 'a stopped API key cannot be used again; create a new one'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.created_by IS NULL AND OLD.created_by IS NOT NULL AND NEW.revoked_at IS NULL THEN
    NEW.revoked_at := NOW();
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.keep_api_key_stopped() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS keep_api_key_stopped ON public.api_keys;
CREATE TRIGGER keep_api_key_stopped
  BEFORE UPDATE ON public.api_keys
  FOR EACH ROW
  EXECUTE FUNCTION public.keep_api_key_stopped();

REVOKE UPDATE ON TABLE public.api_keys FROM anon, authenticated;
GRANT UPDATE (revoked_at) ON TABLE public.api_keys TO authenticated;

DELETE FROM public.account_invitations inv
WHERE inv.accepted_at IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.user_id = inv.created_by_user_id
      AND p.account_id = inv.account_id
      AND p.account_role IN ('owner', 'admin')
  );

UPDATE public.webhook_endpoints w
SET is_active = false
WHERE w.is_active
  AND w.created_by IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.user_id = w.created_by
      AND p.account_id = w.account_id
  );

DO $$
DECLARE
  v_names TEXT;
BEGIN
  SELECT string_agg(format('%s (%s, account %s)', k.name, k.key_prefix, k.account_id), '; ')
  INTO v_names
  FROM public.api_keys k
  WHERE k.revoked_at IS NULL
    AND (k.expires_at IS NULL OR k.expires_at > NOW())
    AND NOT EXISTS (
      SELECT 1
      FROM public.profiles p
      WHERE p.user_id = k.created_by
        AND p.account_id = k.account_id
        AND p.account_role IN ('owner', 'admin')
    );

  IF v_names IS NOT NULL THEN
    RAISE WARNING 'these API keys were made by someone who is no longer an admin and still work, revoke the ones you do not need: %', v_names;
  END IF;
END;
$$;

-- ===== 095_hide_stored_secrets.sql =====
REVOKE SELECT ON TABLE public.whatsapp_config FROM anon, authenticated;
GRANT SELECT (
  id, user_id, phone_number_id, waba_id, status, connected_at, created_at,
  updated_at, registered_at, subscribed_apps_at, last_registration_error,
  account_id, mirror_inbound_media
) ON TABLE public.whatsapp_config TO authenticated;

REVOKE SELECT, INSERT, UPDATE ON TABLE public.ai_configs FROM anon, authenticated;
GRANT SELECT (
  id, account_id, created_by, provider, model, system_prompt, is_active,
  auto_reply_enabled, auto_reply_max_per_conversation, created_at, updated_at,
  handoff_agent_id, base_url
) ON TABLE public.ai_configs TO authenticated;

REVOKE SELECT, INSERT, UPDATE ON TABLE public.webhook_endpoints FROM anon, authenticated;
GRANT SELECT (
  id, account_id, created_by, url, events, is_active, last_delivery_at,
  failure_count, created_at
) ON TABLE public.webhook_endpoints TO authenticated;

COMMIT;
