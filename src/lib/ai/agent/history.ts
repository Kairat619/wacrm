import type { SupabaseClient } from '@supabase/supabase-js';
import { aiContextMessageLimit } from '@/lib/ai/defaults';
import { baseMime, type MediaLoader } from './media';
import {
  mentionsPicture,
  type CustomerTurn,
} from '@/lib/ai/tools/photo-confirm';
import {
  historyText,
  type AgentContentPart,
  type AgentHistoryMessage,
} from './provider';
import {
  cachedTranscript,
  saveTranscript,
  type Transcriber,
} from './transcribe';

/**
 * The agent's view of a conversation. Unlike the one-shot auto-reply
 * context (`buildConversationContext`, text only), this keeps customer
 * photos as images and voice notes as transcripts, and turns any other
 * attachment into a short placeholder so the model knows it was sent.
 */

/** Image types both providers accept. */
export const SUPPORTED_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);

export const MAX_IMAGE_BYTES = 3_500_000;
export const MAX_AUDIO_BYTES = 16_000_000;
/** Only the newest customer photos are shown as images. */
export const MAX_IMAGES = 3;

interface DbMessage {
  id: string;
  sender_type: 'customer' | 'agent' | 'bot';
  content_type: string;
  content_text: string | null;
  media_id: string | null;
  media_type: string | null;
}

export interface HistoryDeps {
  loadMedia: MediaLoader;
  /** Null when the account has no OpenAI key: voice notes stay untranscribed. */
  transcribe: Transcriber | null;
  accountId: string;
}

function placeholder(m: DbMessage, fromCustomer: boolean): string {
  const who = fromCustomer ? 'Customer sent' : 'Sent';
  const caption = m.content_text?.trim();
  switch (m.content_type) {
    case 'image':
      return `[${who} a photo]${caption ? ` ${caption}` : ''}`;
    case 'video':
      return `[${who} a video]${caption ? ` ${caption}` : ''}`;
    case 'document':
      return `[${who} a document${caption ? `: ${caption}` : ''}]`;
    case 'audio':
      return `[${who} a voice message]`;
    case 'location':
      return `[${who} a location]`;
    case 'template':
      return caption || `[${who} a template message]`;
    default:
      return caption ?? '';
  }
}

async function voiceText(
  m: DbMessage,
  deps: HistoryDeps,
  db: SupabaseClient
): Promise<string> {
  const cached = await cachedTranscript(db, m.id);
  if (cached) return `[Voice message, transcribed]: ${cached}`;
  if (!deps.transcribe || !m.media_id) {
    return '[Customer sent a voice message that could not be transcribed]';
  }
  const media = await deps.loadMedia(m.media_id, {
    maxBytes: MAX_AUDIO_BYTES,
    mimeHint: m.media_type,
  });
  const transcript = media ? await deps.transcribe(media) : null;
  if (!transcript)
    return '[Customer sent a voice message that could not be transcribed]';
  await saveTranscript(db, {
    messageRowId: m.id,
    accountId: deps.accountId,
    mediaId: m.media_id,
    transcript,
  });
  return `[Voice message, transcribed]: ${transcript}`;
}

async function imageParts(
  m: DbMessage,
  deps: HistoryDeps
): Promise<AgentContentPart[] | null> {
  if (!m.media_id) return null;
  const hinted = baseMime(m.media_type);
  if (hinted && !SUPPORTED_IMAGE_TYPES.has(hinted)) return null;
  const media = await deps.loadMedia(m.media_id, {
    maxBytes: MAX_IMAGE_BYTES,
    mimeHint: m.media_type,
  });
  if (!media || !SUPPORTED_IMAGE_TYPES.has(media.mimeType)) return null;
  const caption = m.content_text?.trim();
  return [
    {
      type: 'image',
      mediaType: media.mimeType,
      data: media.bytes.toString('base64'),
    },
    {
      type: 'text',
      text: caption ? `[Customer photo] ${caption}` : '[Customer photo]',
    },
  ];
}

/** The customer's messages since our last one, for the photo check. */
export function currentCustomerTurn(
  history: AgentHistoryMessage[]
): CustomerTurn {
  const turn: AgentHistoryMessage[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role !== 'user') break;
    turn.unshift(history[i]);
  }
  const text = turn.map(historyText).join('\n');
  return {
    text,
    pointsAtPicture:
      turn.some(
        (m) =>
          Array.isArray(m.content) && m.content.some((p) => p.type === 'image')
      ) ||
      /\[Customer sent a (?:photo|video)\]/.test(text) ||
      mentionsPicture(text),
  };
}

export async function buildAgentHistory(
  db: SupabaseClient,
  conversationId: string,
  deps: HistoryDeps,
  limit: number = aiContextMessageLimit(),
  /** Evaluation: only messages at or before this ISO time. */
  until?: string
): Promise<AgentHistoryMessage[]> {
  let query = db
    .from('messages')
    .select('id, sender_type, content_type, content_text, media_id, media_type')
    .eq('conversation_id', conversationId);
  if (until) query = query.lte('created_at', until);
  const { data, error } = await query
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw error;

  const rows = ((data ?? []) as DbMessage[]).reverse();
  // Newest customer photos first get image slots.
  const imageIds = new Set(
    rows
      .filter((m) => m.sender_type === 'customer' && m.content_type === 'image')
      .slice(-MAX_IMAGES)
      .map((m) => m.id)
  );

  const out: AgentHistoryMessage[] = [];
  for (const m of rows) {
    const fromCustomer = m.sender_type === 'customer';
    const role = fromCustomer ? 'user' : 'assistant';
    if (m.content_type === 'text') {
      const text = m.content_text?.trim();
      if (text) out.push({ role, content: text });
      continue;
    }
    if (fromCustomer && m.content_type === 'image' && imageIds.has(m.id)) {
      const parts = await imageParts(m, deps);
      if (parts) {
        out.push({ role, content: parts });
        continue;
      }
    }
    if (fromCustomer && m.content_type === 'audio') {
      out.push({ role, content: await voiceText(m, deps, db) });
      continue;
    }
    const text = placeholder(m, fromCustomer);
    if (text) out.push({ role, content: text });
  }
  return out;
}
