import { sign, verify } from "./secrets";

// Server-only. Ties a Face ID / Touch ID challenge to the server that made it.
//
// The *-verify routes used to take expectedChallenge straight from the
// request body, and the *-options routes never kept a copy. So the server
// had no way to tell a challenge it issued from one the caller made up,
// which defeats the point of a challenge: a signature captured once could
// be replayed with its own challenge for as long as the credential lived.
// Rather than store every challenge somewhere, the options route hands back
// a short-lived signed token naming it, and verify refuses any challenge
// that doesn't come with a matching, unexpired token.
//
// Format: <expiresAt>.<hmac>. The HMAC covers the purpose (login or
// register), the username, the challenge and the expiry, so a token for one
// of them can't be used for any other.

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export type ChallengePurpose = "login" | "register";

function message(purpose: ChallengePurpose, username: string, challenge: string, expiresAt: number): string {
  return `${purpose}|${username}|${challenge}|${expiresAt}`;
}

export function issueChallengeToken(
  purpose: ChallengePurpose,
  username: string,
  challenge: string,
  now = Date.now(),
): string {
  const expiresAt = now + CHALLENGE_TTL_MS;
  return `${expiresAt}.${sign("webauthn-challenge", message(purpose, username, challenge, expiresAt))}`;
}

/** True only for a token this server issued for exactly this purpose, username and challenge, still in date. */
export function verifyChallengeToken(
  token: unknown,
  purpose: ChallengePurpose,
  username: string,
  challenge: string,
  now = Date.now(),
): boolean {
  if (typeof token !== "string" || token.length > 256 || !username || !challenge) return false;
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const expiresAt = Number(token.slice(0, dot));
  if (!Number.isSafeInteger(expiresAt) || now >= expiresAt) return false;
  return verify("webauthn-challenge", message(purpose, username, challenge, expiresAt), token.slice(dot + 1));
}
