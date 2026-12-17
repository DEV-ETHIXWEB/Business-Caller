import { NextResponse } from "next/server";
import twilio from "twilio";
import { isValidE164, normalizePhoneNumber } from "@/lib/phone";
import { getClientIp, rateLimit } from "@/lib/rateLimit";
import { findUserByIdentity, withLine } from "@/lib/users";

// Requires Node's crypto module (via the twilio SDK's request validation),
// so this must run on the Node.js runtime, not Edge.
export const runtime = "nodejs";

// Hard ceiling on a single call's length, in case of a stuck/forgotten call.
const MAX_CALL_SECONDS = 4 * 60 * 60; // 4 hours
const RING_TIMEOUT_SECONDS = 30;

// Twilio calls this endpoint once per call attempt; a real abuse attempt
// would come from a stolen/guessed Access Token hitting Device.connect()
// repeatedly, so this is a coarse backstop, not the primary defense (that's
// the signature check + identity check below).
const IP_RATE_LIMIT = 30;
const IP_RATE_WINDOW_MS = 5 * 60 * 1000;

const REQUIRED_ENV_VARS = ["TWILIO_AUTH_TOKEN", "PUBLIC_BASE_URL", "APP_USERS"] as const;

function xmlResponse(body: string, status = 200) {
  return new NextResponse(body, {
    status,
    headers: { "Content-Type": "text/xml" },
  });
}

function sayAndHangup(message: string, status = 200) {
  const vr = new twilio.twiml.VoiceResponse();
  vr.say(message);
  vr.hangup();
  return xmlResponse(vr.toString(), status);
}

export async function POST(req: Request) {
  for (const key of REQUIRED_ENV_VARS) {
    if (!process.env[key]) {
      console.error(`[api/voice] Missing required environment variable: ${key}`);
      return sayAndHangup("Server configuration error.", 500);
    }
  }

  const ip = getClientIp(req);
  const limited = rateLimit(`voice:${ip}`, IP_RATE_LIMIT, IP_RATE_WINDOW_MS);
  if (!limited.allowed) {
    return sayAndHangup("Too many requests. Please try again later.", 429);
  }

  const rawBody = await req.text();
  const params = Object.fromEntries(new URLSearchParams(rawBody));

  // Confirms this request genuinely came from Twilio and was not forged by
  // a third party who found this URL. Uses the exact public URL this
  // endpoint is configured with in the Twilio Console (see PUBLIC_BASE_URL),
  // since Twilio signs against that URL, not whatever a proxy reports.
  const signature = req.headers.get("x-twilio-signature") ?? "";
  const validationUrl = `${process.env.PUBLIC_BASE_URL}/api/voice`;
  const isValidSignature = twilio.validateRequest(
    process.env.TWILIO_AUTH_TOKEN!,
    signature,
    validationUrl,
    params,
  );

  if (!isValidSignature) {
    console.warn("[api/voice] Rejected request with invalid Twilio signature.");
    return new NextResponse("Forbidden", { status: 403 });
  }

  // One shared TwiML App serves every user - the caller ID isn't fixed, it's
  // resolved from whichever identity placed the call (Twilio reports it as
  // "client:<identity>"), so each person's outbound calls show their own
  // number without needing a separate TwiML App per person.
  const identity = params.From?.startsWith("client:") ? params.From.slice("client:".length) : "";
  // The dialer sends the number picked in its "Calling from" switcher as
  // `Line`. withLine only accepts one of this user's own numbers, so a
  // tampered value just falls back to their main number.
  const owner = identity ? findUserByIdentity(identity) : undefined;
  const user = owner ? withLine(owner, params.Line) : undefined;
  if (!user) {
    console.warn(`[api/voice] Rejected request from unexpected identity: ${params.From}`);
    return sayAndHangup("Unauthorized caller.", 403);
  }

  const destination = normalizePhoneNumber(params.To ?? "");
  if (!isValidE164(destination)) {
    console.warn(`[api/voice] Rejected invalid destination number: ${params.To}`);
    return sayAndHangup(
      "The number you entered is not valid. Please use international format, for example plus 1 555 123 4567.",
    );
  }

  const vr = new twilio.twiml.VoiceResponse();
  const dial = vr.dial({
    callerId: user.phoneNumber,
    timeout: RING_TIMEOUT_SECONDS,
    timeLimit: MAX_CALL_SECONDS,
    // Without this Twilio answers the browser's leg the moment dialling
    // starts, so the dialer jumped straight to "In call" with the timer
    // running while the other phone was still ringing, and the caller heard
    // Twilio's own generic ringback rather than the real one. A call nobody
    // picked up therefore looked like a call that had failed to connect.
    //
    // With it, the leg is answered only when a person actually picks up:
    // the SDK gets proper ringing state so the screen says "Ringing…" until
    // then, the real carrier ringback is passed through, and the duration
    // counts from the moment someone answers.
    answerOnBridge: true,
    // Runs when this <Dial> finishes. For every normal call it just hangs up
    // (exactly what used to happen with no action at all); it exists so a
    // call being upgraded by Hold/Add Call can continue into a conference
    // instead of dropping - see app/api/voice/after-dial/route.ts.
    action: `${process.env.PUBLIC_BASE_URL}/api/voice/after-dial`,
    method: "POST",
  });
  dial.number(destination);

  return xmlResponse(vr.toString());
}
