import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveHumanAssignee } from '@/lib/ai/agent/seat';
import type { StringSchema } from './schema';
import {
  toolError,
  toolOk,
  type AgentTool,
  type QuoteRecord,
  type ToolContext,
} from './types';

/** Postgres unique violation. */
const UNIQUE_VIOLATION = '23505';

/** Marks the part of `deals.notes` the agent owns; text outside it is a rep's. */
export const AI_BLOCK_START = '[AI lead summary]';
export const AI_BLOCK_END = '[/AI lead summary]';

const MAX_NOTES_PER_RUN = 1;

const nullableText = (
  description: string,
  maxLength: number
): StringSchema => ({
  type: ['string', 'null'],
  description,
  maxLength,
});

// ------------------------------------------------------------------
// Pure helpers (exported for tests)
// ------------------------------------------------------------------

export type LeadQuality = 'hot' | 'warm' | 'cold';

export interface Qualification {
  quantity: number | null;
  variant: string | null;
  city: string | null;
  delivery_needed: boolean | null;
  purchase_timing: string | null;
  notes: string | null;
  quality?: LeadQuality | null;
}

export function formatLeadBlock(
  productIds: string[],
  q: Qualification,
  at: Date
): string {
  const lines = [AI_BLOCK_START];
  if (q.quality) lines.push(`Lead quality: ${q.quality}`);
  if (productIds.length) lines.push(`Products: ${productIds.join(', ')}`);
  if (q.quantity != null) lines.push(`Quantity: ${q.quantity}`);
  if (q.variant) lines.push(`Variant: ${q.variant}`);
  if (q.city) lines.push(`City: ${q.city}`);
  if (q.delivery_needed != null) {
    lines.push(`Delivery: ${q.delivery_needed ? 'yes' : 'no'}`);
  }
  if (q.purchase_timing) lines.push(`Timing: ${q.purchase_timing}`);
  if (q.notes) lines.push(`Notes: ${q.notes}`);
  lines.push(`Updated: ${at.toISOString()}`, AI_BLOCK_END);
  return lines.join('\n');
}

/**
 * Replace the agent's block inside existing deal notes, or append it.
 * Everything a rep wrote outside the markers is kept as it is.
 */
export function mergeLeadBlock(existing: string | null, block: string): string {
  const text = existing ?? '';
  const start = text.indexOf(AI_BLOCK_START);
  const end = text.indexOf(AI_BLOCK_END);
  if (start !== -1 && end > start) {
    return text.slice(0, start) + block + text.slice(end + AI_BLOCK_END.length);
  }
  return text.trim() ? `${text.trimEnd()}\n\n${block}` : block;
}

export function formatHandoffSummary(
  reason: string,
  summary: string,
  nextAction: string
): string {
  return `🤖 AI agent handed off (${reason.replace(/_/g, ' ')}). ${summary.trim()} Next: ${nextAction.trim()}`;
}

// ------------------------------------------------------------------
// Shared lookups
// ------------------------------------------------------------------

interface OpenDeal {
  id: string;
  pipeline_id: string;
  stage_id: string;
  notes: string | null;
}

async function findOpenDeal(ctx: ToolContext): Promise<OpenDeal | null> {
  const { data, error } = await ctx.db
    .from('deals')
    .select('id, pipeline_id, stage_id, notes')
    .eq('account_id', ctx.accountId)
    .eq('conversation_id', ctx.conversationId)
    .eq('status', 'open')
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) throw new Error(`deal lookup failed: ${error.message}`);
  return ((data ?? [])[0] as OpenDeal | undefined) ?? null;
}

function internal(err: unknown) {
  console.error('[ai agent] CRM tool failed:', err);
  return toolError(
    'internal',
    'Saving to the CRM failed. Continue the conversation; do not retry this tool.'
  );
}

/**
 * Record the AI's verdict on this conversation for the morning handover
 * (migration 077). Best-effort: a failure (or the table not existing yet)
 * only logs, and the lead itself is still saved.
 */
async function saveLeadTriage(
  ctx: ToolContext,
  quality: LeadQuality,
  summary: string
): Promise<void> {
  try {
    const { error } = await ctx.db.from('ai_lead_triage').upsert(
      {
        conversation_id: ctx.conversationId,
        account_id: ctx.accountId,
        quality,
        summary: summary
          .split('\n')
          .filter(
            (l) =>
              l !== AI_BLOCK_START &&
              l !== AI_BLOCK_END &&
              !l.startsWith('Updated:')
          )
          .join(' · ')
          .slice(0, 500),
        updated_at: ctx.now().toISOString(),
      },
      { onConflict: 'conversation_id' }
    );
    if (error)
      console.warn('[ai agent] saving lead triage failed:', error.message);
  } catch (err) {
    console.warn('[ai agent] saving lead triage threw:', err);
  }
}

export type FollowupCancelReason =
  | 'customer_replied'
  | 'opted_out'
  | 'purchased'
  | 'human_takeover'
  | 'superseded';

/**
 * Cancel the conversation's pending AI follow-up, if any. Best-effort:
 * logs and returns on failure (including migration 069 not applied), so
 * it can sit on the inbound path and in the handoff tool.
 */
export async function cancelPendingFollowups(
  db: SupabaseClient,
  args: {
    accountId: string;
    conversationId: string;
    reason: FollowupCancelReason;
  }
): Promise<void> {
  try {
    const { error } = await db
      .from('ai_followups')
      .update({
        status: 'cancelled',
        cancel_reason: args.reason,
        updated_at: new Date().toISOString(),
      })
      .eq('account_id', args.accountId)
      .eq('conversation_id', args.conversationId)
      .eq('status', 'pending');
    if (error)
      console.warn('[ai agent] cancelling follow-ups failed:', error.message);
  } catch (err) {
    console.warn('[ai agent] cancelling follow-ups threw:', err);
  }
}

/**
 * Deal value from prices quoted in this run: sum of each product's latest
 * quoted price × quantity (1 if unknown). Null when any product has no
 * quoted price, so a lead never carries a guessed value.
 */
export function leadValue(
  productIds: string[],
  quantity: number | null,
  quotes: QuoteRecord[]
): number | null {
  if (productIds.length === 0) return null;
  let total = 0;
  for (const id of productIds) {
    const quote = [...quotes]
      .reverse()
      .find((q) => q.productId === id && q.price != null);
    if (!quote || quote.price == null) return null;
    total += quote.price * (quantity ?? 1);
  }
  return total;
}

/** The internal note a rep gets on handoff: why, what, next, and facts. */
export function formatHandoffPacket(args: {
  reason: string;
  summary: string;
  nextAction: string;
  leadId: string | null;
  quotes: QuoteRecord[];
}): string {
  const lines = [
    `🤖 AI handoff: ${args.reason.replace(/_/g, ' ')}`,
    `Customer wants: ${args.summary.trim()}`,
    `Suggested next step: ${args.nextAction.trim()}`,
  ];
  if (args.leadId) lines.push(`Lead: ${args.leadId}`);
  const seen = new Set<string>();
  const facts = [...args.quotes].reverse().filter((q) => {
    const key = `${q.productId}:${q.variantId ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (facts.length) {
    lines.push('Prices the AI checked:');
    for (const q of facts.reverse()) {
      const price = q.price == null ? 'no price' : `${q.price} ${q.currency}`;
      const stock = q.stockQuotable
        ? `, stock ${q.availableQuantity ?? '?'}`
        : ', stock not confirmed';
      lines.push(
        `• ${q.sku || q.productId}: ${price}${stock} (as of ${q.asOf})`
      );
    }
  }
  return lines.join('\n');
}

// ------------------------------------------------------------------
// Tools
// ------------------------------------------------------------------

export const getContact: AgentTool = {
  name: 'get_contact',
  kind: 'read',
  description:
    "The current customer's saved name and whether this conversation already has an open lead. Use it before asking for the name.",
  inputSchema: {
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
  },
  async execute(_input, ctx) {
    try {
      const { data: contact, error } = await ctx.db
        .from('contacts')
        .select('name')
        .eq('id', ctx.contactId)
        .eq('account_id', ctx.accountId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!contact) return toolError('not_found', 'Contact not found.');
      const deal = await findOpenDeal(ctx);
      return toolOk({
        name: (contact as { name: string | null }).name ?? null,
        has_open_lead: deal !== null,
      });
    } catch (err) {
      return internal(err);
    }
  },
};

export const setContactName: AgentTool = {
  name: 'set_contact_name',
  kind: 'write',
  description:
    'Save the name the customer gave. Only fills an empty name; never overwrites a name a rep saved.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 80 },
    },
    required: ['name'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const name = String(input.name).trim();
    try {
      const { data: contact } = await ctx.db
        .from('contacts')
        .select('name')
        .eq('id', ctx.contactId)
        .eq('account_id', ctx.accountId)
        .maybeSingle();
      const current = (contact as { name: string | null } | null)?.name;
      if (current && current.trim()) {
        return toolOk({ saved: false, reason: 'contact already has a name' });
      }
      if (!ctx.allowWrites)
        return toolOk({ dry_run: true, would_set_name: name });
      const { error } = await ctx.db
        .from('contacts')
        .update({ name })
        .eq('id', ctx.contactId)
        .eq('account_id', ctx.accountId);
      if (error) throw new Error(error.message);
      return toolOk({ saved: true });
    } catch (err) {
      return internal(err);
    }
  },
};

export const createOrUpdateLead: AgentTool = {
  name: 'create_or_update_lead',
  kind: 'write',
  description:
    'Create the lead (deal) for this conversation, or update it if one is open. Call when the customer shows buying interest in a specific product, and again when qualification details or lead_quality change. Pass null for details not known yet.',
  inputSchema: {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        description: 'Short lead title, e.g. "Қазан 32 л ×2".',
        minLength: 2,
        maxLength: 120,
      },
      product_ids: {
        type: 'array',
        items: { type: 'string', maxLength: 36 },
        maxItems: 10,
      },
      quantity: {
        type: ['integer', 'null'],
        minimum: 1,
        maximum: 10000,
      },
      variant: nullableText('Size, colour or other variant asked for.', 80),
      city: nullableText('Customer city.', 80),
      delivery_needed: { type: ['boolean', 'null'] },
      purchase_timing: nullableText(
        'When they plan to buy, in their words.',
        80
      ),
      notes: nullableText('Anything else a rep needs to know.', 500),
      lead_quality: {
        type: 'string',
        enum: ['hot', 'warm', 'cold'],
        description:
          'hot: ready to buy soon (product plus quantity, city or timing known); warm: interested in a specific product, still deciding; cold: browsing, no clear intent.',
      },
    },
    required: [
      'title',
      'product_ids',
      'quantity',
      'variant',
      'city',
      'delivery_needed',
      'purchase_timing',
      'notes',
      'lead_quality',
    ],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const productIds = input.product_ids as string[];
    const block = formatLeadBlock(
      productIds,
      {
        quantity: input.quantity as number | null,
        variant: input.variant as string | null,
        city: input.city as string | null,
        delivery_needed: input.delivery_needed as boolean | null,
        purchase_timing: input.purchase_timing as string | null,
        notes: input.notes as string | null,
        quality: input.lead_quality as LeadQuality,
      },
      ctx.now()
    );
    const value = leadValue(
      productIds,
      input.quantity as number | null,
      ctx.state.quotes
    );
    // The night-shift verdict for the morning handover, saved even when no
    // leads pipeline is configured.
    if (ctx.allowWrites) {
      await saveLeadTriage(ctx, input.lead_quality as LeadQuality, block);
    }
    try {
      const deal = await findOpenDeal(ctx);
      if (deal) {
        const notes = mergeLeadBlock(deal.notes, block);
        // Value only when every product's price was quoted in this run.
        const patch: Record<string, unknown> = { notes };
        if (value !== null) patch.value = value;
        if (!ctx.allowWrites) {
          return toolOk({
            dry_run: true,
            would_update_deal: deal.id,
            value,
            notes,
          });
        }
        const { error } = await ctx.db
          .from('deals')
          .update(patch)
          .eq('id', deal.id)
          .eq('account_id', ctx.accountId);
        if (error) throw new Error(error.message);
        return toolOk({ lead_id: deal.id, created: false });
      }

      const { leadsPipelineId, leadsStageId } = ctx.settings;
      if (!leadsPipelineId || !leadsStageId) {
        return toolError(
          'not_configured',
          'Leads cannot be created yet (no pipeline configured). Continue qualifying; a rep will record it.'
        );
      }
      if (!ctx.allowWrites) {
        return toolOk({
          dry_run: true,
          would_create_deal: true,
          value,
          notes: block,
        });
      }
      const { data: acct } = await ctx.db
        .from('accounts')
        .select('default_currency')
        .eq('id', ctx.accountId)
        .maybeSingle();
      const { data: created, error } = await ctx.db
        .from('deals')
        .insert({
          account_id: ctx.accountId,
          user_id: ctx.configOwnerUserId,
          pipeline_id: leadsPipelineId,
          stage_id: leadsStageId,
          contact_id: ctx.contactId,
          conversation_id: ctx.conversationId,
          title: String(input.title).trim(),
          value: value ?? 0,
          currency:
            (acct as { default_currency?: string } | null)?.default_currency ??
            'KZT',
          notes: block,
          status: 'open',
        })
        .select('id')
        .single();
      if (error) throw new Error(error.message);
      return toolOk({ lead_id: (created as { id: string }).id, created: true });
    } catch (err) {
      return internal(err);
    }
  },
};

export const addConversationNote: AgentTool = {
  name: 'add_conversation_note',
  kind: 'write',
  description:
    'Leave one internal note for the sales team summarising this conversation. Once per run. Only include product facts that came from tools.',
  inputSchema: {
    type: 'object',
    properties: {
      summary: { type: 'string', minLength: 5, maxLength: 600 },
      customer_intent: {
        type: 'string',
        enum: [
          'browsing',
          'product_question',
          'price_check',
          'ready_to_buy',
          'complaint',
          'other',
        ],
      },
      verified_product_facts: {
        type: 'array',
        items: { type: 'string', maxLength: 200 },
        maxItems: 5,
      },
    },
    required: ['summary', 'customer_intent', 'verified_product_facts'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    if (ctx.state.notesWritten >= MAX_NOTES_PER_RUN) {
      return toolError(
        'limit_reached',
        'A note was already added in this run.'
      );
    }
    const facts = input.verified_product_facts as string[];
    const text = [
      `🤖 AI (${String(input.customer_intent).replace(/_/g, ' ')}): ${String(input.summary).trim()}`,
      ...facts.map((f) => `• ${f}`),
    ].join('\n');
    ctx.state.notesWritten += 1;
    if (!ctx.allowWrites) return toolOk({ dry_run: true, note: text });
    try {
      const { error } = await ctx.db.from('contact_notes').insert({
        account_id: ctx.accountId,
        contact_id: ctx.contactId,
        user_id: ctx.configOwnerUserId,
        note_text: text,
      });
      if (error) throw new Error(error.message);
      return toolOk({ saved: true });
    } catch (err) {
      return internal(err);
    }
  },
};

export const updateDealStage: AgentTool = {
  name: 'update_deal_stage',
  kind: 'write',
  description:
    "Move this conversation's open lead to another pipeline stage. Only stages the account allows for the AI are accepted.",
  inputSchema: {
    type: 'object',
    properties: {
      stage_id: { type: 'string', minLength: 36, maxLength: 36 },
    },
    required: ['stage_id'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const stageId = String(input.stage_id);
    if (!ctx.settings.allowedStageIds.includes(stageId)) {
      return toolError(
        'not_allowed',
        'The AI may not move leads to that stage.'
      );
    }
    try {
      const deal = await findOpenDeal(ctx);
      if (!deal) {
        return toolError('not_found', 'No open lead yet. Create it first.');
      }
      if (deal.stage_id === stageId) return toolOk({ changed: false });
      const { data: stage } = await ctx.db
        .from('pipeline_stages')
        .select('pipeline_id')
        .eq('id', stageId)
        .maybeSingle();
      if (
        (stage as { pipeline_id: string } | null)?.pipeline_id !==
        deal.pipeline_id
      ) {
        return toolError(
          'not_allowed',
          'That stage is in a different pipeline.'
        );
      }
      if (!ctx.allowWrites) {
        return toolOk({ dry_run: true, would_move_deal: deal.id, to: stageId });
      }
      const { error } = await ctx.db
        .from('deals')
        .update({ stage_id: stageId })
        .eq('id', deal.id)
        .eq('account_id', ctx.accountId);
      if (error) throw new Error(error.message);
      return toolOk({ changed: true });
    } catch (err) {
      return internal(err);
    }
  },
};

export const createFollowupTask: AgentTool = {
  name: 'create_followup_task',
  kind: 'write',
  description:
    'Schedule one follow-up message if the customer goes quiet. It is cancelled automatically if they reply, opt out, buy, or a rep takes over. At most one pending per conversation.',
  inputSchema: {
    type: 'object',
    properties: {
      due_in_hours: { type: 'integer', minimum: 1, maximum: 168 },
      task_type: {
        type: 'string',
        enum: ['check_in', 'restock', 'quote_reminder'],
      },
      note: {
        type: 'string',
        description: 'What the follow-up should say or check.',
        minLength: 5,
        maxLength: 300,
      },
    },
    required: ['due_in_hours', 'task_type', 'note'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const dueAt = new Date(
      ctx.now().getTime() + Number(input.due_in_hours) * 3_600_000
    ).toISOString();
    if (!ctx.allowWrites) {
      return toolOk({ dry_run: true, would_schedule_at: dueAt });
    }
    try {
      const { error } = await ctx.db.from('ai_followups').insert({
        account_id: ctx.accountId,
        conversation_id: ctx.conversationId,
        contact_id: ctx.contactId,
        task_type: input.task_type,
        due_at: dueAt,
        note: String(input.note).trim(),
      });
      if (error) {
        if (error.code === UNIQUE_VIOLATION) {
          return toolError(
            'already_pending',
            'A follow-up is already scheduled for this conversation.'
          );
        }
        throw new Error(error.message);
      }
      return toolOk({ scheduled_at: dueAt });
    } catch (err) {
      return internal(err);
    }
  },
};

export const handoffToHuman: AgentTool = {
  name: 'handoff_to_human',
  kind: 'write',
  description:
    'Hand the conversation to a human sales rep and stop replying. Use when the customer is ready to order or pay, asks for a discount or special terms, asks for a person, complains, or when you are unsure what they want or a tool returned an error. Not for unconfirmed stock alone: say a rep will confirm availability and keep helping. After this, send at most one short message saying a rep will reply.',
  inputSchema: {
    type: 'object',
    properties: {
      reason: {
        type: 'string',
        enum: [
          'ready_to_buy',
          'discount_request',
          'human_requested',
          'complaint',
          'uncertain',
          'tool_failure',
          'other',
        ],
      },
      summary: {
        type: 'string',
        description: 'What the customer wants, in one or two sentences.',
        minLength: 5,
        maxLength: 400,
      },
      suggested_next_action: { type: 'string', minLength: 3, maxLength: 200 },
    },
    required: ['reason', 'summary', 'suggested_next_action'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const note = formatHandoffSummary(
      String(input.reason),
      String(input.summary),
      String(input.suggested_next_action)
    );
    try {
      const { data: conv, error: convErr } = await ctx.db
        .from('conversations')
        .select('assigned_agent_id')
        .eq('id', ctx.conversationId)
        .eq('account_id', ctx.accountId)
        .maybeSingle();
      if (convErr) throw new Error(convErr.message);
      if (!conv) return toolError('not_found', 'Conversation not found.');
      const owner = (conv as { assigned_agent_id: string | null })
        .assigned_agent_id;
      // The AI's own seat (Aigul) doesn't count as a human owner: handing
      // off from the seat moves the chat to a person.
      const fromSeat = Boolean(owner && owner === ctx.aiSeatUserId);
      const alreadyAssigned = fromSeat ? null : owner;
      const assignee = alreadyAssigned
        ? null
        : await resolveHumanAssignee(ctx.db, {
            accountId: ctx.accountId,
            policy: ctx.settings.assignmentPolicy,
            handoffAgentId: ctx.handoffAgentId,
            aiSeatUserId: ctx.aiSeatUserId ?? null,
          });

      ctx.state.handedOff = true;
      if (!ctx.allowWrites) {
        return toolOk({
          dry_run: true,
          would_assign_to: alreadyAssigned ?? assignee,
          summary: note,
        });
      }
      const update: Record<string, unknown> = {
        ai_autoreply_disabled: true,
        ai_handoff_summary: note,
      };
      // Never replace a human who already owns the thread. From the seat,
      // always move it, to the queue (null) if no human was resolved.
      if (fromSeat) update.assigned_agent_id = assignee;
      else if (!alreadyAssigned && assignee)
        update.assigned_agent_id = assignee;
      const { error } = await ctx.db
        .from('conversations')
        .update(update)
        .eq('id', ctx.conversationId)
        .eq('account_id', ctx.accountId);
      if (error) throw new Error(error.message);

      // The rep's handoff packet, visible on the contact even when the
      // inbox banner isn't shown. Best-effort: the handoff already stands.
      const deal = await findOpenDeal(ctx).catch(() => null);
      const { error: noteErr } = await ctx.db.from('contact_notes').insert({
        account_id: ctx.accountId,
        contact_id: ctx.contactId,
        user_id: ctx.configOwnerUserId,
        note_text: formatHandoffPacket({
          reason: String(input.reason),
          summary: String(input.summary),
          nextAction: String(input.suggested_next_action),
          leadId: deal?.id ?? null,
          quotes: ctx.state.quotes,
        }),
      });
      if (noteErr) {
        console.warn('[ai agent] handoff note failed:', noteErr.message);
      }
      await cancelPendingFollowups(ctx.db, {
        accountId: ctx.accountId,
        conversationId: ctx.conversationId,
        reason: 'human_takeover',
      });
      return toolOk({
        handed_off: true,
        assigned: Boolean(alreadyAssigned ?? assignee),
        // Lets the live sender confirm nobody else took the thread since.
        assigned_to: alreadyAssigned ?? assignee ?? null,
      });
    } catch (err) {
      return internal(err);
    }
  },
};

export const CRM_TOOLS: readonly AgentTool[] = [
  getContact,
  setContactName,
  createOrUpdateLead,
  addConversationNote,
  updateDealStage,
  createFollowupTask,
  handoffToHuman,
];
