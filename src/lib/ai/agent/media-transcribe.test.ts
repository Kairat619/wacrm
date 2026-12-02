import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeDb } from '@/lib/ai/tools/fake-db.test-helper';

const h = vi.hoisted(() => ({
  getMediaUrl: vi.fn(),
  downloadMedia: vi.fn(),
}));
vi.mock('@/lib/whatsapp/meta-api', () => ({
  getMediaUrl: h.getMediaUrl,
  downloadMedia: h.downloadMedia,
}));
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => `plain-${v}`,
}));

import { baseMime, createMediaLoader } from './media';
import {
  createOpenAiTranscriber,
  openAiKeyFor,
  transcribeModel,
} from './transcribe';

afterEach(() => {
  h.getMediaUrl.mockReset();
  h.downloadMedia.mockReset();
  delete process.env.AI_AGENT_TRANSCRIBE_MODEL;
});

describe('createMediaLoader', () => {
  const db = () =>
    fakeDb((q) =>
      q.table === 'whatsapp_config' ? { data: { access_token: 'enc' } } : {}
    ).db;

  it('downloads from Meta with the account token', async () => {
    h.getMediaUrl.mockResolvedValue({
      url: 'https://meta/x',
      mimeType: 'image/jpeg',
      fileSize: 10,
    });
    h.downloadMedia.mockResolvedValue({
      buffer: Buffer.from('img'),
      contentType: 'image/jpeg; q=1',
    });
    const media = await createMediaLoader(db(), 'acc')('mid', {
      maxBytes: 100,
      mimeHint: null,
    });
    expect(h.getMediaUrl).toHaveBeenCalledWith({
      mediaId: 'mid',
      accessToken: 'plain-enc',
    });
    expect(media).toEqual({
      bytes: Buffer.from('img'),
      mimeType: 'image/jpeg',
    });
  });

  it('refuses files over the size cap, before and after download', async () => {
    h.getMediaUrl.mockResolvedValue({
      url: 'u',
      mimeType: 'image/jpeg',
      fileSize: 500,
    });
    expect(
      await createMediaLoader(db(), 'acc')('mid', {
        maxBytes: 100,
        mimeHint: null,
      })
    ).toBeNull();
    expect(h.downloadMedia).not.toHaveBeenCalled();
    h.getMediaUrl.mockResolvedValue({
      url: 'u',
      mimeType: 'image/jpeg',
      fileSize: null,
    });
    h.downloadMedia.mockResolvedValue({
      buffer: Buffer.alloc(200),
      contentType: 'image/jpeg',
    });
    expect(
      await createMediaLoader(db(), 'acc')('mid', {
        maxBytes: 100,
        mimeHint: null,
      })
    ).toBeNull();
  });

  it('returns null instead of throwing when Meta fails or there is no token', async () => {
    h.getMediaUrl.mockRejectedValue(new Error('expired'));
    expect(
      await createMediaLoader(db(), 'acc')('mid', {
        maxBytes: 100,
        mimeHint: null,
      })
    ).toBeNull();
    const noToken = fakeDb(() => ({ data: null })).db;
    expect(
      await createMediaLoader(noToken, 'acc')('mid', {
        maxBytes: 100,
        mimeHint: null,
      })
    ).toBeNull();
  });

  it('normalizes mime types', () => {
    expect(baseMime('audio/ogg; codecs=opus')).toBe('audio/ogg');
    expect(baseMime(null)).toBe('');
  });
});

describe('transcription', () => {
  it('finds an OpenAI key the account already has', () => {
    expect(
      openAiKeyFor(
        { provider: 'openai', apiKey: 'own', fallback: null },
        { provider: 'anthropic', apiKey: 'ant' }
      )
    ).toBe('own');
    expect(
      openAiKeyFor(
        {
          provider: 'anthropic',
          apiKey: null,
          fallback: { provider: 'openai', model: null, apiKey: 'fb' },
        },
        { provider: 'anthropic', apiKey: 'ant' }
      )
    ).toBe('fb');
    expect(
      openAiKeyFor(
        { provider: 'anthropic', apiKey: null, fallback: null },
        { provider: 'openai', apiKey: 'cfg' }
      )
    ).toBe('cfg');
    expect(
      openAiKeyFor(
        { provider: 'anthropic', apiKey: null, fallback: null },
        { provider: 'anthropic', apiKey: 'ant' }
      )
    ).toBeNull();
  });

  it('transcribes with the configured model', async () => {
    process.env.AI_AGENT_TRANSCRIBE_MODEL = 'gpt-transcribe';
    const create = vi.fn(async () => ({ text: '  Сәлеметсіз бе  ' }));
    const t = createOpenAiTranscriber({
      apiKey: 'k',
      timeoutMs: 1,
      client: { audio: { transcriptions: { create } } } as never,
    });
    expect(await t({ bytes: Buffer.from('ogg'), mimeType: 'audio/ogg' })).toBe(
      'Сәлеметсіз бе'
    );
    expect((create.mock.calls[0] as unknown[])[0]).toMatchObject({
      model: 'gpt-transcribe',
    });
    expect(transcribeModel()).toBe('gpt-transcribe');
  });

  it('returns null when transcription fails or is empty', async () => {
    const failing = createOpenAiTranscriber({
      apiKey: 'k',
      timeoutMs: 1,
      client: {
        audio: {
          transcriptions: { create: vi.fn().mockRejectedValue(new Error('x')) },
        },
      } as never,
    });
    expect(
      await failing({ bytes: Buffer.from(''), mimeType: 'audio/ogg' })
    ).toBeNull();
    const empty = createOpenAiTranscriber({
      apiKey: 'k',
      timeoutMs: 1,
      client: {
        audio: {
          transcriptions: { create: vi.fn(async () => ({ text: '' })) },
        },
      } as never,
    });
    expect(
      await empty({ bytes: Buffer.from(''), mimeType: 'audio/ogg' })
    ).toBeNull();
  });
});
