import { describe, expect, it } from 'vitest';
import { validateToolInput, type ObjectSchema } from './schema';
import { AGENT_TOOLS } from './registry';

const schema: ObjectSchema = {
  type: 'object',
  properties: {
    query: { type: 'string', minLength: 2, maxLength: 5 },
    kind: { type: 'string', enum: ['a', 'b'] },
    qty: { type: ['integer', 'null'], minimum: 1, maximum: 3 },
    ids: { type: 'array', items: { type: 'string' }, maxItems: 2 },
  },
  required: ['query', 'kind', 'qty', 'ids'],
  additionalProperties: false,
};

describe('validateToolInput', () => {
  it('accepts valid input, including null for nullable fields', () => {
    const r = validateToolInput(schema, {
      query: 'abc',
      kind: 'a',
      qty: null,
      ids: ['x'],
    });
    expect(r.ok).toBe(true);
  });

  it('reports missing, extra, wrong-type and out-of-range values', () => {
    const r = validateToolInput(schema, {
      query: 'a',
      kind: 'z',
      qty: 4.5,
      ids: ['x', 'y', 1],
      extra: true,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors).toEqual(
      expect.arrayContaining([
        'input.extra: not allowed',
        'input.query: shorter than 2',
        'input.kind: must be one of a, b',
        'input.qty: expected integer or null',
        'input.ids: more than 2 items',
        'input.ids[2]: expected string',
      ])
    );
  });

  it('rejects a non-object and missing required keys', () => {
    expect(validateToolInput(schema, 'nope').ok).toBe(false);
    const r = validateToolInput(schema, { query: 'abc' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toContain('input.kind: required');
  });
});

describe('tool schemas are strict-mode compatible', () => {
  it.each(AGENT_TOOLS.map((t) => [t.name, t] as const))(
    '%s lists every property as required and forbids extras',
    (_name, tool) => {
      const s = tool.inputSchema;
      expect(s.additionalProperties).toBe(false);
      expect([...s.required].sort()).toEqual(Object.keys(s.properties).sort());
      expect(tool.description.length).toBeGreaterThan(20);
    }
  );

  it('has unique tool names in the provider-safe charset', () => {
    const names = AGENT_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^[a-z_]{1,64}$/);
  });
});
