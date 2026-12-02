/**
 * Daily rollout metrics for the AI agent (Phase 6 monitoring), computed
 * from ai_agent_runs rows. Pure so the expansion gates can be tested.
 */

export interface StatsRunRow {
  created_at: string;
  mode: string;
  outcome: string;
  outcome_detail: string | null;
  cost_usd: number | string | null;
  latency_ms: number | null;
  review_rating: number | null;
  used_draft: boolean | null;
  sent_at: string | null;
  send_blocked_reason: string | null;
}

export interface DayStats {
  /** Local date (UTC+5), YYYY-MM-DD. */
  day: string;
  runs: number;
  live: number;
  sent: number;
  blocked: number;
  handoffs: number;
  errors: number;
  unverifiedPrice: number;
  reviewedGood: number;
  reviewedBad: number;
  usedDraft: number;
  costUsd: number;
  medianLatencyMs: number | null;
  /** Top reasons live replies stayed drafts. */
  blockedReasons: Record<string, number>;
}

const OFFSET_MS = 5 * 3_600_000;

function localDay(iso: string): string {
  return new Date(new Date(iso).getTime() + OFFSET_MS)
    .toISOString()
    .slice(0, 10);
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/** "kept for a human: payment" → "kept for a human"; keeps the table short. */
function reasonKey(reason: string): string {
  return reason.split(':')[0].trim();
}

export function dailyStats(rows: StatsRunRow[]): DayStats[] {
  const days = new Map<string, StatsRunRow[]>();
  for (const r of rows) {
    if (r.mode === 'eval') continue;
    const d = localDay(r.created_at);
    days.set(d, [...(days.get(d) ?? []), r]);
  }
  return [...days.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([day, rs]) => {
      const blockedReasons: Record<string, number> = {};
      for (const r of rs) {
        if (r.send_blocked_reason) {
          const k = reasonKey(r.send_blocked_reason);
          blockedReasons[k] = (blockedReasons[k] ?? 0) + 1;
        }
      }
      return {
        day,
        runs: rs.length,
        live: rs.filter((r) => r.mode === 'live').length,
        sent: rs.filter((r) => r.sent_at).length,
        blocked: rs.filter((r) => r.send_blocked_reason).length,
        handoffs: rs.filter((r) => r.outcome === 'handoff').length,
        errors: rs.filter((r) => r.outcome === 'error').length,
        unverifiedPrice: rs.filter((r) =>
          r.outcome_detail?.includes('unverified_price')
        ).length,
        reviewedGood: rs.filter((r) => r.review_rating === 1).length,
        reviewedBad: rs.filter((r) => r.review_rating === -1).length,
        usedDraft: rs.filter((r) => r.used_draft).length,
        costUsd: Number(
          rs.reduce((s, r) => s + (Number(r.cost_usd) || 0), 0).toFixed(4)
        ),
        medianLatencyMs: median(
          rs.map((r) => r.latency_ms ?? 0).filter((x) => x > 0)
        ),
        blockedReasons,
      };
    });
}

export interface ExpansionCheck {
  ok: boolean;
  problems: string[];
}

/**
 * Whether the numbers support raising `live_percent` (plan §14): no
 * unverified price may have been *sent*, errors stay rare, and reps rate
 * most reviewed drafts good. Advisory: a person decides.
 */
export function expansionCheck(
  days: DayStats[],
  rows: StatsRunRow[]
): ExpansionCheck {
  const problems: string[] = [];
  const sentUnverified = rows.filter(
    (r) => r.sent_at && r.outcome_detail?.includes('unverified_price')
  ).length;
  if (sentUnverified > 0)
    problems.push(`${sentUnverified} sent replies had an unverified price`);
  const runs = days.reduce((s, d) => s + d.runs, 0);
  const errors = days.reduce((s, d) => s + d.errors, 0);
  if (runs > 0 && errors / runs > 0.05)
    problems.push(`error rate ${Math.round((errors / runs) * 100)}% (> 5%)`);
  const good = days.reduce((s, d) => s + d.reviewedGood, 0);
  const bad = days.reduce((s, d) => s + d.reviewedBad, 0);
  if (good + bad < 30)
    problems.push(`only ${good + bad} reviewed drafts (need ≥ 30)`);
  else if (good / (good + bad) < 0.8)
    problems.push(
      `reps rated ${Math.round((good / (good + bad)) * 100)}% good (< 80%)`
    );
  return { ok: problems.length === 0, problems };
}
