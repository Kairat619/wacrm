# Upgrade: upstream sync, December 2026

Merging this update into `main` deploys it to production. The database is changed by
hand, in two steps around the deploy. Choose a quiet hour and do all of it in one go.

## Steps

1. **Back up the database** (Supabase → Database → Backups, or `pg_dump`).
2. **Check.** Run `0-preflight.sql` in the Supabase SQL editor. It only reads.
   Don't continue while any row says `STOP`.
3. **Before the deploy.** Run `1-before-deploy.sql`. The version that is running now
   keeps working after it, with one exception: submitting a new message template
   fails until step 4 is done, so don't submit any in between.
4. **Deploy.** Merge the pull request. Wait until Railway shows the new version as
   live on **both** the web and the worker service, and the old one is gone.
5. **Check the new version:** log in, send and receive a message, open a photo.
6. **After the deploy.** Run `2-after-deploy.sql`. Then repeat the checks from step 5,
   and also play an older voice note.

Each script runs as one transaction: if something fails, nothing from that script
stays behind. Both can be run a second time without harm. If one stops with
`lock timeout`, the database was busy; run it again.

## If `META_APP_SECRET` lists several Meta apps

Set the same value on the worker service too. With one app this isn't needed.

## Going back

- **After step 3 or 4:** redeploy the previous version in Railway. The database can
  stay as it is, but submitting templates needs this first:

  ```sql
  CREATE UNIQUE INDEX IF NOT EXISTS message_templates_user_name_language_key
    ON message_templates (user_id, name, language);
  ```

  Attachments that agents sent from the new version won't open in the old one.

- **After step 6:** the previous version can't send until it gets its access back.
  Run this, and the index above, **before** redeploying it:

  ```sql
  GRANT SELECT ON whatsapp_config TO authenticated;
  GRANT SELECT, INSERT, UPDATE ON whatsapp_config, ai_configs, webhook_endpoints TO authenticated;
  GRANT SELECT, UPDATE ON account_invitations, api_keys TO authenticated;
  GRANT UPDATE, DELETE ON messages TO authenticated;
  CREATE POLICY messages_modify ON messages FOR ALL USING (
    EXISTS (SELECT 1 FROM conversations c WHERE c.id = messages.conversation_id
      AND is_account_member(c.account_id, 'agent'))
  );
  UPDATE storage.buckets SET public = TRUE
    WHERE id IN ('avatars', 'flow-media', 'chat-media');
  ```

  Pictures and voice notes that agents sent keep their new addresses
  (`/api/media/...`), which the previous version can't open. Restoring those needs
  the backup, so prefer fixing forward after step 6.
