import type { AgentProviderName } from './settings';
import type { AgentUsage } from './provider';

/**
 * Default models per provider. Claude IDs are current first-party IDs.
 * OpenAI has no default here on purpose: the account must name a model
 * that its OpenAI project actually serves (rev. 2 plan, open question 5).
 */
export const DEFAULT_AGENT_MODEL: Record<AgentProviderName, string | null> = {
  anthropic: 'claude-opus-5-5',
  openai: null,
};

export interface ModelPrice {
  /** USD per 1M tokens. */
  input: number;
  output: number;
  cacheRead: number;
  /** Cache writes (5-minute TTL) bill at 1.25x input. */
  cacheWrite: number;
}

function price(input: number, output: number, cacheRead: number): ModelPrice {
  return { input, output, cacheRead, cacheWrite: input * 1.25 };
}

/** Anthropic first-party list prices (Nov 2026). Re-check before budgeting. */
const KNOWN_PRICES: Record<string, ModelPrice> = {
  'claude-opus-5-5': price(4, 20, 0.2),
  'claude-sonnet-5-5': price(2, 10, 0.1),
  'claude-haiku-5-5': price(0.1, 0.5, 0.01),
};

/**
 * Price for a model: known table, overridable and extendable with
 * AI_AGENT_MODEL_PRICES='{"model-id":[input,output,cacheRead]}' (USD/1M),
 * which is how OpenAI prices are supplied once confirmed.
 */
export function modelPrice(model: string): ModelPrice | null {
  const raw = process.env.AI_AGENT_MODEL_PRICES;
  if (raw) {
    try {
      const table = JSON.parse(raw) as Record<string, number[]>;
      const entry = table[model];
      if (Array.isArray(entry) && entry.length >= 2) {
        const [i, o, c] = entry.map(Number);
        if ([i, o].every(Number.isFinite)) {
          return price(i, o, Number.isFinite(c) ? c : i * 0.1);
        }
      }
    } catch {
      console.warn(
        '[ai agent] AI_AGENT_MODEL_PRICES is not valid JSON — ignored.'
      );
    }
  }
  return KNOWN_PRICES[model] ?? null;
}

/** Cost of one turn in USD, or null when the model's price is unknown. */
export function turnCostUsd(model: string, usage: AgentUsage): number | null {
  const p = modelPrice(model);
  if (!p) return null;
  // `inputTokens` is uncached input; adapters normalize to that.
  return (
    (usage.inputTokens * p.input +
      usage.outputTokens * p.output +
      usage.cacheReadTokens * p.cacheRead +
      usage.cacheWriteTokens * p.cacheWrite) /
    1_000_000
  );
}

function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export interface AgentLimits {
  requestTimeoutMs: number;
  runTimeoutMs: number;
  maxOutputTokens: number;
  maxRunCostUsd: number;
}

export function agentLimits(provider: AgentProviderName): AgentLimits {
  return {
    requestTimeoutMs: positiveInt(
      process.env.AI_AGENT_REQUEST_TIMEOUT_MS,
      60_000
    ),
    runTimeoutMs: positiveInt(process.env.AI_AGENT_RUN_TIMEOUT_MS, 120_000),
    // Claude counts thinking against max_tokens, so it needs more room.
    maxOutputTokens: positiveInt(
      process.env.AI_AGENT_MAX_OUTPUT_TOKENS,
      provider === 'anthropic' ? 16_000 : 4_000
    ),
    maxRunCostUsd: positiveNumber(process.env.AI_AGENT_MAX_RUN_USD, 0.5),
  };
}
