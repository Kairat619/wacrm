import { describe, expect, it, vi } from 'vitest';
import { fakeDb } from './fake-db.test-helper';
import { AGENT_TOOLS, executeToolCall, toolDefinitions } from './registry';
import { newRunState, type ToolContext } from './types';

function ctx(): ToolContext {
  return {
    db: fakeDb(() => ({ data: { name: 'Aigerim' } })).db,
    accountId: 'acc',
    conversationId: 'conv',
    contactId: 'contact',
    configOwnerUserId: 'owner',
    settings: {
      leadsPipelineId: null,
      leadsStageId: null,
      allowedStageIds: [],
      assignmentPolicy: 'queue',
    },
    handoffAgentId: null,
    allowWrites: false,
    now: () => new Date(),
    fetchImpl: vi.fn() as unknown as typeof fetch,
    state: newRunState(),
  };
}

describe('executeToolCall', () => {
  it('rejects unknown tools and records the call', async () => {
    const c = ctx();
    const r = await executeToolCall('drop_tables', {}, c);
    expect(!r.ok && r.error.code).toBe('unknown_tool');
    expect(c.state.toolCalls).toHaveLength(1);
    expect(c.state.toolCalls[0]).toMatchObject({
      name: 'drop_tables',
      ok: false,
    });
  });

  it('parses JSON-string arguments and validates them', async () => {
    const c = ctx();
    const bad = await executeToolCall('search_products', '{"query": 5}', c);
    expect(!bad.ok && bad.error.code).toBe('invalid_input');
    const broken = await executeToolCall('search_products', '{oops', c);
    expect(!broken.ok && broken.error.code).toBe('invalid_input');
  });

  it('treats an empty string as no arguments', async () => {
    const r = await executeToolCall('get_contact', '', ctx());
    expect(r.ok).toBe(true);
  });

  it('turns a throwing tool into an internal error', async () => {
    const tool = AGENT_TOOLS.find((t) => t.name === 'get_contact')!;
    const spy = vi.spyOn(tool, 'execute').mockRejectedValueOnce(new Error('x'));
    const r = await executeToolCall('get_contact', {}, ctx());
    expect(!r.ok && r.error.code).toBe('internal');
    spy.mockRestore();
  });
});

describe('toolDefinitions', () => {
  it('exposes no execute functions and keeps a stable order', () => {
    const defs = toolDefinitions();
    expect(defs.map((d) => d.name)).toEqual(AGENT_TOOLS.map((t) => t.name));
    for (const d of defs) expect(d).not.toHaveProperty('execute');
  });
});
