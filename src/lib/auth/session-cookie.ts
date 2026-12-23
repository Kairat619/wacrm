/**
 * Reads the Supabase session cookie without contacting Supabase.
 *
 * Nothing here is verified: the cookie comes from the caller. Use it to decide
 * whether a refresh is due or what to look up early, never to grant access.
 */

interface Cookie {
  name: string;
  value: string;
}

const SESSION_COOKIE = /^(.+-auth-token)(?:\.(\d+))?$/;
const BASE64_PREFIX = 'base64-';

/**
 * auth-js refreshes a token within 90 seconds of expiry. Staying outside that
 * window means the route handler won't need to rotate it either.
 */
export const SESSION_FRESH_MARGIN_MS = 3 * 60 * 1000;

function decodeBase64Url(value: string): string {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(
    Uint8Array.from(binary, (char) => char.charCodeAt(0))
  );
}

/** When the access token expires, or null if the cookie can't be read. */
export function sessionExpiresAt(cookies: readonly Cookie[]): number | null {
  const parts = cookies.flatMap(({ name, value }) => {
    const match = SESSION_COOKIE.exec(name);
    return match
      ? [{ key: match[1], index: match[2] ? Number(match[2]) : null, value }]
      : [];
  });
  if (parts.length === 0) return null;
  if (parts.some((part) => part.key !== parts[0].key)) return null;
  // A whole cookie next to chunks is a leftover; let auth-js sort it out.
  if (parts.length > 1 && parts.some((part) => part.index === null)) return null;

  const raw = parts
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map((part) => part.value)
    .join('');
  try {
    const json = raw.startsWith(BASE64_PREFIX)
      ? decodeBase64Url(raw.slice(BASE64_PREFIX.length))
      : raw;
    const session = JSON.parse(json) as {
      access_token?: unknown;
      expires_at?: unknown;
    } | null;
    if (!session?.access_token || typeof session.expires_at !== 'number') {
      return null;
    }
    return session.expires_at * 1000;
  } catch {
    // Unreadable cookie: the caller falls back to the full check.
    return null;
  }
}

export function sessionIsFresh(
  cookies: readonly Cookie[],
  now: number = Date.now()
): boolean {
  const expiresAt = sessionExpiresAt(cookies);
  return expiresAt !== null && expiresAt - now > SESSION_FRESH_MARGIN_MS;
}

/** The user id an access token claims to be for. Unverified. */
export function claimedUserId(accessToken: string): string | null {
  try {
    const claims = JSON.parse(
      decodeBase64Url(accessToken.split('.')[1] ?? '')
    ) as { sub?: unknown } | null;
    return typeof claims?.sub === 'string' ? claims.sub : null;
  } catch {
    // Not a readable JWT: the caller waits for the verified id instead.
    return null;
  }
}
