import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  DRAFT_RUN_COLUMNS,
  toDraftView,
  type AgentRunRow,
} from '@/lib/ai/agent/review';
import { aiAgentEnabled } from '@/lib/reliability/flags';

/**
 * GET /api/ai/agent/conversations/:conversationId/draft  (agent+)
 *
 * The AI sales agent's latest draft for a conversation, for the inbox
 * review card (Phase 5). Read through the caller's RLS-scoped client, so
 * another account's runs are never visible. Eval runs are excluded.
 *
 * Returns { enabled: false } when the agent is off, { draft: null } when
 * there is no run yet, otherwise { draft: AgentDraftView }.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ conversationId: string }> }
) {
  try {
    const { supabase } = await requireRole('agent');
    if (!aiAgentEnabled()) return NextResponse.json({ enabled: false });

    const { conversationId } = await params;
    if (!conversationId) {
      return NextResponse.json(
        { error: 'conversation id required' },
        { status: 400 }
      );
    }

    const { data, error } = await supabase
      .from('ai_agent_runs')
      .select(DRAFT_RUN_COLUMNS)
      .eq('conversation_id', conversationId)
      .neq('mode', 'eval')
      .order('created_at', { ascending: false })
      .limit(1);
    if (error) {
      // Missing columns (072 not applied) or table: show nothing rather than fail the inbox.
      console.warn('[ai/agent/draft] lookup failed:', error.message);
      return NextResponse.json({ enabled: true, draft: null });
    }
    const row = ((data ?? []) as AgentRunRow[])[0];
    return NextResponse.json({
      enabled: true,
      draft: row ? toDraftView(row) : null,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
