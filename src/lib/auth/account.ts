// ============================================================
// Server-side account context — for API routes and server
// components. Reads the caller's profile + account in one round
// trip and verifies role on demand.
//
// IMPORTANT: this module is server-only. It imports the Supabase
// SSR client (`@/lib/supabase/server`), which reads `next/headers`
// cookies. Importing it from a client component will fail at
// build time with the standard Next.js "You're importing a
// component that needs `next/headers`" error — that's the
// boundary check; we don't need the `server-only` package.
//
// Calling convention
// ------------------
// API routes don't need to redo `supabase.auth.getUser()` — they
// receive a fully-loaded context from `requireRole`:
//
//   try {
//     const ctx = await requireRole("admin");
//     // ctx.supabase — the SSR client (RLS scoped to this user)
//     // ctx.userId  — auth.uid()
//     // ctx.accountId / ctx.role / ctx.account
//   } catch (err) {
//     return errorResponse(err); // see toErrorResponse() below
//   }
// ============================================================

import { NextResponse } from "next/server";
import {
  isAuthRetryableFetchError,
  type SupabaseClient,
} from "@supabase/supabase-js";

import { createClient } from "@/lib/supabase/server";
import { hasMinRole, isAccountRole, type AccountRole } from "./roles";
import { claimedUserId } from "./session-cookie";
import { getT } from "@/lib/i18n/translate";

const t = getT("LibErrors.auth");

// ------------------------------------------------------------
// Errors
//
// Custom classes so API routes can map a single `catch` to the
// right HTTP status without sprinkling 401/403 strings everywhere.
// ------------------------------------------------------------

export class UnauthorizedError extends Error {
  readonly status = 401 as const;
  constructor(message = t("unauthorized")) {
    super(message);
    this.name = "UnauthorizedError";
  }
}

export class ForbiddenError extends Error {
  readonly status = 403 as const;
  constructor(message = t("forbidden")) {
    super(message);
    this.name = "ForbiddenError";
  }
}

/**
 * Supabase couldn't be reached to check the session. Kept apart from 401 so a
 * momentary outage doesn't tell a signed-in user they're logged out.
 */
export class AuthUnavailableError extends Error {
  readonly status = 503 as const;
  constructor(message = "Authentication service unavailable") {
    super(message);
    this.name = "AuthUnavailableError";
  }
}

/**
 * Convert one of the typed errors above (or anything else) into a
 * `NextResponse`. Routes can do:
 *
 *   } catch (err) {
 *     return toErrorResponse(err);
 *   }
 *
 * Unknown errors collapse to 500 with the generic message — we
 * never leak `err.message` for non-classified errors to keep
 * server internals out of the wire.
 */
export function toErrorResponse(err: unknown): NextResponse {
  if (err instanceof UnauthorizedError || err instanceof ForbiddenError) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  if (err instanceof AuthUnavailableError) {
    return NextResponse.json(
      { error: err.message },
      { status: err.status, headers: { "Retry-After": "5" } },
    );
  }
  console.error("[toErrorResponse] uncategorized error:", err);
  return NextResponse.json({ error: t("internal") }, { status: 500 });
}

// ------------------------------------------------------------
// Account context
// ------------------------------------------------------------

export interface MemberContext {
  /** Supabase SSR client, RLS scoped to the calling user. */
  supabase: SupabaseClient;
  /** `auth.uid()` for the caller. Always defined when this resolves. */
  userId: string;
  /** Caller's account_id from their profile row. */
  accountId: string;
  /** Caller's role within their account. */
  role: AccountRole;
}

export interface AccountContext extends MemberContext {
  /** Lightweight account meta — id + name. */
  account: { id: string; name: string };
}

/**
 * Resolve the caller's user + account id + role, without the account's name.
 *
 * The profile is read while Supabase verifies the session, using the user id
 * the token claims. That is safe because the result is only used once the
 * verified user has the same id, and because the query carries the same token,
 * so the database rejects a forged one by itself.
 */
export async function getCurrentMember(): Promise<MemberContext> {
  const supabase = await createClient();

  const {
    data: { session },
    error: sessionErr,
  } = await supabase.auth.getSession();
  if (!session) {
    if (isAuthRetryableFetchError(sessionErr)) throw new AuthUnavailableError();
    throw new UnauthorizedError();
  }

  const loadProfile = (userId: string) =>
    supabase
      .from("profiles")
      .select("account_id, account_role")
      .eq("user_id", userId)
      .maybeSingle();

  const claimedId = claimedUserId(session.access_token);
  const [
    {
      data: { user },
      error: userErr,
    },
    earlyProfile,
  ] = await Promise.all([
    supabase.auth.getUser(session.access_token),
    claimedId ? loadProfile(claimedId) : null,
  ]);
  if (isAuthRetryableFetchError(userErr)) throw new AuthUnavailableError();
  if (userErr || !user) {
    throw new UnauthorizedError();
  }

  const { data, error } =
    earlyProfile && claimedId === user.id
      ? earlyProfile
      : await loadProfile(user.id);

  if (error) {
    console.error("[getCurrentMember] profile fetch error:", error);
    throw new ForbiddenError(t("loadContext"));
  }
  if (!data || !data.account_id || !data.account_role) {
    // Pre-migration profile, or a manual insert that skipped the
    // signup trigger. The user is authenticated but the app has
    // no way to scope their queries — treat as forbidden.
    throw new ForbiddenError(t("notLinked"));
  }
  if (!isAccountRole(data.account_role)) {
    // The DB enum should make this impossible, but a future
    // migration that broadens the enum without updating TS would
    // hit this — surface it rather than silently widening.
    throw new ForbiddenError(`Unknown account role: ${data.account_role}`);
  }

  return {
    supabase,
    userId: user.id,
    accountId: data.account_id,
    role: data.account_role,
  };
}

/**
 * Resolve the caller's user + account + role.
 *
 * Throws `UnauthorizedError` if there's no Supabase session, and
 * `AuthUnavailableError` if Supabase can't be reached to check it.
 * Throws `ForbiddenError` if the profile is missing account
 * fields (shouldn't happen post-017 migration; defensive guard
 * against profile rows that pre-date the backfill or were
 * inserted by hand).
 *
 * Use `requireRole(min)` instead when the route also needs a
 * minimum-role check — it's a thin wrapper over this. Routes that
 * don't need `account.name` can use `getCurrentMember` /
 * `requireMemberRole` and save a query.
 */
export async function getCurrentAccount(): Promise<AccountContext> {
  const member = await getCurrentMember();

  // Load the account with a plain point lookup by id rather than an
  // embedded FK join (`account:accounts!inner(...)`). The embed forces
  // PostgREST to resolve the profiles.account_id → accounts.id
  // relationship from its schema cache; when that cache is stale — a
  // common Supabase state right after a migration adds the FK, or when
  // migrations are applied out of band — the embed fails hard with
  // PGRST200 ("could not find a relationship … in the schema cache")
  // and takes down the entire account context (issue #294). A lookup by
  // id needs no relationship inference and is gated by the same accounts
  // RLS, so it stays robust against cache staleness and older schemas.
  const { data: account, error: accountErr } = await member.supabase
    .from("accounts")
    .select("id, name")
    .eq("id", member.accountId)
    .maybeSingle();

  if (accountErr) {
    console.error("[getCurrentAccount] account fetch error:", accountErr);
    throw new ForbiddenError(t("loadContext"));
  }
  if (!account) {
    // account_id points at no readable account row — orphaned profile
    // or an RLS gap. Same "can't scope this user" outcome as above.
    throw new ForbiddenError(t("notLinked"));
  }

  return {
    ...member,
    account: { id: account.id, name: account.name },
  };
}

/**
 * Resolve the caller's account context and enforce a minimum role.
 *
 * Throws `UnauthorizedError` / `ForbiddenError` as documented on
 * `getCurrentAccount`, plus `ForbiddenError("Insufficient role")`
 * when the caller is below `min`.
 */
export async function requireRole(min: AccountRole): Promise<AccountContext> {
  const ctx = await getCurrentAccount();
  assertMinRole(ctx.role, min);
  return ctx;
}

/** `requireRole` for routes that don't need the account's name. */
export async function requireMemberRole(
  min: AccountRole,
): Promise<MemberContext> {
  const ctx = await getCurrentMember();
  assertMinRole(ctx.role, min);
  return ctx;
}

function assertMinRole(role: AccountRole, min: AccountRole): void {
  if (!hasMinRole(role, min)) {
    throw new ForbiddenError(
      t("requiresRole", { min: t(`roleNames.${min}`) }),
    );
  }
}
