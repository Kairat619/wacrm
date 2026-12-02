import type { SupabaseClient } from '@supabase/supabase-js';
import OpenAI, { toFile } from 'openai';
import type { AiConfig } from '@/lib/ai/types';
import { decrypt } from '@/lib/whatsapp/encryption';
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

/**
 * The OpenAI key to transcribe with, or null. In order: the dedicated
 * voice-transcription key from AI settings (migration 075); an OpenAI
 * agent key or fallback key; an OpenAI main AI key; the knowledge-base
 * (embeddings) key, which is always an OpenAI key.
 */
export function openAiKeyFor(
  settings: Pick<AgentSettings, 'provider' | 'apiKey' | 'fallback'>,
  aiConfig: Pick<AiConfig, 'provider' | 'apiKey'> &
    Partial<Pick<AiConfig, 'embeddingsApiKey'>>,
  transcriptionKey: string | null = null
): string | null {
  if (transcriptionKey) return transcriptionKey;
  if (settings.provider === 'openai' && settings.apiKey) return settings.apiKey;
  if (settings.fallback?.provider === 'openai') return settings.fallback.apiKey;
  if (aiConfig.provider === 'openai') return aiConfig.apiKey;
  return aiConfig.embeddingsApiKey ?? null;
}

/**
 * The account's dedicated transcription key, decrypted, or null (none
 * set, undecryptable, or migration 075 not applied). Never throws.
 */
export async function loadTranscriptionKey(
  db: SupabaseClient,
  accountId: string
): Promise<string | null> {
  try {
    const { data, error } = await db
      .from('ai_configs')
      .select('transcription_api_key')
      .eq('account_id', accountId)
      .maybeSingle();
    const stored = (data as { transcription_api_key?: string | null } | null)
      ?.transcription_api_key;
    if (error || !stored) return null;
    return decrypt(stored);
  } catch {
    console.warn(
      `[ai agent] transcription key for account ${accountId} could not be read — voice notes stay untranscribed.`
    );
    return null;
  }
}

/**
 * Check a transcription key before it is saved: look up the configured
 * transcription model with it. Free (no audio sent), and confirms both
 * that the key works and that the model is available on that account.
 * Returns null when fine, otherwise a short reason.
 */
export async function checkTranscriptionKey(
  apiKey: string,
  client?: Pick<OpenAI, 'models'>
): Promise<string | null> {
  const c = client ?? new OpenAI({ apiKey, timeout: 15_000, maxRetries: 0 });
  try {
    await c.models.retrieve(transcribeModel());
    return null;
  } catch (err) {
    if (err instanceof OpenAI.AuthenticationError)
      return 'OpenAI rejected the key';
    if (err instanceof OpenAI.NotFoundError) {
      return `model ${transcribeModel()} is not available on this OpenAI account`;
    }
    if (err instanceof OpenAI.APIError)
      return `OpenAI error ${err.status ?? ''}`.trim();
    return 'could not reach OpenAI';
  }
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
