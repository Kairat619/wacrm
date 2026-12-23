import { createChunks } from '@supabase/ssr';
import { describe, expect, it } from 'vitest';
import {
  claimedUserId,
  sessionExpiresAt,
  sessionIsFresh,
  SESSION_FRESH_MARGIN_MS,
} from './session-cookie';

const KEY = 'sb-test-auth-token';
const NOW = Date.UTC(2026, 11, 23);

function encoded(expiresAtMs: number, extra: Record<string, unknown> = {}) {
  const session = {
    access_token: 'token',
    expires_at: expiresAtMs / 1000,
    ...extra,
  };
  return `base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`;
}

describe('sessionExpiresAt', () => {
  it('reads a single cookie', () => {
    expect(sessionExpiresAt([{ name: KEY, value: encoded(NOW) }])).toBe(NOW);
  });

  it('reads a session split by @supabase/ssr, in any order, past ten chunks', () => {
    const value = encoded(NOW, { user: { name: 'Қайрат'.repeat(4000) } });
    const chunks = createChunks(KEY, value);
    expect(chunks.length).toBeGreaterThan(10);
    expect(sessionExpiresAt(chunks.reverse())).toBe(NOW);
  });

  it('ignores the PKCE verifier cookie', () => {
    expect(
      sessionExpiresAt([
        { name: `${KEY}-code-verifier`, value: 'x' },
        { name: KEY, value: encoded(NOW) },
      ])
    ).toBe(NOW);
  });

  it.each([
    ['no cookie', []],
    ['garbage', [{ name: KEY, value: 'base64-%%%' }]],
    ['null', [{ name: KEY, value: 'null' }]],
    ['no token', [{ name: KEY, value: encoded(NOW, { access_token: '' }) }]],
    [
      'a whole cookie beside chunks',
      [
        { name: KEY, value: encoded(NOW) },
        { name: `${KEY}.0`, value: 'x' },
      ],
    ],
    [
      'two projects',
      [
        { name: KEY, value: encoded(NOW) },
        { name: 'sb-other-auth-token', value: encoded(NOW) },
      ],
    ],
  ])('returns null for %s', (_label, cookies) => {
    expect(sessionExpiresAt(cookies)).toBeNull();
  });
});

describe('sessionIsFresh', () => {
  const at = (ms: number) => [{ name: KEY, value: encoded(ms) }];

  it('needs more than the margin left', () => {
    expect(sessionIsFresh(at(NOW + SESSION_FRESH_MARGIN_MS + 1000), NOW)).toBe(true);
    expect(sessionIsFresh(at(NOW + SESSION_FRESH_MARGIN_MS), NOW)).toBe(false);
    expect(sessionIsFresh(at(NOW - 1000), NOW)).toBe(false);
    expect(sessionIsFresh([], NOW)).toBe(false);
  });
});

describe('claimedUserId', () => {
  const token = (payload: unknown) =>
    `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;

  it('reads the subject, or null when there is none', () => {
    expect(claimedUserId(token({ sub: 'user-1' }))).toBe('user-1');
    expect(claimedUserId(token({}))).toBeNull();
    expect(claimedUserId(token(null))).toBeNull();
    expect(claimedUserId('opaque')).toBeNull();
  });
});
