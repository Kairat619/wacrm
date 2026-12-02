-- ============================================================
-- 072_ai_agent_run_reviews
--
-- Phase 5 (draft pilot): reps review the AI agent's drafts in the
-- inbox, and evaluation runs are tagged by set and case.
--
--   review_rating  1 = good draft, -1 = bad draft (null = not reviewed)
--   review_note    the rep's free-text reason
--   used_draft     the rep put the draft into the composer
--   eval_set / eval_case_id / eval_scores  only on mode = 'eval' runs
--
-- Reading runs widens from admins to every account member, so agents
-- can see the draft for the chat they're working. Writes still go only
-- through the server (service role) after an account check.
--
-- Additive and idempotent.
-- ============================================================
ALTER TABLE public.ai_agent_runs
  ADD COLUMN IF NOT EXISTS review_rating smallint CHECK (review_rating IN (-1, 1)),
  ADD COLUMN IF NOT EXISTS review_note   text,
  ADD COLUMN IF NOT EXISTS reviewed_by   uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reviewed_at   timestamptz,
  ADD COLUMN IF NOT EXISTS used_draft    boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS eval_set      text,
  ADD COLUMN IF NOT EXISTS eval_case_id  text,
  ADD COLUMN IF NOT EXISTS eval_scores   jsonb;

CREATE INDEX IF NOT EXISTS idx_ai_agent_runs_eval
  ON public.ai_agent_runs (eval_set, eval_case_id)
  WHERE eval_set IS NOT NULL;

DROP POLICY IF EXISTS ai_agent_runs_select ON public.ai_agent_runs;
CREATE POLICY ai_agent_runs_select ON public.ai_agent_runs FOR SELECT
  USING (is_account_member(account_id));
