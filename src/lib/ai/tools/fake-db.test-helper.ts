import type { SupabaseClient } from '@supabase/supabase-js';

/** One recorded Supabase query: table, operation, filters and payload. */
export interface FakeQuery {
  table: string;
  op: 'select' | 'insert' | 'update';
  filters: Record<string, unknown>;
  payload?: unknown;
  head?: boolean;
}

export interface FakeResponse {
  data?: unknown;
  error?: { code?: string; message: string } | null;
  count?: number | null;
}

/**
 * A chainable stand-in for the Supabase query builder. Every finished
 * query is recorded in `queries` and answered by `respond`.
 */
export function fakeDb(respond: (q: FakeQuery) => FakeResponse) {
  const queries: FakeQuery[] = [];

  function builder(table: string) {
    const q: FakeQuery = { table, op: 'select', filters: {} };
    const run = (): Promise<Required<FakeResponse>> => {
      queries.push(q);
      const r = respond(q);
      return Promise.resolve({
        data: r.data ?? null,
        error: r.error ?? null,
        count: r.count ?? null,
      });
    };
    const b = {
      select(_cols?: string, opts?: { head?: boolean }) {
        if (q.op === 'select') q.head = opts?.head ?? false;
        return b;
      },
      insert(payload: unknown) {
        q.op = 'insert';
        q.payload = payload;
        return b;
      },
      upsert(payload: unknown) {
        q.op = 'insert';
        q.payload = payload;
        return b;
      },
      or(expr: string) {
        q.filters.or = expr;
        return b;
      },
      not(col: string, op: string, val: unknown) {
        q.filters[`${col}:not.${op}`] = val;
        return b;
      },
      gt(col: string, val: unknown) {
        q.filters[`${col}>`] = val;
        return b;
      },
      lte(col: string, val: unknown) {
        q.filters[`${col}<=`] = val;
        return b;
      },
      neq(col: string, val: unknown) {
        q.filters[`${col}!=`] = val;
        return b;
      },
      gte(col: string, val: unknown) {
        q.filters[`${col}>=`] = val;
        return b;
      },
      update(payload: unknown) {
        q.op = 'update';
        q.payload = payload;
        return b;
      },
      eq(col: string, val: unknown) {
        q.filters[col] = val;
        return b;
      },
      in(col: string, val: unknown) {
        q.filters[col] = val;
        return b;
      },
      contains: () => b,
      order: () => b,
      limit: () => b,
      maybeSingle: run,
      single: run,
      then<T>(
        onFulfilled: (v: Required<FakeResponse>) => T,
        onRejected?: (e: unknown) => T
      ) {
        return run().then(onFulfilled, onRejected);
      },
    };
    return b;
  }

  const db = {
    from: (table: string) => builder(table),
    rpc: (name: string, args: unknown) => {
      const q: FakeQuery = {
        table: `rpc:${name}`,
        op: 'select',
        filters: {},
        payload: args,
      };
      queries.push(q);
      const r = respond(q);
      return Promise.resolve({ data: r.data ?? null, error: r.error ?? null });
    },
  } as unknown as SupabaseClient;
  return { db, queries };
}
