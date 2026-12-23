-- Read-only. Run in the Supabase SQL editor and look at the "result" column.
-- Every row should say OK, or INFO with something for you to know about.
WITH checks(n, check_name, result) AS (
  SELECT 1, 'Postgres version is 15 or newer',
    CASE WHEN current_setting('server_version_num')::int >= 150000 THEN 'OK'
      ELSE 'STOP: upgrade Postgres first, 093 needs version 15' END
  UNION ALL
  SELECT 2, 'Your own migrations up to 077 are applied',
    CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'messages' AND column_name = 'media_id')
      AND EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'ai_configs' AND column_name = 'transcription_api_key')
      AND to_regprocedure('public.message_cost_overview(date, text)') IS NOT NULL
      THEN 'OK' ELSE 'STOP: apply the missing migrations between 060 and 077 first' END
  UNION ALL
  SELECT 3, 'Optional queue tables (only needed for features behind a flag)',
    'INFO: webhook_events ' || CASE WHEN to_regclass('public.webhook_events') IS NULL THEN 'missing' ELSE 'present' END
    || ', media_jobs ' || CASE WHEN to_regclass('public.media_jobs') IS NULL THEN 'missing' ELSE 'present' END
    || ', ai_agent_jobs ' || CASE WHEN to_regclass('public.ai_agent_jobs') IS NULL THEN 'missing' ELSE 'present' END
  UNION ALL
  SELECT 4, 'Duplicate templates that 079 deletes (the best copy is kept)',
    CASE WHEN count(*) = 0 THEN 'OK' ELSE 'INFO: ' || count(*) || ' duplicate row(s) will be deleted' END
  FROM (SELECT row_number() OVER (PARTITION BY account_id, name, language) AS r
        FROM public.message_templates WHERE language IS NOT NULL) d WHERE d.r > 1
  UNION ALL
  SELECT 5, 'Conversations linked to a contact of another account (stops 093)',
    CASE WHEN count(*) = 0 THEN 'OK' ELSE 'STOP: ' || count(*) || ' conversation(s) must be corrected first' END
  FROM public.conversations c JOIN public.contacts ct ON ct.id = c.contact_id
  WHERE ct.account_id <> c.account_id
  UNION ALL
  SELECT 6, 'Deals whose stage is not in their pipeline or account (086 refuses to move them later)',
    CASE WHEN count(*) = 0 THEN 'OK' ELSE 'INFO: ' || count(*) || ' deal(s)' END
  FROM public.deals d
  WHERE NOT EXISTS (SELECT 1 FROM public.pipeline_stages s JOIN public.pipelines p ON p.id = s.pipeline_id
    WHERE s.id = d.stage_id AND p.id = d.pipeline_id AND p.account_id = d.account_id)
  UNION ALL
  SELECT 7, 'Links that 093 removes (contact, tag or field of another account)',
    CASE WHEN x.n = 0 THEN 'OK' ELSE 'INFO: ' || x.n || ' link(s) will be removed' END
  FROM (SELECT
    (SELECT count(*) FROM public.deals d JOIN public.contacts c ON c.id = d.contact_id WHERE c.account_id <> d.account_id)
    + (SELECT count(*) FROM public.contact_tags xt JOIN public.contacts c ON c.id = xt.contact_id
        JOIN public.tags t ON t.id = xt.tag_id WHERE c.account_id <> t.account_id)
    + (SELECT count(*) FROM public.contact_custom_values v JOIN public.contacts c ON c.id = v.contact_id
        JOIN public.custom_fields f ON f.id = v.custom_field_id WHERE c.account_id <> f.account_id) AS n) x
  UNION ALL
  SELECT 8, 'Open invitations that 094 deletes',
    CASE WHEN count(*) = 0 THEN 'OK' ELSE 'INFO: ' || count(*) || ' invitation(s) not made by a current owner or admin' END
  FROM public.account_invitations i WHERE i.accepted_at IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.profiles p WHERE p.user_id = i.created_by_user_id
      AND p.account_id = i.account_id AND p.account_role IN ('owner', 'admin'))
  UNION ALL
  SELECT 9, 'Webhooks that 094 switches off',
    CASE WHEN count(*) = 0 THEN 'OK' ELSE 'INFO: ' || string_agg(w.url, ', ') END
  FROM public.webhook_endpoints w WHERE w.is_active AND w.created_by IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.profiles p WHERE p.user_id = w.created_by AND p.account_id = w.account_id)
  UNION ALL
  SELECT 10, 'API keys made by someone who is no longer an admin (they keep working)',
    CASE WHEN count(*) = 0 THEN 'OK' ELSE 'INFO: ' || string_agg(k.name, ', ') END
  FROM public.api_keys k WHERE k.revoked_at IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.profiles p WHERE p.user_id = k.created_by
      AND p.account_id = k.account_id AND p.account_role IN ('owner', 'admin'))
)
SELECT n, check_name, result FROM checks ORDER BY n;
