import { AuthRetryableFetchError } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";

// getCurrentAccount resolves the caller's account context. The
// regression this file guards (issue #294): account loading must NOT
// depend on a PostgREST embedded FK join (`accounts!inner`), because a
// stale schema cache makes that embed fail hard and blanks the whole
// context. It must instead read the profile and then the account with
// two plain point queries.

// ------------------------------------------------------------
// Chainable Supabase query-builder mock. Each `.from(table)` hands back
// a thenable builder pre-loaded with the result queued for that table,
// so we can assert which tables were queried and with what filters.
// ------------------------------------------------------------
interface BuilderCall {
  table: string;
  columns?: string;
  eqArgs: [string, unknown][];
}

/** An access token whose payload names `sub`; the signature is never read. */
function tokenFor(sub: string): string {
  const payload = Buffer.from(JSON.stringify({ sub })).toString("base64url");
  return `header.${payload}.signature`;
}

function makeClient(opts: {
  user: { id: string } | null;
  userErr?: unknown;
  sessionErr?: unknown;
  /** Defaults to a token for `user`; null means no session. */
  accessToken?: string | null;
  byTable: Record<string, { data: unknown; error: unknown }>;
}) {
  const calls: BuilderCall[] = [];
  const accessToken =
    opts.accessToken === undefined
      ? opts.user && tokenFor(opts.user.id)
      : opts.accessToken;
  const getUser = vi.fn<
    (jwt?: string) => Promise<{
      data: { user: { id: string } | null };
      error: unknown;
    }>
  >(async () => ({
    data: { user: opts.user },
    error: opts.userErr ?? null,
  }));

  const from = (table: string) => {
    const call: BuilderCall = { table, eqArgs: [] };
    calls.push(call);
    const builder = {
      select(columns: string) {
        call.columns = columns;
        return builder;
      },
      eq(col: string, val: unknown) {
        call.eqArgs.push([col, val]);
        return builder;
      },
      maybeSingle() {
        return Promise.resolve(
          opts.byTable[table] ?? { data: null, error: null },
        );
      },
    };
    return builder;
  };

  return {
    calls,
    getUser,
    client: {
      auth: {
        getSession: () =>
          Promise.resolve({
            data: {
              session: accessToken ? { access_token: accessToken } : null,
            },
            error: opts.sessionErr ?? null,
          }),
        getUser,
      },
      from,
    },
  };
}

const createClient = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createClient: () => createClient(),
}));

const {
  getCurrentAccount,
  getCurrentMember,
  requireMemberRole,
  toErrorResponse,
  AuthUnavailableError,
  UnauthorizedError,
  ForbiddenError,
} = await import("./account");

afterEach(() => {
  vi.clearAllMocks();
});

describe("getCurrentAccount", () => {
  it("resolves context via a plain accounts lookup, not an embedded join", async () => {
    const { client, calls } = makeClient({
      user: { id: "user-1" },
      byTable: {
        profiles: {
          data: { account_id: "acct-1", account_role: "owner" },
          error: null,
        },
        accounts: { data: { id: "acct-1", name: "Acme" }, error: null },
      },
    });
    createClient.mockReturnValue(client);

    const ctx = await getCurrentAccount();

    expect(ctx).toMatchObject({
      userId: "user-1",
      accountId: "acct-1",
      role: "owner",
      account: { id: "acct-1", name: "Acme" },
    });

    // Two queries: profiles by user_id, then accounts by id. Neither
    // selects an embedded relationship — the regression guard.
    expect(calls.map((c) => c.table)).toEqual(["profiles", "accounts"]);
    expect(calls[0].columns).not.toMatch(/accounts!/);
    expect(calls[0].eqArgs).toEqual([["user_id", "user-1"]]);
    expect(calls[1].columns).not.toMatch(/accounts!/);
    expect(calls[1].eqArgs).toEqual([["id", "acct-1"]]);
  });

  it("throws UnauthorizedError when there is no session", async () => {
    const { client } = makeClient({ user: null, byTable: {} });
    createClient.mockReturnValue(client);
    await expect(getCurrentAccount()).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it("maps a profiles query error to 'Could not load account context'", async () => {
    const { client } = makeClient({
      user: { id: "user-1" },
      byTable: {
        profiles: { data: null, error: { code: "PGRST200" } },
      },
    });
    createClient.mockReturnValue(client);
    await expect(getCurrentAccount()).rejects.toThrow(
      "Could not load account context",
    );
  });

  it("maps an accounts query error to 'Could not load account context'", async () => {
    // The exact #294 shape if the embed were still in play, but now on
    // the decoupled accounts lookup: profile resolves, account read errors.
    const { client } = makeClient({
      user: { id: "user-1" },
      byTable: {
        profiles: {
          data: { account_id: "acct-1", account_role: "admin" },
          error: null,
        },
        accounts: { data: null, error: { code: "PGRST200" } },
      },
    });
    createClient.mockReturnValue(client);
    const err = await getCurrentAccount().catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect(err.message).toBe("Could not load account context");
  });

  it("rejects a profile not linked to an account", async () => {
    const { client } = makeClient({
      user: { id: "user-1" },
      byTable: {
        profiles: { data: { account_id: null, account_role: null }, error: null },
      },
    });
    createClient.mockReturnValue(client);
    await expect(getCurrentAccount()).rejects.toThrow(
      "Profile is not linked to an account",
    );
  });

  it("rejects an account_id that resolves to no readable account", async () => {
    const { client } = makeClient({
      user: { id: "user-1" },
      byTable: {
        profiles: {
          data: { account_id: "acct-1", account_role: "viewer" },
          error: null,
        },
        accounts: { data: null, error: null },
      },
    });
    createClient.mockReturnValue(client);
    await expect(getCurrentAccount()).rejects.toThrow(
      "Profile is not linked to an account",
    );
  });
});

describe("getCurrentMember", () => {
  const member = {
    profiles: {
      data: { account_id: "acct-1", account_role: "agent" },
      error: null,
    },
  };

  it("reads the profile while the session is being verified", async () => {
    const { client, calls, getUser } = makeClient({
      user: { id: "user-1" },
      byTable: member,
    });
    let profileAskedBeforeVerified = false;
    getUser.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      profileAskedBeforeVerified = calls.length > 0;
      return { data: { user: { id: "user-1" } }, error: null };
    });
    createClient.mockReturnValue(client);

    await expect(getCurrentMember()).resolves.toMatchObject({
      userId: "user-1",
      accountId: "acct-1",
      role: "agent",
    });
    expect(profileAskedBeforeVerified).toBe(true);
    expect(getUser).toHaveBeenCalledWith(tokenFor("user-1"));
    expect(calls.map((c) => c.table)).toEqual(["profiles"]);
  });

  it("refuses a token Supabase rejects, even though the profile was found", async () => {
    const { client } = makeClient({
      user: null,
      userErr: new Error("invalid JWT"),
      accessToken: tokenFor("user-1"),
      byTable: member,
    });
    createClient.mockReturnValue(client);
    await expect(getCurrentMember()).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it("uses the verified id when the token claims another user", async () => {
    const { client, calls } = makeClient({
      user: { id: "user-1" },
      accessToken: tokenFor("someone-else"),
      byTable: member,
    });
    createClient.mockReturnValue(client);

    const ctx = await getCurrentMember();

    expect(ctx.userId).toBe("user-1");
    expect(calls.at(-1)?.eqArgs).toEqual([["user_id", "user-1"]]);
    expect(calls).toHaveLength(2);
  });

  it("waits for the verified id when the token can't be read", async () => {
    const { client, calls } = makeClient({
      user: { id: "user-1" },
      accessToken: "opaque",
      byTable: member,
    });
    createClient.mockReturnValue(client);
    await getCurrentMember();
    expect(calls.map((c) => c.eqArgs)).toEqual([[["user_id", "user-1"]]]);
  });

  it.each([
    ["verifying", { accessToken: tokenFor("user-1"), userErr: "retryable" }],
    ["refreshing", { accessToken: null, sessionErr: "retryable" }],
  ])("answers 503, not 401, when Supabase is down while %s", async (_when, o) => {
    const down = new AuthRetryableFetchError("fetch failed", 503);
    const { client } = makeClient({
      user: null,
      accessToken: o.accessToken,
      userErr: "userErr" in o ? down : null,
      sessionErr: "sessionErr" in o ? down : null,
      byTable: member,
    });
    createClient.mockReturnValue(client);

    const err = await getCurrentMember().catch((e) => e);

    expect(err).toBeInstanceOf(AuthUnavailableError);
    const res = toErrorResponse(err);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
  });

  it("enforces the minimum role", async () => {
    const { client } = makeClient({ user: { id: "user-1" }, byTable: member });
    createClient.mockReturnValue(client);
    await expect(requireMemberRole("admin")).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(requireMemberRole("agent")).resolves.toMatchObject({
      role: "agent",
    });
  });
});
