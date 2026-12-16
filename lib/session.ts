import { sign, verify } from "./secrets";

// Server-only. Short-lived bearer tokens the browser holds instead of the
// person's password.
//
// Every API call used to carry the username and password in its body, and
// the browser kept both in localStorage for 14 days to be able to do that.
// So the password was replayed every few seconds by the message poller,
// sat in storage any script on the page could read, and - because nothing
// else identified a session - could not be revoked without changing
// APP_USERS and redeploying. A token fixes all three: it expires on its
// own, it stops working the moment that person's password is changed (see
// "credential" below), and the password is sent exactly once, at sign-in.
//
// Format: <username>.<issuedAt>.<expiresAt>.<hmac>, all base64url-free
// ASCII so it survives JSON and headers untouched. The HMAC covers every
// other field, so none of them can be edited - in particular the username,
// which is what decides whose number and messages the request reaches.

// 30 days. Every time the app opens (and every hour while it stays open)
// /api/token swaps the presented token for a fresh one, so this is a
// sliding window: someone who uses the dialer at least once a month is
// never asked to sign in again on that device. It used to be 12 hours,
// which meant anyone who closed the tab overnight was signed out every
// morning. A password change ends it on every device at once.
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SEPARATOR = ".";

export interface SessionClaims {
  username: string;
  issuedAt: number;
  expiresAt: number;
}

function payload(username: string, issuedAt: number, expiresAt: number): string {
  return `${username}${SEPARATOR}${issuedAt}${SEPARATOR}${expiresAt}`;
}

// The signature also covers a fingerprint of the person's current password
// hash (lib/auth.ts credentialStamp), which is never put in the token
// itself. Change the password in APP_USERS and the fingerprint changes, so
// every token that person holds - on every device, including one somebody
// copied - stops verifying. Without it, a token kept working for its full
// 30 days after a password change, and because each use swaps it for a
// fresh one, a stolen token could be kept alive indefinitely.
function signed(body: string, credential: string): string {
  return sign("session-token", `${body}|${credential}`);
}

export function issueSessionToken(username: string, credential: string, now = Date.now()): string {
  const expiresAt = now + TOKEN_TTL_MS;
  const body = payload(username, now, expiresAt);
  return `${body}${SEPARATOR}${signed(body, credential)}`;
}

/**
 * Returns the claims a token proves, or null if it is malformed, expired,
 * or not signed by this server. Never throws - a bad token is an ordinary
 * "not signed in", not an error.
 */
export function readSessionToken(
  token: string,
  credentialFor: (username: string) => string | null,
  now = Date.now(),
): SessionClaims | null {
  if (typeof token !== "string" || token.length > 512) return null;
  // Split from the right: the last three fields are numbers and a hex
  // signature, which never contain a dot, but a username can ("j.smith").
  // Splitting from the left rejected every token such a user was issued,
  // so they were signed out on every request.
  const parts = token.split(SEPARATOR);
  if (parts.length < 4) return null;
  const signature = parts.pop()!;
  const expiresRaw = parts.pop()!;
  const issuedRaw = parts.pop()!;
  const username = parts.join(SEPARATOR);
  const issuedAt = Number(issuedRaw);
  const expiresAt = Number(expiresRaw);
  if (!username || !Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt)) return null;
  if (now >= expiresAt) return null;
  // Checked after the cheap structural tests so a flood of junk tokens
  // doesn't make the server do HMAC work for every one of them.
  const credential = credentialFor(username);
  if (credential === null) return null;
  if (!verify("session-token", `${payload(username, issuedAt, expiresAt)}|${credential}`, signature)) return null;
  return { username, issuedAt, expiresAt };
}

export const SESSION_TTL_MS = TOKEN_TTL_MS;
