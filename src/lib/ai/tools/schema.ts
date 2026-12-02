/**
 * The JSON Schema subset our agent tools use, plus a validator for it.
 *
 * Tool schemas are written once and sent to both providers (OpenAI strict
 * function calling and Anthropic `strict: true` tools). Both strict modes
 * want every property listed in `required` and `additionalProperties:
 * false`, so an optional argument is expressed as a nullable type
 * (`type: ['string', 'null']`), never by leaving it out of `required`.
 *
 * Provider-side strict mode is not trusted alone: every call is validated
 * here again before it runs.
 */

type Primitive = 'string' | 'integer' | 'number' | 'boolean' | 'null';

export interface StringSchema {
  type: 'string' | ['string', 'null'];
  description?: string;
  enum?: readonly string[];
  minLength?: number;
  maxLength?: number;
}

export interface NumberSchema {
  type: 'integer' | 'number' | ['integer', 'null'] | ['number', 'null'];
  description?: string;
  minimum?: number;
  maximum?: number;
}

export interface BooleanSchema {
  type: 'boolean' | ['boolean', 'null'];
  description?: string;
}

export interface ArraySchema {
  type: 'array' | ['array', 'null'];
  description?: string;
  items: PropertySchema;
  maxItems?: number;
}

export interface ObjectSchema {
  type: 'object' | ['object', 'null'];
  description?: string;
  properties: Record<string, PropertySchema>;
  required: readonly string[];
  additionalProperties: false;
}

export type PropertySchema =
  StringSchema | NumberSchema | BooleanSchema | ArraySchema | ObjectSchema;

export type ValidationResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; errors: string[] };

function typesOf(schema: PropertySchema): Primitive[] | string[] {
  return Array.isArray(schema.type) ? schema.type : [schema.type];
}

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case 'null':
      return value === null;
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'array':
      return Array.isArray(value);
    case 'object':
      return (
        typeof value === 'object' && value !== null && !Array.isArray(value)
      );
    default:
      return false;
  }
}

function check(
  schema: PropertySchema,
  value: unknown,
  path: string,
  errors: string[]
): void {
  const types = typesOf(schema);
  const matched = types.find((t) => typeMatches(t, value));
  if (!matched) {
    errors.push(`${path}: expected ${types.join(' or ')}`);
    return;
  }
  if (matched === 'null') return;

  if (matched === 'string') {
    const s = schema as StringSchema;
    const str = value as string;
    if (s.enum && !s.enum.includes(str)) {
      errors.push(`${path}: must be one of ${s.enum.join(', ')}`);
    }
    if (s.minLength != null && str.trim().length < s.minLength) {
      errors.push(`${path}: shorter than ${s.minLength}`);
    }
    if (s.maxLength != null && str.length > s.maxLength) {
      errors.push(`${path}: longer than ${s.maxLength}`);
    }
    return;
  }

  if (matched === 'integer' || matched === 'number') {
    const n = schema as NumberSchema;
    const num = value as number;
    if (n.minimum != null && num < n.minimum) {
      errors.push(`${path}: below ${n.minimum}`);
    }
    if (n.maximum != null && num > n.maximum) {
      errors.push(`${path}: above ${n.maximum}`);
    }
    return;
  }

  if (matched === 'array') {
    const a = schema as ArraySchema;
    const arr = value as unknown[];
    if (a.maxItems != null && arr.length > a.maxItems) {
      errors.push(`${path}: more than ${a.maxItems} items`);
    }
    arr.forEach((item, i) => check(a.items, item, `${path}[${i}]`, errors));
    return;
  }

  if (matched === 'object') {
    const o = schema as ObjectSchema;
    const obj = value as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (!(key in o.properties)) errors.push(`${path}.${key}: not allowed`);
    }
    for (const key of o.required) {
      if (!(key in obj)) errors.push(`${path}.${key}: required`);
    }
    for (const [key, prop] of Object.entries(o.properties)) {
      if (key in obj) check(prop, obj[key], `${path}.${key}`, errors);
    }
  }
}

/** Validate tool-call arguments (already JSON-parsed) against a tool schema. */
export function validateToolInput(
  schema: ObjectSchema,
  input: unknown
): ValidationResult {
  const errors: string[] = [];
  check(schema, input, 'input', errors);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: input as Record<string, unknown> };
}
