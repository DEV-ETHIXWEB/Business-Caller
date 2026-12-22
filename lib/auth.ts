import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { getClientIp, rateLimit } from "./rateLimit";
import { burnPasswordWork, verifyPassword } from "./password";
import { issueSessionToken, readSessionToken } from "./session";
import { findUserByUsername, withLine, type AppUser } from "./users";

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Looks up a user by username and checks their password.
 *
 * An unknown username still does the hashing work (burnPasswordWork)
 * before giving up. Returning early instead would make a wrong username
 * measurably faster than a wrong password, which hands an attacker the
 * list of real usernames for free - the first thing they need before
 * trying to guess anyone's password.
 */
export function verifyUserCredentials(username: string, password: string): AppUser | null {
  if (!username || !password) return null;
  const user = findUserByUsername(username);
  if (!user) {
    burnPasswordWork(password);
    return null;
  }
  if (user.passwordHash) {
    if (!verifyPassword(password, user.passwordHash)) return null;
    return user;
  }
  // Legacy plaintext entry - see AppUser.password. Still constant-time.
  if (!user.password || !safeEqual(password, user.password)) return null;
  return user;
}

/**
 * A fingerprint of the user's current password entry, mixed into every
 * session token's signature (see lib/session.ts). Changing the password
 * changes this, which ends all of that person's sessions. It is a hash of
 * the stored hash, and it never leaves the server.
 */
export function credentialStamp(user: AppUser): string {
  return createHash("sha256")
    .update(user.passwordHash ?? `plain:${user.password ?? ""}`)
    .digest("hex")
    .slice(0, 32);
}

/** The session token to hand this user. */
export function issueSessionFor(user: AppUser): string {
  return issueSessionToken(user.username, credentialStamp(user));
}

/** The user a valid session token belongs to, or null. */
export function userFromSessionToken(token: string): AppUser | null {
  let user: AppUser | undefined;
  const claims = readSessionToken(token, (username) => {
    // Exact match only: the token carries the account's own spelling.
    user = findUserByUsername(username);
    return user && user.username === username ? credentialStamp(user) : null;
  });
  return claims && user ? user : null;
}

export interface RequireUserOptions {
  /** Prefix for the rate-limit bucket key, e.g. "sms" - combined with the caller's IP. */
  rateLimitKey: string;
  limit: number;
  windowMs: number;
  /** Env vars this route needs; missing any of them is a 500, not a 401. */
  requiredEnvVars: readonly string[];
}

export interface AuthedRequest {
  user: AppUser;
  body: Record<string, unknown>;
}

/**
 * The full gate every authenticated route runs before doing anything else:
 * required env vars present, caller under the rate limit, body parses as
 * JSON, and the session token in it is valid. Centralized so this
 * sequence - and its exact error responses - can't drift between routes,
 * the way lib/auth.ts already aimed for with the old single-code version.
 */
export async function requireUser(
  req: Request,
  opts: RequireUserOptions,
): Promise<{ ok: true; data: AuthedRequest } | { ok: false; response: NextResponse }> {
  for (const key of opts.requiredEnvVars) {
    if (!process.env[key]) {
      console.error(`[auth] Missing required environment variable: ${key}`);
      return {
        ok: false,
        response: NextResponse.json(
          { error: "Server misconfiguration. Please contact the administrator." },
          { status: 500 },
        ),
      };
    }
  }

  const ip = getClientIp(req);
  const limit = rateLimit(`${opts.rateLimitKey}:${ip}`, opts.limit, opts.windowMs);
  if (!limit.allowed) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Too many requests. Please wait a few minutes and try again." },
        {
          status: 429,
          headers: { "Retry-After": Math.ceil(limit.retryAfterMs / 1000).toString() },
        },
      ),
    };
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return { ok: false, response: NextResponse.json({ error: "Invalid request body." }, { status: 400 }) };
  }

  const fields = (body ?? {}) as Record<string, unknown>;

  // Only a session token is accepted here. /api/token mints one at sign-in
  // and the browser sends that instead of the password from then on.
  // Username/password used to be accepted on every route too, which let
  // anyone guess passwords through any of them without ever meeting the
  // per-account lockout that only /api/token applies (lib/loginGuard.ts).
  // /api/token does its own sign-in and does not come through here, so the
  // password is now only ever checked behind that lockout.
  const token = typeof fields.token === "string" ? fields.token : "";
  if (!token) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Please sign in again." }, { status: 401 }),
    };
  }

  const user = userFromSessionToken(token);
  if (!user) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Your session has expired. Please sign in again." },
        { status: 401 },
      ),
    };
  }

  // The number picked in the dialer's "Calling from" switcher, sent as
  // `line` with every request. withLine ignores a number that isn't one of
  // this user's own, so they simply stay on their main number.
  return { ok: true, data: { user: withLine(user, fields.line), body: fields } };
}
