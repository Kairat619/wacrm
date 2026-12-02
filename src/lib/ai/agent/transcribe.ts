import type { SupabaseClient } from '@supabase/supabase-js';
import OpenAI, { toFile } from 'openai';
import type { AiConfig } from '@/lib/ai/types';
import type { AgentSettings } from './settings';

/**
 * Voice-note transcription for the agent. Claude has no speech-to-text
 * API, so this always uses OpenAI, whichever provider runs the agent.
 * Transcripts are cached per message in ai_media_transcripts (migration
 * 071) so a voice note is transcribed once.
 */

/** Verify the current model and price before enabling (plan §9). */
export function transcribeModel(): string {
  return (
    process.env.AI_AGENT_TRANSCRIBE_MODEL?.trim() || 'gpt-4o-mini-transcribe'
  );
}

/** An OpenAI key the account already configured, or null. */
export function openAiKeyFor(
  settings: Pick<AgentSettings, 'provider' | 'apiKey' | 'fallback'>,
  aiConfig: Pick<AiConfig, 'provider' | 'apiKey'>
): string | null {
  if (settings.provider === 'openai' && settings.apiKey) return settings.apiKey;
  if (settings.fallback?.provider === 'openai') return settings.fallback.apiKey;
  if (aiConfig.provider === 'openai') return aiConfig.apiKey;
  return null;
}

export type Transcriber = (args: {
  bytes: Buffer;
  mimeType: string;
}) => Promise<string | null>;

const EXTENSIONS: Record<string, string> = {
  'audio/ogg': 'ogg',
  'audio/opus': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/amr': 'amr',
  'audio/wav': 'wav',
  'audio/webm': 'webm',
};

export function createOpenAiTranscriber(opts: {
  apiKey: string;
  timeoutMs: number;
  client?: Pick<OpenAI, 'audio'>;
}): Transcriber {
  const client =
    opts.client ??
    new OpenAI({ apiKey: opts.apiKey, timeout: opts.timeoutMs, maxRetries: 1 });
  return async ({ bytes, mimeType }) => {
    try {
      const ext = EXTENSIONS[mimeType] ?? 'ogg';
      const file = await toFile(bytes, `voice.${ext}`, {
        type: mimeType || 'audio/ogg',
      });
      const res = await client.audio.transcriptions.create({
        file,
        model: transcribeModel(),
        // Hint the expected languages; the model still detects per note.
        prompt:
          'WhatsApp voice message to a shop in Kazakhstan. Kazakh, Russian or English.',
      });
      const text = (typeof res === 'string' ? res : res.text)?.trim();
      return text || null;
    } catch (err) {
      console.warn('[ai agent] transcription failed:', err);
      return null;
    }
  };
}

/** Postgres "relation does not exist": migration 071 not applied. */
const UNDEFINED_TABLE = '42P01';

export async function cachedTranscript(
  db: SupabaseClient,
  messageRowId: string
): Promise<string | null> {
  const { data, error } = await db
    .from('ai_media_transcripts')
    .select('transcript')
    .eq('message_id', messageRowId)
    .maybeSingle();
  if (error && error.code !== UNDEFINED_TABLE) {
    console.warn('[ai agent] transcript lookup failed:', error.message);
  }
  return (data as { transcript: string } | null)?.transcript ?? null;
}

export async function saveTranscript(
  db: SupabaseClient,
  row: {
    messageRowId: string;
    accountId: string;
    mediaId: string | null;
    transcript: string;
  }
): Promise<void> {
  const { error } = await db.from('ai_media_transcripts').upsert(
    {
      message_id: row.messageRowId,
      account_id: row.accountId,
      media_id: row.mediaId,
      transcript: row.transcript,
      model: transcribeModel(),
    },
    { onConflict: 'message_id', ignoreDuplicates: true }
  );
  if (error && error.code !== UNDEFINED_TABLE) {
    console.warn('[ai agent] saving transcript failed:', error.message);
  }
}
