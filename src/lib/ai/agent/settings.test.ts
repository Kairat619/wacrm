import { afterEach, describe, expect, it } from 'vitest';
import { encrypt } from '@/lib/whatsapp/encryption';
import { fakeDb } from '@/lib/ai/tools/fake-db.test-helper';
import { loadAgentSettings, toAgentSettings } from './settings';

const row = {
  account_id: 'acc',
  agent_mode: 'draft' as const,
  agent_provider: 'anthropic' as const,
  agent_model: 'claude-opus-5-5',
  agent_light_model: 'claude-haiku-5-5',
  agent_api_key: null,
  agent_effort: 'low' as const,
  fallback_provider: 'openai' as const,
  fallback_model: null,
  fallback_api_key: null as string | null,
  max_tool_rounds: 5,
  daily_budget_usd: '12.50',
  leads_pipeline_id: 'pipe',
  leads_stage_id: 'stage',
  allowed_stage_ids: null,
  assignment_policy: 'round_robin' as const,
};

afterEach(() => {
  delete process.env.AI_AGENT_ENABLED;
});

describe('loadAgentSettings', () => {
  it('returns null without touching the DB when the flag is off', async () => {
    const { db, queries } = fakeDb(() => ({ data: row }));
    expect(await loadAgentSettings(db, 'acc')).toBeNull();
    expect(queries).toHaveLength(0);
  });

  it('returns null when migration 067 is not applied', async () => {
    process.env.AI_AGENT_ENABLED = 'true';
    const { db } = fakeDb(() => ({
      error: { code: '42P01', message: 'missing' },
    }));
    expect(await loadAgentSettings(db, 'acc')).toBeNull();
  });

  it('returns null for mode off or no row', async () => {
    process.env.AI_AGENT_ENABLED = 'true';
    expect(
      await loadAgentSettings(fakeDb(() => ({ data: null })).db, 'acc')
    ).toBeNull();
    expect(
      await loadAgentSettings(
        fakeDb(() => ({ data: { ...row, agent_mode: 'off' } })).db,
        'acc'
      )
    ).toBeNull();
  });

  it('maps a row', async () => {
    process.env.AI_AGENT_ENABLED = 'true';
    const s = await loadAgentSettings(fakeDb(() => ({ data: row })).db, 'acc');
    expect(s).toMatchObject({
      mode: 'draft',
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      dailyBudgetUsd: 12.5,
      allowedStageIds: [],
      assignmentPolicy: 'round_robin',
      // fallback provider set but no key → no fallback
      fallback: null,
    });
  });
});

describe('toAgentSettings', () => {
  it('decrypts the fallback key', () => {
    const s = toAgentSettings({ ...row, fallback_api_key: encrypt('sk-test') });
    expect(s?.fallback).toEqual({
      provider: 'openai',
      model: null,
      apiKey: 'sk-test',
    });
  });

  it('drops an undecryptable key instead of throwing', () => {
    const s = toAgentSettings({ ...row, fallback_api_key: 'garbage' });
    expect(s?.fallback).toBeNull();
  });
});
