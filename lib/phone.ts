/**
 * Shared phone-number helpers, used by both the browser dialer and the
 * server-side TwiML endpoint. Keeping validation here means the same rule
 * is enforced on both sides instead of drifting apart.
 */

// E.164: a leading "+", 1-15 digits total, no leading 0 after the "+".
const E164_REGEX = /^\+[1-9]\d{6,14}$/;

/**
 * Strips everything except a leading "+" and digits, so common copy/paste
 * formats like "+1 (206) 452-3433" or "+1-206-452-3433" still validate.
 */
export function normalizePhoneNumber(input: string): string {
  const trimmed = input.trim();
  const hasLeadingPlus = trimmed.startsWith("+");
  const digitsOnly = trimmed.replace(/[^\d]/g, "");
  return (hasLeadingPlus ? "+" : "") + digitsOnly;
}

export function isValidE164(value: string): boolean {
  return E164_REGEX.test(value);
}

// A North American number without its country code: area code and exchange
// each start 2-9 (NANP rules), ten digits in all.
const NANP_TEN = /^[2-9]\d{2}[2-9]\d{6}$/;

/**
 * Like normalizePhoneNumber, but a number typed the way people say it on a
 * US/Canada line - "720 783 2385", "1-720-783-2385" - gets its +1. Only when
 * the line placing the call is itself +1, and only when nothing else was
 * meant: anything typed with a "+" is left exactly as typed.
 */
export function normalizeForLine(input: string, lineNumber: string): string {
  const n = normalizePhoneNumber(input);
  if (n.startsWith("+") || !lineNumber.startsWith("+1")) return n;
  if (NANP_TEN.test(n)) return `+1${n}`;
  if (n.length === 11 && n.startsWith("1") && NANP_TEN.test(n.slice(1))) return `+${n}`;
  return n;
}

/**
 * "+7207832385" is a US number with the 1 left off - but it is also, as
 * typed, a valid-looking international number (+7 is Russia), so it used to
 * be dialled abroad and fail with "Couldn't connect". Returns the +1 number
 * it most likely meant, so the person can be asked, or null if it doesn't
 * look like that. Never rewrites anything on its own: a few real foreign
 * numbers have this shape too.
 */
export function likelyMissingCountryCode(normalized: string, lineNumber: string): string | null {
  if (!lineNumber.startsWith("+1")) return null;
  const m = normalized.match(/^\+(\d{10})$/);
  return m && NANP_TEN.test(m[1]) ? `+1${m[1]}` : null;
}

/**
 * How a number is shown on screen: "+12064523433" -> "(206) 452-3433".
 * Only for display - everything stored, dialled or compared keeps the E.164
 * form. A number from anywhere else keeps its country code.
 */
export function prettyPhone(value: string): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(value);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : value;
}
