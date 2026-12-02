import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { parseReviewBody } from '@/lib/ai/agent/review';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';

/**
 * POST /api/ai/agent/runs/:runId/review  (agent+)
 *
 * Body: { rating?: 1 | -1 | null, note?: string | null, used_draft?: true }
 *
 * A rep's verdict on an AI draft (Phase 5 pilot). The run must be visible
 * to the caller through RLS (same account); the write itself uses the
 * service role, limited to the review columns.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ runId: string }> }
) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const limit = checkRateLimit(
      `ai-agent-review:${userId}`,
      RATE_LIMITS.aiDraft
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { runId } = await params;
    const parsed = parseReviewBody(await request.json().catch(() => null));
    if (!parsed.ok)
      return NextResponse.json({ error: parsed.error }, { status: 400 });

    const { data: run, error: runErr } = await supabase
      .from('ai_agent_runs')
      .select('id, account_id')
      .eq('id', runId)
      .maybeSingle();
    if (runErr) {
      console.error('[ai/agent/review] lookup failed:', runErr.message);
      return NextResponse.json({ error: 'lookup failed' }, { status: 500 });
    }
    if (!run || (run as { account_id: string }).account_id !== accountId) {
      return NextResponse.json({ error: 'not found' }, { status: 404 });
    }

    const patch: Record<string, unknown> = { ...parsed.patch };
    if ('review_rating' in patch || 'review_note' in patch) {
      patch.reviewed_by = userId;
      patch.reviewed_at = new Date().toISOString();
    }
    const { error } = await supabaseAdmin()
      .from('ai_agent_runs')
      .update(patch)
      .eq('id', runId)
      .eq('account_id', accountId);
    if (error) {
      console.error('[ai/agent/review] update failed:', error.message);
      return NextResponse.json(
        { error: 'saving the review failed' },
        { status: 500 }
      );
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
