import {
  agentForTurn,
  rotationPool,
  type RotationMember,
} from '@/lib/automations/round-robin';
import type { StringSchema } from './schema';
import { toolError, toolOk, type AgentTool, type ToolContext } from './types';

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

export interface Qualification {
  quantity: number | null;
  variant: string | null;
  city: string | null;
  delivery_needed: boolean | null;
  purchase_timing: string | null;
  notes: string | null;
}

export function formatLeadBlock(
  productIds: string[],
  q: Qualification,
  at: Date
): string {
  const lines = [AI_BLOCK_START];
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

async function resolveAssignee(ctx: ToolContext): Promise<string | null> {
  const policy = ctx.settings.assignmentPolicy;
  if (policy === 'queue') return null;
  if (policy === 'handoff_agent') return ctx.handoffAgentId;

  const { data: profiles } = await ctx.db
    .from('profiles')
    .select('user_id, account_role')
    .eq('account_id', ctx.accountId);
  const members = (
    (profiles ?? []) as {
      user_id: string;
      account_role: RotationMember['role'];
    }[]
  ).map((p) => ({ user_id: p.user_id, role: p.account_role }));
  const pool = rotationPool(members);
  // Turn = handoffs the agent has made before, so leads walk the pool in order.
  const { count } = await ctx.db
    .from('ai_agent_runs')
    .select('id', { count: 'exact', head: true })
    .eq('account_id', ctx.accountId)
    .eq('outcome', 'handoff');
  return agentForTurn(pool, count ?? 0) ?? null;
}

function internal(err: unknown) {
  console.error('[ai agent] CRM tool failed:', err);
  return toolError(
    'internal',
    'Saving to the CRM failed. Continue the conversation; do not retry this tool.'
  );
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
    'Create the lead (deal) for this conversation, or update it if one is open. Call when the customer shows buying interest in a specific product, and again when qualification details change. Pass null for details not known yet.',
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
      },
      ctx.now()
    );
    try {
      const deal = await findOpenDeal(ctx);
      if (deal) {
        const notes = mergeLeadBlock(deal.notes, block);
        if (!ctx.allowWrites) {
          return toolOk({ dry_run: true, would_update_deal: deal.id, notes });
        }
        const { error } = await ctx.db
          .from('deals')
          .update({ notes })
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
        return toolOk({ dry_run: true, would_create_deal: true, notes: block });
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
          value: 0,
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
    'Hand the conversation to a human sales rep and stop replying. Use when the customer is ready to order or pay, asks for a discount or special terms, asks for a person, complains, or when you are unsure or a tool failed. After this, send at most one short message saying a rep will reply.',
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
      const alreadyAssigned = (conv as { assigned_agent_id: string | null })
        .assigned_agent_id;
      const assignee = alreadyAssigned ? null : await resolveAssignee(ctx);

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
      // Never replace a human who already owns the thread.
      if (!alreadyAssigned && assignee) update.assigned_agent_id = assignee;
      const { error } = await ctx.db
        .from('conversations')
        .update(update)
        .eq('id', ctx.conversationId)
        .eq('account_id', ctx.accountId);
      if (error) throw new Error(error.message);
      return toolOk({
        handed_off: true,
        assigned: Boolean(alreadyAssigned ?? assignee),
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
