import { describe, expect, it } from 'vitest';
import { dailyStats, expansionCheck, type StatsRunRow } from './stats';

const row = (over: Partial<StatsRunRow>): StatsRunRow => ({
  created_at: '2026-12-02T10:00:00Z',
  mode: 'live',
  outcome: 'replied',
  outcome_detail: null,
  cost_usd: '0.01',
  latency_ms: 4000,
  review_rating: null,
  used_draft: false,
  sent_at: null,
  send_blocked_reason: null,
  ...over,
});

describe('dailyStats', () => {
  it('groups by Almaty day and counts what matters, skipping eval runs', () => {
    const rows = [
      row({ sent_at: '2026-12-02T10:00:05Z' }),
      row({ send_blocked_reason: 'kept for a human: payment' }),
      row({ send_blocked_reason: 'kept for a human: discount' }),
      row({
        mode: 'draft',
        outcome: 'handoff',
        review_rating: 1,
        used_draft: true,
      }),
      row({ outcome: 'error', outcome_detail: 'unverified_price:500' }),
      row({ mode: 'eval' }),
      // 20:00 UTC on Dec 2 is already Dec 3 in Almaty.
      row({ created_at: '2026-12-02T20:00:00Z', review_rating: -1 }),
    ];
    const [dec3, dec2] = dailyStats(rows);
    expect(dec3).toMatchObject({ day: '2026-12-03', runs: 1, reviewedBad: 1 });
    expect(dec2).toMatchObject({
      day: '2026-12-02',
      runs: 5,
      live: 4,
      sent: 1,
      blocked: 2,
      handoffs: 1,
      errors: 1,
      unverifiedPrice: 1,
      reviewedGood: 1,
      usedDraft: 1,
      costUsd: 0.05,
      blockedReasons: { 'kept for a human': 2 },
    });
  });
});

describe('expansionCheck', () => {
  it('passes with enough good reviews, few errors and no unverified sends', () => {
    const rows = Array.from({ length: 40 }, (_, i) =>
      row({ review_rating: i < 36 ? 1 : -1, sent_at: 'x' })
    );
    expect(expansionCheck(dailyStats(rows), rows)).toEqual({
      ok: true,
      problems: [],
    });
  });

  it('lists every problem', () => {
    const rows = [
      row({ sent_at: 'x', outcome_detail: 'sent; unverified_price:9000' }),
      row({ outcome: 'error' }),
      row({ review_rating: -1 }),
    ];
    const check = expansionCheck(dailyStats(rows), rows);
    expect(check.ok).toBe(false);
    expect(check.problems).toEqual([
      '1 sent replies had an unverified price',
      'error rate 33% (> 5%)',
      'only 1 reviewed drafts (need ≥ 30)',
    ]);
  });
});
