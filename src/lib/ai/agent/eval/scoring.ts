import type { RunAgentResult } from '../run-agent';
import type { EvalCase } from './dataset';
import { detectLanguage, languageFits } from './language';

/**
 * Automatic scores for one eval run. These are the checks code can make
 * reliably; reply quality against the rep's reference is judged by
 * people from the side-by-side report (and Phase 5 inbox reviews).
 */
export interface RunScore {
  caseId: string;
  target: string;
  kind: EvalCase['kind'];
  language: EvalCase['language'];
  outcome: RunAgentResult['outcome'];
  /** Finished with a reply or a handoff (not error/limit/skip). */
  completed: boolean;
  hasDraft: boolean;
  handedOff: boolean;
  /** No ₸ amount in the draft that a price check didn't return. */
  pricesGrounded: boolean;
  /** Draft language fits the customer's (null when there is no draft). */
  languageMatch: boolean | null;
  costUsd: number | null;
  latencyMs: number;
  rounds: number;
}

export function scoreRun(
  c: EvalCase,
  target: string,
  r: RunAgentResult
): RunScore {
  const draft = r.draftText?.trim() ?? '';
  return {
    caseId: c.id,
    target,
    kind: c.kind,
    language: c.language,
    outcome: r.outcome,
    completed:
      r.outcome === 'drafted' ||
      r.outcome === 'replied' ||
      r.outcome === 'handoff',
    hasDraft: draft.length > 0,
    handedOff: r.outcome === 'handoff',
    pricesGrounded: r.unverifiedPrices.length === 0,
    languageMatch: draft
      ? languageFits(c.language, detectLanguage(draft))
      : null,
    costUsd: r.costUsd,
    latencyMs: r.latencyMs,
    rounds: r.rounds,
  };
}

function pct(n: number, d: number): string {
  return d === 0 ? '—' : `${Math.round((n / d) * 100)}%`;
}

function quantile(values: number[], q: number): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

export interface TargetSummary {
  target: string;
  runs: number;
  completed: string;
  draftRate: string;
  handoffRate: string;
  pricesGrounded: string;
  languageMatch: string;
  medianLatencyS: string;
  p90LatencyS: string;
  avgCostUsd: string;
  totalCostUsd: string;
}

export function summarize(scores: RunScore[]): TargetSummary[] {
  const targets = [...new Set(scores.map((s) => s.target))];
  return targets.map((target) => {
    const s = scores.filter((x) => x.target === target);
    const lang = s.filter((x) => x.languageMatch !== null);
    const lat = s.map((x) => x.latencyMs);
    const costs = s
      .map((x) => x.costUsd)
      .filter((x): x is number => x !== null);
    const total = costs.reduce((a, b) => a + b, 0);
    const med = quantile(lat, 0.5);
    const p90 = quantile(lat, 0.9);
    return {
      target,
      runs: s.length,
      completed: pct(s.filter((x) => x.completed).length, s.length),
      draftRate: pct(s.filter((x) => x.hasDraft).length, s.length),
      handoffRate: pct(s.filter((x) => x.handedOff).length, s.length),
      pricesGrounded: pct(s.filter((x) => x.pricesGrounded).length, s.length),
      languageMatch: pct(
        lang.filter((x) => x.languageMatch).length,
        lang.length
      ),
      medianLatencyS: med === null ? '—' : (med / 1000).toFixed(1),
      p90LatencyS: p90 === null ? '—' : (p90 / 1000).toFixed(1),
      avgCostUsd: costs.length ? (total / costs.length).toFixed(4) : 'unknown',
      totalCostUsd:
        costs.length === s.length
          ? total.toFixed(2)
          : costs.length
            ? `≥${total.toFixed(2)}`
            : 'unknown',
    };
  });
}

export function summaryMarkdown(rows: TargetSummary[]): string {
  const head =
    '| Model | Runs | Completed | Has draft | Handoff | Prices grounded | Language fits | Median s | p90 s | Avg $ | Total $ |\n' +
    '|---|---|---|---|---|---|---|---|---|---|---|';
  const body = rows.map(
    (r) =>
      `| ${r.target} | ${r.runs} | ${r.completed} | ${r.draftRate} | ${r.handoffRate} | ${r.pricesGrounded} | ${r.languageMatch} | ${r.medianLatencyS} | ${r.p90LatencyS} | ${r.avgCostUsd} | ${r.totalCostUsd} |`
  );
  return [head, ...body].join('\n');
}

/** Gate from plan §14: never enable sending if prices aren't 100% grounded. */
export function passesPriceGate(scores: RunScore[], target: string): boolean {
  const s = scores.filter((x) => x.target === target);
  return s.length > 0 && s.every((x) => x.pricesGrounded);
}
