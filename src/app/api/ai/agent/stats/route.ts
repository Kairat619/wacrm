import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  dailyStats,
  expansionCheck,
  type StatsRunRow,
} from '@/lib/ai/agent/stats';
import { aiAgentEnabled, aiAgentSendEnabled } from '@/lib/reliability/flags';

const MAX_ROWS = 10_000;

/**
 * GET /api/ai/agent/stats?days=7  (admin+)
 *
 * Daily AI agent rollout metrics (Phase 6): runs, live runs, replies sent,
 * replies held back (and why), handoffs, errors, unverified prices, rep
 * reviews, cost, latency. Plus an advisory check of whether the numbers
 * support raising `live_percent`. Account-scoped through RLS.
 */
export async function GET(request: Request) {
  try {
    const { supabase } = await requireRole('admin');
    const daysParam = Number(
      new URL(request.url).searchParams.get('days') ?? 7
    );
    const days =
      Number.isInteger(daysParam) && daysParam > 0 && daysParam <= 90
        ? daysParam
        : 7;
    const since = new Date(Date.now() - days * 86_400_000).toISOString();

    const { data, error } = await supabase
      .from('ai_agent_runs')
      .select(
        'created_at, mode, outcome, outcome_detail, cost_usd, latency_ms, review_rating, used_draft, sent_at, send_blocked_reason'
      )
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(MAX_ROWS);
    if (error) {
      console.error('[ai/agent/stats] query failed:', error.message);
      return NextResponse.json(
        { error: 'stats unavailable (are migrations 072–073 applied?)' },
        { status: 500 }
      );
    }
    const rows = (data ?? []) as StatsRunRow[];
    const perDay = dailyStats(rows);
    return NextResponse.json({
      agentEnabled: aiAgentEnabled(),
      sendEnabled: aiAgentSendEnabled(),
      days,
      truncated: rows.length >= MAX_ROWS,
      perDay,
      expansion: expansionCheck(perDay, rows),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
