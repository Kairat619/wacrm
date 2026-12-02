import { describe, expect, it } from 'vitest';
import { buildAgentSystemPrompt, PROMPT_VERSION } from './prompt';
import { getStockAndPrice } from '@/lib/ai/tools/product-tools';
import { handoffToHuman } from '@/lib/ai/tools/crm-tools';

describe('sales prompt (v3)', () => {
  const prompt = buildAgentSystemPrompt(null);

  it('is version sales-v3', () => {
    expect(PROMPT_VERSION).toBe('sales-v3');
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
