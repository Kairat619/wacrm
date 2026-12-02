import type { SupabaseClient } from '@supabase/supabase-js';
import { loadAiConfig } from '@/lib/ai/config';
import { runAgent, type RunAgentDeps, type RunAgentResult } from './run-agent';
import { loadAgentSettings } from './settings';

/**
 * Queue for agent runs (table ai_agent_jobs, migration 068). One job per
 * inbound customer message; the webhook only enqueues, the background
 * worker claims and runs. Nothing here runs unless AI_AGENT_ENABLED=true.
 */

export interface AgentJobRow {
  id: string;
  account_id: string;
  conversation_id: string;
  contact_id: string;
  inbound_message_id: string;
  config_owner_user_id: string;
  status: 'pending' | 'running' | 'retrying' | 'done' | 'failed';
  attempts: number;
  max_attempts: number;
}

/** Covers the longest run (AI_AGENT_RUN_TIMEOUT_MS default 120 s) twice. */
export const AGENT_JOB_LEASE_SECONDS = 300;

const JOB_COLUMNS =
  'id, account_id, conversation_id, contact_id, inbound_message_id, config_owner_user_id, status, attempts, max_attempts';

export interface EnqueueArgs {
  accountId: string;
  conversationId: string;
  contactId: string;
  configOwnerUserId: string;
  inboundMessageId: string;
}

/** Idempotent: a redelivered webhook for the same wamid adds nothing. */
export async function enqueueAgentJob(
  db: SupabaseClient,
  job: EnqueueArgs
): Promise<void> {
  const { error } = await db.from('ai_agent_jobs').upsert(
    {
      account_id: job.accountId,
      conversation_id: job.conversationId,
      contact_id: job.contactId,
      config_owner_user_id: job.configOwnerUserId,
      inbound_message_id: job.inboundMessageId,
    },
    { onConflict: 'account_id,inbound_message_id', ignoreDuplicates: true }
  );
  if (error) throw new Error(`enqueueing agent job failed: ${error.message}`);
}

/**
 * Called from the inbound auto-reply path after its gates. Queues a draft
 * run when the agent is on for the account and no human owns the thread.
 * Returns whether a job was queued. Never throws, and with the flag off
 * it returns before touching the database.
 */
export async function enqueueAgentDraftIfEnabled(
  db: SupabaseClient,
  args: Omit<EnqueueArgs, 'inboundMessageId'> & { inboundMessageId?: string }
): Promise<boolean> {
  try {
    if (!args.inboundMessageId) return false;
    const settings = await loadAgentSettings(db, args.accountId);
    if (!settings) return false;
    const { data: conv } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled')
      .eq('id', args.conversationId)
      .maybeSingle();
    const c = conv as {
      assigned_agent_id: string | null;
      ai_autoreply_disabled: boolean | null;
    } | null;
    if (!c || c.assigned_agent_id || c.ai_autoreply_disabled) return false;
    await enqueueAgentJob(db, {
      ...args,
      inboundMessageId: args.inboundMessageId,
    });
    return true;
  } catch (err) {
    console.error('[ai agent] enqueue failed (auto-reply continues):', err);
    return false;
  }
}

/**
 * Claim up to `limit` runnable jobs. Each claim is a conditional UPDATE on
 * one row (status and lease re-checked in the WHERE), so two workers can
 * never both take the same job, without needing a database function.
 */
export async function claimAgentJobs(
  db: SupabaseClient,
  worker: string,
  limit: number,
  now: Date = new Date()
): Promise<AgentJobRow[]> {
  if (limit <= 0) return [];
  const nowIso = now.toISOString();
  const runnable = `and(status.in.(pending,retrying),next_attempt_at.lte.${nowIso}),and(status.eq.running,locked_until.lt.${nowIso})`;
  const { data: candidates, error } = await db
    .from('ai_agent_jobs')
    .select('id')
    .or(runnable)
    .order('next_attempt_at', { ascending: true })
    .limit(limit);
  if (error) throw new Error(`listing agent jobs failed: ${error.message}`);

  const lease = new Date(
    now.getTime() + AGENT_JOB_LEASE_SECONDS * 1000
  ).toISOString();
  const claimed: AgentJobRow[] = [];
  for (const { id } of (candidates ?? []) as { id: string }[]) {
    const { data, error: claimErr } = await db
      .from('ai_agent_jobs')
      .update({
        status: 'running',
        locked_by: worker,
        locked_until: lease,
        updated_at: nowIso,
      })
      .eq('id', id)
      .or(runnable)
      .select(JOB_COLUMNS);
    if (claimErr)
      throw new Error(`claiming agent job failed: ${claimErr.message}`);
    const row = ((data ?? []) as AgentJobRow[])[0];
    if (row) claimed.push(row);
  }
  return claimed;
}

async function finishJob(
  db: SupabaseClient,
  job: AgentJobRow,
  status: 'done' | 'failed' | 'retrying',
  note: string | null,
  now: Date
): Promise<void> {
  const attempts = job.attempts + 1;
  const update: Record<string, unknown> = {
    status,
    attempts,
    last_error: note,
    locked_by: null,
    locked_until: null,
    updated_at: now.toISOString(),
  };
  if (status === 'retrying') {
    const backoffMs = 30_000 * 2 ** Math.min(attempts - 1, 5);
    update.next_attempt_at = new Date(now.getTime() + backoffMs).toISOString();
  } else {
    update.finished_at = now.toISOString();
  }
  const { error } = await db
    .from('ai_agent_jobs')
    .update(update)
    .eq('id', job.id);
  if (error) throw new Error(`recording agent job failed: ${error.message}`);
}

export type ProcessOutcome =
  { kind: 'skipped'; reason: string } | { kind: 'ran'; result: RunAgentResult };

async function skipReason(
  db: SupabaseClient,
  job: AgentJobRow
): Promise<string | null> {
  const { data: conv } = await db
    .from('conversations')
    .select('assigned_agent_id, ai_autoreply_disabled')
    .eq('id', job.conversation_id)
    .eq('account_id', job.account_id)
    .maybeSingle();
  const c = conv as {
    assigned_agent_id: string | null;
    ai_autoreply_disabled: boolean | null;
  } | null;
  if (!c) return 'conversation not found';
  if (c.assigned_agent_id) return 'a human owns the conversation';
  if (c.ai_autoreply_disabled) return 'AI is paused on this conversation';

  // A newer customer message has its own job; answering this one would be stale.
  const { data: latest } = await db
    .from('messages')
    .select('message_id')
    .eq('conversation_id', job.conversation_id)
    .eq('sender_type', 'customer')
    .order('created_at', { ascending: false })
    .limit(1);
  const newest = ((latest ?? []) as { message_id: string | null }[])[0]
    ?.message_id;
  if (newest && newest !== job.inbound_message_id)
    return 'a newer message arrived';
  return null;
}

/**
 * Run one claimed job. Re-checks ownership right before running (a rep may
 * have taken over while it was queued). Phase 2: always a draft run, even
 * for accounts set to `live`: sending arrives in Phase 6.
 */
export async function processAgentJob(
  db: SupabaseClient,
  job: AgentJobRow,
  deps: RunAgentDeps & { now?: () => Date } = {}
): Promise<ProcessOutcome> {
  const now = deps.now ?? (() => new Date());
  const reason = await skipReason(db, job);
  if (reason) {
    await finishJob(db, job, 'done', `skipped: ${reason}`, now());
    return { kind: 'skipped', reason };
  }
  const settings = await loadAgentSettings(db, job.account_id);
  if (!settings) {
    await finishJob(db, job, 'done', 'skipped: agent is off', now());
    return { kind: 'skipped', reason: 'agent is off' };
  }
  const aiConfig = await loadAiConfig(db, job.account_id);
  if (!aiConfig) {
    await finishJob(
      db,
      job,
      'done',
      'skipped: AI is off for the account',
      now()
    );
    return { kind: 'skipped', reason: 'AI is off for the account' };
  }

  const result = await runAgent(
    {
      db,
      accountId: job.account_id,
      conversationId: job.conversation_id,
      contactId: job.contact_id,
      configOwnerUserId: job.config_owner_user_id,
      settings,
      aiConfig,
      mode: 'draft',
      jobId: job.id,
    },
    deps
  );

  if (result.outcome === 'error') {
    const retry = job.attempts + 1 < job.max_attempts;
    await finishJob(
      db,
      job,
      retry ? 'retrying' : 'failed',
      result.detail,
      now()
    );
  } else {
    await finishJob(db, job, 'done', result.detail, now());
  }
  return { kind: 'ran', result };
}
