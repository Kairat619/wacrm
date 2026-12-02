import { describe, expect, it } from 'vitest';
import { parseReviewBody, toDraftView, unverifiedFromDetail } from './review';

describe('toDraftView', () => {
  it('maps a run row for the inbox card', () => {
    const v = toDraftView({
      id: 'run-1',
      created_at: '2026-12-02T10:00:00Z',
      mode: 'draft',
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      outcome: 'drafted',
      outcome_detail: 'unverified_price:40000,9000',
      draft_text: 'Бағасы 40 000 ₸',
      tool_calls: [
        { name: 'search_products' },
        { name: 'get_stock_and_price' },
      ],
      quotes: [{ sku: 'CL32', price: 45000, currency: 'KZT', asOf: 't' }],
      cost_usd: '0.0123',
      latency_ms: 4200,
      review_rating: -1,
      review_note: 'wrong price',
      used_draft: false,
    });
    expect(v).toMatchObject({
      runId: 'run-1',
      flags: { unverifiedPrices: [40000, 9000], handoff: false, error: false },
      toolsUsed: ['search_products', 'get_stock_and_price'],
      quotes: [{ sku: 'CL32', price: 45000, currency: 'KZT', asOf: 't' }],
      costUsd: 0.0123,
      review: { rating: -1, note: 'wrong price', usedDraft: false },
    });
  });

  it('tolerates missing review columns and odd JSON', () => {
    const v = toDraftView({
      id: 'r',
      created_at: 't',
      mode: 'draft',
      provider: 'openai',
      model: 'm',
      outcome: 'handoff',
      outcome_detail: null,
      draft_text: null,
      tool_calls: null,
      quotes: 'nope',
      cost_usd: null,
      latency_ms: null,
    });
    expect(v.flags.handoff).toBe(true);
    expect(v.toolsUsed).toEqual([]);
    expect(v.quotes).toEqual([]);
    expect(v.review).toEqual({ rating: null, note: null, usedDraft: false });
  });

  it('carries the live send outcome (Phase 6)', () => {
    const base = {
      id: 'r',
      created_at: 't',
      mode: 'live',
      provider: 'anthropic',
      model: 'm',
      outcome: 'replied',
      outcome_detail: null,
      draft_text: 'x',
      tool_calls: [],
      quotes: [],
      cost_usd: null,
      latency_ms: null,
    };
    expect(
      toDraftView({ ...base, sent_at: '2026-12-02T10:00:00Z' }).sentAt
    ).toBe('2026-12-02T10:00:00Z');
    expect(
      toDraftView({ ...base, send_blocked_reason: 'kept for a human: payment' })
        .heldBackReason
    ).toBe('kept for a human: payment');
    expect(toDraftView(base)).toMatchObject({
      sentAt: null,
      heldBackReason: null,
    });
  });

  it('reads unverified amounts from the detail', () => {
    expect(unverifiedFromDetail('model refused; unverified_price:500')).toEqual(
      [500]
    );
    expect(unverifiedFromDetail(null)).toEqual([]);
  });
});

describe('parseReviewBody', () => {
  it('accepts a rating, a note and the used-draft mark', () => {
    expect(parseReviewBody({ rating: 1 })).toEqual({
      ok: true,
      patch: { review_rating: 1 },
    });
    expect(parseReviewBody({ rating: null, note: '  ok  ' })).toEqual({
      ok: true,
      patch: { review_rating: null, review_note: 'ok' },
    });
    expect(parseReviewBody({ used_draft: true })).toEqual({
      ok: true,
      patch: { used_draft: true },
    });
  });

  it('rejects anything else', () => {
    expect(parseReviewBody(null).ok).toBe(false);
    expect(parseReviewBody({}).ok).toBe(false);
    expect(parseReviewBody({ rating: 5 }).ok).toBe(false);
    expect(parseReviewBody({ note: 3 }).ok).toBe(false);
    expect(parseReviewBody({ note: 'x'.repeat(1001) }).ok).toBe(false);
    expect(parseReviewBody({ used_draft: false }).ok).toBe(false);
    // Unknown keys are ignored, never written.
    expect(parseReviewBody({ rating: 1, outcome: 'drafted' })).toEqual({
      ok: true,
      patch: { review_rating: 1 },
    });
  });
});
