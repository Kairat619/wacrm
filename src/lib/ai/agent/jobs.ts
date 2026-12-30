import type { SupabaseClient } from '@supabase/supabase-js';
import { loadAiConfig } from '@/lib/ai/config';
import { engineSendText } from '@/lib/flows/meta-send';
import { aiAgentSendEnabled } from '@/lib/reliability/flags';
import { cancelPendingFollowups } from '@/lib/ai/tools/crm-tools';
import { AGENT_TOOLS } from '@/lib/ai/tools/registry';
import { runAgent, type RunAgentDeps, type RunAgentResult } from './run-agent';
import {
  goesLive,
  NEWER_MESSAGE,
  REPLY_WINDOW_MS,
  sendDecision,
  waitForRepNotice,
} from './rollout';
import { releaseSeatChat, seatFromSettings, seatOpen } from './seat';
import { loadAgentSettings, type AgentSettings } from './settings';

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

/**
 * Customers often send one thought as several quick messages. Waiting a few
 * seconds lets the last one's job answer them all.
 */
export function agentDebounceMs(): number {
  const raw = process.env.AI_AGENT_DEBOUNCE_MS;
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 0 ? Math.min(n, 30_000) : 4_000;
}

/** Message types that queue an agent job (see webhook-processor). */
const ANSWERABLE_TYPES = ['text', 'image', 'audio'];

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
  job: EnqueueArgs,
  now: Date = new Date()
): Promise<void> {
  const { error } = await db.from('ai_agent_jobs').upsert(
    {
      account_id: job.accountId,
      conversation_id: job.conversationId,
      contact_id: job.contactId,
      config_owner_user_id: job.configOwnerUserId,
      inbound_message_id: job.inboundMessageId,
      next_attempt_at: new Date(
        now.getTime() + agentDebounceMs()
      ).toISOString(),
    },
    { onConflict: 'account_id,inbound_message_id', ignoreDuplicates: true }
  );
  if (error) throw new Error(`enqueueing agent job failed: ${error.message}`);
}

/**
 * What `enqueueAgentDraftIfEnabled` did: nothing, queued a draft run, or
 * queued a run that will answer the customer live. On `live`, the
 * one-shot auto-reply must stand down so the customer gets one reply.
 */
export type EnqueueResult = 'none' | 'draft' | 'live';

/**
 * Called from the inbound auto-reply path after its gates. Queues an
 * agent run when the agent is on for the account and no human owns the
 * thread. Never throws, and with the flag off it returns before touching
 * the database.
 */
export async function enqueueAgentDraftIfEnabled(
  db: SupabaseClient,
  args: Omit<EnqueueArgs, 'inboundMessageId'> & { inboundMessageId?: string },
  now: Date = new Date()
): Promise<EnqueueResult> {
  try {
    if (!args.inboundMessageId) return 'none';
    const settings = await loadAgentSettings(db, args.accountId);
    if (!settings) return 'none';
    // The customer replied: any follow-up the agent scheduled is moot.
    await cancelPendingFollowups(db, {
      accountId: args.accountId,
      conversationId: args.conversationId,
      reason: 'customer_replied',
    });
    const { data: conv } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled')
      .eq('id', args.conversationId)
      .maybeSingle();
    const c = conv as {
      assigned_agent_id: string | null;
      ai_autoreply_disabled: boolean | null;
    } | null;
    if (!c) return 'none';
    await enqueueAgentJob(
      db,
      { ...args, inboundMessageId: args.inboundMessageId },
      now
    );
    // A chat a rep owns (or where the AI is paused) still gets a draft, as
    // a suggestion for that rep, but never a live reply. A chat assigned to
    // the AI's own seat (Aigul) is the AI's: live while the seat is open.
    const ownership = chatOwnership(
      settings,
      c.assigned_agent_id,
      c.ai_autoreply_disabled
    );
    if (ownership === 'human') return 'draft';
    const sendEnabled = aiAgentSendEnabled();
    if (ownership === 'seat') {
      const seat = seatFromSettings(settings);
      return seat && seatOpen(seat, now, sendEnabled) ? 'live' : 'draft';
    }
    return goesLive(settings, args.conversationId, now, sendEnabled)
      ? 'live'
      : 'draft';
  } catch (err) {
    console.error('[ai agent] enqueue failed (auto-reply continues):', err);
    return 'none';
  }
}

/**
 * Claim up to `limit` runnable jobs. Each claim is a conditional UPDATE on
 * one row (status and lease re-checked in the WHERE), so two workers can
 * never both take the same job, without needing a database function.
 *
 * Jobs for one conversation run one at a time: a conversation that already
 * has a running job (live lease) is skipped, and a batch takes at most one
 * job per conversation. That keeps two runs from both creating a lead.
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
    .select('id, conversation_id')
    .or(runnable)
    .order('next_attempt_at', { ascending: true })
    .limit(limit * 4);
  if (error) throw new Error(`listing agent jobs failed: ${error.message}`);
  const rows = (candidates ?? []) as { id: string; conversation_id: string }[];
  if (rows.length === 0) return [];

  const { data: running, error: runErr } = await db
    .from('ai_agent_jobs')
    .select('conversation_id')
    .eq('status', 'running')
    .gt('locked_until', nowIso)
    .in('conversation_id', [...new Set(rows.map((r) => r.conversation_id))]);
  if (runErr)
    throw new Error(`listing running agent jobs failed: ${runErr.message}`);
  const busy = new Set(
    ((running ?? []) as { conversation_id: string }[]).map(
      (r) => r.conversation_id
    )
  );

  const lease = new Date(
    now.getTime() + AGENT_JOB_LEASE_SECONDS * 1000
  ).toISOString();
  const claimed: AgentJobRow[] = [];
  for (const { id, conversation_id } of rows) {
    if (claimed.length >= limit) break;
    if (busy.has(conversation_id)) continue;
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
    if (row) {
      claimed.push(row);
      busy.add(conversation_id);
    }
  }
  return claimed;
}

const WRITE_TOOLS = new Set(
  AGENT_TOOLS.filter((t) => t.kind === 'write').map((t) => t.name)
);

/**
 * True if an earlier attempt of this job made a real CRM write (a
 * successful write-tool call that was not a dry run). A retry then runs
 * with writes blocked, so it can't create a second lead, note or task.
 */
export async function earlierAttemptWrote(
  db: SupabaseClient,
  jobId: string
): Promise<boolean> {
  const { data, error } = await db
    .from('ai_agent_runs')
    .select('tool_calls')
    .eq('job_id', jobId);
  // Unknown → assume it wrote: blocking writes is the safe side.
  if (error) return true;
  return ((data ?? []) as { tool_calls: unknown }[]).some(
    ({ tool_calls }) =>
      Array.isArray(tool_calls) &&
      tool_calls.some(
        (c: { name?: string; ok?: boolean; output?: { dry_run?: boolean } }) =>
          Boolean(
            c?.name && WRITE_TOOLS.has(c.name) && c.ok && !c.output?.dry_run
          )
      )
  );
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

interface LatestCustomer {
  message_id: string | null;
  content_text: string | null;
  created_at: string;
}

/**
 * The customer's newest message the agent can answer. Stickers, videos and
 * other types never get a job of their own, so one arriving after a question
 * must not make that question look stale.
 */
async function latestCustomerMessage(
  db: SupabaseClient,
  conversationId: string
): Promise<LatestCustomer | null> {
  const { data } = await db
    .from('messages')
    .select('message_id, content_text, created_at')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .in('content_type', ANSWERABLE_TYPES)
    .order('created_at', { ascending: false })
    .limit(1);
  return ((data ?? []) as LatestCustomer[])[0] ?? null;
}

async function inspectJob(
  db: SupabaseClient,
  job: AgentJobRow
): Promise<
  | { skip: string }
  | {
      latest: LatestCustomer | null;
      assignedTo: string | null;
      paused: boolean;
    }
> {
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
  if (!c) return { skip: 'conversation not found' };

  // A newer customer message has its own job; answering this one would be stale.
  const latest = await latestCustomerMessage(db, job.conversation_id);
  if (latest?.message_id && latest.message_id !== job.inbound_message_id) {
    return { skip: 'a newer message arrived' };
  }
  return {
    latest,
    assignedTo: c.assigned_agent_id,
    paused: Boolean(c.ai_autoreply_disabled),
  };
}

export type ChatOwnership = 'human' | 'seat' | 'none';

/**
 * Who a chat belongs to, for the agent. `human`: a rep owns it or the AI
 * is paused on it (drafts only, no CRM writes, never live). `seat`: it is
 * assigned to the AI's own seat (the AI answers, or releases it to a
 * human). `none`: unassigned (the Phase 6 rollout rules decide).
 */
export function chatOwnership(
  settings: Pick<AgentSettings, 'aiSeatUserId'>,
  assignedTo: string | null,
  paused: boolean | null
): ChatOwnership {
  if (paused) return 'human';
  if (!assignedTo) return 'none';
  return settings.aiSeatUserId && assignedTo === settings.aiSeatUserId
    ? 'seat'
    : 'human';
}

/**
 * True when a run of this job already reached the customer. Guards the
 * crash case (sent, then died before the job was marked done): the
 * re-claimed job must not send again. An unreadable answer counts as sent.
 */
async function jobAlreadySent(
  db: SupabaseClient,
  jobId: string
): Promise<boolean> {
  const { data, error } = await db
    .from('ai_agent_runs')
    .select('id')
    .eq('job_id', jobId)
    .not('sent_at', 'is', null)
    .limit(1);
  if (error) return true;
  return (data ?? []).length > 0;
}

async function automationsActive(
  db: SupabaseClient,
  accountId: string
): Promise<boolean> {
  const { data } = await db
    .from('automations')
    .select('id')
    .eq('account_id', accountId)
    .eq('is_active', true)
    .in('trigger_type', ['new_message_received', 'keyword_match'])
    .limit(1);
  return (data ?? []).length > 0;
}

async function recordSend(
  db: SupabaseClient,
  runId: string | null,
  patch: Record<string, unknown>
): Promise<void> {
  if (!runId) return;
  const { error } = await db
    .from('ai_agent_runs')
    .update(patch)
    .eq('id', runId);
  if (error)
    console.warn('[ai agent] recording send outcome failed:', error.message);
}

export type SendText = typeof engineSendText;

export interface LiveSendOutcome {
  sent: boolean;
  reason: string | null;
}

/**
 * After a live run: apply the send gate, claim a reply slot atomically
 * (re-checks no human and not paused, enforces the per-chat cap), then
 * send. Handoff notices skip the slot (the AI just paused the thread) but
 * only go out if the thread is still assigned as the handoff left it.
 */
async function deliverLiveReply(
  db: SupabaseClient,
  job: AgentJobRow,
  result: RunAgentResult,
  ctx: {
    customer: LatestCustomer;
    maxReplies: number;
    now: Date;
    sendText: SendText;
    /** Set for a chat assigned to the AI's seat (Aigul). */
    seatUserId: string | null;
  }
): Promise<LiveSendOutcome> {
  const blocked = async (reason: string): Promise<LiveSendOutcome> => {
    await recordSend(db, result.runId, { send_blocked_reason: reason });
    return { sent: false, reason };
  };

  if (await jobAlreadySent(db, job.id))
    return blocked('already sent for this job');
  const newest = await latestCustomerMessage(db, job.conversation_id);
  const decision = sendDecision({
    result,
    customerText: ctx.customer.content_text ?? '',
    customerAt: new Date(ctx.customer.created_at),
    now: ctx.now,
    newerInbound: Boolean(
      newest?.message_id && newest.message_id !== job.inbound_message_id
    ),
    automationsActive: await automationsActive(db, job.account_id),
  });
  if (!decision.send) return blocked(decision.reason);

  if (decision.kind === 'reply') {
    // Unassigned chat: the slot requires no assignee. Seat chat: the slot
    // requires it to still be assigned to the seat (migration 074).
    const { data: claimed, error } = ctx.seatUserId
      ? await db.rpc('claim_ai_seat_reply_slot', {
          conversation_id: job.conversation_id,
          max_replies: ctx.maxReplies,
          seat_user_id: ctx.seatUserId,
        })
      : await db.rpc('claim_ai_reply_slot', {
          conversation_id: job.conversation_id,
          max_replies: ctx.maxReplies,
        });
    if (error) return blocked(`reply slot check failed: ${error.message}`);
    if (claimed !== true)
      return blocked('reply cap reached, or a human took over');
  } else {
    const { data: runRow } = await db
      .from('ai_agent_runs')
      .select('tool_calls')
      .eq('id', result.runId ?? '')
      .maybeSingle();
    const calls = ((runRow as { tool_calls?: unknown } | null)?.tool_calls ??
      []) as {
      name?: string;
      ok?: boolean;
      output?: { handed_off?: boolean; assigned_to?: string | null };
    }[];
    const handoff = [...calls]
      .reverse()
      .find(
        (c) => c.name === 'handoff_to_human' && c.ok && c.output?.handed_off
      );
    if (!handoff) return blocked('handoff was not recorded');
    const { data: conv } = await db
      .from('conversations')
      .select('assigned_agent_id')
      .eq('id', job.conversation_id)
      .maybeSingle();
    const current =
      (conv as { assigned_agent_id: string | null } | null)
        ?.assigned_agent_id ?? null;
    if (current !== (handoff.output?.assigned_to ?? null)) {
      return blocked('the thread changed hands after the handoff');
    }
  }

  try {
    const sent = await ctx.sendText({
      accountId: job.account_id,
      // Sent as Aigul when the AI has its own seat.
      userId: ctx.seatUserId ?? job.config_owner_user_id,
      conversationId: job.conversation_id,
      contactId: job.contact_id,
      text: result.draftText!.trim(),
      aiGenerated: true,
    });
    await recordSend(db, result.runId, {
      sent_at: ctx.now.toISOString(),
      sent_message_id: sent.whatsapp_message_id,
      send_blocked_reason: null,
    });
    return { sent: true, reason: null };
  } catch (err) {
    // Not retried: the slot is spent and a resend could double-message.
    return blocked(
      `send failed: ${err instanceof Error ? err.message.slice(0, 200) : 'unknown'}`
    );
  }
}

/**
 * Tell the customer a rep will reply, after the AI released its chat without
 * answering. Without this, someone who writes "I'll take it" at night hears
 * nothing until morning. Never throws and never retries.
 */
async function sendWaitForRepNotice(
  db: SupabaseClient,
  job: AgentJobRow,
  runId: string | null,
  ctx: {
    customer: LatestCustomer;
    settings: AgentSettings;
    seatUserId: string;
    now: Date;
    sendText: SendText;
  }
): Promise<boolean> {
  try {
    const age = ctx.now.getTime() - new Date(ctx.customer.created_at).getTime();
    if (age > REPLY_WINDOW_MS) return false;
    // Something already reached the customer for this message, or an
    // automation replies on this account.
    if (await jobAlreadySent(db, job.id)) return false;
    if (await automationsActive(db, job.account_id)) return false;
    const sent = await ctx.sendText({
      accountId: job.account_id,
      userId: ctx.seatUserId,
      conversationId: job.conversation_id,
      contactId: job.contact_id,
      text: waitForRepNotice(
        ctx.customer.content_text ?? '',
        ctx.settings.live,
        ctx.now
      ),
      aiGenerated: true,
    });
    // sent_at stays empty: it means the AI's own reply went out. The message
    // id alone shows a notice was sent, next to the reason it was held back.
    await recordSend(db, runId, { sent_message_id: sent.whatsapp_message_id });
    return true;
  } catch (err) {
    console.error('[ai seat] rep notice failed:', err);
    return false;
  }
}

/**
 * Run one claimed job. Re-checks ownership right before running (a rep may
 * have taken over while it was queued): a rep-owned or paused chat gets a
 * draft for the rep with CRM writes blocked, never a live reply. A conversation inside the live
 * rollout (`goesLive`) runs in `live` mode and its reply goes through
 * `deliverLiveReply`; every other run stays a draft. CRM writes follow
 * the mode (live always writes) and `crm_writes_enabled` for drafts.
 */
export async function processAgentJob(
  db: SupabaseClient,
  job: AgentJobRow,
  deps: RunAgentDeps & { now?: () => Date; sendText?: SendText } = {}
): Promise<ProcessOutcome> {
  const now = deps.now ?? (() => new Date());
  const inspected = await inspectJob(db, job);
  if ('skip' in inspected) {
    const reason = inspected.skip;
    await finishJob(db, job, 'done', `skipped: ${reason}`, now());
    return { kind: 'skipped', reason };
  }
  const settings = await loadAgentSettings(db, job.account_id);
  if (!settings) {
    await finishJob(db, job, 'done', 'skipped: agent is off', now());
    return { kind: 'skipped', reason: 'agent is off' };
  }
  const aiConfig = await loadAiConfig(job.account_id);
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

  // Rep-owned chats: draft only, no CRM writes (the rep's lead and the
  // assignment are theirs). Retries never repeat an earlier write.
  const ownership = chatOwnership(
    settings,
    inspected.assignedTo,
    inspected.paused
  );
  const seat = ownership === 'seat' ? seatFromSettings(settings) : null;
  const sendEnabled = aiAgentSendEnabled();
  const writesBlocked =
    ownership === 'human' ||
    (job.attempts > 0 && (await earlierAttemptWrote(db, job.id)));
  const live =
    ownership !== 'human' &&
    inspected.latest !== null &&
    (seat
      ? seatOpen(seat, now(), sendEnabled)
      : goesLive(settings, job.conversation_id, now(), sendEnabled));

  const result = await runAgent(
    {
      db,
      accountId: job.account_id,
      conversationId: job.conversation_id,
      contactId: job.contact_id,
      configOwnerUserId: job.config_owner_user_id,
      settings,
      aiConfig,
      mode: live ? 'live' : 'draft',
      jobId: job.id,
      writesBlocked,
    },
    deps
  );

  let delivery: LiveSendOutcome | null = null;
  if (
    live &&
    inspected.latest &&
    (result.outcome === 'replied' || result.outcome === 'handoff')
  ) {
    delivery = await deliverLiveReply(db, job, result, {
      customer: inspected.latest,
      maxReplies: aiConfig.autoReplyMaxPerConversation,
      now: now(),
      sendText: deps.sendText ?? engineSendText,
      seatUserId: seat?.userId ?? null,
    });
    result.detail = [
      result.detail,
      delivery.sent ? 'sent' : `not sent: ${delivery.reason}`,
    ]
      .filter(Boolean)
      .join('; ');
  }

  // Aigul's chats must never wait on a reply that isn't coming: unless the
  // AI just answered, hand the chat to a human now (no-op if a handoff or
  // a rep already moved it). A newer customer message is the exception: the
  // chat stays, and that message's own job answers.
  if (seat && !delivery?.sent && delivery?.reason !== NEWER_MESSAGE) {
    const reason = !live
      ? 'live replies are off right now'
      : delivery
        ? (delivery.reason ?? 'not sent')
        : `AI run ended: ${result.outcome}`;
    try {
      const released = await releaseSeatChat(db, {
        accountId: job.account_id,
        conversationId: job.conversation_id,
        contactId: job.contact_id,
        noteUserId: seat.userId,
        seatUserId: seat.userId,
        policy: settings.assignmentPolicy,
        handoffAgentId: aiConfig.handoffAgentId,
        reason,
        draftText: result.draftText,
      });
      // Skipped when the send itself failed: a second try could double up.
      // `released` is undefined when the chat had already moved: by a rep
      // (they answer), or by the AI's own handoff that came without a usable
      // message, where the customer still needs one.
      const silentHandoff =
        result.outcome === 'handoff' &&
        (reason === 'no reply text' || reason === 'unverified price in reply');
      const noticed =
        (released !== undefined || silentHandoff) &&
        live &&
        inspected.latest !== null &&
        !reason.startsWith('send failed') &&
        (await sendWaitForRepNotice(db, job, result.runId, {
          customer: inspected.latest,
          settings,
          seatUserId: seat.userId,
          now: now(),
          sendText: deps.sendText ?? engineSendText,
        }));
      result.detail = [
        result.detail,
        `released to a human: ${reason}`,
        noticed ? 'customer told a rep will reply' : null,
      ]
        .filter(Boolean)
        .join('; ');
    } catch (err) {
      // The worker's seat sweep will release it within minutes.
      console.error('[ai seat] release failed:', err);
    }
  }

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
