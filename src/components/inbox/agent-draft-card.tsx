'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Loader2,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import type { AgentDraftView } from '@/lib/ai/agent/review';

interface AgentDraftCardProps {
  conversationId: string;
  /** created_at of the newest customer message; drives refresh + polling. */
  lastCustomerMessageAt: string | null;
  /** Put the draft text into the composer. */
  onUseDraft: (text: string) => void;
}

const POLL_MS = 5_000;
const MAX_POLLS = 12;

/**
 * Phase 5 pilot: the AI sales agent's latest draft for this chat, for a
 * rep to read, use and rate. Nothing is ever sent from here; "Use draft"
 * only fills the composer. Renders nothing while the agent is off or has
 * no draft for the chat.
 */
export function AgentDraftCard({
  conversationId,
  lastCustomerMessageAt,
  onUseDraft,
}: AgentDraftCardProps) {
  const t = useTranslations('inbox.agentDraft');
  const [draft, setDraft] = useState<AgentDraftView | null>(null);
  const [open, setOpen] = useState(true);
  const [busy, setBusy] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState('');
  const polls = useRef(0);

  const load = useCallback(async (): Promise<AgentDraftView | null> => {
    try {
      const res = await fetch(
        `/api/ai/agent/conversations/${conversationId}/draft`
      );
      if (!res.ok) return null;
      const data = (await res.json()) as {
        enabled?: boolean;
        draft?: AgentDraftView | null;
      };
      return data.enabled ? (data.draft ?? null) : null;
    } catch {
      return null;
    }
  }, [conversationId]);

  // Fetch on chat change / new customer message, then poll briefly while
  // the worker is still drafting a reply to that message.
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    polls.current = 0;
    setNoteOpen(false);
    setNote('');

    const tick = async () => {
      const next = await load();
      if (!alive) return;
      setDraft(next);
      const stale =
        !!lastCustomerMessageAt &&
        (!next || new Date(next.createdAt) < new Date(lastCustomerMessageAt));
      if (stale && polls.current < MAX_POLLS) {
        polls.current += 1;
        timer = setTimeout(tick, POLL_MS);
      }
    };
    void tick();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [load, lastCustomerMessageAt]);

  const review = useCallback(
    async (body: Record<string, unknown>, quiet = false) => {
      if (!draft) return false;
      setBusy(true);
      try {
        const res = await fetch(`/api/ai/agent/runs/${draft.runId}/review`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error(String(res.status));
        if (!quiet) toast.success(t('thanks'));
        return true;
      } catch {
        if (!quiet) toast.error(t('reviewFailed'));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [draft, t]
  );

  // No draft yet, or the AI already sent it (it's in the thread above).
  if (!draft || draft.sentAt) return null;

  const rate = async (rating: 1 | -1) => {
    const ok = await review({ rating });
    if (!ok) return;
    setDraft({ ...draft, review: { ...draft.review, rating } });
    if (rating === -1) setNoteOpen(true);
  };

  const saveNote = async () => {
    if (await review({ note })) setNoteOpen(false);
  };

  const applyDraft = () => {
    if (!draft.draftText) return;
    onUseDraft(draft.draftText);
    void review({ used_draft: true }, true);
    setDraft({ ...draft, review: { ...draft.review, usedDraft: true } });
  };

  const { flags, review: r } = draft;
  const warn = flags.unverifiedPrices.length > 0 || flags.error || flags.limit;

  return (
    <div
      className={cn(
        'border-b px-3 py-2 text-xs sm:px-4',
        warn
          ? 'border-amber-500/30 bg-amber-500/5'
          : 'border-primary/20 bg-primary/5'
      )}
    >
      <div className="flex items-center gap-2">
        <Sparkles className="text-primary h-3.5 w-3.5 flex-shrink-0" />
        <span className="text-foreground font-medium">{t('title')}</span>
        {flags.handoff && (
          <span className="bg-muted text-muted-foreground rounded px-1.5 py-0.5">
            {t('handoff')}
          </span>
        )}
        <span
          className="text-muted-foreground ml-auto truncate"
          title={draft.model}
        >
          {t('model', { model: draft.model })}
        </span>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="text-muted-foreground hover:bg-muted rounded p-0.5"
          aria-label={open ? t('collapse') : t('expand')}
        >
          {open ? (
            <ChevronUp className="h-3.5 w-3.5" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5" />
          )}
        </button>
      </div>

      {open && (
        <div className="mt-2 space-y-2">
          {flags.unverifiedPrices.length > 0 && (
            <p className="flex items-start gap-1.5 text-amber-700 dark:text-amber-400">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
              {t('unverifiedPrice', {
                amounts: flags.unverifiedPrices.join(', '),
              })}
            </p>
          )}
          {draft.heldBackReason && (
            <p className="text-muted-foreground">
              {t('heldBack', { reason: draft.heldBackReason })}
            </p>
          )}
          {(flags.error || flags.limit) && (
            <p className="flex items-start gap-1.5 text-amber-700 dark:text-amber-400">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
              {flags.error ? t('error') : t('limit')}
            </p>
          )}

          {draft.draftText ? (
            <p className="border-border bg-card text-foreground rounded-md border px-2.5 py-2 text-sm whitespace-pre-wrap">
              {draft.draftText}
            </p>
          ) : (
            <p className="text-muted-foreground">{t('noDraftText')}</p>
          )}

          {draft.quotes.length > 0 && (
            <p className="text-muted-foreground">
              {t('checkedPrices')}{' '}
              {draft.quotes
                .map((q) => `${q.sku}: ${q.price ?? '—'} ${q.currency}`)
                .join(' · ')}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-1.5">
            {draft.draftText && (
              <button
                type="button"
                onClick={applyDraft}
                className="border-border bg-card text-foreground hover:bg-muted inline-flex items-center gap-1 rounded-md border px-2.5 py-1 font-medium"
              >
                {t('useDraft')}
              </button>
            )}
            <button
              type="button"
              onClick={() => rate(1)}
              disabled={busy}
              aria-pressed={r.rating === 1}
              aria-label={t('good')}
              title={t('good')}
              className={cn(
                'border-border hover:bg-muted rounded-md border p-1.5 disabled:opacity-60',
                r.rating === 1 && 'border-primary bg-primary/10 text-primary'
              )}
            >
              <ThumbsUp className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => rate(-1)}
              disabled={busy}
              aria-pressed={r.rating === -1}
              aria-label={t('bad')}
              title={t('bad')}
              className={cn(
                'border-border hover:bg-muted rounded-md border p-1.5 disabled:opacity-60',
                r.rating === -1 &&
                  'border-destructive bg-destructive/10 text-destructive'
              )}
            >
              <ThumbsDown className="h-3.5 w-3.5" />
            </button>
            {busy && (
              <Loader2 className="text-muted-foreground h-3.5 w-3.5 animate-spin" />
            )}
          </div>

          {noteOpen && (
            <div className="flex items-center gap-1.5">
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={1000}
                placeholder={t('notePlaceholder')}
                className="border-border bg-background h-7 min-w-0 flex-1 rounded-md border px-2 text-xs"
              />
              <button
                type="button"
                onClick={saveNote}
                disabled={busy || !note.trim()}
                className="border-border bg-card hover:bg-muted rounded-md border px-2.5 py-1 font-medium disabled:opacity-60"
              >
                {t('saveNote')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
