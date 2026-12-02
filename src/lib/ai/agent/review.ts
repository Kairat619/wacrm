/**
 * Shapes for the Phase 5 draft review loop: what the inbox shows a rep
 * about the agent's latest run, and validation of the rep's review.
 * Pure (no I/O) so the routes stay thin and this stays testable.
 */

export interface AgentRunRow {
  id: string;
  created_at: string;
  mode: string;
  provider: string;
  model: string;
  outcome: string;
  outcome_detail: string | null;
  draft_text: string | null;
  tool_calls: unknown;
  quotes: unknown;
  cost_usd: number | string | null;
  latency_ms: number | null;
  review_rating?: number | null;
  review_note?: string | null;
  used_draft?: boolean | null;
  sent_at?: string | null;
  send_blocked_reason?: string | null;
}

/**
 * `*` rather than a column list, so the card keeps working whichever of
 * migrations 072–073 are applied (missing columns read as undefined).
 */
export const DRAFT_RUN_COLUMNS = '*';

export interface AgentDraftView {
  runId: string;
  createdAt: string;
  provider: string;
  model: string;
  outcome: string;
  draftText: string | null;
  /** Code-level flags the rep should see before using the draft. */
  flags: {
    unverifiedPrices: number[];
    handoff: boolean;
    limit: boolean;
    error: boolean;
  };
  /** Tool names in call order, e.g. ["search_products", "get_stock_and_price"]. */
  toolsUsed: string[];
  /** Prices the agent checked, for the rep to verify against the draft. */
  quotes: {
    sku: string;
    price: number | null;
    currency: string;
    asOf: string;
  }[];
  costUsd: number | null;
  latencyMs: number | null;
  review: { rating: 1 | -1 | null; note: string | null; usedDraft: boolean };
  /** Phase 6: the reply already went to the customer (the card hides). */
  sentAt: string | null;
  /** Phase 6: why a live reply stayed a draft, for the rep. */
  heldBackReason: string | null;
}

export function unverifiedFromDetail(detail: string | null): number[] {
  const m = detail?.match(/unverified_price:([\d,]+)/);
  return m ? m[1].split(',').map(Number).filter(Number.isFinite) : [];
}

export function toDraftView(row: AgentRunRow): AgentDraftView {
  const calls = Array.isArray(row.tool_calls)
    ? (row.tool_calls as { name?: unknown }[])
    : [];
  const quotes = Array.isArray(row.quotes)
    ? (row.quotes as {
        sku?: unknown;
        price?: unknown;
        currency?: unknown;
        asOf?: unknown;
      }[])
    : [];
  const cost = row.cost_usd == null ? null : Number(row.cost_usd);
  const rating =
    row.review_rating === 1 || row.review_rating === -1
      ? row.review_rating
      : null;
  return {
    runId: row.id,
    createdAt: row.created_at,
    provider: row.provider,
    model: row.model,
    outcome: row.outcome,
    draftText: row.draft_text,
    flags: {
      unverifiedPrices: unverifiedFromDetail(row.outcome_detail),
      handoff: row.outcome === 'handoff',
      limit: row.outcome === 'limit',
      error: row.outcome === 'error',
    },
    toolsUsed: calls.map((c) => (typeof c.name === 'string' ? c.name : '?')),
    quotes: quotes.map((q) => ({
      sku: typeof q.sku === 'string' ? q.sku : '',
      price: typeof q.price === 'number' ? q.price : null,
      currency: typeof q.currency === 'string' ? q.currency : 'KZT',
      asOf: typeof q.asOf === 'string' ? q.asOf : '',
    })),
    costUsd: Number.isFinite(cost) ? cost : null,
    latencyMs: row.latency_ms,
    review: {
      rating,
      note: row.review_note ?? null,
      usedDraft: row.used_draft === true,
    },
    sentAt: row.sent_at ?? null,
    heldBackReason: row.send_blocked_reason ?? null,
  };
}

export interface ReviewInput {
  rating?: 1 | -1 | null;
  note?: string | null;
  usedDraft?: boolean;
}

export const MAX_REVIEW_NOTE = 1000;

/** Validate a review body; returns the DB patch or an error message. */
export function parseReviewBody(
  body: unknown
): { ok: true; patch: Record<string, unknown> } | { ok: false; error: string } {
  if (!body || typeof body !== 'object')
    return { ok: false, error: 'invalid body' };
  const b = body as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  if ('rating' in b) {
    if (b.rating !== 1 && b.rating !== -1 && b.rating !== null) {
      return { ok: false, error: 'rating must be 1, -1 or null' };
    }
    patch.review_rating = b.rating;
  }
  if ('note' in b) {
    if (b.note !== null && typeof b.note !== 'string') {
      return { ok: false, error: 'note must be text' };
    }
    const note = typeof b.note === 'string' ? b.note.trim() : '';
    if (note.length > MAX_REVIEW_NOTE)
      return { ok: false, error: 'note is too long' };
    patch.review_note = note || null;
  }
  if ('used_draft' in b) {
    if (b.used_draft !== true)
      return { ok: false, error: 'used_draft can only be set to true' };
    patch.used_draft = true;
  }
  if (Object.keys(patch).length === 0)
    return { ok: false, error: 'nothing to update' };
  return { ok: true, patch };
}
