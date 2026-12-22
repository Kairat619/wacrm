import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildAgentSystemPrompt,
  buildContextNote,
  PROMPT_VERSION,
} from './prompt';
import { getStockAndPrice } from '@/lib/ai/tools/product-tools';
import { handoffToHuman } from '@/lib/ai/tools/crm-tools';

describe('business name', () => {
  afterEach(() => {
    delete process.env.AI_AGENT_BUSINESS_NAME;
  });

  it('defaults to the exact sales-v6 text', () => {
    // SHA-256 of the sales-v6 base prompt as it was before the business
    // name became configurable. A wording change must bump PROMPT_VERSION.
    const sha = createHash('sha256')
      .update(buildAgentSystemPrompt(null))
      .digest('hex');
    expect(sha).toBe(
      '8278fa741a36be5b56adc542f3162e8fd51065a0da43e6eb59af4386f6745b76'
    );
  });

  it('names the business from AI_AGENT_BUSINESS_NAME', () => {
    process.env.AI_AGENT_BUSINESS_NAME = 'Altynozen';
    const prompt = buildAgentSystemPrompt(null);
    expect(prompt.startsWith('You are a sales assistant for Altynozen,')).toBe(
      true
    );
    expect(prompt).not.toContain('Sharapat');
  });
});

describe('sales prompt (v4)', () => {
  const prompt = buildAgentSystemPrompt(null);

  it('is version sales-v6', () => {
    expect(PROMPT_VERSION).toBe('sales-v6');
  });

  it('tells the model unconfirmed stock is not a reason to hand off', () => {
    expect(prompt).toContain(
      'Unconfirmed stock is never a reason to hand off on its own.'
    );
    expect(prompt).toContain(
      "Do not hand off only because availability isn't confirmed"
    );
    // Ready-to-buy still hands off, even if phrased as a stock question.
    expect(prompt).toContain('Hand off when the customer is ready to buy');
  });

  it('keeps the tool descriptions consistent with the prompt', () => {
    expect(handoffToHuman.description).toContain(
      'Not for unconfirmed stock alone'
    );
    expect(getStockAndPrice.description).toContain(
      'Only quote fields this tool marks as quotable'
    );
  });

  it('stays byte-stable for prompt caching', () => {
    expect(buildAgentSystemPrompt(null)).toBe(prompt);
    expect(prompt).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });
});

describe('night shift context (v4)', () => {
  it('asks for an honest lead grade', () => {
    const prompt = buildAgentSystemPrompt(null);
    expect(prompt).toContain('Grade every lead with lead_quality');
  });

  it('tells the model when reps are offline and when they are back', () => {
    const base = {
      now: new Date('2026-12-05T18:00:00Z'),
      contactName: null,
      knowledge: [],
    };
    expect(
      buildContextNote({
        ...base,
        repHours: { start: 10, end: 22, online: false },
      })
    ).toContain('Sales reps are offline now. They are back at 10:00');
    expect(
      buildContextNote({
        ...base,
        repHours: { start: 10, end: 22, online: true },
      })
    ).toContain('Sales reps are online now (working hours 10:00–22:00)');
    expect(buildContextNote(base)).not.toContain('Sales reps');
  });
});

describe('earlier messages and confirmed stock (v5)', () => {
  const prompt = buildAgentSystemPrompt(null);

  it('never lets the model comment on or apologise for earlier replies', () => {
    expect(prompt).toContain(
      'Never comment on them, correct them, apologise for them'
    );
    expect(prompt).toContain('check it again with get_stock_and_price first');
  });

  it('states confirmed stock plainly', () => {
    expect(prompt).toContain("don't add that a rep will confirm availability");
  });
});

describe('prices only from the price tool (v6)', () => {
  const prompt = buildAgentSystemPrompt(null);

  it('never repeats a price from the customer, the stream or earlier messages', () => {
    expect(prompt).toContain(
      'Every price you write must come from get_stock_and_price in this reply'
    );
    expect(prompt).toContain('Name such items without a price.');
  });

  it('hands the price of an uncatalogued stream item to a rep', () => {
    expect(prompt).toContain(
      "If a product isn't in the catalog (for example an item shown on a live stream), say a sales rep will confirm its price"
    );
  });
});
