import { describe, expect, it, vi } from 'vitest';
import { fakeDb, type FakeQuery } from '@/lib/ai/tools/fake-db.test-helper';
import { buildAgentHistory, currentCustomerTurn, MAX_IMAGES } from './history';
import type { MediaLoader } from './media';

type Row = {
  id: string;
  sender_type: 'customer' | 'agent' | 'bot';
  content_type: string;
  content_text: string | null;
  media_id: string | null;
  media_type: string | null;
};

const row = (over: Partial<Row>): Row => ({
  id: 'm',
  sender_type: 'customer',
  content_type: 'text',
  content_text: null,
  media_id: null,
  media_type: null,
  ...over,
});

/** Messages are returned newest-first, as the query orders them. */
function dbWith(
  rows: Row[],
  extra: (q: FakeQuery) => unknown = () => undefined
) {
  return fakeDb((q) => {
    const r = extra(q);
    if (r) return r as never;
    if (q.table === 'messages') return { data: [...rows].reverse() };
    return { data: null };
  });
}

const jpeg: MediaLoader = async () => ({
  bytes: Buffer.from('img'),
  mimeType: 'image/jpeg',
});

describe('buildAgentHistory', () => {
  it('keeps text, shows customer photos as images with their caption', async () => {
    const { db } = dbWith([
      row({ id: '1', content_text: 'Сәлем' }),
      row({
        id: '2',
        content_type: 'image',
        content_text: 'осындай бар ма?',
        media_id: 'mid',
        media_type: 'image/jpeg',
      }),
      row({ id: '3', sender_type: 'agent', content_text: 'Қарап жатырмын' }),
    ]);
    const history = await buildAgentHistory(db, 'conv', {
      accountId: 'acc',
      loadMedia: jpeg,
      transcribe: null,
    });
    expect(history).toEqual([
      { role: 'user', content: 'Сәлем' },
      {
        role: 'user',
        content: [
          {
            type: 'image',
            mediaType: 'image/jpeg',
            data: Buffer.from('img').toString('base64'),
          },
          { type: 'text', text: '[Customer photo] осындай бар ма?' },
        ],
      },
      { role: 'assistant', content: 'Қарап жатырмын' },
    ]);
  });

  it(`shows only the newest ${MAX_IMAGES} photos as images`, async () => {
    const rows = Array.from({ length: MAX_IMAGES + 2 }, (_, i) =>
      row({
        id: `p${i}`,
        content_type: 'image',
        media_id: `mid${i}`,
        media_type: 'image/jpeg',
      })
    );
    const loadMedia = vi.fn(jpeg);
    const history = await buildAgentHistory(dbWith(rows).db, 'conv', {
      accountId: 'acc',
      loadMedia,
      transcribe: null,
    });
    expect(loadMedia).toHaveBeenCalledTimes(MAX_IMAGES);
    expect(history.slice(0, 2).map((m) => m.content)).toEqual([
      '[Customer sent a photo]',
      '[Customer sent a photo]',
    ]);
    expect(Array.isArray(history[history.length - 1].content)).toBe(true);
  });

  it('falls back to a placeholder when a photo can’t be loaded or isn’t a supported type', async () => {
    const { db } = dbWith([
      row({
        id: 'a',
        content_type: 'image',
        media_id: 'x',
        media_type: 'image/heic',
        content_text: 'cap',
      }),
      row({
        id: 'b',
        content_type: 'image',
        media_id: 'y',
        media_type: 'image/jpeg',
      }),
    ]);
    const history = await buildAgentHistory(db, 'conv', {
      accountId: 'acc',
      loadMedia: async () => null,
      transcribe: null,
    });
    expect(history.map((m) => m.content)).toEqual([
      '[Customer sent a photo] cap',
      '[Customer sent a photo]',
    ]);
  });

  it('uses a cached transcript for a voice note', async () => {
    const transcribe = vi.fn();
    const { db } = dbWith(
      [
        row({
          id: 'v',
          content_type: 'audio',
          media_id: 'aud',
          media_type: 'audio/ogg; codecs=opus',
        }),
      ],
      (q) =>
        q.table === 'ai_media_transcripts' && q.op === 'select'
          ? { data: { transcript: 'Қазан керек' } }
          : undefined
    );
    const history = await buildAgentHistory(db, 'conv', {
      accountId: 'acc',
      loadMedia: jpeg,
      transcribe,
    });
    expect(history[0].content).toBe(
      '[Voice message, transcribed]: Қазан керек'
    );
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('transcribes a new voice note once and saves it', async () => {
    const transcribe = vi.fn(async () => 'Нужен казан на 32 литра');
    const loadMedia = vi.fn(async () => ({
      bytes: Buffer.from('ogg'),
      mimeType: 'audio/ogg',
    }));
    const { db, queries } = dbWith([
      row({
        id: 'v',
        content_type: 'audio',
        media_id: 'aud',
        media_type: 'audio/ogg',
      }),
    ]);
    const history = await buildAgentHistory(db, 'conv', {
      accountId: 'acc',
      loadMedia,
      transcribe,
    });
    expect(history[0].content).toBe(
      '[Voice message, transcribed]: Нужен казан на 32 литра'
    );
    expect(loadMedia).toHaveBeenCalledWith(
      'aud',
      expect.objectContaining({ mimeHint: 'audio/ogg' })
    );
    const saved = queries.find(
      (q) => q.table === 'ai_media_transcripts' && q.op === 'insert'
    );
    expect(saved?.payload).toMatchObject({
      message_id: 'v',
      account_id: 'acc',
      media_id: 'aud',
      transcript: 'Нужен казан на 32 литра',
    });
  });

  it('marks a voice note it could not transcribe', async () => {
    const { db } = dbWith([
      row({ id: 'v', content_type: 'audio', media_id: 'aud' }),
    ]);
    const none = await buildAgentHistory(db, 'conv', {
      accountId: 'acc',
      loadMedia: jpeg,
      transcribe: null,
    });
    expect(none[0].content).toBe(
      '[Customer sent a voice message that could not be transcribed]'
    );
    const failed = await buildAgentHistory(db, 'conv', {
      accountId: 'acc',
      loadMedia: jpeg,
      transcribe: async () => null,
    });
    expect(failed[0].content).toBe(
      '[Customer sent a voice message that could not be transcribed]'
    );
  });

  it('describes other attachments', async () => {
    const { db } = dbWith([
      row({ id: 'd', content_type: 'document', content_text: 'invoice.pdf' }),
      row({ id: 'l', content_type: 'location' }),
      row({ id: 'e', content_type: 'text', content_text: '   ' }),
    ]);
    const history = await buildAgentHistory(db, 'conv', {
      accountId: 'acc',
      loadMedia: jpeg,
      transcribe: null,
    });
    expect(history.map((m) => m.content)).toEqual([
      '[Customer sent a document: invoice.pdf]',
      '[Customer sent a location]',
    ]);
  });
});

describe('currentCustomerTurn', () => {
  const photo = {
    role: 'user' as const,
    content: [
      { type: 'image' as const, mediaType: 'image/jpeg', data: 'x' },
      { type: 'text' as const, text: '[Customer photo]' },
    ],
  };
  const says = (role: 'user' | 'assistant', content: string) => ({
    role,
    content,
  });

  it('covers every message since our last one', () => {
    const turn = currentCustomerTurn([
      says('assistant', 'Сәлем!'),
      photo,
      says('user', 'Бағасы қанша?'),
    ]);
    expect(turn.pointsAtPicture).toBe(true);
    expect(turn.text).toContain('Бағасы қанша?');
  });

  it('is over once we asked and the customer answered', () => {
    expect(
      currentCustomerTurn([
        photo,
        says('assistant', 'Бұл S-0556 ма?'),
        says('user', 'Иә'),
      ])
    ).toEqual({ text: 'Иә', pointsAtPicture: false });
  });

  it.each([
    ['Стористегі алқа қанша?', true],
    ['Кольцо из сторис есть?', true],
    ['Эфирдегі сақина', true],
    ['Сохранилась история заказа?', false],
    ['Сақина бар ма?', false],
  ])('%s → %s', (text, expected) => {
    expect(currentCustomerTurn([says('user', text)]).pointsAtPicture).toBe(
      expected
    );
  });
});
