/**
 * Multi-user config: each entry is one person with their own login and
 * their own Twilio number. Whoever logs in gets a dialer scoped to their
 * own number - their calls show that caller ID, their SMS sends from it,
 * and their Messages/Phone Book only cover that number's conversations.
 *
 * Defined via a single JSON env var (APP_USERS) rather than a database:
 * there's no user-management UI to build, passwords never sit in the
 * Sync store used for everything else, and it's consistent with how
 * every other secret in this app already works. Adding a person means
 * adding an entry and redeploying - fine for a handful of employees.
 *
 * One shared TwiML App and Voice Request URL serves every user: the
 * Voice webhook (app/api/voice/route.ts) picks the caller ID dynamically
 * from whichever identity placed the call, so nothing in Twilio Console
 * needs to be duplicated per person.
 */

export interface AppUser {
  /** Login username, e.g. "prateek". Case-sensitive, must be unique. */
  username: string;
  /**
   * Plaintext password. Deprecated and only still read so an existing
   * deployment keeps working across this change - set `passwordHash`
   * instead (see lib/password.ts for how to generate one). A plaintext
   * entry means anyone who can read the environment - a dashboard viewer,
   * a logged env dump, a leaked backup - reads the password itself.
   */
  password?: string;
  /** scrypt hash of the password, as `scrypt:<salt hex>:<key hex>` (see lib/password.ts). Preferred. */
  passwordHash?: string;
  /** This user's Twilio number, in E.164 - their caller ID and SMS sender. */
  phoneNumber: string;
  /** Voice Grant identity for this user. Twilio reports it back as
   * "client:<identity>" on outbound calls, which is how /api/voice knows
   * which user's number to dial from. */
  identity: string;
  /** Shown in the UI ("Calling from ...") and in device-management lists. */
  label: string;
  /**
   * Optional: a personal phone to ring at the same time as the browser when
   * someone calls this user's Twilio number (E.164). This is what takes over
   * the plain call-forwarding that used to be configured straight on the
   * number in Twilio Console - with the difference that the forwarded call
   * now carries the *original caller's* number as its caller ID, so the
   * phone that rings shows who is really calling instead of showing this
   * user's own Twilio number back at them. Leave it out and only the browser
   * dialer rings.
   */
  forwardTo?: string;
  /**
   * Optional: more Twilio numbers (E.164) this person can use from the same
   * login, beside `phoneNumber`. The dialer shows a "Calling from" switcher
   * over all of them, and calls, texts and history follow whichever one is
   * picked. Calls and texts arriving on these numbers go to this person
   * *only* - even when another login has the same number as its own
   * `phoneNumber`, it no longer rings there. See findUserForIncoming.
   */
  extraNumbers?: string[];
  /** Every number this person may use: `phoneNumber` first, then `extraNumbers`. */
  lines: string[];
}

interface RawAppUser {
  username?: unknown;
  password?: unknown;
  passwordHash?: unknown;
  phoneNumber?: unknown;
  label?: unknown;
  forwardTo?: unknown;
  extraNumbers?: unknown;
}

/** Keeps only valid, distinct E.164 numbers, dropping the primary number. */
function parseExtraNumbers(value: unknown, primary: string, username: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    console.error(`[lib/users] "${username}": extraNumbers must be an array of E.164 numbers; ignored.`);
    return [];
  }
  const out: string[] = [];
  for (const n of value) {
    const num = typeof n === "string" ? n.trim() : "";
    if (!/^\+[1-9]\d{6,14}$/.test(num)) {
      console.error(`[lib/users] "${username}": skipping an extraNumbers entry that is not E.164.`);
      continue;
    }
    if (num !== primary && !out.includes(num)) out.push(num);
  }
  return out;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parseUsers(): AppUser[] {
  const raw = process.env.APP_USERS;
  if (!raw) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.error("[lib/users] APP_USERS is not valid JSON:", err);
    return [];
  }

  if (!Array.isArray(parsed)) {
    console.error("[lib/users] APP_USERS must be a JSON array.");
    return [];
  }

  const users: AppUser[] = [];
  for (const entry of parsed as RawAppUser[]) {
    const hasSecret = isNonEmptyString(entry.passwordHash) || isNonEmptyString(entry.password);
    if (
      !isNonEmptyString(entry.username) ||
      !hasSecret ||
      !isNonEmptyString(entry.phoneNumber) ||
      !isNonEmptyString(entry.label)
    ) {
      console.error("[lib/users] Skipping an APP_USERS entry missing a required field.");
      continue;
    }
    if (!isNonEmptyString(entry.passwordHash)) {
      console.warn(
        `[lib/users] "${entry.username}" still uses a plaintext password. Replace "password" with "passwordHash" - see README, Environment variables.`,
      );
    }
    const extraNumbers = parseExtraNumbers(entry.extraNumbers, entry.phoneNumber, entry.username);
    users.push({
      username: entry.username,
      ...(isNonEmptyString(entry.password) ? { password: entry.password } : {}),
      ...(isNonEmptyString(entry.passwordHash) ? { passwordHash: entry.passwordHash.trim() } : {}),
      phoneNumber: entry.phoneNumber,
      label: entry.label,
      identity: `dialer-${entry.username}`,
      ...(isNonEmptyString(entry.forwardTo) ? { forwardTo: entry.forwardTo.trim() } : {}),
      ...(extraNumbers.length ? { extraNumbers } : {}),
      lines: [entry.phoneNumber, ...extraNumbers],
    });
  }
  // An extra number given to two people would ring only whichever comes
  // first in APP_USERS (see findUserForIncoming) - say so rather than let the
  // second person wonder why their calls never arrive.
  const claimed = new Map<string, string>();
  for (const u of users) {
    for (const n of u.extraNumbers ?? []) {
      const other = claimed.get(n);
      if (other) console.warn(`[lib/users] ${n} is in extraNumbers for both "${other}" and "${u.username}"; calls to it ring "${other}" only.`);
      else claimed.set(n, u.username);
    }
  }
  return users;
}

// Parsed once per warm serverless instance - APP_USERS only changes on
// redeploy, so there's no need to re-parse it on every request.
let cachedUsers: AppUser[] | null = null;

export function getUsers(): AppUser[] {
  if (!cachedUsers) cachedUsers = parseUsers();
  return cachedUsers;
}

/**
 * The same user, acting on one of their own lines. Every route reads
 * `user.phoneNumber` as "our number" - for caller ID, the SMS sender, and
 * which calls and texts are theirs - so swapping it here is what makes the
 * whole app follow the number picked in the dialer. A line the user does
 * not have is ignored and they stay on their own number: a browser can
 * never borrow someone else's number by naming it.
 */
export function withLine(user: AppUser, line: unknown): AppUser {
  if (typeof line !== "string" || line === user.phoneNumber) return user;
  const wanted = line.trim();
  if (!user.lines.includes(wanted)) return user;
  return { ...user, phoneNumber: wanted };
}

/**
 * Finds a user by the name they typed. An exact match wins; failing that,
 * case is ignored. Phone keyboards capitalise the first letter of a text
 * field, so "Amar" used to fail to sign in as "amar" with nothing but
 * "Invalid username or password" to go on. Callers should use the returned
 * user's own `username` from then on, never the typed one.
 */
export function findUserByUsername(username: string): AppUser | undefined {
  const users = getUsers();
  const exact = users.find((u) => u.username === username);
  if (exact) return exact;
  const wanted = username.trim().toLowerCase();
  if (!wanted) return undefined;
  return users.find((u) => u.username.toLowerCase() === wanted);
}

export function findUserByIdentity(identity: string): AppUser | undefined {
  return getUsers().find((u) => u.identity === identity);
}

/** Which user a call or text arriving on one of our numbers belongs to.
 * Used by the incoming-call webhook, where the only thing identifying the
 * person is the Twilio number that was dialled. */
export function findUserByPhoneNumber(phoneNumber: string): AppUser | undefined {
  return getUsers().find((u) => u.phoneNumber === phoneNumber);
}

/**
 * Who a call or text arriving on `phoneNumber` goes to, already switched
 * onto that line (see withLine). Someone who has it in `extraNumbers` wins
 * over the login whose own number it is: that is the whole point of handing
 * a person several numbers - calls to all of them reach that person alone.
 */
export function findUserForIncoming(phoneNumber: string): AppUser | undefined {
  const users = getUsers();
  const user =
    users.find((u) => u.extraNumbers?.includes(phoneNumber)) ?? users.find((u) => u.phoneNumber === phoneNumber);
  return user ? withLine(user, phoneNumber) : undefined;
}
