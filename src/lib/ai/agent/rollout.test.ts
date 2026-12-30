import { describe, expect, it } from 'vitest';
import {
  goesLive,
  isBusinessHours,
  localHour,
  riskyTopic,
  rolloutBucket,
  sendDecision,
  waitForRepNotice,
  type SendFacts,
} from './rollout';
import type { AgentSettings } from './settings';

const live = (
  over: Partial<AgentSettings['live']> = {}
): Pick<AgentSettings, 'mode' | 'live'> => ({
  mode: 'live',
  live: {
    percent: 100,
    schedule: 'always',
    businessHoursStart: 9,
    businessHoursEnd: 19,
    ...over,
  },
});

// 15:00 UTC = 20:00 in Almaty (after hours); 06:00 UTC = 11:00 (business hours).
const EVENING = new Date('2026-12-02T15:00:00Z');
const MORNING = new Date('2026-12-02T06:00:00Z');

describe('rolloutBucket', () => {
  it('is stable per conversation and spreads across 0–99', () => {
    expect(rolloutBucket('conv-a')).toBe(rolloutBucket('conv-a'));
    const buckets = new Set(
      Array.from({ length: 500 }, (_, i) => rolloutBucket(`c${i}`))
    );
    expect(buckets.size).toBeGreaterThan(80);
    for (const b of buckets) expect(b >= 0 && b < 100).toBe(true);
  });
});

describe('business hours (Almaty, UTC+5)', () => {
  it('converts to local hour and checks the window', () => {
    expect(localHour(EVENING)).toBe(20);
    expect(isBusinessHours(MORNING, 9, 19)).toBe(true);
    expect(isBusinessHours(EVENING, 9, 19)).toBe(false);
    // Overnight window, e.g. 22–06.
    expect(isBusinessHours(new Date('2026-12-02T20:00:00Z'), 22, 6)).toBe(true);
  });
});

describe('goesLive', () => {
  it('needs live mode, the global switch, the percentage and the schedule', () => {
    expect(goesLive(live(), 'c', MORNING, true)).toBe(true);
    expect(goesLive(live(), 'c', MORNING, false)).toBe(false);
    expect(goesLive({ ...live(), mode: 'draft' }, 'c', MORNING, true)).toBe(
      false
    );
    expect(goesLive(live({ percent: 0 }), 'c', MORNING, true)).toBe(false);
    expect(
      goesLive(live({ schedule: 'after_hours' }), 'c', MORNING, true)
    ).toBe(false);
    expect(
      goesLive(live({ schedule: 'after_hours' }), 'c', EVENING, true)
    ).toBe(true);
  });

  it('includes exactly the conversations below the percentage', () => {
    const ids = Array.from({ length: 1000 }, (_, i) => `conv-${i}`);
    const share =
      ids.filter((id) => goesLive(live({ percent: 20 }), id, MORNING, true))
        .length / ids.length;
    expect(share).toBeGreaterThan(0.12);
    expect(share).toBeLessThan(0.28);
  });
});

describe('riskyTopic', () => {
  it.each([
    ['Каспи арқылы төлеймін', 'payment'],
    ['Как оплатить?', 'payment'],
    ['Хочу оформить заказ', 'order'],
    ['Тапсырыс бергім келеді', 'order'],
    ['Скидка будет?', 'discount'],
    ['Жеңілдік бар ма?', 'discount'],
    ['Хочу вернуть товар', 'return'],
    ['Товар сломался, это обман', 'complaint'],
    ['Позовите менеджера', 'human'],
  ])('%s → %s', (text, topic) => {
    expect(riskyTopic(text)).toBe(topic);
  });

  it.each([
    ['Осыны аламын', 'order'],
    ['Алайын', 'order'],
    ['Беру', 'order'],
    ['Беру!', 'order'],
    ['Калай толеймин?', 'payment'],
    ['Женилдик барма', 'discount'],
    ['Конырау шалыныз', 'human'],
  ])('real spellings: %s → %s', (text, topic) => {
    expect(riskyTopic(text)).toBe(topic);
  });

  it.each([
    '5 адамға қазан бар ма?',
    'Казан на 5 человек есть?',
    'Оптимальный размер какой?',
    'Сколько стоит карта памяти?',
    'Плохо видно, пришлите фото',
    'Тапсырыс беру үшін толық ақпарат алғым келеді',
    'Бұлар таза күміс пе?',
    'Сакиналар барма 10мын га дейын?',
  ])('is a question she can answer: %s', (text) => {
    expect(riskyTopic(text)).toBeNull();
  });

  it('lets plain product questions through', () => {
    expect(riskyTopic('Қазан 32 литр бар ма?')).toBeNull();
    expect(riskyTopic('Какие размеры есть?')).toBeNull();
    expect(riskyTopic('Do you have it in black?')).toBeNull();
  });
});

describe('sendDecision', () => {
  const facts = (
    over: Partial<SendFacts> = {},
    result: Partial<SendFacts['result']> = {}
  ): SendFacts => ({
    result: {
      outcome: 'replied',
      draftText: 'Иә, бар. Қай қалаға?',
      unverifiedPrices: [],
      ...result,
    },
    customerText: 'Қазан бар ма?',
    customerAt: new Date('2026-12-02T10:00:00Z'),
    now: new Date('2026-12-02T10:01:00Z'),
    newerInbound: false,
    automationsActive: false,
    ...over,
  });

  it('sends a clean reply to a plain question', () => {
    expect(sendDecision(facts())).toEqual({ send: true, kind: 'reply' });
  });

  it('holds back for every gate', () => {
    expect(sendDecision(facts({}, { draftText: ' ' }))).toMatchObject({
      send: false,
      reason: 'no reply text',
    });
    expect(sendDecision(facts({}, { outcome: 'drafted' }))).toMatchObject({
      send: false,
      reason: 'outcome drafted',
    });
    expect(sendDecision(facts({}, { unverifiedPrices: [9000] }))).toMatchObject(
      { reason: 'unverified price in reply' }
    );
    expect(sendDecision(facts({ newerInbound: true }))).toMatchObject({
      reason: 'a newer customer message arrived',
    });
    expect(sendDecision(facts({ automationsActive: true }))).toMatchObject({
      reason: 'automations reply on this account',
    });
    expect(
      sendDecision(facts({ now: new Date('2026-12-03T09:30:00Z') }))
    ).toMatchObject({ reason: '24h window closing' });
    expect(
      sendDecision(facts({ customerText: 'Скидка будет?' }))
    ).toMatchObject({ reason: 'kept for a human: discount' });
    expect(
      sendDecision(facts({}, { draftText: 'x'.repeat(1001) }))
    ).toMatchObject({ reason: 'reply too long' });
  });

  it('still sends the handoff notice when a newer message arrived', () => {
    expect(
      sendDecision(facts({ newerInbound: true }, { outcome: 'handoff' }))
    ).toEqual({ send: true, kind: 'handoff_notice' });
  });

  it('allows the one handoff notice even on a risky topic, but still checks prices', () => {
    expect(
      sendDecision(
        facts(
          { customerText: 'Как оплатить?' },
          { outcome: 'handoff', draftText: 'Менеджер скоро ответит.' }
        )
      )
    ).toEqual({
      send: true,
      kind: 'handoff_notice',
    });
    expect(
      sendDecision(facts({}, { outcome: 'handoff', unverifiedPrices: [1] }))
    ).toMatchObject({ send: false });
  });
});

describe('waitForRepNotice', () => {
  const hours = { businessHoursStart: 10, businessHoursEnd: 22 };
  const NIGHT = new Date('2026-12-02T20:00:00Z'); // 01:00 in Almaty

  it('answers in the customer’s language and says when reps are back', () => {
    expect(waitForRepNotice('Осыны аламын', hours, NIGHT)).toMatch(
      /Менеджеріміз.*10:00/
    );
    expect(waitForRepNotice('Беру это кольцо', hours, NIGHT)).toMatch(
      /Менеджер ответит.*10:00/
    );
    expect(waitForRepNotice('I will take it', hours, NIGHT)).toMatch(/10:00/);
  });

  it('says "soon" in working hours, and defaults to Kazakh', () => {
    expect(waitForRepNotice('', hours, MORNING)).toContain('жақында');
  });
});
