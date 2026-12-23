import type { SupabaseClient } from '@supabase/supabase-js';
import { findMediaJob } from '@/lib/media-jobs/queue';
import { mediaStorageFromEnv } from '@/lib/media-jobs/r2-storage';
import { mediaJobsEnabled } from '@/lib/reliability/flags';
import { decrypt } from '@/lib/whatsapp/encryption';
import { downloadMedia, getMediaUrl } from '@/lib/whatsapp/meta-api';

/**
 * Bytes of one inbound WhatsApp attachment for the AI agent. Reads the
 * R2 mirror when media jobs stored it, otherwise asks Meta directly with
 * the account's token (Meta keeps media for a limited time). Returns null
 * when the file is missing, too large, or can't be fetched: the agent
 * then sees a placeholder instead of the image or voice note.
 */

export interface MediaBytes {
  bytes: Buffer;
  mimeType: string;
}

export type MediaLoader = (
  mediaId: string,
  opts: { maxBytes: number; mimeHint: string | null }
) => Promise<MediaBytes | null>;

async function readCapped(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number
): Promise<Buffer | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Strip parameters: "audio/ogg; codecs=opus" → "audio/ogg". */
export function baseMime(mime: string | null | undefined): string {
  return (mime ?? '').split(';')[0].trim().toLowerCase();
}

export function createMediaLoader(
  db: SupabaseClient,
  accountId: string
): MediaLoader {
  let token: string | null | undefined;
  const accessToken = async (): Promise<string | null> => {
    if (token !== undefined) return token;
    const { data } = await db
      .from('whatsapp_config')
      .select('access_token')
      .eq('account_id', accountId)
      .maybeSingle();
    try {
      token = data?.access_token ? decrypt(data.access_token) : null;
    } catch {
      token = null;
    }
    return token;
  };

  return async (mediaId, { maxBytes, mimeHint }) => {
    try {
      if (mediaJobsEnabled()) {
        const job = await findMediaJob(db, accountId, mediaId);
        if (job?.status === 'unavailable') return null;
        if (job?.status === 'stored' && job.storage_key) {
          const object = await mediaStorageFromEnv()?.get(job.storage_key);
          if (object) {
            const bytes = await readCapped(object.body, maxBytes);
            if (!bytes) return null;
            return {
              bytes,
              mimeType: baseMime(
                job.content_type ?? object.contentType ?? mimeHint
              ),
            };
          }
        }
      }
      const tokenValue = await accessToken();
      if (!tokenValue) return null;
      const info = await getMediaUrl({ mediaId, accessToken: tokenValue });
      if (info.fileSize != null && info.fileSize > maxBytes) return null;
      const { buffer, contentType } = await downloadMedia({
        downloadUrl: info.url,
        accessToken: tokenValue,
        maxBytes,
      });
      if (buffer.byteLength > maxBytes) return null;
      return {
        bytes: buffer,
        mimeType: baseMime(contentType || info.mimeType || mimeHint),
      };
    } catch (err) {
      console.warn(`[ai agent] loading media ${mediaId} failed:`, err);
      return null;
    }
  };
}
