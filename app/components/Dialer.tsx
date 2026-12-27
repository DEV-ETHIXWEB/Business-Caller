"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import Image from "next/image";
import type { Call, Device } from "@twilio/voice-sdk";
import {
  browserSupportsWebAuthn,
  platformAuthenticatorIsAvailable,
  startAuthentication,
  startRegistration,
} from "@simplewebauthn/browser";
import { isValidE164, normalizePhoneNumber, normalizeForLine, likelyMissingCountryCode } from "@/lib/phone";
import { allNumbers, byName, contactMatches, findContactByNumber, nameForNumber, numberMatches, type Contact } from "@/lib/contacts";
import { blockedToToggle } from "@/lib/blockedList";
import { readWatermark, unreadUrgentCount, type Lead } from "@/lib/leads";
import type { ConversationSummary, ThreadMessage } from "@/lib/messageThread";
import type { CallLogEntry } from "@/lib/callLog";
import type { PublicCredentialInfo } from "@/lib/webauthn";
import { Avatar, PRESET_COUNT } from "./Avatar";
import { MapPinIcon, ArrowDownRightIcon, ArrowLeftIcon, ArrowRightIcon, ArrowUpRightIcon, BackspaceIcon, CalendarIcon, CameraIcon, CheckSquareIcon, ShareIcon, TimerIcon, ChevronDownIcon, CloseIcon, CopyIcon, DotsIcon, FingerprintIcon, InfoIcon, PencilIcon, PinIcon, ReplyIcon, StarIcon, ForwardIcon, GearIcon, KeypadIcon, LockIcon, MergeIcon, MessageIcon, MicIcon, MicOffIcon, PauseIcon, PeopleIcon, PersonPlusIcon, PhoneIcon, PlusIcon, SearchIcon, SpeakerIcon, TrashIcon } from "./icons";
import { SettingsPanel, type ProfileStatusValue } from "./SettingsPanel";
import { applySettings, useSettings } from "@/lib/settings";
import { currentPushState, deviceLabel, disablePush, enablePush, PushError, type PushState } from "@/lib/notifications";
import { FOREVER, useChatPrefs } from "@/lib/chatPrefs";
import { useSendQueue, type QueuedSend, type SendAttemptResult } from "@/lib/sendQueue";
import { Composer } from "./chat/Composer";
import { ConversationList } from "./chat/ConversationList";
import { MessageBubble } from "./chat/MessageBubble";
import { ConfirmSheet } from "./chat/ConfirmSheet";
import { ContactDetail } from "./screens/ContactDetail";
import { LeadsView } from "./screens/LeadsView";
import { LoadFailed } from "./LoadFailed";
import { TabBoundary } from "./TabBoundary";
import { ProgressiveRows, ROWS_PER_STEP } from "./ProgressiveRows";
import { StarredView } from "./chat/StarredView";
import { ChatInfo } from "./chat/ChatInfo";
import { MessageInfoDialog, type MessageInfo } from "./chat/MessageInfoDialog";
import { makeReply, parseReply, previewLabel, type ContactCard, type Vote } from "@/lib/richText";
import type { MessageSound } from "@/lib/settings";
import { blobToDataUrl, type VoiceRecording } from "@/lib/voice";
import type { PreparedAttachment } from "@/lib/attachments";
import { makeContactCard } from "@/lib/richText";
import { PollBuilder, EventBuilder, LocationSheet } from "./chat/Builders";
import { PersonPicker } from "./chat/PersonPicker";
import { checkSecret, hashSecret, loadLock, lockoutSeconds, saveLock, type LockConfig } from "@/lib/lock";
import { LockScreen, PinPromptSheet, PinSetupSheet, SecretSheet, type PinAttempt } from "./lock/LockUI";
import type { MediaKind } from "@/lib/messageThread";


// The standard phone-keypad letter mapping (ITU E.161) - shown as small
// subtext under each digit, the way a real phone dialer looks.
const KEYPAD_DIGITS: { digit: string; letters: string }[] = [
  { digit: "1", letters: "" },
  { digit: "2", letters: "ABC" },
  { digit: "3", letters: "DEF" },
  { digit: "4", letters: "GHI" },
  { digit: "5", letters: "JKL" },
  { digit: "6", letters: "MNO" },
  { digit: "7", letters: "PQRS" },
  { digit: "8", letters: "TUV" },
  { digit: "9", letters: "WXYZ" },
  { digit: "*", letters: "" },
  { digit: "0", letters: "+" },
  { digit: "#", letters: "" },
];

// The credentials are remembered for 30 days, refreshed on every successful
// login (password or biometric) and every time an already-valid session is
// found on load - so staying logged in only requires opening the app at
// least once every 30 days, not 30 days from a single fixed login. Uses
// localStorage rather than sessionStorage specifically so it survives the
// browser being closed and reopened.
const SESSION_KEY = "dialer_session";
// Which of this login's numbers the dialer is on ("Calling from"), for a
// login that has more than one. Sent with every request as `line`; the
// server only accepts it if it is one of that login's own numbers.
const LINE_KEY = "dialer_line";
const MIC_GRANTED_KEY = "dialer_mic_granted";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface StoredSession {
  username: string;
  /** Server-signed, short-lived. Never the password - see saveSession. */
  sessionToken: string;
  expiresAt: number;
}

/** What gets spread into every API request body to say who is asking. */
interface Credentials {
  token: string;
  /** The number picked in the "Calling from" switcher, if any. */
  line?: string;
}

function loadLine(): string {
  try {
    return localStorage.getItem(LINE_KEY) ?? "";
  } catch {
    return "";
  }
}

/** "+12064523433" -> "+1 (206) 452-3433"; anything else as it is. */
function formatLine(line: string): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(line);
  return m ? `+1 (${m[1]}) ${m[2]}-${m[3]}` : line;
}

function saveLine(line: string) {
  try {
    localStorage.setItem(LINE_KEY, line);
  } catch {
    // Without storage the switch can't survive the reload; nothing else to do.
  }
}

/**
 * Remembers the signed-in session.
 *
 * This used to hold the person's actual password, which meant the password
 * sat in storage for a fortnight where any script on the page could read
 * it, went out again with every poll, and could not be revoked without
 * changing APP_USERS and redeploying. It now holds only the token
 * /api/token mints: it expires on its own, it is worthless anywhere else,
 * and the password is typed once and never stored.
 */
function saveSession(username: string, sessionToken: string, ttlMs?: number) {
  try {
    const session: StoredSession = {
      username,
      sessionToken,
      expiresAt: Date.now() + Math.min(ttlMs ?? SESSION_TTL_MS, SESSION_TTL_MS),
    };
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    // Storage can be unavailable (private browsing, quota) - worst case,
    // the credentials are just asked for again next time.
  }
}

function loadSession(): Credentials | null {
  const session = loadStoredSession();
  if (!session) return null;
  const line = loadLine();
  return line ? { token: session.sessionToken, line } : { token: session.sessionToken };
}

function loadStoredSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const session = JSON.parse(raw) as Partial<StoredSession>;
    if (typeof session.username !== "string" || typeof session.sessionToken !== "string" || typeof session.expiresAt !== "number") {
      // Includes the old password-bearing shape: treated as no session at
      // all, so an upgrade quietly asks for the password once more rather
      // than carrying the stored password forward.
      localStorage.removeItem(SESSION_KEY);
      return null;
    }
    if (Date.now() > session.expiresAt) {
      localStorage.removeItem(SESSION_KEY);
      return null;
    }
    return session as StoredSession;
  } catch {
    return null;
  }
}

function clearSession() {
  try {
    localStorage.removeItem(SESSION_KEY);
    localStorage.removeItem(LINE_KEY);
  } catch {
    // Nothing to clean up if storage is unavailable.
  }
}

type CallStatus = "ready" | "connecting" | "ringing" | "in-call" | "wrapping-up";
type MicPermission = "checking" | "granted" | "denied" | "prompt";

interface CallParticipant {
  callSid: string;
  number: string;
  onHold: boolean;
}

interface DeviceErrorLike {
  code?: number;
  message?: string;
}

function friendlyError(error: DeviceErrorLike): string {
  switch (error.code) {
    case 20101:
    case 20104:
      return "Your session expired. Please sign out and sign in again.";
    case 31005:
    case 31009:
      return "Lost connection to Twilio. Check your internet connection and try again.";
    case 31201:
    case 31208:
      return "Microphone access was blocked by the browser.";
    case 31402:
      return "The call could not be placed. The number may be invalid or unreachable.";
    default:
      return error.message || "Something went wrong with the call. Please try again.";
  }
}

function Logo() {
  return (
    <Image
      src="/ethixweb-logo.png"
      alt="Ethixweb"
      width={400}
      height={60}
      priority
      className="mx-auto h-6 w-auto dark:invert"
    />
  );
}















// The profile picture with the person's mood status as a small badge, like a
// status dot on a chat app avatar.
function AvatarWithStatus({
  label,
  photoUrl,
  size,
  status,
}: {
  label: string;
  photoUrl?: string;
  size: "sm" | "md" | "lg" | "xl";
  status?: ProfileStatusValue;
}) {
  return (
    <span className="relative inline-flex">
      <Avatar label={label} photoUrl={photoUrl} size={size} />
      {status?.emoji && (
        <span
          className="absolute -bottom-1 -right-1 flex h-5 w-5 items-center justify-center rounded-full bg-white text-[0.7rem] leading-none shadow-[0_2px_6px_rgba(15,23,42,0.3)] ring-1 ring-slate-900/10 dark:bg-[#26272c] dark:ring-white/10"
          aria-hidden
        >
          {status.emoji}
        </span>
      )}
    </span>
  );
}














function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative flex min-h-viewport items-center justify-center overflow-hidden supports-[overflow:clip]:overflow-clip bg-gradient-to-br from-[#F7F2F1] via-white to-[#F5EFEE] px-4 py-8 dark:from-[#0c0d10] dark:via-[#120a0b] dark:to-black">
      <div className="pointer-events-none absolute -left-24 -top-32 h-96 w-96 rounded-full bg-[#C0272D]/20 blur-[120px] dark:bg-[#C0272D]/25" />
      <div className="pointer-events-none absolute -bottom-32 -right-24 h-96 w-96 rounded-full bg-[#C0272D]/10 blur-[120px] dark:bg-[#C0272D]/10" />
      <div className="pointer-events-none absolute right-10 top-10 h-56 w-56 rounded-full bg-slate-400/10 blur-[100px] dark:bg-white/5" />
      {children}
    </div>
  );
}

const CARD_CLASS =
  "relative w-full max-w-sm rounded-[2rem] border border-white/70 bg-white/70 p-8 shadow-[inset_0_1px_0_rgba(255,255,255,0.6),0_25px_70px_-20px_rgba(192,39,45,0.15),0_15px_35px_-15px_rgba(15,23,42,0.2)] backdrop-blur-2xl backdrop-saturate-150 dark:border-white/10 dark:bg-white/[0.04] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_25px_70px_-15px_rgba(192,39,45,0.25),0_20px_60px_-20px_rgba(0,0,0,0.8)]";

const INPUT_CLASS =
  "mt-1 w-full rounded-2xl border border-white/70 bg-white/60 px-4 py-2.5 text-slate-900 shadow-[inset_0_2px_6px_rgba(15,23,42,0.08)] outline-none backdrop-blur-sm transition placeholder:text-slate-400 focus:border-[#C0272D]/40 focus:bg-white/90 focus:ring-4 focus:ring-[#C0272D]/15 disabled:bg-slate-100/50 disabled:text-slate-400 dark:border-white/10 dark:bg-white/5 dark:text-slate-50 dark:shadow-[inset_0_2px_6px_rgba(0,0,0,0.4)] dark:placeholder:text-slate-500 dark:focus:bg-white/10 dark:focus:ring-[#C0272D]/20 dark:disabled:bg-white/[0.02] dark:disabled:text-slate-600";

const COMPACT_INPUT_CLASS =
  "w-full rounded-xl border border-white/70 bg-white/60 px-3 py-2 text-sm text-slate-900 shadow-[inset_0_2px_6px_rgba(15,23,42,0.08)] outline-none backdrop-blur-sm transition placeholder:text-slate-400 focus:border-[#C0272D]/40 focus:bg-white/90 focus:ring-4 focus:ring-[#C0272D]/15 dark:border-white/10 dark:bg-white/5 dark:text-slate-50 dark:shadow-[inset_0_2px_6px_rgba(0,0,0,0.4)] dark:placeholder:text-slate-500 dark:focus:bg-white/10 dark:focus:ring-[#C0272D]/20";

const SELECT_CLASS =
  "w-full appearance-none rounded-xl border border-white/70 bg-white/60 py-2 pl-8 pr-7 text-[0.6875rem] font-medium text-slate-700 shadow-[inset_0_2px_4px_rgba(15,23,42,0.06)] outline-none backdrop-blur-sm transition focus:border-[#C0272D]/40 focus:ring-2 focus:ring-[#C0272D]/15 disabled:opacity-50 dark:border-white/10 dark:bg-white/5 dark:text-slate-200 dark:shadow-[inset_0_2px_4px_rgba(0,0,0,0.3)]";

const PRIMARY_BUTTON_CLASS =
  "mt-6 w-full rounded-full bg-gradient-to-b from-slate-800 to-slate-950 py-3 font-medium text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.15),0_10px_25px_-8px_rgba(15,23,42,0.6),0_0_30px_-8px_rgba(192,39,45,0.35)] transition-all hover:brightness-110 active:scale-[0.98] active:shadow-[inset_0_2px_6px_rgba(0,0,0,0.4)] disabled:cursor-not-allowed disabled:opacity-50 disabled:active:scale-100 dark:from-white dark:to-slate-100 dark:text-slate-900 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.8),0_10px_25px_-8px_rgba(0,0,0,0.5),0_0_30px_-8px_rgba(192,39,45,0.4)]";

const SMALL_BUTTON_CLASS =
  "w-full rounded-full bg-gradient-to-b from-slate-800 to-slate-950 py-2 text-xs font-medium text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.15),0_8px_18px_-8px_rgba(15,23,42,0.5)] transition-all hover:brightness-110 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:from-white dark:to-slate-100 dark:text-slate-900";

const KEYPAD_BUTTON_CLASS =
  "mx-auto flex aspect-square w-16 max-w-full flex-col items-center justify-center gap-0.5 rounded-full border border-white/60 bg-white/50 font-medium text-slate-700 shadow-[inset_0_1px_0_rgba(255,255,255,0.6),0_8px_16px_-8px_rgba(15,23,42,0.4),0_3px_6px_-3px_rgba(15,23,42,0.2)] backdrop-blur-sm transition-all duration-150 hover:bg-white/80 hover:shadow-[inset_0_1px_0_rgba(255,255,255,0.7),0_10px_18px_-8px_rgba(192,39,45,0.3),0_4px_8px_-3px_rgba(192,39,45,0.2)] active:scale-90 active:shadow-[inset_0_2px_4px_rgba(0,0,0,0.2)] dark:border-white/10 dark:bg-white/5 dark:text-slate-200 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_8px_16px_-8px_rgba(0,0,0,0.7),0_3px_6px_-3px_rgba(0,0,0,0.5)] dark:hover:bg-white/10";

function KeypadButton({ digit, letters, onClick }: { digit: string; letters: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={KEYPAD_BUTTON_CLASS}>
      <span className="text-lg leading-none">{digit}</span>
      <span className="h-2.5 text-[0.5rem] font-semibold uppercase leading-none tracking-[0.15em] text-slate-400 dark:text-slate-500">
        {letters}
      </span>
    </button>
  );
}

const CALL_ACTION_CIRCLE_CLASS =
  "flex aspect-square w-14 max-w-full items-center justify-center rounded-full border border-white/60 bg-white/50 shadow-[inset_0_1px_0_rgba(255,255,255,0.6),0_14px_26px_-10px_rgba(15,23,42,0.35),0_4px_10px_-4px_rgba(15,23,42,0.2)] backdrop-blur-sm transition-all hover:bg-white/80 active:scale-90 dark:border-white/10 dark:bg-white/5 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_14px_26px_-10px_rgba(0,0,0,0.6),0_4px_10px_-4px_rgba(0,0,0,0.4)] dark:hover:bg-white/10";

const CALL_ACTION_CIRCLE_ACTIVE_CLASS =
  "flex aspect-square w-14 max-w-full items-center justify-center rounded-full border border-[#C0272D]/30 bg-[#C0272D]/10 text-[#C0272D] shadow-[inset_0_1px_0_rgba(255,255,255,0.3),0_14px_26px_-10px_rgba(192,39,45,0.5),0_4px_10px_-4px_rgba(192,39,45,0.3)] backdrop-blur-sm transition-all active:scale-90 dark:border-[#C0272D]/40 dark:bg-[#C0272D]/15 dark:text-[#ff8087]";

const CALL_BUTTON_CIRCLE_CLASS =
  "mx-auto flex aspect-square w-16 max-w-full items-center justify-center rounded-full bg-gradient-to-b from-emerald-400 to-emerald-600 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.5),0_20px_36px_-12px_rgba(16,185,129,0.7),0_6px_14px_-4px_rgba(16,185,129,0.4)] transition-all hover:brightness-105 hover:shadow-[inset_0_1px_0_rgba(255,255,255,0.6),0_24px_40px_-12px_rgba(16,185,129,0.75),0_8px_16px_-4px_rgba(16,185,129,0.45)] active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 disabled:shadow-none";

const HANGUP_CIRCLE_CLASS =
  "mx-auto flex aspect-square w-16 max-w-full items-center justify-center rounded-full bg-gradient-to-b from-[#e0555c] to-[#C0272D] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.5),0_20px_36px_-12px_rgba(192,39,45,0.7),0_6px_14px_-4px_rgba(192,39,45,0.4)] transition-all hover:brightness-105 hover:shadow-[inset_0_1px_0_rgba(255,255,255,0.6),0_24px_40px_-12px_rgba(192,39,45,0.75),0_8px_16px_-4px_rgba(192,39,45,0.45)] active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 disabled:shadow-none";

const HEADER_PILL_CLASS =
  "flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-gradient-to-b from-[#e0555c] to-[#C0272D] pl-3 pr-3.5 text-xs font-semibold text-white shadow-[0_8px_18px_-8px_rgba(192,39,45,0.7)] transition-all active:scale-95";

// No backdrop-blur: there are up to three of these on every row, and each
// blurred element costs a phone its own graphics layer.
const MINI_ICON_BUTTON_CLASS =
  "relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-white/60 before:absolute before:-inset-[5px] before:content-[''] lg:h-7 lg:w-7 bg-white/50 text-slate-500 shadow-[inset_0_1px_0_rgba(255,255,255,0.5)] transition-all hover:bg-white/80 active:scale-90 dark:border-white/10 dark:bg-white/5 dark:text-slate-400 dark:hover:bg-white/10";

const ERROR_BANNER_CLASS =
  "rounded-2xl border border-red-200/60 bg-red-50/80 px-3 py-2 text-sm text-red-700 backdrop-blur-sm dark:border-red-900/40 dark:bg-red-950/40 dark:text-red-300";

const COMPACT_ERROR_CLASS = "text-xs text-red-600 dark:text-red-400";

const NAV_RAIL_CLASS =
  "hidden lg:flex lg:h-viewport lg:w-20 lg:shrink-0 lg:flex-col lg:items-center lg:gap-2 lg:border-r lg:border-white/50 lg:bg-white/60 lg:py-6 lg:backdrop-blur-2xl lg:backdrop-saturate-150 dark:lg:border-white/10 dark:lg:bg-white/[0.04]";

const NAV_BUTTON_BASE_CLASS = "flex w-16 flex-col items-center gap-1 rounded-2xl px-2 py-2.5 text-[0.625rem] font-medium transition-all active:scale-95";

const NAV_BUTTON_ACTIVE_CLASS = `${NAV_BUTTON_BASE_CLASS} bg-gradient-to-b from-[#e0555c] to-[#C0272D] text-white shadow-[0_8px_20px_-8px_rgba(192,39,45,0.5)]`;

const NAV_BUTTON_INACTIVE_CLASS = `${NAV_BUTTON_BASE_CLASS} text-slate-500 hover:bg-white/70 dark:text-slate-400 dark:hover:bg-white/10`;

// A normal flex item at the end of the mobile column, not position:fixed -
// a fixed element's "bottom: 0" is relative to the browser's own viewport,
// and on some mobile browsers (Chrome's dynamic address/toolbar resizing
// the visible area) that can leave a gap between the bar and the true
// bottom edge until the browser's chrome settles. A flex item at the end of
// a column sized to the dynamic viewport (h-viewport) has no such ambiguity: it
// is, by definition, flush with the bottom of whatever space is actually
// available, on every device.
const BOTTOM_BAR_CLASS =
  "shrink-0 z-30 flex items-center justify-around border-t border-white/60 bg-white/85 px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-2 backdrop-blur-2xl backdrop-saturate-150 lg:hidden dark:border-white/10 dark:bg-[#0c0d10]/90";

// bottom-20 (5rem) clears the bottom tab bar's height on a device with no
// home-indicator safe area, but the bar itself grows taller on one that has
// it (it pads for env(safe-area-inset-bottom)) while a plain bottom-20 never
// did - so on exactly those devices this button would sink down behind the
// now-taller bar. Adding the same inset keeps it clearing the bar on every
// device, not just ones without a notch/home indicator.
const FAB_CLASS =
  "fixed bottom-[calc(5rem+env(safe-area-inset-bottom))] right-5 z-30 flex h-14 w-14 items-center justify-center rounded-full bg-gradient-to-b from-[#e0555c] to-[#C0272D] text-white shadow-[0_15px_35px_-10px_rgba(192,39,45,0.6)] transition-all hover:brightness-110 active:scale-95 lg:bottom-8 lg:right-8";

const MAIN_PANEL_CLASS =
  "flex h-full min-h-0 flex-1 flex-col rounded-[1.75rem] border border-white/70 bg-white/70 p-6 shadow-[inset_0_1px_0_rgba(255,255,255,0.6),0_20px_50px_-20px_rgba(192,39,45,0.12),0_12px_28px_-15px_rgba(15,23,42,0.18)] backdrop-blur-2xl backdrop-saturate-150 dark:border-white/10 dark:bg-white/[0.04] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_20px_50px_-15px_rgba(192,39,45,0.2),0_15px_45px_-20px_rgba(0,0,0,0.8)]";

const LIST_ROW_CLASS =
  "flex w-full items-center gap-3 rounded-2xl border border-white/50 bg-white/40 px-3 py-2.5 text-left transition-all hover:bg-white/70 active:scale-[0.99] dark:border-white/5 dark:bg-white/[0.03] dark:hover:bg-white/[0.08]";

// Applied to each list row so they gently fade/slide in on mount, staggered
// a little per row. "backwards" fill mode holds the 0%-keyframe opacity
// during the delay, so a row doesn't flash visible before its turn.
const ROW_ENTRANCE_CLASS = "animate-[slide-fade-in_0.3s_ease-out_backwards]";

// Capped so a long list doesn't make the last rows wait ages to appear.
function staggerStyle(index: number): React.CSSProperties {
  // Rows added while scrolling are simply there - fading them in would show
  // as gaps under a fast scroll.
  if (index >= ROWS_PER_STEP) return { animation: "none" };
  return { animationDelay: `${Math.min(index, 8) * 30}ms` };
}

// Until the microphone has been allowed, the browser hides device names and
// the Voice SDK fills the gap with "Unknown Audio Input Device 1", which
// reads like something is broken. Show a plain "Microphone" / "Speaker"
// instead (numbered only when there is more than one to choose from).
function audioDeviceName(device: MediaDeviceInfo, kind: "Microphone" | "Speaker", count: number): string {
  const label = device.label?.trim() ?? "";
  if (label && !/^Unknown Audio (Input|Output) Device/i.test(label)) return label;
  if (device.deviceId === "default" || count <= 1) return kind;
  const n = label.match(/(\d+)\s*$/)?.[1];
  return n ? `${kind} ${n}` : kind;
}

function formatDuration(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
}

function relativeDay(at: number): string {
  const date = new Date(at);
  const now = new Date();
  const isToday = date.toDateString() === now.toDateString();
  if (isToday) return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

const STATUS_PRESETS: ProfileStatusValue[] = [
  { emoji: "😊", text: "Available" },
  { emoji: "💼", text: "At work" },
  { emoji: "🗓️", text: "In a meeting" },
  { emoji: "🎧", text: "On a call" },
  { emoji: "🚗", text: "Driving" },
  { emoji: "🏖️", text: "Away" },
  { emoji: "🔕", text: "Do not disturb" },
  { emoji: "🤒", text: "Out sick" },
];

const MOOD_EMOJIS = ["💬", "😊", "😎", "🤔", "😴", "🔥", "🎉", "❤️"];

const MAX_ABOUT_LENGTH = 100;
const MAX_STATUS_TEXT_LENGTH = 40;

const MISSED_STATUSES = new Set(["no-answer", "busy", "failed", "canceled"]);

// Statuses where the call never reached the other end at all - Twilio
// refused it, or the carrier did. Worth separating from "nobody picked up":
// a number with no voice handler configured comes back as `failed`, and
// calling that "No answer" sends someone looking for a person who was never
// rung in the first place.
const UNREACHABLE_STATUSES = new Set(["failed", "canceled"]);

function callStatusLabel(entry: CallLogEntry): string {
  if (UNREACHABLE_STATUSES.has(entry.status)) return "Couldn't connect";
  if (entry.status === "busy") return "Busy";
  if (MISSED_STATUSES.has(entry.status)) {
    return entry.direction === "inbound" ? "Missed" : "No answer";
  }
  const kind = entry.direction === "inbound" ? "Incoming" : "Outgoing";
  return entry.durationSeconds > 0 ? `${kind} · ${formatDuration(entry.durationSeconds)}` : kind;
}

/**
 * A failed /api/token call, with the HTTP status so callers can tell "your
 * sign-in is no longer valid" (401) apart from "the network or server
 * hiccupped" (anything else). Only the first should ever sign someone out.
 */
class TokenRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "TokenRequestError";
  }
}

/** True only when the server actually rejected the session itself. */
function isSessionRejected(err: unknown): boolean {
  return err instanceof TokenRequestError && err.status === 401;
}

// Either a password (signing in) or an existing session token (renewing
// the Twilio capability token while the session is still good).
type TokenRequest = ({ username: string; password: string } | { token: string }) & { line?: string };

async function requestToken(credentials: TokenRequest): Promise<{
  token: string;
  sessionToken: string;
  sessionTtlMs?: number;
  username?: string;
  vapidPublicKey?: string;
  phoneNumber: string;
  /** Every number this login can switch between (more than one = show the switcher). */
  lines: string[];
  label: string;
  avatarUrl?: string;
  about?: string;
  status?: ProfileStatusValue;
}> {
  const line = credentials.line ?? loadLine();
  const res = await fetch("/api/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(line ? { ...credentials, line } : credentials),
  });

  const data = (await res.json().catch(() => ({}))) as {
    token?: string;
    sessionToken?: string;
    sessionTtlMs?: number;
    username?: string;
    vapidPublicKey?: string | null;
    phoneNumber?: string;
    lines?: unknown;
    label?: string;
    avatarUrl?: string;
    about?: string;
    status?: ProfileStatusValue;
    error?: string;
  };

  if (!res.ok || !data.token || !data.phoneNumber || !data.sessionToken) {
    throw new TokenRequestError(data.error || "Unable to unlock the dialer.", res.status);
  }

  // The saved "Calling from" number is no longer one of this login's (it was
  // taken off in APP_USERS): the server has already put us back on the main
  // number, so forget the stale choice rather than keep sending it.
  if (line && data.phoneNumber !== line) {
    try {
      localStorage.removeItem(LINE_KEY);
    } catch {
      // Nothing to clean up if storage is unavailable.
    }
  }

  return {
    token: data.token,
    sessionToken: data.sessionToken,
    sessionTtlMs: data.sessionTtlMs,
    username: data.username,
    vapidPublicKey: data.vapidPublicKey ?? undefined,
    phoneNumber: data.phoneNumber,
    lines: Array.isArray(data.lines) ? data.lines.filter((l): l is string => typeof l === "string") : [data.phoneNumber],
    label: data.label ?? "",
    avatarUrl: data.avatarUrl,
    about: data.about,
    status: data.status,
  };
}

// Resizes/compresses an uploaded photo client-side before it's ever sent to
// the server - keeps profile photo uploads small and consistent regardless
// of what the original file (a multi-MB phone camera shot, say) looked
// like. Uses a plain <img> element (not next/image's Image, which this file
// already imports under that name) since this only needs the browser's
// decode + canvas pipeline, not Next's optimizer.
function resizeImageToDataUrl(file: File, maxDimension: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read the selected file."));
    reader.onload = () => {
      const img = document.createElement("img");
      img.onerror = () => reject(new Error("Could not read the selected image."));
      img.onload = () => {
        const scale = Math.min(1, maxDimension / Math.max(img.naturalWidth, img.naturalHeight));
        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          reject(new Error("Could not process the image."));
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL("image/jpeg", 0.85));
      };
      img.src = reader.result as string;
    };
    reader.readAsDataURL(file);
  });
}

function guessDeviceLabel(): string {
  if (typeof navigator === "undefined") return "This device";
  const ua = navigator.userAgent;
  const platform = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Macintosh/.test(ua)
        ? "Mac"
        : /Android/.test(ua)
          ? "Android"
          : /Windows/.test(ua)
            ? "Windows"
            : "device";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Chrome\//.test(ua)
      ? "Chrome"
      : /Safari\//.test(ua)
        ? "Safari"
        : /Firefox\//.test(ua)
          ? "Firefox"
          : "browser";
  return `${browser} on ${platform}`;
}



interface OutgoingMedia {
  dataUrl: string;
  kind: MediaKind;
  contentType: string;
  previewUrl: string;
  peaks?: number[];
  seconds?: number;
}

interface ForwardItem {
  text: string;
  media?: { messageSid: string; mediaSid: string }[];
}

// Posts one text to /api/sms and sorts the outcome into "worth retrying" or
// not, for both the first attempt and every automatic retry after it.
// Retried: couldn't even reach the server (a network blip, or the server
// being down - the literal case this exists for), or the server/Twilio
// answered but was rate-limited or briefly struggling (429/5xx). Not
// retried: anything else - a bad number, an empty/too-long message, an
// expired session, a message Twilio itself refuses. Those fail for the same
// reason every single time, so retrying would only spend money failing
// again, not eventually succeed.
async function postSms(saved: Credentials, to: string, message: string, mediaDataUrls?: string[]): Promise<SendAttemptResult> {
  let res: Response;
  try {
    res = await fetch("/api/sms", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...saved, to, message, ...(mediaDataUrls?.length ? { media: mediaDataUrls } : {}) }),
    });
  } catch {
    return { ok: false, retryable: true, error: "Could not reach the server." };
  }
  const data = (await res.json().catch(() => ({}))) as { sid?: string; error?: string };
  if (res.ok && data.sid) return { ok: true, sid: data.sid };
  const retryable = res.status === 429 || res.status >= 500;
  return { ok: false, retryable, error: data.error || "Failed to send message." };
}

// Twilio error codes that genuinely mean "try again later" - the carrier's
// queue was briefly full, or the handset was unreachable for a moment (off,
// no signal, briefly out of coverage). Deliberately NOT in this list: a bad
// or opted-out number, a landline, carrier spam filtering, or an
// unregistered A2P 10DLC sender (error 30034, the exact one found in this
// account's own history) - every one of those is a fixed, structural block
// that returns the identical rejection no matter how many times the same
// message is retried, so auto-retrying them would just spend money to fail
// again. Those need a real fix (registering the campaign, a different
// number, the recipient re-opting in), not a retry loop.
const RETRYABLE_TWILIO_ERROR_CODES = new Set([30001, 30008]);
// Unreachable handset gets its own, longer-odds category: worth exactly one
// retry after giving the phone a couple of minutes to come back into
// coverage, not the same aggressive schedule as a queue overflow.
const RETRY_ONCE_TWILIO_ERROR_CODES = new Set([30003]);

// Replies that count as answers to a poll or event: everything the other side
// sent after it (a poll I sent is answered by them, and the other way round).
function votesFor(m: ThreadMessage, all: ThreadMessage[]): Vote[] {
  if (!m.body.includes("Poll:") && !m.body.includes("Event:")) return [];
  return all
    .filter((x) => x.direction !== m.direction && x.at > m.at && !x.media?.length)
    .map((x) => ({ from: x.direction, at: x.at, body: x.body }));
}

function dayLabel(at: number): string {
  const date = new Date(at);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return date.toLocaleDateString(
    [],
    date.getFullYear() === now.getFullYear()
      ? { weekday: "long", month: "short", day: "numeric" }
      : { year: "numeric", month: "short", day: "numeric" },
  );
}

function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (notify) => {
      const mq = window.matchMedia(query);
      mq.addEventListener("change", notify);
      return () => mq.removeEventListener("change", notify);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

// How long after something moves the viewport we take another look, in ms.
// A keyboard slides in over a couple of hundred milliseconds, and phones
// routinely slide an extra strip in or out above it afterwards (predictive
// text, autofill, a "next / done" bar). Those later changes do not always
// come with a resize event of their own, so the one measurement taken while
// the keyboard was still animating would stick - leaving the chat sized to a
// keyboard taller than the one now on screen, i.e. a dead strip between the
// message box and the keyboard. Re-measuring on this schedule settles it
// without depending on an event the browser may never send.
const VIEWPORT_SETTLE_MS = [60, 160, 320, 600];

function subscribeVisualViewport(notify: () => void) {
  const vv = window.visualViewport;
  if (!vv) return () => {};

  let frame = 0;
  let timers: number[] = [];
  const resample = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(notify);
    for (const t of timers) clearTimeout(t);
    timers = VIEWPORT_SETTLE_MS.map((ms) => window.setTimeout(notify, ms));
  };

  vv.addEventListener("resize", resample);
  vv.addEventListener("scroll", resample);
  window.addEventListener("resize", resample);
  window.addEventListener("orientationchange", resample);
  // Focusing or blurring a field is what opens and closes the keyboard, and
  // on some phones it is the only signal that arrives before the strip above
  // the keyboard changes height.
  window.addEventListener("focusin", resample);
  window.addEventListener("focusout", resample);

  return () => {
    cancelAnimationFrame(frame);
    for (const t of timers) clearTimeout(t);
    vv.removeEventListener("resize", resample);
    vv.removeEventListener("scroll", resample);
    window.removeEventListener("resize", resample);
    window.removeEventListener("orientationchange", resample);
    window.removeEventListener("focusin", resample);
    window.removeEventListener("focusout", resample);
  };
}

function visualViewportSnapshot(): string {
  const vv = window.visualViewport;
  if (!vv) return "";
  // `position: fixed` is laid out against the *layout* viewport, which is
  // what documentElement.clientHeight measures (html/body are height:100%,
  // overflow:hidden). The keyboard inset is however much of that box the
  // keyboard and its trimmings are sitting on top of - zero on a browser
  // that honours interactive-widget=resizes-content, since there the layout
  // viewport has already shrunk out of the keyboard's way by itself.
  const layoutHeight = document.documentElement.clientHeight;
  const keyboardInset = Math.max(0, Math.round(layoutHeight - vv.height - vv.offsetTop));
  return `${Math.round(vv.offsetTop)}|${keyboardInset}`;
}

// The part of the screen that is actually visible. On a phone this shrinks
// when the on-screen keyboard opens (and iOS may also scroll it), which is
// what lets the chat stay pinned exactly to the visible area - header at the
// top, message box right above the keyboard - so nothing jumps or zooms.
function useVisualViewport(): { top: number; keyboardInset: number } | null {
  const key = useSyncExternalStore(subscribeVisualViewport, visualViewportSnapshot, () => "");
  if (!key) return null;
  const [top, keyboardInset] = key.split("|").map(Number);
  return { top, keyboardInset };
}

// Shown under a list that Twilio had more rows for than a single fetch
// covers, so "the oldest ones are missing" is stated rather than left for
// someone to notice.
// The plain-words delivery line under the newest message you sent, the way
// iMessage shows one. The ticks on every bubble are easy to miss and hard
// to read ("is two ticks delivered, or just sent?"); this says it outright
// for the message you actually care about - the last one.
//
// There is no "Read" here, and there cannot be: SMS carries no read
// receipts. Delivery receipts come back from the carrier, read receipts
// simply do not exist on SMS - that is a property of the network, not a
// missing feature. (WhatsApp and RCS have them; plain texts never will.)
function deliveryLine(status: string): { text: string; tone: string } | null {
  switch (status) {
    case "delivered":
      return { text: "Delivered", tone: "text-slate-400 dark:text-slate-500" };
    case "sent":
      // Handed to the carrier, which has not said whether it arrived.
      // Common for some networks and most landlines.
      return { text: "Sent", tone: "text-slate-400 dark:text-slate-500" };
    case "undelivered":
    case "failed":
    case "retrying":
      // Deliberately nothing here. A failure already shows inside the
      // bubble, in amber and tappable for the carrier's actual reason
      // (MessageTicks) - repeating it underneath would just say the same
      // thing twice. This line exists to disambiguate success, which the
      // ticks alone were bad at.
      return null;
    case "queued":
    case "accepted":
    case "sending":
      return { text: "Sending…", tone: "text-slate-400 dark:text-slate-500" };
    default:
      return null;
  }
}

function TruncationNotice({ what }: { what: string }) {
  return (
    <p className="px-2 py-3 text-center text-[0.6875rem] text-slate-400 dark:text-slate-500" role="status">
      Showing the most recent {what}. Older ones are still on your number, just not listed here.
    </p>
  );
}

export default function Dialer() {
  const [unlocked, setUnlocked] = useState(false);
  // True only for the brief moment while checking for a remembered
  // session on load, so a returning user doesn't see the lock screen
  // flash before being auto-signed-in.
  const [checkingSession, setCheckingSession] = useState(true);
  const [usernameInput, setUsernameInput] = useState("");
  const [passwordInput, setPasswordInput] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const [lockError, setLockError] = useState<string | null>(null);

  // Populated from /api/token once signed in - this dialer's own number,
  // shown as the caller ID and used to label the account.
  const [callerId, setCallerId] = useState("");
  // This login's numbers; the "Calling from" switcher appears with two or more.
  const [lines, setLines] = useState<string[]>([]);
  // Which of those numbers the call on screen came in on. Calls to every
  // one of them ring this same dialer, so the ringing screen says which.
  const [callLine, setCallLine] = useState<string | null>(null);
  // Notifications that arrive with the app closed - the only thing that can
  // say who is calling before the call is answered.
  const [pushState, setPushState] = useState<PushState>("off");
  const [pushBusy, setPushBusy] = useState(false);
  const [pushError, setPushError] = useState<string | null>(null);
  const vapidKeyRef = useRef<string>("");
  const [signedInUsername, setSignedInUsername] = useState("");
  const [signedInLabel, setSignedInLabel] = useState("");
  const [avatarUrl, setAvatarUrl] = useState<string | undefined>(undefined);
  const [avatarUploading, setAvatarUploading] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, updateSettings] = useSettings();
  const settingsRef = useRef(settings);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const chatPrefs = useChatPrefs(signedInUsername);
  const [about, setAbout] = useState("");
  const [aboutDraft, setAboutDraft] = useState<string | null>(null);
  const [status, setStatus] = useState<ProfileStatusValue | undefined>(undefined);
  const [customStatusText, setCustomStatusText] = useState("");
  const [customStatusEmoji, setCustomStatusEmoji] = useState("💬");
  const [profileSaveError, setProfileSaveError] = useState<string | null>(null);

  // Which of the three main tabs is showing - the Google Voice-style
  // Calls/Texts/Contacts split, shared by both the desktop nav rail and the
  // mobile bottom bar (there's no separate mobile-only layout anymore).
  const [activeTab, setActiveTab] = useState<"calls" | "leads" | "texts" | "contacts">("calls");
  // Jobs the answering service took while nobody was on the phone. These
  // arrive as ordinary texts; /api/leads finds and parses them.
  const [leads, setLeads] = useState<Lead[]>([]);
  const [leadsLoading, setLeadsLoading] = useState(false);
  const [leadsFailed, setLeadsFailed] = useState(false);
  const [leadsSearch, setLeadsSearch] = useState("");
  // Claiming texts a word back to the answering service, so a second claim
  // is a second text and a job that looks taken twice. Kept in
  // localStorage rather than component state: this used to be plain
  // useState, so every reload showed claimed jobs as unclaimed again and
  // invited exactly that.
  const [claimedSids, setClaimedSids] = useState<string[]>([]);
  // "Mark all as read" on the Leads screen: the arrival time of the newest
  // lead when it was last pressed. Leads at or before it no longer count
  // towards the badge, but stay in the list - clearing the count must
  // never cost anyone a job. Per username in localStorage, like claims.
  const [leadsReadUpTo, setLeadsReadUpTo] = useState(0);
  const [callLog, setCallLog] = useState<CallLogEntry[]>([]);
  const [callLogFailed, setCallLogFailed] = useState(false);
  const [callLogLoading, setCallLogLoading] = useState(false);
  // True when Twilio had more history than one fetch covers, so the list
  // below is the recent part rather than everything. Said out loud instead
  // of letting older entries simply not appear.
  const [callLogTruncated, setCallLogTruncated] = useState(false);
  const [conversationsTruncated, setConversationsTruncated] = useState(false);

  // The "new call" screen - the keypad/number entry that used to be the
  // permanently-visible center card is now summoned on demand from the
  // Calls tab's floating action button, and stays open through the call
  // itself until it's hung up.
  const [dialOverlayOpen, setDialOverlayOpen] = useState(false);

  const [callsSearch, setCallsSearch] = useState("");
  const [textsSearch, setTextsSearch] = useState("");
  const [contactsSearch, setContactsSearch] = useState("");
  // A number from the call history that is being given a name, so it can be
  // saved to the Phone Book without leaving the Calls tab.
  // The contact whose page is open, by id - held by id rather than by value
  // so an edit elsewhere is reflected without the page going stale.
  // Do Not Disturb lives on the server (lib/callRules.ts) because the call
  // webhook has to read it - a localStorage setting could never be honoured
  // by anything outside this one browser.
  const [dnd, setDnd] = useState(false);
  const [dndBusy, setDndBusy] = useState(false);
  const [openContactId, setOpenContactId] = useState<string | null>(null);
  const [confirmDeleteContact, setConfirmDeleteContact] = useState<Contact | null>(null);
  const [namingNumber, setNamingNumber] = useState<string | null>(null);
  const [namingName, setNamingName] = useState("");
  const [namingError, setNamingError] = useState<string | null>(null);

  // Whether this browser/device has Face ID, Touch ID, or Windows Hello
  // available at all - checked once on mount, used to decide whether to
  // show the biometric option on the lock screen and in device settings.
  const [biometricSupported, setBiometricSupported] = useState(false);
  const [biometricBusy, setBiometricBusy] = useState(false);
  const [registeringDevice, setRegisteringDevice] = useState(false);
  const [deviceSetupMessage, setDeviceSetupMessage] = useState<string | null>(null);
  const [devices, setDevices] = useState<PublicCredentialInfo[]>([]);

  const [micPermission, setMicPermission] = useState<MicPermission>("checking");
  // This browser has given the dialer the microphone before, yet is now
  // back to asking. That is the browser's own choice - Chrome's "Allow this
  // time", Safari's default of asking on every visit - and no page can
  // override it, but it can tell the person the one setting that stops it.
  const [micForgotten, setMicForgotten] = useState(false);
  const [deviceReady, setDeviceReady] = useState(false);

  const [inputDevices, setInputDevices] = useState<MediaDeviceInfo[]>([]);
  const [outputDevices, setOutputDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedInputId, setSelectedInputId] = useState("");
  const [selectedOutputId, setSelectedOutputId] = useState("");
  const [outputSelectionSupported, setOutputSelectionSupported] = useState(false);
  // Set when the browser refuses to move the call audio, so the screen can
  // say so instead of silently showing a choice that did not take.
  const [audioRouteError, setAudioRouteError] = useState<string | null>(null);
  // Whether this is a phone or tablet browser, where call audio is pinned to
  // the loudspeaker whatever the page asks for.
  const isPhoneBrowser =
    typeof navigator !== "undefined" && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);

  const [phoneNumber, setPhoneNumber] = useState("");
  const [phoneError, setPhoneError] = useState<string | null>(null);
  // A number that looks like a US number missing its +1, and what it most
  // likely meant - shown as a question before anything is dialled.
  const [dialSuggestion, setDialSuggestion] = useState<{ typed: string; suggested: string; line: string } | null>(null);

  const [callStatus, setCallStatus] = useState<CallStatus>("ready");
  const [callError, setCallError] = useState<string | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  // The SDK lost its connection to Twilio mid-call (network change, a
  // laptop lid, a phone switching to another app) and is trying to get it
  // back. The call is still up; the screen should say so, not "Ended".
  const [reconnecting, setReconnecting] = useState(false);
  // The number of whoever is ringing us right now, or null when nothing is.
  // app/api/voice/incoming/route.ts dials the browser with the original
  // caller's number as the caller ID, so this really is the person calling
  // rather than our own line.
  const [incomingFrom, setIncomingFrom] = useState<string | null>(null);
  // Whether the call in progress is one we answered rather than placed.
  // Hold / Add Call / Merge work by moving the call into a Conference, and
  // lib/conference.ts reaches the far party as a *child* of the browser's
  // leg - which is how an outgoing call is arranged, but exactly backwards
  // for an answered one, where the browser leg is itself the child of the
  // caller's. Rather than offer buttons that cannot work, those controls sit
  // out an incoming call; mute, the keypad and hanging up are unaffected.
  const [callIsIncoming, setCallIsIncoming] = useState(false);
  const [muted, setMuted] = useState(false);
  const [keypadOpen, setKeypadOpen] = useState(false);

  // Hold / Add Call / Merge - see lib/conference.ts for how a plain call
  // gets lazily upgraded into a Twilio Conference the first time any of
  // these is used. browserCallSid is this call's own CallSid, known once
  // the Voice SDK's Call object reports it (right around when it connects).
  const [browserCallSid, setBrowserCallSid] = useState("");
  const [inConference, setInConference] = useState(false);
  const [conferenceParticipants, setConferenceParticipants] = useState<CallParticipant[]>([]);
  const [callActionBusy, setCallActionBusy] = useState(false);
  const [callActionError, setCallActionError] = useState<string | null>(null);
  const [addCallOpen, setAddCallOpen] = useState(false);
  const [addCallNumber, setAddCallNumber] = useState("");

  // Contacts are stored server-side (see app/api/contacts/route.ts) so the
  // same Phone Book shows up on every device, not just whichever browser
  // added a contact - fetched once unlocked, below.
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [contactsLoading, setContactsLoading] = useState(false);
  const [newContactName, setNewContactName] = useState("");
  const [newContactNumber, setNewContactNumber] = useState("");
  const [contactFormError, setContactFormError] = useState<string | null>(null);

  const [messageTo, setMessageTo] = useState("");
  const [scrolledUp, setScrolledUp] = useState(false);
  const [chatSearchOpen, setChatSearchOpen] = useState(false);
  const [chatQuery, setChatQuery] = useState("");
  const [chatMatchIdx, setChatMatchIdx] = useState<number | null>(null);
  const [chatMenuOpen, setChatMenuOpen] = useState(false);
  const [forwardItems, setForwardItems] = useState<ForwardItem[] | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [newMessageOpen, setNewMessageOpen] = useState(false);
  const [newContactOpen, setNewContactOpen] = useState(false);
  const [messageBody, setMessageBody] = useState("");
  // Tagged with the number each one is actually going to - a send that's
  // still retrying in the background can now live far longer than before
  // (up to ~35 minutes, see sendQueue below), so filtering these to the
  // chat that's currently open actually matters: without it, switching to
  // another conversation while one is retrying would show its bubble there
  // too.
  const [pendingMessages, setPendingMessages] = useState<(ThreadMessage & { to: string })[]>([]);
  const [selectedSids, setSelectedSids] = useState<string[]>([]);
  const [selMoreOpen, setSelMoreOpen] = useState(false);
  const [replyTo, setReplyTo] = useState<{ sid: string; text: string; who: string } | null>(null);
  const [editing, setEditing] = useState<{ sid: string; text: string } | null>(null);
  const [infoMessage, setInfoMessage] = useState<ThreadMessage | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string[] | null>(null);
  const [flashSid, setFlashSid] = useState<string | null>(null);
  const [starredOpen, setStarredOpen] = useState(false);
  const [listMenuOpen, setListMenuOpen] = useState(false);
  const [selectChatsMode, setSelectChatsMode] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [muteSheetFor, setMuteSheetFor] = useState<string | null>(null);
  const [clearChatFor, setClearChatFor] = useState<string | null>(null);
  const expiredRef = useRef<Set<string>>(new Set());
  const [confirmDeleteChats, setConfirmDeleteChats] = useState<string[] | null>(null);
  const [lockConfig, setLockConfig] = useState<LockConfig | null>(null);
  const [appLocked, setAppLocked] = useState(false);
  const [showLockedChats, setShowLockedChats] = useState(false);
  const [lockedChatsPinOpen, setLockedChatsPinOpen] = useState(false);
  const [deepLinkTarget, setDeepLinkTarget] = useState<{ number: string; text?: string } | null>(null);
  const [pinSetupOpen, setPinSetupOpen] = useState<"create" | "change" | null>(null);
  const [secretSetupOpen, setSecretSetupOpen] = useState(false);
  const hiddenAtRef = useRef<number | null>(null);
  const jumpRequestRef = useRef<{ number: string; sid: string } | null>(null);
  const threadLimitRef = useRef(50);
  const dateInputRef = useRef<HTMLInputElement | null>(null);
  const composerFilesRef = useRef<{ addFiles: (files: File[]) => void } | null>(null);
  const [attachDialog, setAttachDialog] = useState<"location" | "contact" | "poll" | "event" | null>(null);
  const [dragging, setDragging] = useState(false);
  const [smsError, setSmsError] = useState<string | null>(null);
  const [messageLog, setMessageLog] = useState<ThreadMessage[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [conversationsLoading, setConversationsLoading] = useState(false);

  // Which conversation (if any) is open. Deliberately NOT derived from
  // messageTo on every keystroke - a partial, still-being-typed number can
  // already satisfy the E.164 length check (7+ digits) before the user is
  // done typing, which used to flip the view to "thread" mid-keystroke and
  // yank the input out from under them. This is only ever set explicitly:
  // submitting the "new message" number, or clicking a conversation/contact.
  const [activeThread, setActiveThread] = useState<string | null>(null);
  const threadContactName = activeThread ? nameForNumber(contacts, activeThread) : undefined;

  const stickToBottomRef = useRef(true);
  const isDesktop = useMediaQuery("(min-width: 1024px)");
  // Wide screens get the two-pane, WhatsApp Web layout on the Texts tab.
  const wideLayout = useMediaQuery("(min-width: 1280px)");
  const vv = useVisualViewport();
  // Changes exactly when the on-screen keyboard opens, closes, or changes
  // height - which is when the conversation has to re-pin to the bottom.
  const keyboardInset = vv?.keyboardInset ?? 0;

  // Keep the conversation pinned to the latest message as new ones arrive
  // from polling or are sent - and when the keyboard opens/closes, which
  // resizes the visible area.
  // ...but only while you're already at the bottom - polling must never yank
  // you down while you're reading older messages.
  useEffect(() => {
    const el = threadScrollRef.current;
    if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [messageLog, pendingMessages, keyboardInset, activeThread, isDesktop]);

  // Each chat has its own message box: opening one loads its unsent draft (or
  // an empty box), so text typed in one chat never lands in another.
  const draftsRef = useRef(chatPrefs.prefs.drafts);
  useEffect(() => {
    draftsRef.current = chatPrefs.prefs.drafts;
  });
  useEffect(() => {
    const timer = setTimeout(() => setMessageBody(activeThread ? (draftsRef.current[activeThread] ?? "") : ""), 0);
    return () => clearTimeout(timer);
  }, [activeThread]);

  // Opening a chat (or a new message arriving in it while it is open) marks it read.
  const markReadRef = useRef(chatPrefs.markRead);
  useEffect(() => {
    markReadRef.current = chatPrefs.markRead;
  });
  useEffect(() => {
    if (activeThread) markReadRef.current(activeThread);
  }, [activeThread, messageLog]);

  const unreadCount = conversations.filter((c) => chatPrefs.isUnread(c) && !chatPrefs.isMuted(c.number) && !chatPrefs.isArchived(c.number) && !chatPrefs.isBlocked(c.number) && !chatPrefs.isLocked(c.number)).length;

  // "(2) Business Caller" in the tab title, like WhatsApp Web - and, while a
  // call is up, the call and its timer instead, so someone who switched to
  // another tab to look something up can see at a glance that the call is
  // still going and find their way back to it.
  useEffect(() => {
    if (!unlocked) return;
    if (incomingFrom) {
      // A call ringing in a tab that is behind other tabs used to be
      // invisible apart from the sound; the title now says who it is.
      document.title = `📞 ${incomingFrom} calling… · Business Caller`;
    } else if (callStatus === "in-call") {
      document.title = reconnecting ? "● Reconnecting… · Business Caller" : `● On call ${formatDuration(elapsedSeconds)} · Business Caller`;
    } else if (callStatus === "connecting" || callStatus === "ringing") {
      document.title = "● Calling… · Business Caller";
    } else {
      document.title = unreadCount ? `(${unreadCount}) Business Caller` : "Business Caller";
    }
    return () => {
      document.title = "Business Caller";
    };
  }, [unlocked, unreadCount, callStatus, elapsedSeconds, reconnecting, incomingFrom]);

  // Keeps a phone's screen from going to sleep while a call is up. On a
  // phone, the screen locking pauses the page exactly as switching to
  // another app does, and on iPhone that cuts the microphone - so a call
  // with no taps for a minute or two went silent. The browser drops the
  // lock whenever the tab is hidden, so it is taken again on return.
  useEffect(() => {
    const onCall = callStatus === "connecting" || callStatus === "ringing" || callStatus === "in-call";
    if (!onCall || typeof navigator === "undefined" || !("wakeLock" in navigator)) return;
    let sentinel: WakeLockSentinel | null = null;
    let stopped = false;
    const acquire = async () => {
      if (stopped || document.hidden || (sentinel && !sentinel.released)) return;
      try {
        const lock = await navigator.wakeLock.request("screen");
        if (stopped) void lock.release().catch(() => {});
        else sentinel = lock;
      } catch {
        // Refused (low battery mode, no user gesture yet) - a nicety only.
      }
    };
    void acquire();
    const onVisible = () => void acquire();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", onVisible);
      void sentinel?.release().catch(() => {});
    };
  }, [callStatus]);

  // The sound for a new text: a short synthesised tone, no audio files.
  const playMessageSound = useCallback((kind: MessageSound) => {
    if (kind === "off") return;
    try {
      const AudioCtx =
        window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = audioCtxRef.current ?? new AudioCtx();
      audioCtxRef.current = ctx;
      if (ctx.state === "suspended") void ctx.resume();
      const t = ctx.currentTime;
      const tone = (freq: number, start: number, length: number, peak: number, type: OscillatorType = "sine") => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = type;
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, t + start);
        gain.gain.exponentialRampToValueAtTime(peak, t + start + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + start + length);
        osc.connect(gain).connect(ctx.destination);
        osc.start(t + start);
        osc.stop(t + start + length + 0.02);
      };
      if (kind === "chime") {
        tone(880, 0, 0.28, 0.14);
        tone(1318.5, 0.11, 0.28, 0.14);
      } else if (kind === "pop") {
        tone(520, 0, 0.09, 0.2);
        tone(820, 0.05, 0.11, 0.16);
      } else {
        tone(1046.5, 0, 0.7, 0.16, "triangle");
        tone(2093, 0, 0.4, 0.05);
      }
    } catch {
      // A blocked or missing audio device never affects anything else.
    }
  }, []);

  // A new text while the app is open: a sound, and (if allowed) a pop-up when
  // the tab is in the background. Muted, archived, blocked and locked chats
  // stay silent.
  const newestInboundRef = useRef<number | null>(null);
  useEffect(() => {
    const newest = conversations.reduce((max, c) => (c.lastDirection === "inbound" ? Math.max(max, c.lastAt) : max), 0);
    const previous = newestInboundRef.current;
    newestInboundRef.current = newest;
    if (previous === null || newest <= previous) return;
    const audible = conversations.filter(
      (c) =>
        c.lastDirection === "inbound" &&
        c.lastAt > previous &&
        !chatPrefs.isMuted(c.number) &&
        !chatPrefs.isArchived(c.number) &&
        !chatPrefs.isBlocked(c.number) &&
        !chatPrefs.isLocked(c.number),
    );
    if (!audible.length) return;
    playMessageSound(settingsRef.current.messageSound);
    const first = audible[0];
    if (settingsRef.current.desktopNotifications && document.hidden && typeof Notification !== "undefined" && Notification.permission === "granted") {
      try {
        const name = nameForNumber(contacts, first.number) ?? first.number;
        const body = settingsRef.current.notifyPreview ? previewLabel(first.lastBody) || (first.lastKind ? "Attachment" : "New message") : "New message";
        const n = new Notification(audible.length > 1 ? `${audible.length} new messages` : name, { body: audible.length > 1 ? "Open Business Caller to read them" : body, tag: first.number });
        n.onclick = () => {
          window.focus();
          setMessageTo(first.number);
          setActiveTab("texts");
          setActiveThread(first.number);
          n.close();
        };
      } catch {
        // Notifications can be refused by the browser; the sound already played.
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversations]);

  // A different chat starts with search, menu and selection closed.
  useEffect(() => {
    const timer = setTimeout(() => {
      setChatSearchOpen(false);
      setChatQuery("");
      setChatMatchIdx(null);
      setChatMenuOpen(false);
    }, 0);
    return () => clearTimeout(timer);
  }, [activeThread]);

  // Escape closes the chat's three dots menu.
  useEffect(() => {
    if (!chatMenuOpen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setChatMenuOpen(false);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [chatMenuOpen]);

  // A short "Copied" / "Forwarded" confirmation that fades away.
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 2200);
    return () => clearTimeout(timer);
  }, [toast]);

  // A chat opened from "Starred" (or a quote) scrolls to its message once the
  // messages are in; an old one is fetched with a longer history first.
  useEffect(() => {
    const req = jumpRequestRef.current;
    if (!req || req.number !== activeThread) return;
    if (chatMessages.some((m) => m.sid === req.sid)) {
      jumpRequestRef.current = null;
      setTimeout(() => flashMessage(req.sid), 250);
    } else if (messageLog.length && threadLimitRef.current < 300) {
      threadLimitRef.current = 300;
      void fetchThread(req.number);
    } else if (messageLog.length && threadLimitRef.current >= 300) {
      jumpRequestRef.current = null;
      setToast("That message is too old to load");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messageLog, activeThread]);

  // Each chat starts from the newest 50 messages again.
  useEffect(() => {
    if (jumpRequestRef.current?.number !== activeThread) threadLimitRef.current = 50;
  }, [activeThread]);

  // A link like /?chat=%2B14155550111 (from "Copy chat link") opens that chat.
  // A locked chat still asks for the PIN first - a saved, shared or
  // bookmarked link must not be a way around chat lock.
  const deepLinkDoneRef = useRef(false);
  useEffect(() => {
    if (!unlocked || deepLinkDoneRef.current) return;
    deepLinkDoneRef.current = true;
    const params = new URLSearchParams(window.location.search);
    const chat = params.get("chat");
    if (!chat) return;
    const number = normalizePhoneNumber(chat);
    window.history.replaceState(window.history.state, "", window.location.pathname);
    if (!isValidE164(number)) return;
    const text = params.get("text") ?? undefined;
    setTimeout(() => {
      // If it's locked but there's no PIN to check it against (should not
      // normally happen - turning the PIN off also unlocks every chat), fall
      // through and open it rather than getting silently stuck with nothing
      // on screen.
      if (chatPrefs.isLocked(number) && lockConfig) {
        setDeepLinkTarget({ number, text });
        return;
      }
      setMessageTo(number);
      setActiveTab("texts");
      setActiveThread(number);
      if (text) setTimeout(() => setMessageBody(text.slice(0, 1600)), 50);
    }, 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unlocked]);

  // App lock: re-lock after the tab has been hidden for longer than the
  // chosen auto-lock time. "Manually" (0) never re-locks on its own.
  useEffect(() => {
    function onVis() {
      if (document.hidden) {
        hiddenAtRef.current = Date.now();
        return;
      }
      const hiddenAt = hiddenAtRef.current;
      hiddenAtRef.current = null;
      // Never lock someone out of a call they are on. They stepped away to
      // another tab or app mid-call - often to look something up for the
      // person on the line - and coming back to a PIN screen instead of the
      // hang-up and mute buttons reads as "the call dropped".
      if (callRef.current || incomingRef.current) return;
      if (hiddenAt && lockConfig && lockConfig.autoLockMinutes > 0 && Date.now() - hiddenAt >= lockConfig.autoLockMinutes * 60000) {
        setAppLocked(true);
      }
    }
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [lockConfig]);

  // Checks a PIN against the saved one, applying and updating the same
  // lockout used by the app-lock screen and the locked-chats prompt.
  async function verifyPin(pin: string): Promise<PinAttempt> {
    if (!lockConfig) return { ok: false };
    if (Date.now() < lockConfig.lockedUntil) {
      return { ok: false, waitSeconds: Math.ceil((lockConfig.lockedUntil - Date.now()) / 1000) };
    }
    const ok = await checkSecret(pin, lockConfig.pin);
    if (ok) {
      const next: LockConfig = { ...lockConfig, failures: 0, lockedUntil: 0 };
      saveLock(signedInUsername, next);
      setLockConfig(next);
      return { ok: true };
    }
    const failures = lockConfig.failures + 1;
    const wait = lockoutSeconds(failures);
    const next: LockConfig = { ...lockConfig, failures, lockedUntil: wait ? Date.now() + wait * 1000 : 0 };
    saveLock(signedInUsername, next);
    setLockConfig(next);
    return { ok: false, waitSeconds: wait || undefined };
  }

  // Escape closes the Settings or Profile dialog (desktop keyboards).
  useEffect(() => {
    if (!settingsOpen && !profileOpen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      if (settingsOpen) setSettingsOpen(false);
      else setProfileOpen(false);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsOpen, profileOpen]);

  // Escape drops the current message selection (desktop keyboards).
  useEffect(() => {
    if (!selectedSids.length) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setSelectedSids([]);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedSids.length]);

  // Pictures finish loading after the chat has scrolled down, and the emoji
  // panel or keyboard resizes the view. Either would push the newest message
  // out of sight, so while you are at the bottom the chat re-pins itself
  // whenever its content or size changes.
  useEffect(() => {
    const scroller = threadScrollRef.current;
    const content = threadContentRef.current;
    if (!scroller || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current) scroller.scrollTop = scroller.scrollHeight;
    });
    observer.observe(content);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [activeThread, isDesktop, wideLayout]);

  // A freshly opened chat always starts at the latest message.
  useEffect(() => {
    stickToBottomRef.current = true;
  }, [activeThread]);

  function handleThreadScroll(e: React.UIEvent<HTMLDivElement>) {
    const el = e.currentTarget;
    const away = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = away < 80;
    setScrolledUp(away > 240);
  }

  function jumpToLatest() {
    const el = threadScrollRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }

  // Phone/browser Back closes an open chat instead of leaving the app.
  useEffect(() => {
    if (activeThread && !chatHistoryPushedRef.current) {
      window.history.pushState({ chat: true }, "");
      chatHistoryPushedRef.current = true;
    } else if (!activeThread && chatHistoryPushedRef.current) {
      chatHistoryPushedRef.current = false;
      if (window.history.state?.chat) window.history.back();
    }
  }, [activeThread]);

  useEffect(() => {
    function onPopState() {
      if (!chatHistoryPushedRef.current) return;
      chatHistoryPushedRef.current = false;
      setMessageTo("");
      setActiveThread(null);
      setSmsError(null);
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  // On "System", follow the device when it flips between light and dark.
  useEffect(() => {
    if (settings.theme !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => applySettings(settingsRef.current);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [settings.theme]);

  const deviceRef = useRef<Device | null>(null);
  const callRef = useRef<Call | null>(null);
  // The call that is ringing but has not been picked up yet. Kept apart from
  // callRef so answering is just a hand-off from one to the other, and so a
  // second call arriving mid-call can be turned away without disturbing the
  // one in progress.
  const incomingRef = useRef<Call | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const threadScrollRef = useRef<HTMLDivElement | null>(null);
  const threadContentRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const chatHistoryPushedRef = useRef(false);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);

  // A short synthesized tap - no audio file to ship or go missing, just a
  // quick oscillator blip for tactile feedback on every dialer interaction.
  // Called on every tap throughout the app (35+ call sites) - one shared
  // function, so both the sound and haptic feedback below apply everywhere
  // at once rather than needing to be wired into each button individually.
  // An incoming call used to be completely silent in the app. The only
  // sound was the OS push notification, so a call arriving while the dialer
  // was open and in front of you made no noise at all - you had to happen
  // to be looking at the screen.
  //
  // Synthesised the same way every other sound here is (two alternating
  // tones, the shape of a telephone ring), so there is no audio file to
  // ship and nothing to load before it can play.
  const ringTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopRinging = useCallback(() => {
    if (ringTimerRef.current) {
      clearInterval(ringTimerRef.current);
      ringTimerRef.current = null;
    }
  }, []);

  const startRinging = useCallback(() => {
    if (ringTimerRef.current) return;

    const burst = () => {
      if (settingsRef.current.haptics && "vibrate" in navigator) {
        try {
          navigator.vibrate?.([400, 200, 400]);
        } catch {
          // Vibration is a nicety; iOS refuses it outright.
        }
      }
      if (!settingsRef.current.sounds) return;
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = audioCtxRef.current ?? new AudioCtx();
        audioCtxRef.current = ctx;
        if (ctx.state === "suspended") void ctx.resume();

        // Two short double-tones, as a landline ring sounds.
        for (const offset of [0, 0.4]) {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = "sine";
          osc.frequency.setValueAtTime(480, ctx.currentTime + offset);
          gain.gain.setValueAtTime(0.0001, ctx.currentTime + offset);
          gain.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + offset + 0.02);
          gain.gain.setValueAtTime(0.18, ctx.currentTime + offset + 0.28);
          gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + offset + 0.32);
          osc.connect(gain).connect(ctx.destination);
          osc.start(ctx.currentTime + offset);
          osc.stop(ctx.currentTime + offset + 0.34);
        }
      } catch {
        // Never let a missing audio device stop the call screen appearing.
      }
    };

    burst();
    ringTimerRef.current = setInterval(burst, 3000);
  }, []);

  // Ring for as long as the incoming-call screen is up, and stop the moment
  // it goes - answered, declined, or the caller gave up.
  useEffect(() => {
    if (incomingFrom === null) {
      stopRinging();
      return;
    }
    startRinging();
    return stopRinging;
  }, [incomingFrom, startRinging, stopRinging]);

  const playTap = useCallback(() => {
    // Haptics: most Android browsers implement the Vibration API. iOS
    // Safari does not expose it at all (a WebKit platform choice, not
    // something a web app can work around), so this is silently a no-op
    // there - the sound below still plays on every platform regardless.
    try {
      if (settingsRef.current.haptics && typeof navigator !== "undefined" && "vibrate" in navigator) {
        navigator.vibrate(12);
      }
    } catch {
      // Never let a vibration failure affect anything else.
    }

    if (!settingsRef.current.sounds) return;

    try {
      const AudioCtx =
        window.AudioContext ||
        (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = audioCtxRef.current ?? new AudioCtx();
      audioCtxRef.current = ctx;
      if (ctx.state === "suspended") void ctx.resume();

      const now = ctx.currentTime;

      const body = ctx.createOscillator();
      const bodyGain = ctx.createGain();
      body.type = "sine";
      body.frequency.setValueAtTime(220, now);
      body.frequency.exponentialRampToValueAtTime(85, now + 0.08);
      bodyGain.gain.setValueAtTime(0.32, now);
      bodyGain.gain.exponentialRampToValueAtTime(0.001, now + 0.1);
      body.connect(bodyGain).connect(ctx.destination);
      body.start(now);
      body.stop(now + 0.11);

      const tap = ctx.createOscillator();
      const tapGain = ctx.createGain();
      tap.type = "triangle";
      tap.frequency.setValueAtTime(1400, now);
      tapGain.gain.setValueAtTime(0.11, now);
      tapGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.025);
      tap.connect(tapGain).connect(ctx.destination);
      tap.start(now);
      tap.stop(now + 0.035);
    } catch {
      // Sound is a nice-to-have; never let it break the actual dialer.
    }
  }, []);

  const stopTimer = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const startTimer = useCallback(() => {
    stopTimer();
    setElapsedSeconds(0);
    timerRef.current = setInterval(() => {
      setElapsedSeconds((s) => s + 1);
    }, 1000);
  }, [stopTimer]);

  const resetAfterCall = useCallback(() => {
    stopTimer();
    setCallStatus("ready");
    setMuted(false);
    setKeypadOpen(false);
    setDialOverlayOpen(false);
    setBrowserCallSid("");
    setInConference(false);
    setConferenceParticipants([]);
    setCallActionError(null);
    setAddCallOpen(false);
    setAddCallNumber("");
    setCallIsIncoming(false);
    setReconnecting(false);
    callRef.current = null;
  }, [stopTimer]);

  const attachCallHandlers = useCallback(
    (call: Call) => {
      call.on("ringing", () => setCallStatus("ringing"));
      call.on("accept", () => {
        setCallStatus("in-call");
        setBrowserCallSid(call.parameters.CallSid ?? "");
        startTimer();
      });
      // The SDK raises "error" for problems it recovers from as well as
      // ones that end the call - a media hiccup when the tab is put in the
      // background, a keypad digit sent while signalling was briefly down.
      // This used to tear the call screen down on every one of them, so the
      // call carried on with no hang-up button and a screen saying "Ready".
      // Now an error only ends the screen if the call itself has ended; a
      // fatal one is followed by "disconnect", which reports it.
      let lastError: string | null = null;
      call.on("reconnecting", () => setReconnecting(true));
      call.on("reconnected", () => {
        setReconnecting(false);
        lastError = null;
      });
      call.on("disconnect", () => {
        if (lastError) setCallError(lastError);
        resetAfterCall();
      });
      call.on("cancel", () => resetAfterCall());
      call.on("reject", () => {
        setCallError("The call was rejected.");
        resetAfterCall();
      });
      call.on("error", (error: DeviceErrorLike) => {
        lastError = friendlyError(error);
        console.warn("[dialer] call error:", error);
        if (call.status() === "closed") {
          setCallError(lastError);
          resetAfterCall();
        }
      });
    },
    [resetAfterCall, startTimer],
  );

  // Reads the current input/output device lists from the Twilio Device's
  // AudioHelper. Bluetooth headsets need no special handling - once paired
  // with the OS, they just show up here like any other device, and the SDK
  // fires "deviceChange" when one connects or disconnects.
  const refreshDevices = useCallback((device: Device) => {
    const audio = device.audio;
    if (!audio) return;

    const inputs = Array.from(audio.availableInputDevices.values());
    const outputs = Array.from(audio.availableOutputDevices.values());
    setInputDevices(inputs);
    setOutputDevices(outputs);
    setOutputSelectionSupported(audio.isOutputSelectionSupported);

    setSelectedInputId((current) => {
      if (current && inputs.some((d) => d.deviceId === current)) return current;
      return audio.inputDevice?.deviceId || inputs[0]?.deviceId || "";
    });
    setSelectedOutputId((current) => {
      if (current && outputs.some((d) => d.deviceId === current)) return current;
      const active = Array.from(audio.speakerDevices.get())[0];
      return active?.deviceId || outputs[0]?.deviceId || "";
    });
  }, []);

  // When the current Twilio token was issued, and the renewal in flight (if
  // any), so a timer and a tab coming back to the front at the same moment
  // share one request instead of racing two.
  const deviceTokenAtRef = useRef(0);
  const renewingRef = useRef<Promise<void> | null>(null);

  // Swaps the device's Twilio token for a fresh one, retrying through a
  // brief network outage. Renewing the Twilio token renews the sign-in
  // alongside it, so an open tab stays signed in without ever re-sending a
  // password. Never signs anyone out from here: a call in progress carries
  // on with its existing token whatever happens to the renewal.
  const renewDeviceToken = useCallback((device: Device): Promise<void> => {
    if (renewingRef.current) return renewingRef.current;
    const run = (async () => {
      for (let attempt = 0; attempt < 4; attempt++) {
        const saved = loadSession();
        if (!saved || deviceRef.current !== device) return;
        try {
          const { token: freshToken, sessionToken, sessionTtlMs } = await requestToken(saved);
          if (deviceRef.current !== device) return;
          device.updateToken(freshToken);
          deviceTokenAtRef.current = Date.now();
          const current = loadStoredSession();
          if (current) saveSession(current.username, sessionToken, sessionTtlMs);
          return;
        } catch (err) {
          if (isSessionRejected(err)) return;
          await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
        }
      }
    })().finally(() => {
      renewingRef.current = null;
    });
    renewingRef.current = run;
    return run;
  }, []);

  const setupDevice = useCallback(
    async (token: string) => {
      const { Device: TwilioDevice } = await import("@twilio/voice-sdk");
      const device = new TwilioDevice(token, {
        // Signalling reconnection. Off by default in the SDK, so when the
        // WebSocket to Twilio dropped mid-call - Wi-Fi to mobile data, a
        // laptop sleeping for a moment, a phone browser pausing a tab that
        // was put behind another app - Twilio hung the call up straight
        // away. With this, the call is held for up to 30 seconds while the
        // browser reconnects, and the media keeps flowing meanwhile.
        maxCallSignalingTimeoutMs: 30_000,
        // Asks before closing or reloading the tab, but only while a call
        // is in progress - an accidental Cmd+W used to end the call.
        closeProtection: "You're on a call. Leaving this page will hang up.",
        // Renew five minutes before expiry rather than ten seconds: a tab
        // in the background can have its timers delayed, and ten seconds
        // was not always enough for the renewal to land in time.
        tokenRefreshMs: 5 * 60 * 1000,
      });
      deviceTokenAtRef.current = Date.now();

      device.on("tokenWillExpire", () => {
        void renewDeviceToken(device);
      });

      device.on("error", (error: DeviceErrorLike) => {
        setCallError(friendlyError(error));
      });

      device.audio?.on("deviceChange", () => refreshDevices(device));

      // Someone is calling this user's Twilio number and the incoming
      // webhook routed it here. Nothing is answered automatically - this
      // only raises the "who is calling" screen.
      device.on("incoming", (call: Call) => {
        if (incomingRef.current || callRef.current) {
          // Already on a call, or already being rung by someone else. Busy
          // is a far better answer than quietly dropping it.
          call.reject();
          return;
        }
        incomingRef.current = call;
        setCallLine(call.customParameters.get("line") || null);
        setIncomingFrom(normalizePhoneNumber(call.parameters.From ?? "") || call.parameters.From || "Unknown number");

        // The caller gave up, or the call was picked up somewhere else (the
        // forwarding phone rings in parallel). Only clears the ringing
        // screen - once answered, incomingRef no longer points at this call
        // and attachCallHandlers owns it instead.
        const dismiss = () => {
          if (incomingRef.current !== call) return;
          incomingRef.current = null;
          setIncomingFrom(null);
        };
        call.on("cancel", dismiss);
        call.on("disconnect", dismiss);
        call.on("reject", dismiss);
        call.on("error", dismiss);
      });

      // The device can drop its registration while the tab sits in the
      // background (the OS suspends the page, the network changes). Get it
      // back on its own instead of leaving incoming calls silently not
      // ringing until someone reloads.
      device.on("unregistered", () => {
        if (deviceRef.current !== device || document.hidden) return;
        setTimeout(() => {
          if (deviceRef.current === device && String(device.state) === "unregistered") {
            void device.register().catch(() => {});
          }
        }, 3000);
      });

      deviceRef.current = device;
      setDeviceReady(true);
      refreshDevices(device);

      // Until the device is registered Twilio has nowhere to send a call to
      // this browser. A failure here is not fatal - outgoing calls work
      // regardless - so it is reported and otherwise left alone.
      //
      // Deliberately not awaited. register() opens a WebSocket to Twilio
      // and does not time out on its own, so awaiting it meant that when
      // Twilio's signalling was unreachable - a dropped connection, a
      // captive portal, a blocked network - sign-in sat on "Unlocking…"
      // forever instead of signing in and saying what was wrong. Everything
      // else about the app works without it; only ringing in this browser
      // does not.
      void device.register().catch((err: unknown) => {
        console.warn("[dialer] Could not register for incoming calls:", err);
      });
    },
    [refreshDevices, renewDeviceToken],
  );

  // When the person comes back to the tab, or the network comes back,
  // make sure the dialer is still live: a token that expired while the tab
  // was asleep is renewed, and a lost registration is restored, so the
  // next incoming call rings here and the next outgoing call connects.
  useEffect(() => {
    if (!unlocked) return;
    const revive = async () => {
      if (document.hidden) return;
      const device = deviceRef.current;
      if (!device) return;
      // Twilio tokens last an hour; anything older than 45 minutes is
      // renewed now rather than waiting on a timer that may have slept.
      if (Date.now() - deviceTokenAtRef.current > 45 * 60 * 1000) {
        await renewDeviceToken(device);
      }
      if (deviceRef.current === device && String(device.state) === "unregistered") {
        void device.register().catch((err: unknown) => {
          console.warn("[dialer] Could not re-register for incoming calls:", err);
        });
      }
    };
    const onVisible = () => void revive();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [unlocked, renewDeviceToken]);

  // Auto-unlocks on load if a still-valid remembered session exists, so
  // opening the app doesn't ask for the access code again unless it's been
  // more than 30 days (or more than 30 days since the last time this ran
  // successfully - loadSession/saveSession together make it a sliding
  // window). Runs once on mount, before the lock screen would otherwise render.
  useEffect(() => {
    let cancelled = false;

    // Deferred via setTimeout (rather than run directly in the effect body)
    // so every setState call below - including the early-exit case - never
    // runs synchronously within this effect's own call stack.
    const timer = setTimeout(async () => {
      // Opened from a notification about a text on another of this login's
      // numbers: start on that number. The server ignores it unless it really
      // is one of theirs.
      const urlLine = new URLSearchParams(window.location.search).get("line");
      if (urlLine) saveLine(urlLine);
      const stored = loadStoredSession();
      if (!stored) {
        if (!cancelled) setCheckingSession(false);
        return;
      }

      try {
        // A phone waking up, a train tunnel or a cold server start used to
        // land in the catch below and wipe the remembered session, so a
        // single flaky request on open meant typing the password again.
        // Retry a few times first, and give up early only when the server
        // says the session itself is no longer valid.
        let result: Awaited<ReturnType<typeof requestToken>> | null = null;
        for (let attempt = 0; ; attempt++) {
          try {
            result = await requestToken({ token: stored.sessionToken });
            break;
          } catch (err) {
            if (cancelled) return;
            if (isSessionRejected(err) || attempt >= 3) throw err;
            await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
            if (cancelled) return;
          }
        }
        const { token, sessionToken, sessionTtlMs, phoneNumber, lines: fetchedLines, label, avatarUrl: fetchedAvatarUrl, about: fetchedAbout, status: fetchedStatus, vapidPublicKey } = result;
        vapidKeyRef.current = vapidPublicKey ?? "";
        if (cancelled) return;
        saveSession(stored.username, sessionToken, sessionTtlMs);
        setCallerId(phoneNumber);
        setLines(fetchedLines);
        setSignedInUsername(stored.username);
        setSignedInLabel(label);
        setAvatarUrl(fetchedAvatarUrl);
        setAbout(fetchedAbout ?? "");
        setStatus(fetchedStatus);
        await setupDevice(token);
        if (!cancelled) {
          const cfg = loadLock(stored.username);
          setLockConfig(cfg);
          setAppLocked(!!cfg);
          setUnlocked(true);
        }
      } catch (err) {
        // The remembered session no longer works (signed out elsewhere,
        // expired, the account was removed) - drop it and fall back to the
        // sign-in screen. Anything else (offline, server down) keeps it, so
        // the next open signs straight back in once the network is back.
        if (isSessionRejected(err)) clearSession();
      } finally {
        if (!cancelled) setCheckingSession(false);
      }
    }, 0);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [setupDevice]);

  // Checked once, regardless of lock state, so the lock screen can offer
  // the Face ID / Touch ID button and the unlocked screen can offer to
  // register this device only when the hardware actually supports it.
  useEffect(() => {
    if (!browserSupportsWebAuthn()) return;
    let cancelled = false;
    platformAuthenticatorIsAvailable()
      .then((available) => {
        if (!cancelled) setBiometricSupported(available);
      })
      .catch(() => {
        if (!cancelled) setBiometricSupported(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Checks microphone access once unlocked, without ever triggering the
  // browser's permission dialog here - only the Permissions API, or (where a
  // browser doesn't support querying it) looking for already-labelled
  // devices, neither of which prompts. The actual ask for the microphone
  // happens later, in dialNumber, at the moment the user taps Call. Calling
  // getUserMedia speculatively on every app open used to re-ask the OS
  // permission dialog each time the app was reopened/unlocked, which is not
  // the same thing as the browser remembering a prior grant - most visibly
  // on iOS, where a web app added to the home screen does not reliably keep
  // a mic grant between launches. Asking only at the point of actual use
  // means a user who never places a call never sees the prompt at all, and
  // it ties the one real prompt to the tap that caused it.
  // Remembers, per device, that the microphone has been allowed once, so a
  // later "prompt" state can be recognised as the browser forgetting.
  useEffect(() => {
    if (micPermission === "granted") {
      try {
        localStorage.setItem(MIC_GRANTED_KEY, "1");
      } catch {
        // Storage blocked - the hint just never shows.
      }
    }
    let grantedBefore = false;
    try {
      grantedBefore = localStorage.getItem(MIC_GRANTED_KEY) === "1";
    } catch {
      // As above.
    }
    const timer = setTimeout(() => setMicForgotten(micPermission === "prompt" && grantedBefore), 0);
    return () => clearTimeout(timer);
  }, [micPermission]);

  useEffect(() => {
    if (!unlocked) return;

    let cancelled = false;

    async function checkMic() {
      setMicPermission("checking");
      try {
        const permissions = navigator.permissions;
        if (permissions?.query) {
          const status = await permissions.query({ name: "microphone" as PermissionName });
          if (cancelled) return;
          // Follow the setting live: someone who fixes it in the browser's
          // site settings should not have to reload to be able to call.
          status.onchange = () => {
            if (cancelled) return;
            setMicPermission(status.state === "granted" ? "granted" : status.state === "denied" ? "denied" : "prompt");
            if (status.state === "granted" && deviceRef.current) refreshDevices(deviceRef.current);
          };
          if (status.state === "granted") {
            setMicPermission("granted");
            if (deviceRef.current) refreshDevices(deviceRef.current);
          } else if (status.state === "denied") {
            setMicPermission("denied");
          } else {
            setMicPermission("prompt");
          }
          return;
        }
      } catch {
        // "microphone" isn't a queryable permission name in this browser
        // (older Safari) - fall through to the device-label check below.
      }

      try {
        // A previously granted microphone shows real device labels from
        // enumerateDevices without needing to call getUserMedia again.
        const devices = await navigator.mediaDevices.enumerateDevices();
        if (cancelled) return;
        if (devices.some((d) => d.kind === "audioinput" && d.label)) {
          setMicPermission("granted");
          if (deviceRef.current) refreshDevices(deviceRef.current);
        } else {
          setMicPermission("prompt");
        }
      } catch {
        if (!cancelled) setMicPermission("prompt");
      }
    }

    checkMic();
    return () => {
      cancelled = true;
    };
  }, [unlocked, refreshDevices]);

  // Twilio records every inbound and outbound SMS on the account regardless
  // of any webhook, so polling this endpoint - rather than keeping our own
  // local copy - is what makes a client's reply actually show up here.
  const fetchThread = useCallback(async (number: string) => {
    const saved = loadSession();
    if (!saved) return;
    setMessagesLoading(true);
    try {
      const res = await fetch("/api/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...saved, with: number, limit: threadLimitRef.current }),
      });
      const data = (await res.json().catch(() => ({}))) as { messages?: ThreadMessage[] };
      if (res.ok && data.messages) {
        setMessageLog(data.messages);
      }
    } catch {
      // Silent - the next poll tick retries; a persistent connectivity
      // issue will already be visible from the dialer/SMS-send errors.
    } finally {
      setMessagesLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!unlocked || !activeThread) return;

    // Deferred via setTimeout/setInterval (rather than called directly) so
    // the fetch - and the setState calls inside it - never run synchronously
    // within this effect's own call stack.
    const initial = setTimeout(() => fetchThread(activeThread), 0);
    const interval = setInterval(() => fetchThread(activeThread), 5000);
    return () => {
      clearTimeout(initial);
      clearInterval(interval);
    };
  }, [unlocked, activeThread, fetchThread]);

  // The conversation list (the "inbox" view shown when no thread is open)
  // is fetched once whenever it becomes visible, not polled continuously -
  // it's just an index of who you've talked to, not something that needs
  // second-by-second freshness the way an open thread does.
  const fetchConversations = useCallback(async () => {
    const saved = loadSession();
    if (!saved) return;
    setConversationsLoading(true);
    try {
      const res = await fetch("/api/conversations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(saved),
      });
      const data = (await res.json().catch(() => ({}))) as { conversations?: ConversationSummary[]; truncated?: boolean };
      if (res.ok && data.conversations) {
        setConversations(data.conversations);
        setConversationsTruncated(!!data.truncated);
      }
    } catch {
      // Silent - the list simply refreshes next time it's shown.
    } finally {
      setConversationsLoading(false);
    }
  }, []);

  // The inbox refreshes on its own, like a chat app: right away, whenever you
  // return to it, and every 20 seconds while the page is visible. That is what
  // makes the unread badge and the new-message sound work.
  useEffect(() => {
    if (!unlocked) return;
    const first = setTimeout(() => fetchConversations(), 0);
    // A background tab keeps checking only when desktop notifications are on
    // (that is the whole point of them); otherwise it waits until you are back.
    const interval = setInterval(() => {
      if (!document.hidden || settingsRef.current.desktopNotifications) void fetchConversations();
    }, 20000);
    const onVisible = () => {
      if (!document.hidden) void fetchConversations();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(first);
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [unlocked, fetchConversations]);

  // Coming back from an open chat to the list shows the newest previews.
  useEffect(() => {
    if (!unlocked || activeThread) return;
    const timer = setTimeout(() => fetchConversations(), 0);
    return () => clearTimeout(timer);
  }, [unlocked, activeThread, fetchConversations]);

  // Which leads this person has already claimed. Scoped per username, so
  // two people sharing a laptop don't see each other's claims.
  const claimedKey = signedInUsername ? `dialer_claimed:${signedInUsername}` : "";

  useEffect(() => {
    if (!claimedKey) return;
    // Applied on the next tick rather than during the effect, the same way
    // the draft loader does it: setting state synchronously inside an
    // effect makes React re-render in a cascade.
    const timer = setTimeout(() => {
      try {
        const raw = localStorage.getItem(claimedKey);
        const parsed = raw ? JSON.parse(raw) : [];
        if (Array.isArray(parsed)) setClaimedSids(parsed.filter((x): x is string => typeof x === "string"));
      } catch {
        // Storage unavailable (private browsing, quota): claims simply
        // aren't remembered across reloads, which is how it behaved before.
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [claimedKey]);

  const leadsReadKey = signedInUsername ? `dialer_leads_read:${signedInUsername}` : "";

  useEffect(() => {
    if (!leadsReadKey) return;
    // Next tick, for the same reason as the claims loader above.
    const timer = setTimeout(() => {
      try {
        const stored = Number(localStorage.getItem(leadsReadKey));
        setLeadsReadUpTo(Number.isFinite(stored) && stored > 0 ? stored : 0);
      } catch {
        setLeadsReadUpTo(0);
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [leadsReadKey]);

  const markAllLeadsRead = useCallback(() => {
    const next = readWatermark(leads, leadsReadUpTo);
    if (next === leadsReadUpTo) return;
    setLeadsReadUpTo(next);
    if (!leadsReadKey) return;
    try {
      localStorage.setItem(leadsReadKey, String(next));
    } catch {
      // Storage unavailable: the badge is cleared for this session only.
    }
  }, [leads, leadsReadUpTo, leadsReadKey]);

  // Contacts are shared across every device via app/api/contacts/route.ts -
  // fetched once on unlock, then re-fetched after every add/delete so this
  // browser's list stays in sync with whatever it just wrote.
  const rememberClaimed = useCallback(
    (sids: string[]) => {
      setClaimedSids(sids);
      if (!claimedKey) return;
      try {
        localStorage.setItem(claimedKey, JSON.stringify(sids.slice(-500)));
      } catch {
        // As above - the in-memory list still works for this session.
      }
    },
    [claimedKey],
  );

  const fetchLeads = useCallback(async () => {
    const saved = loadSession();
    if (!saved) return;
    setLeadsLoading(true);
    try {
      const res = await fetch("/api/leads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(saved),
      });
      const data = (await res.json().catch(() => ({}))) as { leads?: Lead[] };
      if (res.ok && data.leads) setLeads(data.leads);
      setLeadsFailed(!(res.ok && data.leads));
    } catch {
      setLeadsFailed(true);
      // Silent - the list refreshes next time the tab is opened.
    } finally {
      setLeadsLoading(false);
    }
  }, []);

  // Returns the list it fetched, so a caller about to write can start from
  // the server's copy rather than a possibly stale one (see handleSaveContact).
  const fetchContacts = useCallback(async (): Promise<Contact[] | null> => {
    const saved = loadSession();
    if (!saved) return null;
    setContactsLoading(true);
    try {
      const res = await fetch("/api/contacts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(saved),
      });
      const data = (await res.json().catch(() => ({}))) as { contacts?: Contact[] };
      if (res.ok && data.contacts) {
        setContacts(data.contacts);
        return data.contacts;
      }
      return null;
    } catch {
      // Silent - the list simply refreshes next time it's shown.
      return null;
    } finally {
      setContactsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!unlocked) return;
    const timer = setTimeout(() => fetchContacts(), 0);
    return () => clearTimeout(timer);
  }, [unlocked, fetchContacts]);

  // Call history, read live from Twilio's own Call records the same way
  // Messages reads its history - fetched whenever the Calls tab is shown,
  // and again whenever a call just ended so the just-finished call appears
  // without switching away and back.
  const fetchCallLog = useCallback(async () => {
    const saved = loadSession();
    if (!saved) return;
    setCallLogLoading(true);
    try {
      const res = await fetch("/api/calls", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(saved),
      });
      const data = (await res.json().catch(() => ({}))) as { calls?: CallLogEntry[]; truncated?: boolean };
      if (res.ok && data.calls) {
        setCallLog(data.calls);
        setCallLogTruncated(!!data.truncated);
      }
      setCallLogFailed(!(res.ok && data.calls));
    } catch {
      setCallLogFailed(true);
      // Silent - the list simply refreshes next time the tab is shown.
    } finally {
      setCallLogLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!unlocked || activeTab !== "calls") return;
    const timer = setTimeout(() => fetchCallLog(), 0);
    return () => clearTimeout(timer);
  }, [unlocked, activeTab, callStatus, fetchCallLog]);

  // Whether this call has been upgraded to a Twilio Conference yet (Hold or
  // Add Call used at least once - see lib/conference.ts) and, if so, who
  // else is on it and their hold state. Polled rather than pushed, since
  // Twilio's conference events land on the server, not the browser.
  const fetchCallStatus = useCallback(async () => {
    const saved = loadSession();
    if (!saved || !browserCallSid) return;
    try {
      const res = await fetch("/api/calls/status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...saved, browserCallSid }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        inConference?: boolean;
        participants?: CallParticipant[];
      };
      if (res.ok) {
        setInConference(Boolean(data.inConference));
        setConferenceParticipants(data.participants ?? []);
      }
    } catch {
      // Silent - the next poll tick retries.
    }
  }, [browserCallSid]);

  // Only polls once a conference actually exists. A normal call that never
  // used Hold/Add Call has nothing to poll for, and each poll costs several
  // Twilio API calls - the first status is fetched right after the action
  // (handleToggleHold/handleAddCallSubmit) that creates the conference.
  useEffect(() => {
    if (callStatus !== "in-call" || !browserCallSid || !inConference) return;
    const interval = setInterval(() => fetchCallStatus(), 5000);
    return () => clearInterval(interval);
  }, [callStatus, browserCallSid, inConference, fetchCallStatus]);

  // Puts the other party (or, once there's more than one, a specific
  // participant) on hold. The very first Hold or Add Call on a given call
  // is what triggers the server's lazy conference upgrade.
  async function handleToggleHold(participantCallSid: string | undefined, hold: boolean) {
    playTap();
    const saved = loadSession();
    if (!saved || !browserCallSid) return;
    setCallActionBusy(true);
    setCallActionError(null);
    try {
      const res = await fetch("/api/calls/hold", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...saved, ...activeLineParam(), browserCallSid, participantCallSid, hold }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error || "Could not update hold.");
      await fetchCallStatus();
    } catch (err) {
      setCallActionError(err instanceof Error ? err.message : "Could not update hold.");
    } finally {
      setCallActionBusy(false);
    }
  }

  async function handleAddCallSubmit(e: React.FormEvent) {
    e.preventDefault();
    playTap();
    setCallActionError(null);

    const saved = loadSession();
    if (!saved || !browserCallSid) return;

    const normalized = normalizeForLine(addCallNumber, callLine || callerId);
    if (!isValidE164(normalized)) {
      setCallActionError("Enter the number with its country code, e.g. +12065551234");
      return;
    }

    setCallActionBusy(true);
    try {
      const res = await fetch("/api/calls/add", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...saved, ...activeLineParam(), browserCallSid, to: normalized }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error || "Could not add the call.");
      setAddCallOpen(false);
      setAddCallNumber("");
      await fetchCallStatus();
    } catch (err) {
      setCallActionError(err instanceof Error ? err.message : "Could not add the call.");
    } finally {
      setCallActionBusy(false);
    }
  }

  // Takes every held participant off hold at once.
  async function handleMerge() {
    playTap();
    const saved = loadSession();
    if (!saved || !browserCallSid) return;
    setCallActionBusy(true);
    setCallActionError(null);
    try {
      const res = await fetch("/api/calls/merge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...saved, ...activeLineParam(), browserCallSid }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error || "Could not merge.");
      await fetchCallStatus();
    } catch (err) {
      setCallActionError(err instanceof Error ? err.message : "Could not merge.");
    } finally {
      setCallActionBusy(false);
    }
  }

  // Writes the full contact list back to the server. Used by both add and
  // delete, since the API replaces the whole list rather than patching one
  // entry at a time.
  async function saveContactsToServer(next: Contact[]): Promise<boolean> {
    const saved = loadSession();
    if (!saved) return false;
    try {
      const res = await fetch("/api/contacts", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...saved, contacts: next }),
      });
      if (!res.ok) return false;
      const data = (await res.json().catch(() => ({}))) as { contacts?: Contact[] };
      if (data.contacts) setContacts(data.contacts);
      return true;
    } catch {
      return false;
    }
  }

  const fetchDevices = useCallback(async () => {
    const saved = loadSession();
    if (!saved) return;
    try {
      const res = await fetch("/api/webauthn/devices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(saved),
      });
      const data = (await res.json().catch(() => ({}))) as { devices?: PublicCredentialInfo[] };
      if (res.ok && data.devices) setDevices(data.devices);
    } catch {
      // Silent - the list simply refreshes next time it's shown.
    }
  }, []);

  useEffect(() => {
    if (!unlocked || !biometricSupported) return;
    const timer = setTimeout(() => fetchDevices(), 0);
    return () => clearTimeout(timer);
  }, [unlocked, biometricSupported, fetchDevices]);

  // Tries a biometric unlock from the lock screen. Any failure here - the
  // user cancelling the OS prompt, nothing registered on this device yet,
  // or a real verification failure - falls back silently to the access
  // code field rather than showing an alarming error for what is usually
  // just "I'll type the password instead."
  async function handleBiometricUnlock() {
    playTap();
    const username = usernameInput.trim();
    if (!username) {
      setLockError("Enter your username first.");
      return;
    }
    setBiometricBusy(true);
    setLockError(null);
    try {
      const optsRes = await fetch("/api/webauthn/login-options", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username }),
      });
      const optsData = (await optsRes.json().catch(() => ({}))) as {
        options?: Parameters<typeof startAuthentication>[0]["optionsJSON"];
        challengeToken?: string;
      };
      if (!optsRes.ok || !optsData.options) throw new Error("Could not start Face ID / Touch ID.");

      const assertion = await startAuthentication({ optionsJSON: optsData.options });

      const verifyRes = await fetch("/api/webauthn/login-verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, response: assertion, expectedChallenge: optsData.options.challenge, challengeToken: optsData.challengeToken }),
      });
      const verifyData = (await verifyRes.json().catch(() => ({}))) as {
        username?: string;
        sessionToken?: string;
        sessionTtlMs?: number;
      };
      if (!verifyRes.ok || !verifyData.username || !verifyData.sessionToken) throw new Error("Could not verify.");

      // The device proved who this is; the server answered with a session
      // token, so no password is involved on this path at all.
      const { token, sessionToken, sessionTtlMs, phoneNumber, lines: fetchedLines, label, avatarUrl: fetchedAvatarUrl, about: fetchedAbout, status: fetchedStatus, vapidPublicKey } =
        await requestToken({ token: verifyData.sessionToken });
      vapidKeyRef.current = vapidPublicKey ?? "";
      saveSession(verifyData.username, sessionToken, sessionTtlMs ?? verifyData.sessionTtlMs);
      setCallerId(phoneNumber);
        setLines(fetchedLines);
      setSignedInUsername(verifyData.username);
      setSignedInLabel(label);
      setAvatarUrl(fetchedAvatarUrl);
      setAbout(fetchedAbout ?? "");
      setStatus(fetchedStatus);
      await setupDevice(token);
      const cfg = loadLock(verifyData.username);
      setLockConfig(cfg);
      setAppLocked(!!cfg);
      setUnlocked(true);
    } catch (err) {
      console.warn("[webauthn] biometric unlock did not complete:", err);
    } finally {
      setBiometricBusy(false);
    }
  }

  // Registers this browser's platform authenticator (Face ID / Touch ID /
  // Windows Hello) as a way to unlock without typing the access code next
  // time. Requires the code once, up front - see app/api/webauthn/register-options.
  async function handleEnableBiometric() {
    playTap();
    setRegisteringDevice(true);
    setDeviceSetupMessage(null);

    const saved = loadSession();
    if (!saved) {
      setRegisteringDevice(false);
      return;
    }

    try {
      const optsRes = await fetch("/api/webauthn/register-options", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(saved),
      });
      const optsData = (await optsRes.json().catch(() => ({}))) as {
        options?: Parameters<typeof startRegistration>[0]["optionsJSON"];
        challengeToken?: string;
        error?: string;
      };
      if (!optsRes.ok || !optsData.options) throw new Error(optsData.error || "Could not start setup.");

      const attestation = await startRegistration({ optionsJSON: optsData.options });

      const verifyRes = await fetch("/api/webauthn/register-verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...saved,
          response: attestation,
          expectedChallenge: optsData.options.challenge,
          challengeToken: optsData.challengeToken,
          deviceLabel: guessDeviceLabel(),
        }),
      });
      const verifyData = (await verifyRes.json().catch(() => ({}))) as {
        verified?: boolean;
        devices?: PublicCredentialInfo[];
        error?: string;
      };
      if (!verifyRes.ok || !verifyData.verified) throw new Error(verifyData.error || "Could not complete setup.");

      setDevices(verifyData.devices ?? []);
      setDeviceSetupMessage("Enabled on this device.");
    } catch (err) {
      setDeviceSetupMessage(err instanceof Error ? err.message : "Could not enable Face ID / Touch ID.");
    } finally {
      setRegisteringDevice(false);
    }
  }

  async function handleRemoveDevice(id: string, label: string) {
    if (!window.confirm(`Remove Face ID / Touch ID access for "${label}"?`)) return;
    playTap();
    const saved = loadSession();
    if (!saved) return;
    try {
      const res = await fetch("/api/webauthn/devices", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...saved, id }),
      });
      const data = (await res.json().catch(() => ({}))) as { devices?: PublicCredentialInfo[] };
      if (res.ok && data.devices) setDevices(data.devices);
    } catch {
      // Best-effort; the list simply reflects whatever's on the server next time it loads.
    }
  }

  async function handleAvatarFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // lets the same file be picked again later
    if (!file) return;
    playTap();
    setAvatarError(null);
    setAvatarUploading(true);
    try {
      const saved = loadSession();
      if (!saved) throw new Error("Your session expired. Please sign out and sign in again.");
      const dataUrl = await resizeImageToDataUrl(file, 256);
      const res = await fetch("/api/avatar", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...saved, image: dataUrl }),
      });
      const data = (await res.json().catch(() => ({}))) as { avatarUrl?: string; error?: string };
      if (!res.ok || !data.avatarUrl) throw new Error(data.error || "Could not upload photo.");
      setAvatarUrl(data.avatarUrl);
    } catch (err) {
      setAvatarError(err instanceof Error ? err.message : "Could not upload photo.");
    } finally {
      setAvatarUploading(false);
    }
  }

  async function handleChoosePreset(index: number) {
    playTap();
    setAvatarError(null);
    setAvatarUploading(true);
    try {
      const saved = loadSession();
      if (!saved) throw new Error("Your session expired. Please sign out and sign in again.");
      const res = await fetch("/api/avatar", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...saved, preset: index }),
      });
      const data = (await res.json().catch(() => ({}))) as { avatarUrl?: string; error?: string };
      if (!res.ok || !data.avatarUrl) throw new Error(data.error || "Could not set avatar.");
      setAvatarUrl(data.avatarUrl);
    } catch (err) {
      setAvatarError(err instanceof Error ? err.message : "Could not set avatar.");
    } finally {
      setAvatarUploading(false);
    }
  }

  async function handleRemoveAvatar() {
    playTap();
    const saved = loadSession();
    if (!saved) return;
    setAvatarUploading(true);
    setAvatarError(null);
    try {
      await fetch("/api/avatar", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(saved),
      });
      setAvatarUrl(undefined);
    } catch {
      setAvatarError("Could not remove photo.");
    } finally {
      setAvatarUploading(false);
    }
  }

  // Deletes one call history entry - calls Twilio's own delete on the Call
  // resource, so it's a real, permanent removal from Twilio's records (not
  // just hidden here), same as message/conversation deletion.
  async function handleDeleteCall(sid: string) {
    if (!window.confirm("Delete this call from your history? This permanently removes it from Twilio's records and can't be undone.")) {
      return;
    }
    playTap();
    const saved = loadSession();
    if (!saved) return;
    try {
      await fetch("/api/calls", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...saved, sid }),
      });
    } catch {
      // Best-effort; the refresh below shows whatever Twilio actually has.
    }
    await fetchCallLog();
  }

  // Appends a digit to the number being typed in the "new call" overlay -
  // distinct from handleKeypadPress, which sends DTMF tones into an
  // already-connected call instead. Tapping "0" as the very first
  // character types "+" instead (shown as the hint under 0) - a real
  // number never starts with a plain 0, so this is what a tap there
  // actually means in that position, same as a real phone dialer.
  function handleDialPadDigit(digit: string) {
    playTap();
    setPhoneNumber((p) => (digit === "0" && p === "" ? "+" : p + digit));
  }

  function handleBackspace() {
    playTap();
    setPhoneNumber((p) => p.slice(0, -1));
    setPhoneError(null);
  }

  useEffect(() => {
    return () => {
      stopTimer();
      deviceRef.current?.destroy();
      audioCtxRef.current?.close().catch(() => {});
    };
  }, [stopTimer]);

  async function handleUnlock(e: React.FormEvent) {
    e.preventDefault();
    playTap();
    setLockError(null);
    setUnlocking(true);
    try {
      const typed = usernameInput.trim();
      const { token, sessionToken, sessionTtlMs, username: canonical, phoneNumber, lines: fetchedLines, label, avatarUrl: fetchedAvatarUrl, about: fetchedAbout, status: fetchedStatus, vapidPublicKey } =
        await requestToken({ username: typed, password: passwordInput });
      // Use the account's own spelling, not what was typed: sign-in ignores
      // case, but this device's settings and app lock are keyed by name.
      const username = canonical || typed;
      vapidKeyRef.current = vapidPublicKey ?? "";
      saveSession(username, sessionToken, sessionTtlMs);
      // The password was needed for exactly this one request.
      setPasswordInput("");
      setCallerId(phoneNumber);
        setLines(fetchedLines);
      setSignedInUsername(username);
      setSignedInLabel(label);
      setAvatarUrl(fetchedAvatarUrl);
      setAbout(fetchedAbout ?? "");
      setStatus(fetchedStatus);
      await setupDevice(token);
      const cfg = loadLock(username);
      setLockConfig(cfg);
      setAppLocked(!!cfg);
      setUnlocked(true);
    } catch (err) {
      setLockError(err instanceof Error ? err.message : "Unable to unlock the dialer.");
    } finally {
      setUnlocking(false);
    }
  }

  // Saves the About line and/or mood status. Shown right away; put back if
  // the server refuses, so the screen never claims something that is not saved.
  async function saveProfile(patch: { about?: string; status?: ProfileStatusValue | null }) {
    const saved = loadSession();
    if (!saved) return;
    const previousAbout = about;
    const previousStatus = status;
    setProfileSaveError(null);
    if (patch.about !== undefined) setAbout(patch.about.trim());
    if (patch.status !== undefined) setStatus(patch.status ?? undefined);

    try {
      const res = await fetch("/api/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...saved, ...patch }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        about?: string;
        status?: ProfileStatusValue;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || "Could not save your profile.");
      setAbout(data.about ?? "");
      setStatus(data.status);
    } catch (err) {
      setAbout(previousAbout);
      setStatus(previousStatus);
      setProfileSaveError(err instanceof Error ? err.message : "Could not save your profile.");
    }
  }

  // The server's rules are the shared truth: a number blocked on a phone
  // must show as blocked here too, and DND is not a per-device setting.
  //
  // Fetched once per sign-in. It used to depend on `chatPrefs`, which
  // useChatPrefs rebuilds on every render, so this ran on every render
  // instead - roughly eight needless requests a minute per open tab, enough
  // to approach the route's own rate limit with three people signed in. The
  // ref below carries the one thing the effect needs without tying it to
  // that object's identity.
  const toggleBlockRef = useRef(chatPrefs.toggleBlock);
  useEffect(() => {
    toggleBlockRef.current = chatPrefs.toggleBlock;
  });

  useEffect(() => {
    if (!unlocked) return;
    const saved = loadSession();
    if (!saved) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/call-rules", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(saved),
        });
        const data = (await res.json().catch(() => ({}))) as { rules?: { blocked?: string[]; dnd?: boolean } };
        if (cancelled || !res.ok || !data.rules) return;
        setDnd(!!data.rules.dnd);

        // Make this browser's list match the server's, in both directions -
        // see blockedToToggle for why one direction was not enough.
        for (const number of blockedToToggle(blockedRef.current, data.rules.blocked ?? [])) {
          toggleBlockRef.current(number);
        }
      } catch {
        // Falls back to whatever this browser already had.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [unlocked]);

  useEffect(() => {
    // Fetched once on sign-in as well as while the tab is open, because the
    // nav badge counts unclaimed urgent jobs - and a badge that only
    // appears once you have already looked at the tab tells you nothing.
    // This used to be gated on the Leads tab being active, so the badge was
    // always zero until it was too late to be useful.
    if (!unlocked) return;
    const onLeads = activeTab === "leads";
    // Deferred to the next tick, the same way the call log is fetched:
    // fetchLeads flips a loading flag the moment it is called, and doing
    // that synchronously inside an effect makes React re-render in a
    // cascade.
    const first = setTimeout(() => void fetchLeads(), 0);
    // Only poll while someone is looking at the list; off the tab, the
    // count at sign-in is enough and the requests are not worth it.
    const timer = onLeads ? setInterval(() => void fetchLeads(), 120_000) : undefined;
    return () => {
      clearTimeout(first);
      if (timer) clearInterval(timer);
    };
  }, [unlocked, activeTab, fetchLeads]);

  // Reflect whatever this browser's real subscription state is, rather than
  // whatever was last clicked - permission can be changed in browser
  // settings, and site data can be cleared, both behind the app's back.
  useEffect(() => {
    if (!unlocked) return;
    let cancelled = false;
    void currentPushState().then((state) => {
      if (!cancelled) setPushState(state);
    });
    return () => {
      cancelled = true;
    };
  }, [unlocked]);

  // Tapping a notification should land on the person it was about, not on
  // whatever tab happened to be open. The service worker posts the number
  // across when it focuses an existing window.
  useEffect(() => {
    if (!unlocked || typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; number?: string; line?: string; kind?: string } | null;
      if (!data || data.type !== "notification-click" || !data.number) return;
      // A text that came in on another of this login's numbers: switch to
      // that number and open the chat there, so the reply goes out from the
      // number they texted. Not mid-call - the reload would drop the call.
      if (
        data.kind === "message" &&
        data.line &&
        data.line !== callerId &&
        lines.includes(data.line) &&
        !callRef.current &&
        !incomingRef.current
      ) {
        saveLine(data.line);
        window.history.replaceState(null, "", `${window.location.pathname}?from=${encodeURIComponent(data.number)}`);
        window.location.reload();
        return;
      }
      if (data.kind === "message") {
        setMessageTo(data.number);
        setActiveThread(data.number);
        setActiveTab("texts");
      } else {
        setActiveTab("calls");
      }
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [unlocked, callerId, lines]);

  // Opened from a notification in a tab that wasn't running yet: the
  // service worker put the number in the URL instead.
  useEffect(() => {
    if (!unlocked) return;
    const from = new URLSearchParams(window.location.search).get("from");
    if (!from) return;
    // Applied on the next tick rather than during the effect itself, the
    // same way the draft loader below does it - opening a chat touches
    // three pieces of state, and doing that synchronously inside an effect
    // makes React re-render in a cascade.
    const timer = setTimeout(() => {
      setMessageTo(from);
      setActiveThread(from);
      setActiveTab("texts");
    }, 0);
    // Taken out of the URL so a refresh doesn't reopen the same chat.
    window.history.replaceState(null, "", window.location.pathname);
    return () => clearTimeout(timer);
  }, [unlocked]);

  async function handleTogglePush(on: boolean) {
    setPushBusy(true);
    setPushError(null);
    try {
      const saved = loadSession();
      if (!saved) throw new PushError("Please sign in again first.");
      if (on) {
        const next = await enablePush(vapidKeyRef.current, async (subscription, label) => {
          const res = await fetch("/api/push/subscribe", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...saved, subscription, label }),
          });
          if (!res.ok) {
            const data = (await res.json().catch(() => ({}))) as { error?: string };
            throw new PushError(data.error || "Could not turn notifications on.");
          }
        });
        setPushState(next);
        setToast(`Alerts on for ${deviceLabel()}`);
      } else {
        setPushState(
          await disablePush(async (endpoint) => {
            await fetch("/api/push/subscribe", {
              method: "DELETE",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ...saved, endpoint }),
            }).catch(() => undefined);
          }),
        );
      }
    } catch (err) {
      setPushError(err instanceof Error ? err.message : "Could not change notifications.");
      setPushState(await currentPushState());
    } finally {
      setPushBusy(false);
    }
  }

  function handleSignOut() {
    playTap();
    // Destroying the device unregisters it, so nothing can ring this browser
    // once the person has signed out - but a call already on screen has to
    // be let go of here too.
    incomingRef.current?.reject();
    incomingRef.current = null;
    setIncomingFrom(null);
    deviceRef.current?.destroy();
    deviceRef.current = null;
    clearSession();
    setUnlocked(false);
    setLockConfig(null);
    setAppLocked(false);
    setShowLockedChats(false);
    setDeviceReady(false);
    setUsernameInput("");
    setPasswordInput("");
    setCallerId("");
    setLines([]);
    setSignedInUsername("");
    setSignedInLabel("");
    setAvatarUrl(undefined);
    setAbout("");
    setAboutDraft(null);
    setStatus(undefined);
    setProfileSaveError(null);
    setAvatarError(null);
    setProfileOpen(false);
    setSettingsOpen(false);
    setActiveTab("calls");
    setCallLog([]);
    setDialOverlayOpen(false);
    setPhoneNumber("");
    setInputDevices([]);
    setOutputDevices([]);
    setMessageTo("");
    setActiveThread(null);
    setMessageBody("");
    setSmsError(null);
    setContacts([]);
    setDevices([]);
    setDeviceSetupMessage(null);

    // Everything below is someone's customer data, and this browser may be
    // handed straight to the next person. Without clearing it they would
    // see the previous person's inbox and jobs for the second or two
    // before their own fetches land - names, numbers, addresses and what
    // the caller said. The lists above are cleared for exactly this
    // reason; these were simply missed when they were added.
    setConversations([]);
    setLeads([]);
    setClaimedSids([]);
    setLeadsReadUpTo(0);
    setLeadsSearch("");
    setCallsSearch("");
    setContactsSearch("");
    setTextsSearch("");
    setOpenContactId(null);
    setConfirmDeleteContact(null);
    setNamingNumber(null);
    setDnd(false);

    resetAfterCall();
  }

  // Shared by the phone number form and by clicking "Call" on a phone book
  // entry, so both paths get the same validation and state transitions.
  async function dialNumber(rawNumber: string, opts: { asTyped?: boolean; line?: string } = {}) {
    // A call-back from the Calls tab goes out on the number that call was
    // on; everything else uses "Calling from". Only one of this login's own
    // numbers is taken (and the server checks again).
    const fromLine = opts.line && lines.includes(opts.line) ? opts.line : callerId;
    playTap();
    setCallError(null);
    setPhoneError(null);
    setDialSuggestion(null);
    setDialOverlayOpen(true);

    const normalized = normalizeForLine(rawNumber, fromLine);
    if (!isValidE164(normalized)) {
      setPhoneError("Enter the number with its country code, e.g. +12065551234");
      return;
    }

    // Looks like a US number with the 1 left off. Ask rather than dial
    // abroad - see likelyMissingCountryCode.
    const suggested = opts.asTyped ? null : likelyMissingCountryCode(normalized, fromLine);
    if (suggested) {
      setPhoneNumber(normalized);
      setDialSuggestion({ typed: normalized, suggested, line: fromLine });
      return;
    }

    setPhoneNumber(normalized);

    if (callStatus !== "ready" || !deviceRef.current || micPermission === "denied") return;

    // The first real ask for the microphone happens right here, tied to this
    // tap, instead of speculatively on every app open (see the mic-check
    // effect above for why). If it's already granted this is a no-op check,
    // not a second prompt.
    if (micPermission !== "granted") {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((track) => track.stop());
        setMicPermission("granted");
        if (deviceRef.current) refreshDevices(deviceRef.current);
      } catch {
        setMicPermission("denied");
        return;
      }
    }

    try {
      setCallIsIncoming(false);
      setCallStatus("connecting");
      setCallLine(fromLine && fromLine !== callerId ? fromLine : null);
      // `Line` is the number to call from; the server checks it is really
      // one of this login's before using it as the caller ID.
      const call = await deviceRef.current.connect({ params: { To: normalized, ...(fromLine ? { Line: fromLine } : {}) } });
      callRef.current = call;
      attachCallHandlers(call);
    } catch (err) {
      setCallError(err instanceof Error ? err.message : "Could not start the call.");
      resetAfterCall();
    }
  }

  async function handleCall(e: React.FormEvent) {
    e.preventDefault();
    await dialNumber(phoneNumber);
  }

  function handleHangUp() {
    playTap();
    setCallStatus("wrapping-up");
    callRef.current?.disconnect();
    deviceRef.current?.disconnectAll();
  }

  // Picking up a call that is ringing. The caller's number becomes the
  // number this screen is "on", so the active-call screen names them rather
  // than the line they reached.
  async function handleAcceptIncoming() {
    const call = incomingRef.current;
    if (!call) return;
    playTap();

    // Twilio needs the microphone before it can put us on the call - without
    // this the call connects and the caller hears nothing. The ask is tied
    // to this tap, exactly as it is when placing a call.
    if (micPermission !== "granted") {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((track) => track.stop());
        setMicPermission("granted");
        if (deviceRef.current) refreshDevices(deviceRef.current);
      } catch {
        setMicPermission("denied");
        return;
      }
      // Answering had to wait for the microphone prompt, and the caller may
      // have hung up in the meantime.
      if (incomingRef.current !== call) return;
    }

    const from = incomingFrom ?? "";
    incomingRef.current = null;
    setIncomingFrom(null);
    setCallError(null);
    setPhoneError(null);
    setPhoneNumber(from);
    setDialOverlayOpen(true);
    setCallIsIncoming(true);
    setCallStatus("connecting");
    callRef.current = call;
    attachCallHandlers(call);
    call.accept();
  }

  // The number the call on screen is on - the one it came in on, or the one
  // it went out from - which can differ from "Calling from" when it came in
  // on another of this login's numbers, or was a call-back from the Calls
  // tab. Hold, Add Call and Merge send it, so a third person added to the
  // call sees the same number the first one did.
  function activeLineParam(): { line?: string } {
    const line = callLine || callerId;
    return line ? { line } : {};
  }

  function handleSwitchLine(line: string) {
    // Never mid-call or while ringing: the reload would drop the call.
    if (line === callerId || !lines.includes(line) || callRef.current || incomingRef.current) return;
    playTap();
    saveLine(line);
    window.location.reload();
  }

  function handleDeclineIncoming() {
    playTap();
    const call = incomingRef.current;
    incomingRef.current = null;
    setIncomingFrom(null);
    call?.reject();
  }

  function handleToggleMute() {
    playTap();
    const next = !muted;
    callRef.current?.mute(next);
    setMuted(next);
  }

  function handleKeypadPress(digit: string) {
    playTap();
    callRef.current?.sendDigits(digit);
  }

  async function handleInputDeviceChange(id: string) {
    setSelectedInputId(id);
    try {
      await deviceRef.current?.audio?.setInputDevice(id);
    } catch {
      // Non-critical; the call keeps using whatever device was active.
    }
  }

  async function handleOutputDeviceChange(id: string) {
    // The selection is only moved once the browser has actually accepted
    // it. It used to be set first and any failure swallowed, so picking
    // "receiver" showed receiver while the audio stayed on the speaker -
    // the setting looked broken because it was lying, not because the pick
    // had not been made.
    const previous = selectedOutputId;
    setAudioRouteError(null);
    try {
      await deviceRef.current?.audio?.speakerDevices.set(id);
      setSelectedOutputId(id);
    } catch (err) {
      console.warn("[dialer] The browser refused to move the call audio:", err);
      setSelectedOutputId(previous);
      setAudioRouteError(
        "This browser won't let the call audio be moved. Plug in headphones or connect Bluetooth and it will follow them.",
      );
    }
  }

  async function handleAddContact(e: React.FormEvent) {
    e.preventDefault();
    playTap();
    setContactFormError(null);

    const name = newContactName.trim();
    const normalized = normalizeForLine(newContactNumber, callerId);

    if (!name) {
      setContactFormError("Enter a name.");
      return;
    }
    if (!isValidE164(normalized)) {
      setContactFormError("Enter the number in international format, e.g. +12065551234");
      return;
    }

    const next = [...contacts, { id: crypto.randomUUID(), name, number: normalized }];
    setContacts(next);
    setNewContactName("");
    setNewContactNumber("");
    setNewContactOpen(false);

    const ok = await saveContactsToServer(next);
    if (!ok) {
      setContactFormError("Could not save the contact. Please try again.");
      await fetchContacts();
    }
  }

  // Saves a number straight from the call history (or anywhere else that
  // shows a bare number). Everything else about the Phone Book lives in the
  // Contacts tab, but a number you just spoke to is exactly when you know
  // who it was - so asking for a name here saves retyping it there.
  async function handleSaveNumberAsContact(e: React.FormEvent) {
    e.preventDefault();
    playTap();
    setNamingError(null);

    const number = namingNumber ?? "";
    const name = namingName.trim();
    if (!name) {
      setNamingError("Enter a name.");
      return;
    }
    if (!isValidE164(number)) {
      setNamingError("That number can't be saved.");
      return;
    }
    // Any of their numbers, not just the primary - otherwise saving someone's
    // work line a second time silently creates a duplicate contact, and from
    // then on a call from it could show either name.
    const already = findContactByNumber(contacts, number);
    if (already) {
      setNamingError(`That number is already saved under ${already.name}.`);
      return;
    }

    const next = [...contacts, { id: crypto.randomUUID(), name, number }];
    setContacts(next);
    setNamingNumber(null);
    setNamingName("");
    setToast(`${name} saved to contacts`);

    const ok = await saveContactsToServer(next);
    if (!ok) {
      setToast("Could not save the contact");
      await fetchContacts();
    }
  }

  async function handleDeleteContact(id: string) {
    const next = contacts.filter((c) => c.id !== id);
    setContacts(next);
    setOpenContactId((open) => (open === id ? null : open));

    const ok = await saveContactsToServer(next);
    if (!ok) await fetchContacts();
  }

  // Saving an edit from the contact's own page.
  //
  // The contacts API replaces the whole list on every write, and the list is
  // only fetched once at unlock - so writing from a stale copy would wipe
  // anything another device added since. Re-reading first keeps this edit
  // from clobbering someone else's.
  // The server copy of "who is blocked" and "is DND on". chatPrefs keeps a
  // local copy too, because that is what hides a chat in the list, but the
  // server's is the one the webhooks obey.
  const pushCallRules = useCallback(async (blocked: string[], dndOn: boolean): Promise<boolean> => {
    const saved = loadSession();
    if (!saved) return false;
    try {
      const res = await fetch("/api/call-rules", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...saved, blocked, dnd: dndOn }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }, []);

  // The server's blocked list as it stands right now. undefined means the
  // read failed, which the caller must tell apart from "nobody is blocked".
  const fetchCallRules = useCallback(async (): Promise<string[] | undefined> => {
    const saved = loadSession();
    if (!saved) return undefined;
    try {
      const res = await fetch("/api/call-rules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(saved),
      });
      const data = (await res.json().catch(() => ({}))) as { rules?: { blocked?: string[] } };
      if (!res.ok || !data.rules) return undefined;
      return data.rules.blocked ?? [];
    } catch {
      return undefined;
    }
  }, []);

  const blockedRef = useRef<string[]>([]);
  useEffect(() => {
    blockedRef.current = chatPrefs.prefs.blocked;
  });

  // Blocking has to update both: the local list (so the chat disappears
  // right away) and the server list (so the call is actually turned away).
  //
  // The write is checked. It used to be fired and forgotten, so a block that
  // never reached the server still looked blocked here - the chat vanished,
  // the number was in the Blocked list, and the calls kept coming through.
  // On a business line that is the worst possible way to fail, so a failed
  // write puts the local list back and says so.
  async function handleToggleBlock(number: string) {
    const wasBlocked = blockedRef.current.includes(number);
    chatPrefs.toggleBlock(number);

    // Read the server's list before writing it back, the same way editing a
    // contact does. A write builds the whole list from this browser's copy,
    // so without the re-read two things went wrong: blocking a number in the
    // first moment after unlock - before the initial fetch had arrived - sent
    // up a list of one and deleted every other block server-side, and two
    // people blocking at once each erased the other's.
    const current = (await fetchCallRules()) ?? blockedRef.current;
    const next = wasBlocked ? current.filter((n) => n !== number) : [...current.filter((n) => n !== number), number];

    if (!(await pushCallRules(next, dnd))) {
      chatPrefs.toggleBlock(number);
      setToast(wasBlocked ? "Couldn't unblock - try again" : "Couldn't block - try again");
    }
  }

  async function handleDndChange(on: boolean) {
    setDndBusy(true);
    setDnd(on);
    // Same reason as blocking: a write sends the whole rule set, so flipping
    // this switch from a stale list would quietly delete blocked numbers.
    const saved = await pushCallRules((await fetchCallRules()) ?? blockedRef.current, on);
    setDndBusy(false);
    if (!saved) {
      setDnd(!on);
      setToast("Couldn't save that - try again");
      return;
    }
    setToast(on ? "Do not disturb is on" : "Do not disturb is off");
  }

  async function handleSaveContact(updated: Contact) {
    const fresh = (await fetchContacts()) ?? contacts;
    const next = fresh.map((c) => (c.id === updated.id ? updated : c));
    setContacts(next);
    setToast(`${updated.name} saved`);

    const ok = await saveContactsToServer(next);
    if (!ok) {
      setToast("Could not save the contact");
      await fetchContacts();
    }
  }

  // Confirms the number typed into the "new message" box and opens it as a
  // thread - the only way a typed number becomes active, so nothing happens
  // while the user is still mid-keystroke.
  function handleOpenThread(e: React.FormEvent) {
    e.preventDefault();
    playTap();
    setSmsError(null);

    const normalized = normalizeForLine(messageTo, callerId);
    if (!isValidE164(normalized)) {
      setSmsError("Enter the number with its country code, e.g. +12065551234");
      return;
    }
    setMessageTo(normalized);
    setNewMessageOpen(false);
    setActiveThread(normalized);
  }

  // Backs every automatic retry of a text that couldn't even reach the
  // server (the server being briefly down is exactly this case): it keeps
  // trying in the background, with backoff, for about 35 minutes, surviving
  // a page reload in between, before finally giving up. See postSms and the
  // RETRYABLE_* constants above for what is and isn't considered worth
  // retrying - a message Twilio itself refuses (bad number, opted out,
  // filtered) never ends up here, because retrying it can only ever fail
  // the same way again.
  const sendQueueAttempt = useCallback((item: QueuedSend): Promise<SendAttemptResult> => {
    const saved = loadSession();
    if (!saved) return Promise.resolve<SendAttemptResult>({ ok: false, retryable: false, error: "Your session expired." });
    return postSms(saved, item.to, item.body, item.mediaDataUrls);
  }, []);
  const sendQueueSettled = useCallback(
    (item: QueuedSend, result: SendAttemptResult | { ok: false; retryable: false; error: string; gaveUp: true }) => {
      setPendingMessages((p) => p.filter((m) => m.sid !== item.id));
      for (const url of item.previewUrls ?? []) if (url.startsWith("blob:")) URL.revokeObjectURL(url);
      if (result.ok) {
        void fetchThread(item.to);
        void fetchConversations();
        return;
      }
      const gaveUp = "gaveUp" in result && result.gaveUp;
      setToast(gaveUp ? `Couldn't deliver to ${item.to} after several tries: ${result.error}` : `Couldn't send to ${item.to}: ${result.error}`);
    },
    [fetchThread, fetchConversations],
  );
  const sendQueue = useSendQueue(signedInUsername || null, sendQueueAttempt, sendQueueSettled);

  // Sends optimistically, like a messaging app: the message appears in the
  // chat and the box clears immediately, then the real record replaces it
  // once Twilio has it. If the send fails for a reason retrying can't fix
  // (a bad number, an empty/too-long message, an expired session), the text
  // goes back in the box so nothing typed is lost. If it fails for a reason
  // that might resolve itself (the server was briefly unreachable), it's
  // handed to sendQueue instead, which keeps retrying in the background -
  // see the comment above sendQueue for why those two cases are handled
  // differently.
  async function sendOutgoing(outgoing: {
    body: string;
    media?: OutgoingMedia[];
    /** Send as a plain text even while a reply is pending (poll votes, reactions, stickers). */
    skipReply?: boolean;
  }) {
    stickToBottomRef.current = true;
    playTap();
    setSmsError(null);

    if (!activeThread) return;
    const plain = outgoing.body.trim();
    if (!plain && !outgoing.media?.length) return;
    if (chatPrefs.isBlocked(activeThread)) {
      // The composer (where smsError normally shows) is replaced by the
      // "you blocked this number" banner whenever a chat is blocked, so
      // nothing would ever render that message. This can still be reached
      // from things that live outside the composer - reacting to a message,
      // voting on a poll, answering an event - so a toast is what actually
      // gets seen.
      setToast("You blocked this number. Unblock it to send a message.");
      return;
    }
    const quoting = !outgoing.skipReply && replyTo ? replyTo : null;
    const body = quoting ? makeReply(quoting.text, plain).replace(/\n$/, "") : plain;

    const saved = loadSession();
    if (!saved) {
      setSmsError("Your session expired. Please sign out and sign in again.");
      return;
    }

    const thread = activeThread;
    const tempSid = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const pending: ThreadMessage & { to: string } = { sid: tempSid, to: thread, direction: "outbound", body, status: "sending", at: Date.now() };
    if (outgoing.media?.length) {
      pending.media = outgoing.media.map((m, i) => ({
        sid: `${tempSid}-media-${i}`,
        contentType: m.contentType,
        kind: m.kind,
        url: m.previewUrl,
        peaks: m.peaks,
        seconds: m.seconds,
      }));
    }
    setPendingMessages((p) => [...p, pending]);
    if (!outgoing.skipReply) {
      if (plain) setMessageBody("");
      chatPrefs.setDraft(thread, "");
      setReplyTo(null);
      setEditing(null);
    }

    const result = await postSms(saved, thread, body, outgoing.media?.length ? outgoing.media.map((m) => m.dataUrl) : undefined);

    if (result.ok) {
      // Pull the thread again immediately rather than waiting for the next
      // poll tick, so the real record replaces the placeholder right away.
      await fetchThread(thread);
      void fetchConversations();
      setPendingMessages((p) => p.filter((m) => m.sid !== tempSid));
      for (const m of outgoing.media ?? []) if (m.previewUrl.startsWith("blob:")) URL.revokeObjectURL(m.previewUrl);
      return;
    }

    if (result.retryable) {
      // Keep the bubble on screen, marked as retrying, and hand it to the
      // background queue instead of failing outright - nothing is lost and
      // nothing needs restoring into the composer, since this will keep
      // trying on its own.
      setPendingMessages((p) => p.map((m) => (m.sid === tempSid ? { ...m, status: "retrying" } : m)));
      sendQueue.enqueue({
        id: tempSid,
        to: thread,
        body,
        mediaDataUrls: outgoing.media?.length ? outgoing.media.map((m) => m.dataUrl) : undefined,
        previewUrls: outgoing.media?.length ? outgoing.media.map((m) => m.previewUrl) : undefined,
      });
      return;
    }

    setSmsError(result.error);
    if (plain && !outgoing.skipReply) setMessageBody((current) => current || plain);
    setPendingMessages((p) => p.filter((m) => m.sid !== tempSid));
    for (const m of outgoing.media ?? []) if (m.previewUrl.startsWith("blob:")) URL.revokeObjectURL(m.previewUrl);
  }

  // Sends copies of the chosen messages (their text and any attachment) to
  // another number. An attachment is copied by the server from Twilio, so
  // nothing has to be downloaded to this device and uploaded again.
  async function forwardMessage(number: string, items: ForwardItem[]) {
    setForwardItems(null);
    const saved = loadSession();
    if (!saved) return;
    playTap();
    const label = nameForNumber(contacts, number) ?? number;
    try {
      for (const item of items) {
        const res = await fetch("/api/sms", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...saved, to: number, message: item.text, ...(item.media?.length ? { forwardMedia: item.media } : {}) }),
        });
        const data = (await res.json().catch(() => ({}))) as { sid?: string; error?: string };
        if (!res.ok || !data.sid) throw new Error(data.error || "Could not forward the message.");
      }
      setToast(`Forwarded to ${label}`);
      void fetchConversations();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Could not forward the message.");
    }
  }

  function handleSendMessage() {
    void sendOutgoing({ body: messageBody });
  }

  async function handleSendVoice(rec: VoiceRecording) {
    const dataUrl = await blobToDataUrl(rec.wav);
    await sendOutgoing({
      body: "",
      media: [{ dataUrl, kind: "audio", contentType: "audio/wav", previewUrl: URL.createObjectURL(rec.wav), peaks: rec.peaks, seconds: rec.seconds }],
    });
  }

  function handleSendAttachments(list: PreparedAttachment[], caption: string) {
    void sendOutgoing({
      body: caption,
      media: list.map((a) => ({ dataUrl: a.dataUrl, kind: a.kind, contentType: a.contentType, previewUrl: a.previewUrl })),
    });
  }

  // A sticker is a transparent PNG picture, sent on its own.
  function handleSendSticker(dataUrl: string) {
    void sendOutgoing({ body: "", skipReply: true, media: [{ dataUrl, kind: "image", contentType: "image/png", previewUrl: dataUrl }] });
  }

  // Deleting a message calls Twilio's own delete - it's permanently removed
  // from Twilio's records, not just hidden here, so both of these confirm
  // before doing anything irreversible.
  // Asks first (through the confirm sheet); deleteChatsNow does the deleting.
  function handleDeleteConversation(number: string) {
    setConfirmDeleteChats([number]);
  }

  async function deleteChatsNow(numbers: string[]) {
    playTap();
    const saved = loadSession();
    if (!saved) return;
    await Promise.all(
      numbers.map((number) =>
        fetch("/api/conversations", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...saved, with: number }),
        }).catch(() => undefined),
      ),
    );
    for (const number of numbers) chatPrefs.forget(number);
    if (activeThread && numbers.includes(activeThread)) {
      setMessageTo("");
      setActiveThread(null);
    }
    setToast(numbers.length === 1 ? "Chat deleted" : `${numbers.length} chats deleted`);
    await fetchConversations();
  }

  const canCall = deviceReady && micPermission !== "denied" && callStatus === "ready" && phoneNumber.trim().length > 0;
  const canHangUp = callStatus === "connecting" || callStatus === "ringing" || callStatus === "in-call";

  const statusLabel = (() => {
    if (micPermission === "checking") return "Checking microphone access…";
    if (micPermission === "denied") return "Microphone blocked";
    switch (callStatus) {
      case "ready":
        return "Ready";
      case "connecting":
        return "Calling…";
      case "ringing":
        return "Ringing…";
      case "in-call":
        return reconnecting ? "Reconnecting…" : `In call · ${formatDuration(elapsedSeconds)}`;
      case "wrapping-up":
        return "Ending call…";
    }
  })();

  // Defined once and reused in two places: the desktop side column and the
  // mobile drawer (see the bottom of the unlocked return below). Function
  // declarations above (dialNumber, handleAddContact, etc.) are hoisted, so
  // referencing them here before their textual definition is fine - what
  // matters is that this sits after all the state/hooks it reads.
  const filteredCalls = callLog.filter((entry) => {
    const q = callsSearch.trim();
    if (!q) return true;
    const name = nameForNumber(contacts, entry.with) ?? "";
    // numberMatches compares digits only, so "206 452" and "(206) 452"
    // find a number stored as +12064523433.
    return name.toLowerCase().includes(q.toLowerCase()) || numberMatches(entry.with, q);
  });


  // Sorted by name: the list used to come back in whatever order things were
  // added, which is fine for three contacts and useless for fifty.
  const filteredContacts = contacts.filter((c) => contactMatches(c, contactsSearch)).sort(byName);

  const openContact = openContactId ? contacts.find((c) => c.id === openContactId) ?? null : null;

  function openDialOverlay() {
    playTap();
    setCallError(null);
    setPhoneError(null);
    setPhoneNumber("");
    setDialOverlayOpen(true);
  }

  // Taking a job: texts the claim word back to whoever sent the summary,
  // which is how the answering service is told it has been picked up. The
  // card greys out straight away rather than waiting on the send, because
  // the useful signal is "I've taken this", and the send retries itself if
  // the network is down.
  async function handleClaimLead(lead: Lead) {
    // A summary whose sender Twilio never recorded has nowhere to reply
    // to. Without this the claim is marked, a request is sent to a blank
    // number, the server refuses it and the claim is rolled back - a round
    // trip that could only ever fail.
    if (!lead.claimWord || !isValidE164(lead.fromNumber) || claimedSids.includes(lead.sid)) return;
    playTap();
    rememberClaimed([...claimedSids, lead.sid]);
    setToast(`${lead.customerName} claimed`);

    const saved = loadSession();
    if (!saved) return;
    try {
      const res = await fetch("/api/sms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...saved, to: lead.fromNumber, message: lead.claimWord }),
      });
      if (!res.ok) {
        rememberClaimed(claimedSids.filter((sid) => sid !== lead.sid));
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setToast(data.error || "Could not claim that lead");
      }
    } catch {
      rememberClaimed(claimedSids.filter((sid) => sid !== lead.sid));
      setToast("Could not claim that lead");
    }
  }

  // Only urgent jobs that are still new: "Mark all as read" resets this
  // without touching the leads themselves.
  const urgentLeadCount = unreadUrgentCount(leads, leadsReadUpTo, claimedSids);

  const leadsTabBody = (
    <LeadsView
      leads={leads}
      loading={leadsLoading}
      failed={leadsFailed}
      onRetry={() => void fetchLeads()}
      search={leadsSearch}
      onSearchChange={setLeadsSearch}
      onCall={(number) => void dialNumber(number)}
      onMessage={(number) => {
        playTap();
        setMessageTo(number);
        setActiveThread(number);
        setActiveTab("texts");
      }}
      onClaim={(lead) => void handleClaimLead(lead)}
      claimedSids={claimedSids}
      readUpTo={leadsReadUpTo}
      onMarkAllRead={() => {
        playTap();
        markAllLeadsRead();
        setToast("All leads marked as read");
      }}
      relativeDay={relativeDay}
    />
  );

  const callsTabBody = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-xl font-semibold tracking-wide text-slate-900 dark:text-white">Calls</h1>
        {callLogLoading && <span className="text-[0.625rem] text-slate-400 dark:text-slate-500">syncing…</span>}
      </div>
      <div className="relative mt-3">
        <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500 dark:text-slate-400" />
        <input
          value={callsSearch}
          onChange={(e) => setCallsSearch(e.target.value)}
          placeholder="Search calls"
          className={`${COMPACT_INPUT_CLASS} pl-9`}
          aria-label="Search calls"
        />
      </div>
      <div className="mt-3 min-h-0 flex-1 space-y-2 overflow-y-auto pb-24 lg:pb-4">
        {!callLogLoading && callLogFailed && callLog.length === 0 && (
          <LoadFailed what="calls" onRetry={() => void fetchCallLog()} />
        )}
        {!callLogLoading && !(callLogFailed && callLog.length === 0) && filteredCalls.length === 0 && (
          <p className="p-4 text-center text-sm text-slate-400 dark:text-slate-500">
            {callLog.length === 0 ? "No calls yet. Tap the button below to make one." : "No calls match your search."}
          </p>
        )}
        {callLogTruncated && !callsSearch.trim() && <TruncationNotice what="calls" />}
        <ProgressiveRows key={callsSearch} items={filteredCalls} rowKey={(entry) => entry.sid}>
        {(entry, i) => {
          const name = nameForNumber(contacts, entry.with);
          const missed = MISSED_STATUSES.has(entry.status);
          return (
            <div key={entry.sid} className={`${LIST_ROW_CLASS} ${ROW_ENTRANCE_CLASS}`} style={staggerStyle(i)}>
              <button type="button" onClick={() => dialNumber(entry.with, { line: entry.line })} className="flex min-w-0 flex-1 items-center gap-3 text-left">
                <Avatar label={name ?? entry.with} size="lg" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[0.9375rem] font-semibold text-slate-800 dark:text-slate-100">{name ?? entry.with}</p>
                  <p className={`flex items-center gap-1 truncate text-[0.8125rem] ${missed ? "text-[#C0272D] dark:text-[#ff6b72]" : "text-slate-500 dark:text-slate-400"}`}>
                    {entry.direction === "inbound" ? (
                      <ArrowDownRightIcon className="h-3 w-3 shrink-0" />
                    ) : (
                      <ArrowUpRightIcon className="h-3 w-3 shrink-0" />
                    )}
                    {callStatusLabel(entry)}
                  </p>
                  {/* With several numbers on one login the list covers all of
                      them, so each row says which one - and calling back
                      from it uses that same number. */}
                  {lines.length > 1 && entry.line && (
                    <p className={`truncate text-[0.6875rem] tabular-nums ${entry.line === callerId ? "text-slate-400 dark:text-slate-500" : "font-medium text-[#C0272D] dark:text-[#ff6b72]"}`}>
                      on {formatLine(entry.line)}
                    </p>
                  )}
                </div>
              </button>
              <div className="flex shrink-0 flex-col items-end gap-1.5">
                <span className="text-[0.6875rem] text-slate-400 dark:text-slate-500">{relativeDay(entry.at)}</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      playTap();
                      setMessageTo(entry.with);
                      setActiveThread(entry.with);
                      setActiveTab("texts");
                    }}
                    className={MINI_ICON_BUTTON_CLASS}
                    aria-label={`Message ${name ?? entry.with}`}
                  >
                    <MessageIcon className="h-3.5 w-3.5" />
                  </button>
                  {!name && (
                    <button
                      type="button"
                      onClick={() => {
                        playTap();
                        setNamingNumber(entry.with);
                        setNamingName("");
                        setNamingError(null);
                      }}
                      className={MINI_ICON_BUTTON_CLASS}
                      aria-label={`Save ${entry.with} to contacts`}
                    >
                      <PersonPlusIcon className="h-3.5 w-3.5" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleDeleteCall(entry.sid)}
                    className={MINI_ICON_BUTTON_CLASS}
                    aria-label="Delete call"
                  >
                    <TrashIcon className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          );
        }}
        </ProgressiveRows>
      </div>
    </div>
  );

  // A text-only send still waiting on a retry survives a page reload (see
  // sendQueue above), but pendingMessages itself is just plain state and
  // starts empty on every fresh load - without this, a message quietly
  // retrying in the background after a reload would show nothing at all
  // until it finally resolves. Reconstructed here, purely for display, from
  // whatever's still in the persisted queue and not already represented.
  const queuedBubbles: (ThreadMessage & { to: string })[] = sendQueue.queue
    .filter((q) => !pendingMessages.some((m) => m.sid === q.id))
    .map((q) => ({ sid: q.id, to: q.to, direction: "outbound", body: q.body, status: "retrying", at: q.createdAt }));

  // A message you sent that the server hasn't listed yet - hidden as soon as
  // the real record shows up, so it never appears twice. Scoped to the open
  // chat: a message still retrying for a different number must never show
  // up here.
  const visiblePending = [...pendingMessages, ...queuedBubbles].filter(
    (p) =>
      p.to === activeThread &&
      !messageLog.some(
        (m) =>
          m.direction === "outbound" &&
          m.body === p.body &&
          !!m.media?.length === !!p.media?.length &&
          m.at >= p.at - 10000,
      ),
  );
  const disappearAfter = activeThread ? (chatPrefs.prefs.disappearing[activeThread] ?? 0) : 0;
  const disappearCutoff = disappearAfter ? Date.now() - disappearAfter * 1000 : 0;
  const chatMessages = [...messageLog, ...visiblePending].filter((m) => !chatPrefs.isHidden(m.sid) && (!disappearCutoff || m.at >= disappearCutoff));
  // The newest message you sent in this thread - the only one that shows a
  // spelled-out delivery status underneath it.
  const lastOutboundSid = [...chatMessages].reverse().find((m) => m.direction === "outbound")?.sid;
  // Disappearing messages: texts older than the chat's timer are removed from
  // Twilio's records (a few at a time) the next time the chat's messages load.
  // A sid is only kept out of future attempts once its delete actually
  // succeeds - a failed one (rate-limited, offline, a dropped connection) is
  // released again so the next poll tick retries it, rather than being
  // silently abandoned in Twilio's records forever.
  useEffect(() => {
    if (!activeThread || !disappearAfter) return;
    const cutoff = Date.now() - disappearAfter * 1000;
    // Kept well under the delete endpoint's 30-per-5-minute limit even
    // across a couple of back-to-back poll ticks.
    const expired = messageLog.filter((m) => m.at < cutoff && !m.sid.startsWith("pending-") && !expiredRef.current.has(m.sid)).slice(0, 10);
    if (!expired.length) return;
    const saved = loadSession();
    if (!saved) return;
    for (const m of expired) {
      expiredRef.current.add(m.sid);
      fetch("/api/messages", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...saved, sid: m.sid }) })
        .then((res) => {
          if (!res.ok) {
            expiredRef.current.delete(m.sid);
            return;
          }
          // Gone from Twilio for good - a star or a pin pointing at it would
          // otherwise be a permanently broken entry with nothing left to open.
          chatPrefs.unstarMany([m.sid]);
          unpinIfAmong([m.sid]);
        })
        .catch(() => {
          expiredRef.current.delete(m.sid);
        });
    }
    // Deliberately not re-run when chatPrefs/unpinIfAmong change identity -
    // this sweep only needs to react to the message list, the open chat, and
    // the timer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messageLog, activeThread, disappearAfter]);

  const selectedMessages = chatMessages.filter((m) => selectedSids.includes(m.sid));
  const selectedMessage = selectedMessages.length === 1 ? selectedMessages[0] : undefined;
  const pinnedMessage = activeThread ? chatPrefs.prefs.pinnedMessage[activeThread] : undefined;
  const chatMatches = chatQuery.trim()
    ? chatMessages.filter((m) => m.body.toLowerCase().includes(chatQuery.trim().toLowerCase())).map((m) => m.sid)
    : [];
  const currentMatchPosition = chatMatches.length ? Math.min(chatMatchIdx ?? chatMatches.length - 1, chatMatches.length - 1) : 0;
  const currentMatchSid = chatMatches[currentMatchPosition];

  function stepMatch(direction: 1 | -1) {
    if (!chatMatches.length) return;
    setChatMatchIdx((currentMatchPosition + direction + chatMatches.length) % chatMatches.length);
  }

  // Jump to the message the chat search is on.
  useEffect(() => {
    if (!currentMatchSid) return;
    stickToBottomRef.current = false;
    document.getElementById(`msg-${currentMatchSid}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [currentMatchSid]);

  // ---- Working with selected messages --------------------------------------

  // The words of a message with any quoted reply part taken off, or "" for an
  // attachment with no caption.
  function textOf(m: ThreadMessage): string {
    return parseReply(m.body).rest.trim();
  }

  function labelOf(m: ThreadMessage): string {
    const text = textOf(m);
    if (text) return text;
    const kind = m.media?.[0]?.kind;
    return kind === "audio" ? "Voice message" : kind === "image" ? "Photo" : kind === "video" ? "Video" : kind ? "Attachment" : "Message";
  }

  function startReply(m: ThreadMessage) {
    playTap();
    setEditing(null);
    setReplyTo({ sid: m.sid, text: labelOf(m), who: m.direction === "outbound" ? "You" : (threadContactName ?? activeThread ?? "") });
    setSelectedSids([]);
    setSelMoreOpen(false);
  }

  function startEdit(m: ThreadMessage) {
    playTap();
    setReplyTo(null);
    setEditing({ sid: m.sid, text: textOf(m) });
    setMessageBody(textOf(m));
    setSelectedSids([]);
  }

  function copySelected() {
    playTap();
    const text = selectedMessages.map((m) => textOf(m)).filter(Boolean).join("\n");
    void navigator.clipboard?.writeText(text).catch(() => {});
    setSelectedSids([]);
    setToast("Copied");
  }

  function toggleStarSelected() {
    playTap();
    const allStarred = selectedMessages.every((m) => chatPrefs.isStarred(m.sid));
    for (const m of selectedMessages) {
      if (chatPrefs.isStarred(m.sid) === allStarred && activeThread) {
        chatPrefs.toggleStar(m.sid, { number: activeThread, body: labelOf(m), at: m.at, direction: m.direction, hasMedia: !!m.media?.length });
      }
    }
    setSelectedSids([]);
    setToast(allStarred ? "Removed from starred" : "Starred");
  }

  // Save or share an attachment: the phone's share sheet where there is one
  // (that is how it reaches Photos or Files), otherwise a normal download.
  async function saveAttachments(m: ThreadMessage) {
    setSelectedSids([]);
    const ext = (type: string) => ({ "audio/wav": "wav", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/ogg": "ogg", "audio/amr": "amr", "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "video/mp4": "mp4", "video/quicktime": "mov", "application/pdf": "pdf" } as Record<string, string>)[type] ?? "bin";
    try {
      const files: File[] = [];
      for (const [i, media] of (m.media ?? []).entries()) {
        const res = await fetch(media.url);
        if (!res.ok) throw new Error("Could not load the attachment.");
        const blob = await res.blob();
        files.push(new File([blob], `${media.kind}-${m.sid.slice(-6)}-${i + 1}.${ext(media.contentType)}`, { type: media.contentType }));
      }
      const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
      if (nav.canShare?.({ files })) {
        await nav.share({ files });
        return;
      }
      for (const file of files) {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(file);
        a.download = file.name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      }
      setToast(files.length === 1 ? "Saved" : `${files.length} files saved`);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      setToast(err instanceof Error ? err.message : "Could not save the attachment.");
    }
  }

  function pinSelected() {
    if (!activeThread || !selectedMessage) return;
    const already = pinnedMessage?.sid === selectedMessage.sid;
    chatPrefs.setPinnedMessage(activeThread, already ? null : { sid: selectedMessage.sid, body: labelOf(selectedMessage) });
    setSelectedSids([]);
    setToast(already ? "Message unpinned" : "Message pinned");
  }

  function reactToSelected(emoji: string) {
    if (!selectedMessage) return;
    playTap();
    const same = chatPrefs.prefs.reactions[selectedMessage.sid] === emoji;
    chatPrefs.react(selectedMessage.sid, same ? null : emoji);
    if (!same && settings.reactionsAsText && activeThread) {
      void sendOutgoing({ body: `${emoji} to \u201c${labelOf(selectedMessage).slice(0, 60)}\u201d`, skipReply: true });
    }
    setSelectedSids([]);
    setSelMoreOpen(false);
  }

  // Deleting: "for me" only hides the text on this screen; "permanently"
  // removes it from Twilio's records (there is no way to unsend an SMS the
  // other phone already has).
  // A deleted message can't stay pinned to the top of a chat it's no longer in.
  function unpinIfAmong(sids: string[]) {
    if (!activeThread) return;
    const pinned = chatPrefs.prefs.pinnedMessage[activeThread];
    if (pinned && sids.includes(pinned.sid)) chatPrefs.setPinnedMessage(activeThread, null);
  }

  function deleteForMe(sids: string[]) {
    chatPrefs.hide(sids);
    chatPrefs.unstarMany(sids);
    unpinIfAmong(sids);
    setSelectedSids([]);
    setToast(sids.length === 1 ? "Message deleted for you" : `${sids.length} messages deleted for you`);
  }

  async function deletePermanently(sids: string[]) {
    if (!activeThread) return;
    playTap();
    const saved = loadSession();
    if (!saved) return;
    setSelectedSids([]);
    const real = sids.filter((sid) => !sid.startsWith("pending-"));
    await Promise.all(
      real.map((sid) =>
        fetch("/api/messages", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...saved, sid }) }).catch(() => undefined),
      ),
    );
    chatPrefs.unstarMany(real);
    unpinIfAmong(real);
    await fetchThread(activeThread);
    setToast(real.length === 1 ? "Message deleted" : `${real.length} messages deleted`);
  }

  const loadMessageInfo = useCallback(async (sid: string): Promise<MessageInfo> => {
    const saved = loadSession();
    if (!saved) throw new Error("Your session expired.");
    const res = await fetch("/api/messages/info", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...saved, sid }) });
    const data = (await res.json().catch(() => ({}))) as MessageInfo & { error?: string };
    if (!res.ok) throw new Error(data.error || "Could not load the details.");
    return data;
  }, []);

  // A message that reaches Twilio but still comes back failed/undelivered is
  // a different case from sendQueue above: this one did leave, and the
  // carrier gave a definite answer, so there's no "same request, try again"
  // to retry - only a fresh message can be sent. Worth doing automatically
  // for the handful of error codes that genuinely mean "temporary" (see
  // RETRYABLE_TWILIO_ERROR_CODES/RETRY_ONCE_TWILIO_ERROR_CODES above); never
  // for the rest, since those are the ones that would just fail identically
  // and spend money doing it. Scoped to whichever chat is open when the
  // failure is first seen, and to that number specifically, so switching
  // chats mid-retry can never send to the wrong person. Each sid is looked
  // at exactly once, succeed or not.
  const twilioRetriedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!activeThread) return;
    const thread = activeThread;
    const candidates = messageLog.filter(
      (m) => m.direction === "outbound" && (m.status === "failed" || m.status === "undelivered") && !twilioRetriedRef.current.has(m.sid),
    );
    for (const m of candidates) {
      twilioRetriedRef.current.add(m.sid);
      loadMessageInfo(m.sid)
        .then((info) => {
          const code = info.errorCode;
          if (code == null) return;
          const retryOnce = RETRY_ONCE_TWILIO_ERROR_CODES.has(code);
          if (!RETRYABLE_TWILIO_ERROR_CODES.has(code) && !retryOnce) return;
          window.setTimeout(
            () => {
              const saved = loadSession();
              if (!saved) return;
              void postSms(saved, thread, m.body).then((result) => {
                if (result.ok) {
                  void fetchThread(thread);
                  void fetchConversations();
                }
              });
            },
            retryOnce ? 90_000 : 20_000,
          );
        })
        .catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messageLog, activeThread]);

  // ---- Jumping to a message -----------------------------------------------------

  function flashMessage(sid: string) {
    stickToBottomRef.current = false;
    document.getElementById(`msg-${sid}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    setFlashSid(sid);
    setTimeout(() => setFlashSid((cur) => (cur === sid ? null : cur)), 1800);
  }

  function jumpToQuote(snippet: string) {
    const probe = snippet.slice(0, 40).toLowerCase();
    const target = chatMessages.find((m) => labelOf(m).toLowerCase().startsWith(probe) || labelOf(m).toLowerCase().includes(probe));
    if (target) flashMessage(target.sid);
    else setToast("The original message is not loaded");
  }

  function jumpToDate(value: string) {
    if (!value) return;
    const start = new Date(`${value}T00:00:00`).getTime();
    const target = chatMessages.find((m) => m.at >= start);
    if (target) flashMessage(target.sid);
    else setToast("No messages on or after that date");
  }

  // Opening a starred message: go to its chat, then scroll to it once it has
  // loaded (asking for a longer history if it is older than the newest 50).
  function openStarred(number: string, sid: string) {
    setStarredOpen(false);
    jumpRequestRef.current = { number, sid };
    threadLimitRef.current = 50;
    setMessageTo(number);
    setActiveTab("texts");
    setActiveThread(number);
  }

  // Saving a contact someone texted over as a card. The toast waits for the
  // write, like every other contact save - it used to announce "saved to
  // contacts" before the request had been sent, so a failed save still read
  // as a success and the contact was gone on the next reload.
  async function saveContactFromCard(card: ContactCard) {
    if (findContactByNumber(contacts, card.number)) return;
    const next = [...contacts, { id: crypto.randomUUID(), name: card.name, number: card.number }];
    setContacts(next);
    if (await saveContactsToServer(next)) {
      setToast(`${card.name} saved to contacts`);
    } else {
      setContacts(contacts);
      setToast("Couldn't save that contact - try again");
    }
  }

  // Saves the whole chat as a text file: one line per message.
  async function exportChat() {
    if (!activeThread) return;
    const saved = loadSession();
    if (!saved) return;
    const label = threadContactName ?? activeThread;
    setToast("Preparing the export…");
    try {
      const res = await fetch("/api/messages", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...saved, with: activeThread, limit: 500 }) });
      const data = (await res.json().catch(() => ({}))) as { messages?: ThreadMessage[] };
      if (!res.ok || !data.messages) throw new Error("Could not load the chat.");
      const lines = data.messages
        .filter((m) => !chatPrefs.isHidden(m.sid))
        .map((m) => {
          const when = new Date(m.at).toLocaleString();
          const who = m.direction === "outbound" ? "You" : label;
          const attach = m.media?.length ? m.media.map((a) => `<${a.kind === "audio" ? "voice or audio" : a.kind} attached>`).join(" ") : "";
          return `[${when}] ${who}: ${[m.body, attach].filter(Boolean).join(" ")}`;
        });
      const blob = new Blob([`Chat with ${label} (${activeThread})\nExported ${new Date().toLocaleString()}\n\n${lines.join("\n")}\n`], { type: "text/plain" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `Chat with ${label.replace(/[^\w+ -]/g, "")}.txt`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      setToast(`Exported ${lines.length} messages`);
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Could not export the chat.");
    }
  }

  function copyChatLink() {
    if (!activeThread) return;
    const link = `${window.location.origin}/?chat=${encodeURIComponent(activeThread)}`;
    void navigator.clipboard?.writeText(link).catch(() => {});
    setToast("Chat link copied");
  }

  function closeChat() {
    playTap();
    setMessageTo("");
    setActiveThread(null);
    setSmsError(null);
    setSelectedSids([]);
  }

  // The open conversation. On a phone it is a full-screen chat pinned to the
  // visible viewport (so the keyboard never covers or shoves it, and nothing
  // zooms); on desktop the same view sits inside the Texts panel. Rendered
  // in exactly one place depending on screen size, never both.
  //
  // The phone layer always covers the whole screen (inset-0) and keeps clear
  // of the keyboard with padding, rather than being given the visible area's
  // exact height. Both put the message box in the same place, but a height
  // that is even briefly out of date leaves a strip of the screen uncovered -
  // the conversation list showing through between the message box and the
  // keyboard - while padding on a full-screen layer can only ever expose the
  // chat's own background.
  const chatView = activeThread ? (
    <div
      className={
        isDesktop
          ? "flex h-full min-h-0 flex-1 flex-col"
          : "fixed inset-0 z-40 flex flex-col overflow-hidden bg-gradient-to-br from-[#F7F2F1] via-white to-[#F5EFEE] animate-[chat-in_0.22s_ease-out] dark:from-[#0c0d10] dark:via-[#120a0b] dark:to-black"
      }
      style={isDesktop ? undefined : { paddingTop: vv?.top ?? 0, paddingBottom: keyboardInset }}
      onDragOver={(e) => {
        if (Array.from(e.dataTransfer?.types ?? []).includes("Files")) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        const files = Array.from(e.dataTransfer?.files ?? []);
        if (files.length) composerFilesRef.current?.addFiles(files);
      }}
    >
      {dragging && (
        <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center rounded-2xl border-2 border-dashed border-[#C0272D] bg-[#C0272D]/10 backdrop-blur-[2px]" role="status">
          <p className="rounded-full bg-white px-5 py-2.5 text-sm font-semibold text-[#C0272D] shadow-lg dark:bg-[#17181c] dark:text-[#ff6b72]">Drop files to send them</p>
        </div>
      )}
      {selectedMessages.length ? (
        <header className="flex shrink-0 items-center gap-0.5 border-b border-slate-900/5 pb-2 pl-1 pr-2 md:max-lg:px-[max(0.5rem,calc((100%-44rem)/2))] pt-[max(0.5rem,env(safe-area-inset-top))] dark:border-white/5 lg:pt-0 animate-[fade-in_0.15s_ease-out]">
          <button type="button" onClick={() => { setSelectedSids([]); setSelMoreOpen(false); }} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-slate-600 transition-all active:scale-90 active:bg-slate-900/5 dark:text-slate-300 dark:active:bg-white/10" aria-label="Cancel selection">
            <CloseIcon className="h-5 w-5" />
          </button>
          <p className="min-w-0 flex-1 truncate pl-1 text-base font-semibold text-slate-900 dark:text-white">{selectedMessages.length} selected</p>
          {selectedMessage && (
            <button type="button" onClick={() => startReply(selectedMessage)} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-slate-600 transition-all active:scale-90 active:bg-slate-900/5 dark:text-slate-300 dark:active:bg-white/10" aria-label="Reply">
              <ReplyIcon className="h-5 w-5" />
            </button>
          )}
          <button type="button" onClick={toggleStarSelected} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-slate-600 transition-all active:scale-90 active:bg-slate-900/5 dark:text-slate-300 dark:active:bg-white/10" aria-label={selectedMessages.every((m) => chatPrefs.isStarred(m.sid)) ? "Unstar message" : "Star message"}>
            <StarIcon filled={selectedMessages.every((m) => chatPrefs.isStarred(m.sid))} className="h-5 w-5" />
          </button>
          {selectedMessages.some((m) => textOf(m) || (m.media?.length && !m.sid.startsWith("pending-"))) && (
            <>
              {selectedMessages.some((m) => textOf(m)) && (
              <button type="button" onClick={copySelected} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-slate-600 transition-all active:scale-90 active:bg-slate-900/5 dark:text-slate-300 dark:active:bg-white/10" aria-label="Copy message">
                <CopyIcon className="h-5 w-5" />
              </button>
              )}
              <button
                type="button"
                onClick={() => {
                  playTap();
                  setForwardItems(
                    selectedMessages
                      .filter((m) => textOf(m) || (m.media?.length && !m.sid.startsWith("pending-")))
                      .map((m) => ({ text: textOf(m), media: m.media?.length && !m.sid.startsWith("pending-") ? m.media.map((x) => ({ messageSid: m.sid, mediaSid: x.sid })) : undefined })),
                  );
                  setSelectedSids([]);
                }}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-slate-600 transition-all active:scale-90 active:bg-slate-900/5 dark:text-slate-300 dark:active:bg-white/10"
                aria-label="Forward message"
              >
                <ForwardIcon className="h-5 w-5" />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => {
              playTap();
              setConfirmDelete(selectedMessages.map((m) => m.sid));
            }}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[#C0272D] dark:text-[#ff6b72] transition-all active:scale-90 active:bg-[#C0272D]/10"
            aria-label="Delete message"
          >
            <TrashIcon className="h-5 w-5" />
          </button>
          {selectedMessage && (
            <div className="relative">
              <button type="button" onClick={() => setSelMoreOpen((o) => !o)} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-slate-600 transition-all active:scale-90 active:bg-slate-900/5 dark:text-slate-300 dark:active:bg-white/10" aria-label="More message actions" aria-haspopup="menu" aria-expanded={selMoreOpen}>
                <DotsIcon className="h-5 w-5" />
              </button>
              {selMoreOpen && (
                <div
                  role="menu"
                  aria-label="Message actions"
                  onClick={(e) => e.stopPropagation()}
                  className="absolute right-0 top-full z-30 mt-1 w-60 overflow-hidden rounded-2xl border border-white/70 bg-white p-1.5 shadow-[0_20px_50px_-15px_rgba(15,23,42,0.4)] animate-[pop-in_0.15s_ease-out] dark:border-white/10 dark:bg-[#17181c]"
                >
                  <div className="flex justify-between px-2 py-1.5" role="group" aria-label="React">
                    {["👍", "❤️", "😂", "😮", "😢", "🙏"].map((emoji) => (
                      <button
                        key={emoji}
                        type="button"
                        onClick={() => reactToSelected(emoji)}
                        aria-label={`React ${emoji}`}
                        aria-pressed={chatPrefs.prefs.reactions[selectedMessage.sid] === emoji}
                        className={`flex h-9 w-9 items-center justify-center rounded-full text-xl transition-transform active:scale-125 ${chatPrefs.prefs.reactions[selectedMessage.sid] === emoji ? "bg-[#C0272D]/15 ring-1 ring-[#C0272D]" : "hover:bg-slate-900/5 dark:hover:bg-white/10"}`}
                      >
                        {emoji}
                      </button>
                    ))}
                  </div>
                  {[
                    { key: "info", label: "Message info", icon: <InfoIcon className="h-[1.125rem] w-[1.125rem]" />, run: () => { setInfoMessage(selectedMessage); setSelectedSids([]); }, show: !selectedMessage.sid.startsWith("pending-") },
                    { key: "pin", label: pinnedMessage?.sid === selectedMessage.sid ? "Unpin message" : "Pin message", icon: <PinIcon className="h-[1.125rem] w-[1.125rem]" />, run: pinSelected, show: !!textOf(selectedMessage) },
                    { key: "save", label: "Save or share attachment", icon: <ShareIcon className="h-[1.125rem] w-[1.125rem]" />, run: () => void saveAttachments(selectedMessage), show: !!selectedMessage.media?.length && !selectedMessage.sid.startsWith("pending-") },
                    { key: "edit", label: "Edit and resend", icon: <PencilIcon className="h-[1.125rem] w-[1.125rem]" />, run: () => startEdit(selectedMessage), show: selectedMessage.direction === "outbound" && !!textOf(selectedMessage) },
                  ]
                    .filter((it) => it.show)
                    .map((it) => (
                      <button
                        key={it.key}
                        type="button"
                        role="menuitem"
                        onClick={() => { setSelMoreOpen(false); it.run(); }}
                        className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm font-medium text-slate-800 hover:bg-slate-900/5 dark:text-slate-100 dark:hover:bg-white/10"
                      >
                        {it.icon}
                        {it.label}
                      </button>
                    ))}
                </div>
              )}
            </div>
          )}
        </header>
      ) : chatSearchOpen ? (
        <header className="flex shrink-0 items-center gap-1 border-b border-slate-900/5 pb-2 pl-1 pr-2 md:max-lg:px-[max(0.5rem,calc((100%-44rem)/2))] pt-[max(0.5rem,env(safe-area-inset-top))] dark:border-white/5 lg:pt-0 animate-[fade-in_0.15s_ease-out]">
          <button
            type="button"
            onClick={() => {
              setChatSearchOpen(false);
              setChatQuery("");
              setChatMatchIdx(null);
            }}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-slate-600 transition-all active:scale-90 active:bg-slate-900/5 dark:text-slate-300 dark:active:bg-white/10"
            aria-label="Close search"
          >
            <ArrowLeftIcon className="h-5 w-5" />
          </button>
          <input
            autoFocus
            value={chatQuery}
            onChange={(e) => {
              setChatQuery(e.target.value);
              setChatMatchIdx(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") stepMatch(e.shiftKey ? -1 : 1);
            }}
            placeholder="Search in this chat"
            aria-label="Search in this chat"
            className="min-w-0 flex-1 rounded-full border border-slate-900/10 bg-white/80 px-4 py-2 text-sm text-slate-900 outline-none placeholder:text-slate-400 focus:border-[#C0272D]/40 dark:border-white/10 dark:bg-white/10 dark:text-slate-50"
          />
          <span className="min-w-[3.25rem] text-center text-xs tabular-nums text-slate-500 dark:text-slate-400" aria-live="polite">
            {chatQuery.trim() ? (chatMatches.length ? `${currentMatchPosition + 1} of ${chatMatches.length}` : "0 found") : ""}
          </span>
          <button type="button" onClick={() => { const el = dateInputRef.current; if (el) { try { el.showPicker(); } catch { el.focus(); el.click(); } } }} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-slate-600 transition-all active:scale-90 active:bg-slate-900/5 dark:text-slate-300 dark:active:bg-white/10" aria-label="Search by date">
            <CalendarIcon className="h-5 w-5" />
          </button>
          <input ref={dateInputRef} type="date" tabIndex={-1} aria-hidden onChange={(e) => jumpToDate(e.target.value)} className="pointer-events-none absolute h-0 w-0 opacity-0" />
          <button type="button" onClick={() => stepMatch(-1)} disabled={!chatMatches.length} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-slate-600 transition-all active:scale-90 active:bg-slate-900/5 dark:text-slate-300 dark:active:bg-white/10 disabled:opacity-30" aria-label="Previous match">
            <ChevronDownIcon className="h-5 w-5 rotate-180" />
          </button>
          <button type="button" onClick={() => stepMatch(1)} disabled={!chatMatches.length} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-slate-600 transition-all active:scale-90 active:bg-slate-900/5 dark:text-slate-300 dark:active:bg-white/10 disabled:opacity-30" aria-label="Next match">
            <ChevronDownIcon className="h-5 w-5" />
          </button>
        </header>
      ) : (
      <header className="flex shrink-0 items-center gap-1.5 border-b border-slate-900/5 pb-2 pl-1 pr-2 md:max-lg:px-[max(0.5rem,calc((100%-44rem)/2))] pt-[max(0.5rem,env(safe-area-inset-top))] dark:border-white/5 lg:pt-0">
        <button
          type="button"
          onClick={closeChat}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-slate-600 transition-all active:scale-90 active:bg-slate-900/5 dark:text-slate-300 dark:active:bg-white/10 xl:hidden"
          aria-label="Back to conversations"
        >
          <ArrowLeftIcon className="h-5 w-5" />
        </button>
        <button type="button" onClick={() => setInfoOpen(true)} className="flex min-w-0 flex-1 items-center gap-1.5 rounded-xl text-left" aria-label={`Contact info for ${threadContactName ?? activeThread}`}>
          <Avatar label={threadContactName ?? activeThread} size="md" />
          <span className="min-w-0 flex-1 pl-1">
            <span className="block truncate text-base font-semibold leading-tight text-slate-900 dark:text-white">
              {threadContactName ?? activeThread}
            </span>
            <span className="block truncate text-[0.6875rem] leading-tight text-slate-500 dark:text-slate-400">
              {messagesLoading ? "syncing…" : chatPrefs.isMuted(activeThread) ? "Muted" : threadContactName ? activeThread : "Text message"}
            </span>
          </span>
        </button>
        <button type="button" onClick={() => setChatSearchOpen(true)} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-slate-600 transition-all active:scale-90 active:bg-slate-900/5 dark:text-slate-300 dark:active:bg-white/10" aria-label="Search in chat">
          <SearchIcon className="h-5 w-5" />
        </button>
        <button
          type="button"
          onClick={() => dialNumber(activeThread)}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-slate-600 transition-all active:scale-90 active:bg-slate-900/5 dark:text-slate-300 dark:active:bg-white/10"
          aria-label={`Call ${threadContactName ?? activeThread}`}
        >
          <PhoneIcon className="h-5 w-5" />
        </button>
        <div className="relative">
          <button
            type="button"
            onClick={() => setChatMenuOpen((open) => !open)}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-slate-600 transition-all active:scale-90 active:bg-slate-900/5 dark:text-slate-300 dark:active:bg-white/10"
            aria-label="More options"
            aria-haspopup="menu"
            aria-expanded={chatMenuOpen}
          >
            <DotsIcon className="h-5 w-5" />
          </button>
          {chatMenuOpen && (
            <>
              <div className="fixed inset-0 z-10" onClick={() => setChatMenuOpen(false)} />
              <div
                role="menu"
                aria-label="Chat options"
                className="absolute right-0 top-full z-20 mt-1 max-h-[70vh] w-56 overflow-y-auto rounded-2xl border border-white/70 bg-white/95 p-1.5 shadow-[0_20px_50px_-15px_rgba(15,23,42,0.4)] backdrop-blur-2xl animate-[pop-in_0.15s_ease-out] dark:border-white/10 dark:bg-[#17181c]/95"
              >
                {[
                  { key: "info", label: "Contact info", run: () => setInfoOpen(true) },
                  { key: "search", label: "Search", run: () => setChatSearchOpen(true) },
                  { key: "pin", label: chatPrefs.isPinned(activeThread) ? "Unpin chat" : "Pin chat", run: () => chatPrefs.togglePin(activeThread) },
                  { key: "fav", label: chatPrefs.isFavorite(activeThread) ? "Remove from favourites" : "Add to favourites", run: () => chatPrefs.toggleFavorite(activeThread) },
                  { key: "archive", label: chatPrefs.isArchived(activeThread) ? "Unarchive chat" : "Archive chat", run: () => { chatPrefs.toggleArchive(activeThread); setToast(chatPrefs.isArchived(activeThread) ? "Chat unarchived" : "Chat archived"); } },
                  { key: "mute", label: chatPrefs.isMuted(activeThread) ? "Unmute notifications" : "Mute notifications", run: () => (chatPrefs.isMuted(activeThread) ? chatPrefs.mute(activeThread, 0) : setMuteSheetFor(activeThread)) },
                  { key: "export", label: "Export chat", run: () => void exportChat() },
                  { key: "link", label: "Copy chat link", run: copyChatLink },
                  { key: "block", label: chatPrefs.isBlocked(activeThread) ? "Unblock" : "Block", run: () => void handleToggleBlock(activeThread), danger: true },
                  { key: "clear", label: "Clear chat", run: () => setClearChatFor(activeThread), danger: true },
                  { key: "delete", label: "Delete chat", run: () => void handleDeleteConversation(activeThread), danger: true },
                ].map((it) => (
                  <button
                    key={it.key}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setChatMenuOpen(false);
                      it.run();
                    }}
                    className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm font-medium hover:bg-slate-900/5 dark:hover:bg-white/10 ${"danger" in it && it.danger ? "text-[#C0272D] dark:text-[#ff6b72]" : "text-slate-800 dark:text-slate-100"}`}
                  >
                    {it.label}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      </header>
      )}

      {pinnedMessage && !selectedMessages.length && !chatSearchOpen && (
        <div className="mx-2 mt-1 flex items-center gap-2 rounded-xl border border-slate-900/5 bg-white/70 py-1 pl-3 pr-1 dark:border-white/5 dark:bg-white/[0.05]" role="group" aria-label="Pinned message">
          <PinIcon className="h-4 w-4 shrink-0 text-[#C0272D] dark:text-[#ff6b72]" />
          <button type="button" onClick={() => flashMessage(pinnedMessage.sid)} className="min-w-0 flex-1 truncate py-1 text-left text-[0.8125rem] text-slate-700 dark:text-slate-200" aria-label="Go to pinned message">
            {pinnedMessage.body}
          </button>
          <button type="button" onClick={() => activeThread && chatPrefs.setPinnedMessage(activeThread, null)} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-500 active:scale-90 dark:text-slate-400" aria-label="Unpin message">
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>
      )}

      <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={threadScrollRef}
        data-wp={activeThread ? chatPrefs.prefs.chatWallpaper[activeThread] : undefined}
        onClick={() => {
          setSelectedSids([]);
          setSelMoreOpen(false);
        }}
        onScroll={handleThreadScroll}
        className="chat-wallpaper min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3 md:max-lg:px-[max(0.75rem,calc((100%-44rem)/2))] lg:my-2 lg:rounded-2xl lg:border lg:border-white/40 lg:bg-white/20 dark:lg:border-white/5 dark:lg:bg-black/10"
      >
        <div ref={threadContentRef}>
        {chatMessages.length === 0 && !messagesLoading && (
          <div className="mt-8 flex justify-center px-4">
            <p className="rounded-2xl bg-white/90 px-4 py-2 text-center text-xs leading-relaxed text-slate-500 shadow-[0_1px_2px_rgba(15,23,42,0.12)] dark:bg-white/10 dark:text-slate-300">
              No messages yet. Send the first one below - it goes out as a text message.
            </p>
          </div>
        )}
        {chatMessages.map((m, i) => {
          const prev = chatMessages[i - 1];
          const showDay = !prev || new Date(prev.at).toDateString() !== new Date(m.at).toDateString();
          const out = m.direction === "outbound";
          const grouped = !showDay && !!prev && prev.direction === m.direction;
          const isPending = m.sid.startsWith("pending-");
          // Only the newest message you sent gets the spelled-out status,
          // so the thread doesn't turn into a column of "Delivered".
          const isLastOutbound = out && lastOutboundSid === m.sid;
          const delivery = isLastOutbound ? deliveryLine(m.status) : null;
          return (
            <div key={m.sid} id={`msg-${m.sid}`} className={flashSid === m.sid ? "flash-message rounded-2xl" : undefined}>
              {showDay && (
                <div className="my-3 flex justify-center">
                  <span className="rounded-full bg-slate-900/5 px-3 py-1 text-[0.6875rem] font-medium text-slate-500 dark:bg-white/10 dark:text-slate-300">
                    {dayLabel(m.at)}
                  </span>
                </div>
              )}
              <div className={`flex ${out ? "justify-end" : "justify-start"} ${grouped ? "mt-0.5" : "mt-2.5"}`}>
                <div className={`flex min-w-0 max-w-[82%] flex-col lg:max-w-[70%] ${out ? "items-end" : "items-start"}`}>
                  <MessageBubble
                    m={m}
                    out={out}
                    grouped={grouped}
                    selected={selectedSids.includes(m.sid)}
                    isPending={isPending}
                    highlight={chatSearchOpen ? chatQuery : undefined}
                    reaction={chatPrefs.prefs.reactions[m.sid]}
                    starred={chatPrefs.isStarred(m.sid)}
                    votes={votesFor(m, chatMessages)}
                    isKnownNumber={(number) => findContactByNumber(contacts, number) !== undefined}
                    autoLoadMedia={settings.autoDownload}
                    onSelect={(mode) => setSelectedSids((cur) => (mode === "start" ? (cur.includes(m.sid) ? cur : [...cur, m.sid]) : cur.includes(m.sid) ? cur.filter((x) => x !== m.sid) : [...cur, m.sid]))}
                    onSwipeReply={() => startReply(m)}
                    onJumpToQuote={jumpToQuote}
                    onVote={(n) => void sendOutgoing({ body: String(n) })}
                    onRsvp={(a) => void sendOutgoing({ body: a })}
                    onMessageNumber={(number) => {
                      setMessageTo(number);
                      setActiveThread(number);
                    }}
                    onSaveContact={(card) => void saveContactFromCard(card)}
                    onOpenInfo={() => setInfoMessage(m)}
                  />
                  {delivery && (
                    <button
                      type="button"
                      onClick={() => setInfoMessage(m)}
                      className={`mt-0.5 px-1 text-[0.6875rem] leading-none ${delivery.tone}`}
                      aria-label={`${delivery.text}. Tap for delivery details.`}
                    >
                      {delivery.text}
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
        </div>
      </div>
      {scrolledUp && (
        <button
          type="button"
          onClick={jumpToLatest}
          className="absolute bottom-3 right-4 flex h-10 w-10 items-center justify-center rounded-full border border-white/70 bg-white/95 text-slate-600 shadow-[0_8px_20px_-6px_rgba(15,23,42,0.35)] transition-all animate-[pop-in_0.18s_ease-out] active:scale-90 dark:border-white/10 dark:bg-[#1b1c20] dark:text-slate-200"
          aria-label="Jump to latest message"
        >
          <ChevronDownIcon className="h-5 w-5" />
        </button>
      )}
      </div>

      {disappearAfter > 0 && (
        <p className="mx-auto mb-1 flex shrink-0 items-center gap-1.5 rounded-full bg-slate-900/[0.06] px-3 py-1 text-[0.6875rem] font-medium text-slate-600 dark:bg-white/10 dark:text-slate-300" role="status">
          <TimerIcon className="h-3.5 w-3.5" />
          Messages older than {disappearAfter >= 86400 * 30 ? `${Math.round(disappearAfter / 86400)} days` : disappearAfter >= 86400 * 2 ? `${Math.round(disappearAfter / 86400)} days` : "24 hours"} are deleted
        </p>
      )}

      {/* The safe-area padding keeps the message box clear of the home
          indicator / gesture bar - but while the keyboard is up that bar is
          drawn over the keyboard, not over the page, so holding the space
          open there is just a gap under the message box. */}
      <div
        className={`shrink-0 border-t border-slate-900/5 px-2 md:max-lg:px-[max(0.5rem,calc((100%-44rem)/2))] pt-2 dark:border-white/5 lg:border-0 lg:px-0 lg:pb-0 ${
          keyboardInset > 0 ? "pb-2" : "pb-[max(0.5rem,env(safe-area-inset-bottom))]"
        }`}
      >
        {chatPrefs.isBlocked(activeThread) ? (
          <div className="flex items-center justify-between gap-3 rounded-2xl bg-slate-900/[0.06] px-4 py-3 dark:bg-white/[0.08]" role="status">
            <p className="text-sm text-slate-600 dark:text-slate-300">You blocked this number, so you cannot send messages to it.</p>
            <button type="button" onClick={() => void handleToggleBlock(activeThread)} className="shrink-0 rounded-full bg-gradient-to-b from-[#e0555c] to-[#C0272D] px-4 py-2 text-xs font-semibold text-white active:scale-95">
              Unblock
            </button>
          </div>
        ) : (
        <Composer
          value={messageBody}
          onChange={(v) => {
            setMessageBody(v);
            if (activeThread) chatPrefs.setDraft(activeThread, v);
          }}
          onSendText={handleSendMessage}
          onSendVoice={(rec) => void handleSendVoice(rec)}
          onSendAttachments={handleSendAttachments}
          onAction={setAttachDialog}
          onSticker={handleSendSticker}
          username={signedInUsername}
          filesApiRef={composerFilesRef}
          enterToSend={settings.enterToSend}
          error={smsError}
          isDesktop={isDesktop}
          resetKey={activeThread ?? ""}
          busy={false}
          textareaRef={composerRef}
          banner={
            editing
              ? { kind: "edit", title: "Editing message", text: "This sends a new text. The original stays as it was." }
              : replyTo
                ? { kind: "reply", title: `Replying to ${replyTo.who}`, text: replyTo.text }
                : null
          }
          onCancelBanner={() => {
            if (editing) setMessageBody("");
            setReplyTo(null);
            setEditing(null);
          }}
        />
        )}
      </div>
    </div>
  ) : null;

  const textsListBody = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between gap-2">
        <h1 className="truncate text-xl font-semibold tracking-wide text-slate-900 dark:text-white">Texts</h1>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              playTap();
              setNewMessageOpen((open) => !open);
              setSmsError(null);
            }}
            aria-expanded={newMessageOpen}
            className={HEADER_PILL_CLASS}
          >
            <PlusIcon className={`h-3.5 w-3.5 transition-transform ${newMessageOpen ? "rotate-45" : ""}`} />
            New message
          </button>
          <div className="relative">
            <button
              type="button"
              onClick={() => setListMenuOpen((o) => !o)}
              className="flex h-9 w-9 items-center justify-center rounded-full text-slate-600 transition-all active:scale-90 active:bg-slate-900/5 dark:text-slate-300 dark:active:bg-white/10"
              aria-label="Chat list options"
              aria-haspopup="menu"
              aria-expanded={listMenuOpen}
            >
              <DotsIcon className="h-5 w-5" />
            </button>
            {listMenuOpen && (
              <>
                <div className="fixed inset-0 z-10" onClick={() => setListMenuOpen(false)} />
                <div
                  role="menu"
                  aria-label="Chat list options"
                  className="absolute right-0 top-full z-20 mt-1 w-56 overflow-hidden rounded-2xl border border-white/70 bg-white p-1.5 shadow-[0_20px_50px_-15px_rgba(15,23,42,0.4)] animate-[pop-in_0.15s_ease-out] dark:border-white/10 dark:bg-[#17181c]"
                >
                  {[
                    { key: "starred", label: "Starred messages", icon: <StarIcon className="h-[1.125rem] w-[1.125rem]" />, run: () => setStarredOpen(true) },
                    { key: "select", label: "Select chats", icon: <CheckSquareIcon className="h-[1.125rem] w-[1.125rem]" />, run: () => setSelectChatsMode(true) },
                    { key: "readall", label: "Mark all as read", icon: <CheckSquareIcon className="h-[1.125rem] w-[1.125rem]" />, run: () => { chatPrefs.markAllRead(conversations.map((c) => c.number)); setToast("All chats marked as read"); } },
                    ...(lockConfig && chatPrefs.prefs.locked.length > 0
                      ? [{ key: "locked", label: "Locked chats", icon: <LockIcon className="h-[1.125rem] w-[1.125rem]" />, run: () => setLockedChatsPinOpen(true) }]
                      : []),
                  ].map((it) => (
                    <button
                      key={it.key}
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setListMenuOpen(false);
                        it.run();
                      }}
                      className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm font-medium text-slate-800 hover:bg-slate-900/5 dark:text-slate-100 dark:hover:bg-white/10"
                    >
                      {it.icon}
                      {it.label}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      </div>

          {newMessageOpen && (
          <form onSubmit={handleOpenThread} className="mt-3 animate-[slide-fade-in_0.2s_ease-out]">
            <div className="flex gap-2">
              <input
                autoFocus
                type="tel"
                inputMode="tel"
                value={messageTo}
                onChange={(e) => {
                  setMessageTo(e.target.value);
                  setSmsError(null);
                }}
                placeholder="New message: +1 555 123 4567"
                className={`flex-1 ${COMPACT_INPUT_CLASS}`}
                aria-label="Message recipient"
              />
              <button type="submit" className={MINI_ICON_BUTTON_CLASS} aria-label="Open conversation">
                <ArrowRightIcon className="h-3.5 w-3.5" />
              </button>
            </div>
            {smsError && <p className={`mt-1.5 ${COMPACT_ERROR_CLASS}`}>{smsError}</p>}
          </form>
          )}
          <div className="relative mt-3">
            <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500 dark:text-slate-400" />
            <input
              value={textsSearch}
              onChange={(e) => {
                const value = e.target.value;
                setTextsSearch(value);
                if (lockConfig?.secret && value.length === lockConfig.secret.length) {
                  void checkSecret(value, lockConfig.secret).then((ok) => {
                    if (ok) {
                      setShowLockedChats(true);
                      setTextsSearch("");
                    }
                  });
                }
              }}
              placeholder="Search texts"
              className={`${COMPACT_INPUT_CLASS} pl-9`}
              aria-label="Search texts"
            />
          </div>
          {showLockedChats && (
            <button
              type="button"
              onClick={() => setShowLockedChats(false)}
              className="mt-3 flex items-center gap-2 self-start rounded-full bg-slate-900/[0.06] px-3.5 py-1.5 text-xs font-semibold text-slate-700 transition-all active:scale-95 dark:bg-white/10 dark:text-slate-200"
              aria-label="Exit locked chats"
            >
              <LockIcon className="h-3.5 w-3.5" />
              Locked chats
              <span className="opacity-70">Tap to go back</span>
            </button>
          )}
          <ConversationList
            conversations={conversations}
            nameFor={(number) => nameForNumber(contacts, number)}
            loading={conversationsLoading}
            search={textsSearch}
            activeNumber={activeThread}
            prefs={chatPrefs}
            isDesktop={isDesktop}
            onOpen={(number) => {
              playTap();
              setMessageTo(number);
              setActiveThread(number);
            }}
            onDelete={handleDeleteConversation}
            onDeleteMany={(numbers) => setConfirmDeleteChats(numbers)}
            selectMode={selectChatsMode}
            onSelectModeChange={setSelectChatsMode}
            onToast={setToast}
            showLocked={showLockedChats}
          />
          {conversationsTruncated && !textsSearch.trim() && <TruncationNotice what="conversations" />}
    </div>
  );

  // Desktop shows the chat inside this panel; on a phone the chat is a
  // separate full-screen layer (see chatView above), so this stays the list.
  // On a wide screen the Texts tab is two panes, like WhatsApp Web: the chat
  // list stays on the left and the open chat (or a welcome) fills the right.
  const chatEmptyPane = (
    <div className="flex h-full flex-col items-center justify-center px-8 text-center">
      <div className="mb-6 flex h-24 w-24 items-center justify-center rounded-full bg-gradient-to-b from-[#e0555c] to-[#C0272D] text-white shadow-[0_20px_40px_-14px_rgba(192,39,45,0.6)]">
        <MessageIcon className="h-11 w-11" />
      </div>
      <h2 className="text-2xl font-semibold tracking-wide text-slate-900 dark:text-white">Business Caller for Web</h2>
      <p className="mt-2 max-w-sm text-sm leading-relaxed text-slate-500 dark:text-slate-400">
        Send and receive texts, photos and voice notes from your business number, right from your computer. Pick a chat on the left to start.
      </p>
      <p className="mt-10 flex items-center gap-1.5 text-xs text-slate-400 dark:text-slate-500">
        <LockIcon className="h-3.5 w-3.5" />
        Messages are sent as SMS or MMS from {callerId}
      </p>
    </div>
  );

  const textsTabBody = wideLayout ? (
    <div className="flex h-full min-h-0">
      <div className="flex w-[22rem] shrink-0 flex-col border-r border-slate-900/5 pr-5 dark:border-white/5">{textsListBody}</div>
      <div className="min-w-0 flex-1 pl-5">{activeThread ? chatView : chatEmptyPane}</div>
    </div>
  ) : activeThread && isDesktop ? (
    chatView
  ) : (
    textsListBody
  );

  const contactsTabBody = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between gap-2">
        <h1 className="text-xl font-semibold tracking-wide text-slate-900 dark:text-white">Contacts</h1>
        <div className="flex items-center gap-2">
          {contactsLoading && <span className="text-[0.625rem] text-slate-400 dark:text-slate-500">syncing…</span>}
          <button
            type="button"
            onClick={() => {
              playTap();
              setNewContactOpen((open) => !open);
              setContactFormError(null);
            }}
            aria-expanded={newContactOpen}
            className={HEADER_PILL_CLASS}
          >
            <PlusIcon className={`h-3.5 w-3.5 transition-transform ${newContactOpen ? "rotate-45" : ""}`} />
            New contact
          </button>
        </div>
      </div>
      {newContactOpen && (
        <form onSubmit={handleAddContact} className="mt-3 space-y-2 animate-[slide-fade-in_0.2s_ease-out]">
          <input
            autoFocus
            value={newContactName}
            onChange={(e) => setNewContactName(e.target.value)}
            placeholder="Name"
            className={COMPACT_INPUT_CLASS}
            aria-label="Contact name"
          />
          <input
            type="tel"
            inputMode="tel"
            value={newContactNumber}
            onChange={(e) => setNewContactNumber(e.target.value)}
            placeholder="+1 555 123 4567"
            className={COMPACT_INPUT_CLASS}
            aria-label="Contact number"
          />
          {contactFormError && <p className={COMPACT_ERROR_CLASS}>{contactFormError}</p>}
          <button type="submit" className={SMALL_BUTTON_CLASS}>
            Save contact
          </button>
        </form>
      )}
      <div className="relative mt-3">
        <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500 dark:text-slate-400" />
        <input
          value={contactsSearch}
          onChange={(e) => setContactsSearch(e.target.value)}
          placeholder="Search contacts"
          className={`${COMPACT_INPUT_CLASS} pl-9`}
          aria-label="Search contacts"
        />
      </div>

      <div className="mt-3 min-h-0 flex-1 space-y-2 overflow-y-auto pb-24 lg:pb-4">
        {filteredContacts.length === 0 && !contactsLoading && (
          <p className="p-4 text-center text-sm text-slate-400 dark:text-slate-500">
            {contacts.length === 0 ? "No saved contacts yet." : "No contacts match your search."}
          </p>
        )}
        <ProgressiveRows key={contactsSearch} items={filteredContacts} rowKey={(c) => c.id}>
        {(c, i) => (
          <div key={c.id} className={`${LIST_ROW_CLASS} ${ROW_ENTRANCE_CLASS}`} style={staggerStyle(i)}>
            <button
              type="button"
              onClick={() => {
                playTap();
                setOpenContactId(c.id);
              }}
              className="flex min-w-0 flex-1 items-center gap-3 text-left"
              aria-label={`Open ${c.name}`}
            >
              <Avatar label={c.name} size="lg" />
              <div className="min-w-0">
                <p className="truncate text-[0.9375rem] font-semibold text-slate-800 dark:text-slate-100">{c.name}</p>
                <p className="mt-0.5 truncate text-[0.8125rem] text-slate-500 dark:text-slate-400">
                  {c.company ? `${c.company} · ${c.number}` : c.number}
                </p>
              </div>
            </button>
            <div className="flex shrink-0 gap-1.5">
              <button
                type="button"
                onClick={() => dialNumber(c.number)}
                className={MINI_ICON_BUTTON_CLASS}
                aria-label={`Call ${c.name}`}
              >
                <PhoneIcon className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  playTap();
                  setMessageTo(c.number);
                  setActiveThread(c.number);
                  setActiveTab("texts");
                }}
                className={MINI_ICON_BUTTON_CLASS}
                aria-label={`Message ${c.name}`}
              >
                <MessageIcon className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  playTap();
                  setConfirmDeleteContact(c);
                }}
                className={MINI_ICON_BUTTON_CLASS}
                aria-label={`Delete ${c.name}`}
              >
                <TrashIcon className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}
        </ProgressiveRows>
      </div>
    </div>
  );

  if (checkingSession) {
    return (
      <Shell>
        <div className={CARD_CLASS}>
          <Logo />
          <p className="mt-4 text-center text-sm text-slate-400 dark:text-slate-500">Loading…</p>
        </div>
      </Shell>
    );
  }

  if (!unlocked) {
    return (
      <Shell>
        <form onSubmit={handleUnlock} className={CARD_CLASS}>
          <Logo />
          <h1 className="mt-4 text-center text-lg font-semibold tracking-wide text-slate-900 dark:text-white">
            BUSINESS <span className="text-[#C0272D]">CALLER</span>
          </h1>
          <p className="mt-1 text-center text-sm text-slate-500 dark:text-slate-400">
            Sign in to continue
          </p>

          <label htmlFor="username" className="mt-6 block text-sm font-medium text-slate-700 dark:text-slate-300">
            Username
          </label>
          <input
            id="username"
            type="text"
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={usernameInput}
            onChange={(e) => {
              setUsernameInput(e.target.value);
              setLockError(null);
            }}
            className={INPUT_CLASS}
            placeholder="e.g. amar"
            required
          />

          {biometricSupported && (
            <>
              <button
                type="button"
                onClick={handleBiometricUnlock}
                disabled={biometricBusy || !usernameInput.trim()}
                className={`${PRIMARY_BUTTON_CLASS} mt-4 flex items-center justify-center gap-2`}
              >
                <FingerprintIcon className="h-4 w-4" />
                {biometricBusy ? "Verifying…" : "Unlock with Face ID / Touch ID"}
              </button>
              <div className="my-4 flex items-center gap-3 text-xs text-slate-400 dark:text-slate-500">
                <div className="h-px flex-1 bg-slate-900/10 dark:bg-white/10" />
                or enter your password
                <div className="h-px flex-1 bg-slate-900/10 dark:bg-white/10" />
              </div>
            </>
          )}

          <label htmlFor="password" className={biometricSupported ? "block text-sm font-medium text-slate-700 dark:text-slate-300" : "mt-4 block text-sm font-medium text-slate-700 dark:text-slate-300"}>
            Password
          </label>
          <input
            id="password"
            type="password"
            autoComplete="current-password"
            value={passwordInput}
            onChange={(e) => setPasswordInput(e.target.value)}
            className={INPUT_CLASS}
            placeholder="••••••••"
            required
          />

          {lockError && <p className={`mt-3 ${ERROR_BANNER_CLASS}`}>{lockError}</p>}

          <button type="submit" disabled={unlocking} className={PRIMARY_BUTTON_CLASS}>
            {unlocking ? "Unlocking…" : "Unlock"}
          </button>
        </form>
      </Shell>
    );
  }

  if (appLocked && lockConfig) {
    return (
      <LockScreen
        length={lockConfig.pin.length}
        initialWait={Math.max(0, Math.ceil((lockConfig.lockedUntil - Date.now()) / 1000))}
        onForgot={handleSignOut}
        onSubmit={async (pin) => {
          const res = await verifyPin(pin);
          if (res.ok) setAppLocked(false);
          return res;
        }}
      />
    );
  }

  const showCallOverlay = dialOverlayOpen || callStatus !== "ready";
  // The Phone Book stores numbers in E.164, while what is typed into the
  // keypad is whatever the person typed, so the lookup has to normalise
  // first or a saved contact's name never appears on the call screen.
  const overlayName = phoneNumber ? nameForNumber(contacts, normalizePhoneNumber(phoneNumber)) : undefined;
  const incomingName = incomingFrom ? nameForNumber(contacts, incomingFrom) : undefined;

  // The dial pad / active-call screen. Rendered twice: docked permanently
  // on the right on desktop (there's plenty of spare width there, so it's
  // always visible rather than hidden behind a button - see the aside
  // below), and as a dismissible modal on mobile, opened from the Calls
  // tab's FAB. `closable` only controls whether the pre-call screen shows
  // a close (X) button - the desktop dock can't be dismissed, so it has no
  // "New call" title/close row at all, just the calling-from pill onward.
  function callPanelBody(closable: boolean) {
    const ready = callStatus === "ready";
    return (
      <>
        {closable && ready && (
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold tracking-wide text-slate-900 dark:text-white">New call</h2>
            <button
              type="button"
              onClick={() => {
                playTap();
                setDialOverlayOpen(false);
                setCallError(null);
                setPhoneError(null);
              }}
              className={MINI_ICON_BUTTON_CLASS}
              aria-label="Close"
            >
              <CloseIcon className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
        {/* Which of our own numbers the call goes out on. Worth saying while
            picking who to call, but once a call is up the screen belongs to
            the person on the other end - leaving this here is what made an
            outgoing call read as though it were about us rather than about
            them. The line is still named, quietly, under their number. */}
        {ready && lines.length > 1 && (
          // A login with several numbers picks which one to use here. The
          // page reloads onto the new number so calls, texts, history and
          // badges all start clean for it rather than mixing two lines.
          <label
            className={`${closable ? "mt-1.5" : ""} relative inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-white/60 bg-white/50 py-1 pl-2.5 pr-2 text-xs font-medium text-slate-500 backdrop-blur-sm focus-within:ring-2 focus-within:ring-[#C0272D]/40 dark:border-white/10 dark:bg-white/5 dark:text-slate-400`}
          >
            <span className="h-1.5 w-1.5 rounded-full bg-[#C0272D]" />
            Calling from
            <span className="font-semibold tabular-nums text-slate-700 dark:text-slate-200">{formatLine(callerId) || "…"}</span>
            <svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true" className="h-3.5 w-3.5">
              <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 0 1 1.06.02L10 11.17l3.71-3.94a.75.75 0 1 1 1.08 1.04l-4.25 4.5a.75.75 0 0 1-1.08 0l-4.25-4.5a.75.75 0 0 1 .02-1.06Z" clipRule="evenodd" />
            </svg>
            <select
              aria-label="Calling from"
              value={callerId}
              onChange={(e) => handleSwitchLine(e.target.value)}
              className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
            >
              {lines.map((l) => (
                <option key={l} value={l}>
                  {formatLine(l)}
                </option>
              ))}
            </select>
          </label>
        )}
        {ready && lines.length <= 1 && (
          <p
            className={`${closable ? "mt-1.5" : ""} inline-flex items-center gap-1.5 rounded-full border border-white/60 bg-white/50 px-2.5 py-1 text-xs font-medium text-slate-500 backdrop-blur-sm dark:border-white/10 dark:bg-white/5 dark:text-slate-400`}
          >
            <span className="h-1.5 w-1.5 rounded-full bg-[#C0272D]" />
            Calling from {callerId || "…"}
          </p>
        )}

        {/* Mic/speaker pickers - shown at all times, including mid-call, so
            switching from the earpiece/speaker to a Bluetooth headset (or
            back) doesn't require hanging up first. */}
        <div className={`mt-4 grid gap-2 ${outputSelectionSupported ? "grid-cols-1 min-[400px]:grid-cols-2" : "grid-cols-1"}`}>
          <div className="relative">
            <MicIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500 dark:text-slate-400" />
            <select
              aria-label="Microphone"
              value={selectedInputId}
              onChange={(e) => handleInputDeviceChange(e.target.value)}
              disabled={inputDevices.length === 0}
              className={SELECT_CLASS}
            >
              {inputDevices.length === 0 && <option>Default microphone</option>}
              {inputDevices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {audioDeviceName(d, "Microphone", inputDevices.length)}
                </option>
              ))}
            </select>
            <ChevronDownIcon className="pointer-events-none absolute right-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-500 dark:text-slate-400" />
          </div>

          {outputSelectionSupported && (
            <div className="relative">
              <SpeakerIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500 dark:text-slate-400" />
              <select
                aria-label="Speaker"
                value={selectedOutputId}
                onChange={(e) => handleOutputDeviceChange(e.target.value)}
                disabled={outputDevices.length === 0}
                className={SELECT_CLASS}
              >
                {outputDevices.length === 0 && <option>Default speaker</option>}
                {outputDevices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {audioDeviceName(d, "Speaker", outputDevices.length)}
                  </option>
                ))}
              </select>
              <ChevronDownIcon className="pointer-events-none absolute right-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-500 dark:text-slate-400" />
            </div>
          )}
        </div>

        {audioRouteError && <p className="mt-1.5 text-xs text-amber-700 dark:text-amber-300">{audioRouteError}</p>}

        {/* On a phone the browser decides where call audio goes, and it
            always picks the loudspeaker. A web page cannot move it to the
            earpiece - that needs the operating system, which only a native
            app can ask.
            Shown on every phone, not only where the picker is missing:
            Android reports output selection as supported, offers the
            choice, and still will not move a call to the earpiece. That is
            the case this note exists for - someone tapping a control that
            was never going to work and assuming the app is broken. */}
        {isPhoneBrowser && (
          <p className="mt-1.5 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
            Calls play through the loudspeaker. Phone browsers don&apos;t let a web app switch to the earpiece, so that is
            the one thing this can&apos;t change. Headphones or Bluetooth take over automatically if you&apos;d rather not
            use the speaker.
          </p>
        )}

        {ready ? (
          <form onSubmit={handleCall} className="mt-5">
            <input
              type="tel"
              inputMode="tel"
              value={phoneNumber}
              onChange={(e) => {
                setPhoneNumber(e.target.value);
                setPhoneError(null);
              }}
              className={`${INPUT_CLASS} mt-0 text-center text-lg tracking-wide`}
              placeholder="+1 555 123 4567"
              aria-label="Phone number"
            />
            {phoneError && <p className="mt-1.5 text-sm text-red-600 dark:text-red-400">{phoneError}</p>}
            {dialSuggestion && dialSuggestion.typed === normalizePhoneNumber(phoneNumber) && (
              <div className="mt-2 rounded-2xl border border-amber-200/60 bg-amber-50/80 px-3 py-2.5 text-sm text-amber-900 dark:border-amber-900/40 dark:bg-amber-950/40 dark:text-amber-200">
                <p>
                  {dialSuggestion.typed} is missing the US country code, so it would dial abroad. Did you mean{" "}
                  <strong>{dialSuggestion.suggested}</strong>?
                </p>
                <div className="mt-2 flex gap-2">
                  <button
                    type="button"
                    onClick={() => void dialNumber(dialSuggestion.suggested, { line: dialSuggestion.line })}
                    className="rounded-full bg-gradient-to-b from-[#e0555c] to-[#C0272D] px-3.5 py-1.5 text-xs font-semibold text-white active:scale-95"
                  >
                    Call {dialSuggestion.suggested}
                  </button>
                  <button
                    type="button"
                    onClick={() => void dialNumber(dialSuggestion.typed, { asTyped: true, line: dialSuggestion.line })}
                    className="rounded-full px-3 py-1.5 text-xs font-medium text-amber-900 underline-offset-2 hover:underline dark:text-amber-200"
                  >
                    Call as typed
                  </button>
                </div>
              </div>
            )}

            {/* Live contact match, echoing a "suggestion" row - shows who
                this number belongs to before the call is even placed. */}
            {overlayName && (
              <div className="mt-2 flex items-center gap-2 rounded-xl border border-white/50 bg-white/40 px-2.5 py-1.5 dark:border-white/5 dark:bg-white/[0.03]">
                <Avatar label={overlayName} size="sm" />
                <span className="text-sm font-medium text-slate-700 dark:text-slate-200">{overlayName}</span>
              </div>
            )}

            <div className="mt-4 grid grid-cols-3 gap-x-2 gap-y-3">
              {KEYPAD_DIGITS.map(({ digit, letters }) => (
                <KeypadButton key={digit} digit={digit} letters={letters} onClick={() => handleDialPadDigit(digit)} />
              ))}
            </div>

            <div className="mt-6 grid grid-cols-3 items-center">
              <div />
              <button type="submit" disabled={!canCall} className={CALL_BUTTON_CIRCLE_CLASS} aria-label="Call">
                <PhoneIcon className="h-6 w-6" />
              </button>
              <button
                type="button"
                onClick={handleBackspace}
                disabled={!phoneNumber}
                className={`${CALL_ACTION_CIRCLE_CLASS} mx-auto disabled:cursor-not-allowed disabled:opacity-30`}
                aria-label="Delete last digit"
              >
                <BackspaceIcon className="h-5 w-5" />
              </button>
            </div>
          </form>
        ) : (
          <>
            <div className="mt-5 flex flex-col items-center text-center">
              <Avatar label={overlayName ?? phoneNumber} size="xl" />
              <h2 className="mt-3 text-xl font-semibold tracking-wide text-slate-900 dark:text-white">
                {overlayName ?? phoneNumber}
              </h2>
              {/* The number is always on screen, even for a saved contact,
                  so there is never any doubt about who is being called. */}
              {overlayName && (
                <p className="mt-0.5 text-sm tabular-nums text-slate-500 dark:text-slate-400">{phoneNumber}</p>
              )}
              <p className="mt-0.5 text-xs text-slate-400 dark:text-slate-500">on {callLine || callerId || "your line"}</p>
              <p className="mt-1.5 flex items-center gap-1.5 text-sm font-medium text-slate-500 dark:text-slate-400">
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    callStatus === "in-call"
                      ? "bg-emerald-500 shadow-[0_0_8px_2px_rgba(16,185,129,0.6)]"
                      : "animate-pulse bg-amber-500 shadow-[0_0_8px_2px_rgba(245,158,11,0.5)]"
                  }`}
                />
                {statusLabel}
              </p>
            </div>

            {callStatus === "in-call" && (
              <div className="mt-7 grid grid-cols-2 justify-items-center gap-x-6 gap-y-6">
                <div className="flex flex-col items-center gap-1.5">
                  <button
                    type="button"
                    onClick={handleToggleMute}
                    className={muted ? CALL_ACTION_CIRCLE_ACTIVE_CLASS : CALL_ACTION_CIRCLE_CLASS}
                    aria-label={muted ? "Unmute" : "Mute"}
                  >
                    <MicOffIcon className="h-5 w-5" />
                  </button>
                  <span className="text-xs font-medium text-slate-600 dark:text-slate-300">
                    {muted ? "Muted" : "Mute"}
                  </span>
                </div>
                <div className="flex flex-col items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      playTap();
                      setKeypadOpen((v) => !v);
                    }}
                    className={keypadOpen ? CALL_ACTION_CIRCLE_ACTIVE_CLASS : CALL_ACTION_CIRCLE_CLASS}
                    aria-label="Keypad"
                  >
                    <KeypadIcon className="h-5 w-5" />
                  </button>
                  <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Keypad</span>
                </div>

                {/* A single generic Hold only makes sense while there's at
                    most one other party - once a call has been added, hold
                    is per-participant (see the list below) since "hold" is
                    otherwise ambiguous about who to hold. */}
                {!callIsIncoming && conferenceParticipants.length <= 1 && (
                  <div className="flex flex-col items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleToggleHold(conferenceParticipants[0]?.callSid, !conferenceParticipants[0]?.onHold)}
                      disabled={callActionBusy}
                      className={
                        conferenceParticipants[0]?.onHold ? CALL_ACTION_CIRCLE_ACTIVE_CLASS : CALL_ACTION_CIRCLE_CLASS
                      }
                      aria-label={conferenceParticipants[0]?.onHold ? "Resume" : "Hold"}
                    >
                      <PauseIcon className="h-5 w-5" />
                    </button>
                    <span className="text-xs font-medium text-slate-600 dark:text-slate-300">
                      {conferenceParticipants[0]?.onHold ? "On hold" : "Hold"}
                    </span>
                  </div>
                )}

                {!callIsIncoming && (
                  <div className="flex flex-col items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        playTap();
                        setCallActionError(null);
                        setAddCallOpen((v) => !v);
                      }}
                      className={addCallOpen ? CALL_ACTION_CIRCLE_ACTIVE_CLASS : CALL_ACTION_CIRCLE_CLASS}
                      aria-label="Add call"
                    >
                      <PersonPlusIcon className="h-5 w-5" />
                    </button>
                    <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Add call</span>
                  </div>
                )}

                {conferenceParticipants.some((p) => p.onHold) && (
                  <div className="flex flex-col items-center gap-1.5">
                    <button
                      type="button"
                      onClick={handleMerge}
                      disabled={callActionBusy}
                      className={CALL_ACTION_CIRCLE_CLASS}
                      aria-label="Merge"
                    >
                      <MergeIcon className="h-5 w-5" />
                    </button>
                    <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Merge</span>
                  </div>
                )}
              </div>
            )}

            {callStatus === "in-call" && addCallOpen && (
              <form onSubmit={handleAddCallSubmit} className="mt-4 flex gap-2">
                <input
                  type="tel"
                  inputMode="tel"
                  autoFocus
                  value={addCallNumber}
                  onChange={(e) => setAddCallNumber(e.target.value)}
                  placeholder="+1 555 123 4567"
                  className={`flex-1 ${COMPACT_INPUT_CLASS}`}
                  aria-label="Number to add to this call"
                />
                <button type="submit" disabled={callActionBusy} className={MINI_ICON_BUTTON_CLASS} aria-label="Call">
                  <ArrowRightIcon className="h-3.5 w-3.5" />
                </button>
              </form>
            )}

            {callStatus === "in-call" && inConference && conferenceParticipants.length > 0 && (
              <div className="mt-4 space-y-1.5">
                {conferenceParticipants.map((p) => {
                  const name = nameForNumber(contacts, p.number);
                  return (
                    <div
                      key={p.callSid}
                      className="flex items-center gap-2 rounded-xl border border-white/50 bg-white/40 px-2.5 py-1.5 dark:border-white/5 dark:bg-white/[0.03]"
                    >
                      <Avatar label={name ?? p.number} size="sm" />
                      <span className="min-w-0 flex-1 truncate text-xs font-medium text-slate-700 dark:text-slate-200">
                        {name ?? p.number}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleToggleHold(p.callSid, !p.onHold)}
                        disabled={callActionBusy}
                        className="shrink-0 text-[0.6875rem] font-semibold uppercase tracking-wide text-slate-500 hover:text-[#C0272D] disabled:cursor-not-allowed disabled:opacity-50 dark:text-slate-400"
                      >
                        {p.onHold ? "Resume" : "Hold"}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {callActionError && <p className={`mt-3 ${COMPACT_ERROR_CLASS}`}>{callActionError}</p>}

            {callStatus === "in-call" && keypadOpen && (
              <div className="mt-5 grid grid-cols-3 gap-x-2 gap-y-3">
                {KEYPAD_DIGITS.map(({ digit, letters }) => (
                  <KeypadButton key={digit} digit={digit} letters={letters} onClick={() => handleKeypadPress(digit)} />
                ))}
              </div>
            )}

            <button
              type="button"
              onClick={handleHangUp}
              disabled={!canHangUp}
              className={`mt-8 ${HANGUP_CIRCLE_CLASS}`}
              aria-label="Hang up"
            >
              <PhoneIcon className="h-6 w-6 rotate-[135deg]" />
            </button>
          </>
        )}

        {ready && micForgotten && (
          <p className="mt-4 rounded-2xl border border-slate-200/70 bg-white/70 px-3 py-2 text-xs leading-relaxed text-slate-600 backdrop-blur-sm dark:border-white/10 dark:bg-white/[0.04] dark:text-slate-300">
            Tired of being asked for the microphone? When your browser asks, choose{" "}
            <strong>Allow on every visit</strong> (Chrome, Edge) rather than &ldquo;Allow this time&rdquo;. In Safari, open{" "}
            <strong>Settings for this website</strong> and set Microphone to <strong>Allow</strong>. Adding the dialer to your
            home screen or dock also keeps it.
          </p>
        )}

        {ready && micPermission === "denied" && (
          <p className="mt-4 rounded-2xl border border-amber-200/60 bg-amber-50/80 px-3 py-2 text-sm text-amber-800 backdrop-blur-sm dark:border-amber-900/40 dark:bg-amber-950/40 dark:text-amber-300">
            Microphone access is blocked. Allow microphone access for this site in your
            browser&apos;s settings, then reload the page.
          </p>
        )}

        {callError && <p className={`mt-4 ${ERROR_BANNER_CLASS}`}>{callError}</p>}
      </>
    );
  }

  // overflow: clip, not hidden, on the outer box. The background glows hang
  // 128px off the bottom edge, and a box with overflow: hidden can still be
  // scrolled - by a phone keyboard pushing a field into view, a window
  // resize, focus moving. When it was, the whole app slid up: header off
  // the top, the tab bar floating over a blank strip, with no way to scroll
  // it back. A clipped box cannot be scrolled at all.
  return (
    <div className="relative flex h-viewport w-full overflow-hidden supports-[overflow:clip]:overflow-clip bg-gradient-to-br from-[#F7F2F1] via-white to-[#F5EFEE] dark:from-[#0c0d10] dark:via-[#120a0b] dark:to-black">
      <div className="pointer-events-none absolute -left-24 -top-32 h-96 w-96 rounded-full bg-[#C0272D]/20 blur-[120px] dark:bg-[#C0272D]/25" />
      <div className="pointer-events-none absolute -bottom-32 -right-24 h-96 w-96 rounded-full bg-[#C0272D]/10 blur-[120px] dark:bg-[#C0272D]/10" />

      {/* Desktop nav rail */}
      <nav className={NAV_RAIL_CLASS}>
        <button
          type="button"
          onClick={() => {
            playTap();
            setActiveTab("calls");
          }}
          className={activeTab === "calls" ? NAV_BUTTON_ACTIVE_CLASS : NAV_BUTTON_INACTIVE_CLASS}
        >
          <PhoneIcon className="h-5 w-5" />
          Calls
        </button>
        <button
          type="button"
          onClick={() => {
            playTap();
            setActiveTab("leads");
          }}
          className={activeTab === "leads" ? NAV_BUTTON_ACTIVE_CLASS : NAV_BUTTON_INACTIVE_CLASS}
        >
          <span className="relative">
            <MapPinIcon className="h-5 w-5" />
            {urgentLeadCount > 0 && (
              <span
                className={`absolute -right-2.5 -top-2 flex h-4 min-w-[1rem] items-center justify-center rounded-full px-1 text-[0.625rem] font-bold leading-none ring-2 ${
                  activeTab === "leads" ? "bg-white text-[#C0272D] ring-[#C0272D]" : "bg-[#C0272D] text-white ring-white dark:ring-[#0c0d10]"
                }`}
                role="status"
                aria-label={`${urgentLeadCount} new urgent ${urgentLeadCount === 1 ? "lead" : "leads"}`}
              >
                {urgentLeadCount > 9 ? "9+" : urgentLeadCount}
              </span>
            )}
          </span>
          Leads
        </button>
        <button
          type="button"
          onClick={() => {
            playTap();
            setActiveTab("texts");
          }}
          className={activeTab === "texts" ? NAV_BUTTON_ACTIVE_CLASS : NAV_BUTTON_INACTIVE_CLASS}
        >
          <span className="relative">
            <MessageIcon className="h-5 w-5" />
            {unreadCount > 0 && (
              <span
                className={`absolute -right-2.5 -top-2 flex h-4 min-w-[1rem] items-center justify-center rounded-full px-1 text-[0.625rem] font-bold leading-none ring-2 ${
                  activeTab === "texts" ? "bg-white text-[#C0272D] ring-[#C0272D]" : "bg-[#C0272D] text-white ring-white dark:ring-[#0c0d10]"
                }`}
                role="status"
                aria-label={`${unreadCount} unread`}
              >
                {unreadCount > 9 ? "9+" : unreadCount}
              </span>
            )}
          </span>
          Texts
        </button>
        <button
          type="button"
          onClick={() => {
            playTap();
            setActiveTab("contacts");
          }}
          className={activeTab === "contacts" ? NAV_BUTTON_ACTIVE_CLASS : NAV_BUTTON_INACTIVE_CLASS}
        >
          <PeopleIcon className="h-5 w-5" />
          Contacts
        </button>
        <div className="mt-auto flex flex-col items-center gap-3">
          <button
            type="button"
            onClick={() => {
              playTap();
              setSettingsOpen(true);
            }}
            className="flex h-10 w-10 items-center justify-center rounded-full text-slate-500 transition-all hover:bg-white/70 active:scale-90 dark:text-slate-400 dark:hover:bg-white/10"
            aria-label="Settings"
          >
            <GearIcon className="h-5 w-5" />
          </button>
          <button
            type="button"
            onClick={() => {
              playTap();
              setProfileOpen(true);
            }}
            aria-label="Profile"
          >
            <AvatarWithStatus label={signedInLabel || signedInUsername} photoUrl={avatarUrl} size="lg" status={status} />
          </button>
        </div>
      </nav>

      {/* Main content */}
      <main className="relative flex min-w-0 flex-1 flex-col">
        <div className="flex items-center justify-between gap-3 px-4 pb-2 pt-[max(1rem,env(safe-area-inset-top))] lg:hidden">
          <Image src="/ethixweb-logo.png" alt="Ethixweb" width={120} height={20} className="h-4 w-auto dark:invert" />
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                playTap();
                setSettingsOpen(true);
              }}
              className="flex h-10 w-10 items-center justify-center rounded-full text-slate-600 transition-all active:scale-90 active:bg-slate-900/5 dark:text-slate-300 dark:active:bg-white/10"
              aria-label="Settings"
            >
              <GearIcon className="h-5 w-5" />
            </button>
            <button
              type="button"
              onClick={() => {
                playTap();
                setProfileOpen(true);
              }}
              aria-label="Profile"
              className="rounded-full p-1"
            >
              <AvatarWithStatus label={signedInLabel || signedInUsername} photoUrl={avatarUrl} size="md" status={status} />
            </button>
          </div>
        </div>

        <div className="hidden items-center px-8 pb-1 pt-6 lg:flex">
          <Image src="/ethixweb-logo.png" alt="Ethixweb" width={160} height={24} className="h-6 w-auto dark:invert" />
        </div>

        <div className="min-h-0 flex-1 overflow-hidden px-4 pb-4 lg:px-8 lg:py-6">
          <div className={MAIN_PANEL_CLASS}>
            <div key={activeTab} className="flex h-full min-h-0 flex-1 flex-col animate-[slide-fade-in_0.25s_ease-out]">
              <TabBoundary>
                {activeTab === "calls" && callsTabBody}
                {activeTab === "leads" && leadsTabBody}
                {activeTab === "texts" && textsTabBody}
                {activeTab === "contacts" && contactsTabBody}
              </TabBoundary>
            </div>
          </div>
        </div>

        {activeTab === "calls" && (
          <button type="button" onClick={openDialOverlay} className={`${FAB_CLASS} lg:hidden`} aria-label="New call">
            <PhoneIcon className="h-5 w-5" />
          </button>
        )}

        {/* Mobile bottom tab bar - an in-flow flex item (see BOTTOM_BAR_CLASS
            for why it isn't position:fixed), so it's the last thing in this
            column and always flush with the bottom of it. */}
        <nav className={BOTTOM_BAR_CLASS}>
          <button
            type="button"
            onClick={() => {
              playTap();
              setActiveTab("calls");
            }}
            className={activeTab === "calls" ? NAV_BUTTON_ACTIVE_CLASS : NAV_BUTTON_INACTIVE_CLASS}
          >
            <PhoneIcon className="h-5 w-5" />
            Calls
          </button>
          <button
            type="button"
            onClick={() => {
              playTap();
              setActiveTab("leads");
            }}
            className={activeTab === "leads" ? NAV_BUTTON_ACTIVE_CLASS : NAV_BUTTON_INACTIVE_CLASS}
          >
            <span className="relative">
              <MapPinIcon className="h-5 w-5" />
              {urgentLeadCount > 0 && (
                <span
                  className={`absolute -right-2.5 -top-2 flex h-4 min-w-[1rem] items-center justify-center rounded-full px-1 text-[0.625rem] font-bold leading-none ring-2 ${
                    activeTab === "leads" ? "bg-white text-[#C0272D] ring-[#C0272D]" : "bg-[#C0272D] text-white ring-white dark:ring-[#0c0d10]"
                  }`}
                  role="status"
                  aria-label={`${urgentLeadCount} new urgent ${urgentLeadCount === 1 ? "lead" : "leads"}`}
                >
                  {urgentLeadCount > 9 ? "9+" : urgentLeadCount}
                </span>
              )}
            </span>
            Leads
          </button>
          <button
            type="button"
            onClick={() => {
              playTap();
              setActiveTab("texts");
            }}
            className={activeTab === "texts" ? NAV_BUTTON_ACTIVE_CLASS : NAV_BUTTON_INACTIVE_CLASS}
          >
            <span className="relative">
              <MessageIcon className="h-5 w-5" />
              {unreadCount > 0 && (
                <span
                  className={`absolute -right-2.5 -top-2 flex h-4 min-w-[1rem] items-center justify-center rounded-full px-1 text-[0.625rem] font-bold leading-none ring-2 ${
                    activeTab === "texts" ? "bg-white text-[#C0272D] ring-[#C0272D]" : "bg-[#C0272D] text-white ring-white dark:ring-[#0c0d10]"
                  }`}
                  role="status"
                  aria-label={`${unreadCount} unread`}
                >
                  {unreadCount > 9 ? "9+" : unreadCount}
                </span>
              )}
            </span>
            Texts
          </button>
          <button
            type="button"
            onClick={() => {
              playTap();
              setActiveTab("contacts");
            }}
            className={activeTab === "contacts" ? NAV_BUTTON_ACTIVE_CLASS : NAV_BUTTON_INACTIVE_CLASS}
          >
            <PeopleIcon className="h-5 w-5" />
            Contacts
          </button>
        </nav>
      </main>

      {/* Desktop dial pad - docked permanently on the right rather than
          hidden behind a button, since there's ample spare width there. */}
      {/* Fixed top padding rather than lg:justify-center - centering a
          flex item inside an overflow-y-auto container can make its top
          become unreachable by scroll in some browsers if the content ever
          grows taller than the viewport (e.g. an active call with every
          device picker and the DTMF pad open on a short laptop screen). */}
      <aside className="hidden lg:flex lg:h-viewport lg:w-[360px] lg:shrink-0 lg:flex-col lg:overflow-y-auto lg:border-l lg:border-white/50 lg:bg-white/60 lg:px-6 lg:pb-6 lg:pt-16 lg:backdrop-blur-2xl lg:backdrop-saturate-150 dark:lg:border-white/10 dark:lg:bg-white/[0.04]">
        {callPanelBody(false)}
      </aside>

      {/* Phone: the open chat is a full-screen layer over everything, including
          the bottom tab bar (as in a messaging app). Sits below the call overlay
          so tapping Call from a chat still opens the dialer on top. */}
      {!isDesktop && activeTab === "texts" && chatView}

      {/* Mobile-only call overlay - open on demand from the Calls tab's
          FAB, and forced open for the whole lifetime of an active call
          regardless of how it was started (FAB, contact, call-log redial).
          Desktop doesn't need this - the aside above is always visible. */}
      {showCallOverlay && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm animate-[fade-in_0.2s_ease-out] lg:hidden">
          <div className={`${CARD_CLASS} max-h-[calc(100dvh-2rem)] overflow-y-auto animate-[pop-in_0.25s_cubic-bezier(0.16,1,0.3,1)]`}>
            {callPanelBody(true)}
          </div>
        </div>
      )}

      {/* Someone is calling. Sits above everything else, on phones and on
          desktop alike, and leads with who is calling - their name when the
          Phone Book knows the number, and the number itself either way. */}
      {incomingFrom !== null && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm animate-[fade-in_0.2s_ease-out]">
          <div
            className={`${CARD_CLASS} animate-[pop-in_0.25s_cubic-bezier(0.16,1,0.3,1)]`}
            role="dialog"
            aria-modal="true"
            aria-label={`Incoming call from ${incomingName ?? incomingFrom}`}
          >
            <p className="flex items-center justify-center gap-1.5 text-xs font-semibold uppercase tracking-[0.15em] text-slate-500 dark:text-slate-400">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500 shadow-[0_0_8px_2px_rgba(16,185,129,0.6)]" />
              Incoming call
            </p>

            <div className="mt-5 flex flex-col items-center text-center">
              <Avatar label={incomingName ?? incomingFrom} size="xl" />
              <h2 className="mt-3 text-xl font-semibold tracking-wide text-slate-900 dark:text-white">
                {incomingName ?? incomingFrom}
              </h2>
              {/* Always spelled out, even when the name is known - the number
                  is the thing that says who is really on the line. */}
              {incomingName && (
                <p className="mt-0.5 text-sm tabular-nums text-slate-500 dark:text-slate-400">{incomingFrom}</p>
              )}
              <p className={`mt-1 text-xs ${callLine && callLine !== callerId ? "font-semibold text-[#C0272D]" : "text-slate-500 dark:text-slate-400"}`}>
                on {callLine || callerId || "your line"}
              </p>
            </div>

            <div className="mt-8 grid grid-cols-2 items-center gap-6">
              <div className="flex flex-col items-center gap-2">
                <button type="button" onClick={handleDeclineIncoming} className={HANGUP_CIRCLE_CLASS} aria-label="Decline call">
                  <PhoneIcon className="h-6 w-6 rotate-[135deg]" />
                </button>
                <span className="text-[0.6875rem] font-medium text-slate-500 dark:text-slate-400">Decline</span>
              </div>
              <div className="flex flex-col items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleAcceptIncoming()}
                  className={CALL_BUTTON_CIRCLE_CLASS}
                  aria-label="Answer call"
                >
                  <PhoneIcon className="h-6 w-6" />
                </button>
                <span className="text-[0.6875rem] font-medium text-slate-500 dark:text-slate-400">Answer</span>
              </div>
            </div>

            {micPermission === "denied" && (
              <p className={`mt-5 ${ERROR_BANNER_CLASS}`}>
                Microphone access is blocked, so this call cannot be answered here. Allow it for this site and try again.
              </p>
            )}
          </div>
        </div>
      )}


      {attachDialog === "poll" && <PollBuilder onSend={(body) => void sendOutgoing({ body, skipReply: true })} onClose={() => setAttachDialog(null)} />}
      {attachDialog === "event" && <EventBuilder onSend={(body) => void sendOutgoing({ body, skipReply: true })} onClose={() => setAttachDialog(null)} />}
      {attachDialog === "location" && <LocationSheet onSend={(body) => void sendOutgoing({ body, skipReply: true })} onClose={() => setAttachDialog(null)} />}
      {attachDialog === "contact" && (
        <PersonPicker
          title="Share a contact"
          people={contacts.map((c) => ({ number: c.number, name: c.name }))}
          onPick={([number]) => {
            const c = contacts.find((x) => x.number === number);
            if (c) void sendOutgoing({ body: makeContactCard({ name: c.name, number: c.number }), skipReply: true });
          }}
          onClose={() => setAttachDialog(null)}
        />
      )}

      {infoOpen && activeThread && (
        <ChatInfo
          number={activeThread}
          name={threadContactName}
          isDesktop={isDesktop}
          prefs={chatPrefs}
          messages={chatMessages}
          onClose={() => setInfoOpen(false)}
          onCall={() => { setInfoOpen(false); dialNumber(activeThread); }}
          onSearch={() => { setInfoOpen(false); setChatSearchOpen(true); }}
          onJump={(sid) => setTimeout(() => flashMessage(sid), 250)}
          onExport={() => void exportChat()}
          onCopyLink={copyChatLink}
          onClearChat={() => { setInfoOpen(false); setClearChatFor(activeThread); }}
          onDeleteChat={() => { setInfoOpen(false); handleDeleteConversation(activeThread); }}
          onMute={() => { setInfoOpen(false); setMuteSheetFor(activeThread); }}
          lockAvailable={!!lockConfig}
          onToggleLock={() => {
            if (!lockConfig) {
              setToast("Set up a PIN in Settings first");
              return;
            }
            // Unlocking a chat you reached through the locked-chats view
            // leaves that view - there is nothing locked left to look at it for.
            const wasLocked = chatPrefs.isLocked(activeThread);
            chatPrefs.toggleLock(activeThread);
            if (wasLocked) setShowLockedChats(false);
          }}
        />
      )}

      {muteSheetFor && (
        <ConfirmSheet
          title="Mute notifications"
          body="You will not hear a sound or see a pop-up for this chat. New messages still arrive."
          options={[
            { label: "8 hours", run: () => { chatPrefs.mute(muteSheetFor, 8 * 3600e3); setToast("Muted for 8 hours"); } },
            { label: "1 week", run: () => { chatPrefs.mute(muteSheetFor, 7 * 24 * 3600e3); setToast("Muted for 1 week"); } },
            { label: "Always", run: () => { chatPrefs.mute(muteSheetFor, FOREVER); setToast("Muted"); } },
          ]}
          onClose={() => setMuteSheetFor(null)}
        />
      )}

      {clearChatFor && (
        <ConfirmSheet
          title="Clear this chat?"
          body="It empties the chat on this screen only. The texts stay in Twilio, and the other person keeps theirs."
          options={[
            {
              label: "Clear for me",
              danger: true,
              run: () => {
                const sids = chatMessages.map((m) => m.sid);
                chatPrefs.hide(sids);
                chatPrefs.unstarMany(sids);
                unpinIfAmong(sids);
                setToast("Chat cleared");
              },
            },
          ]}
          onClose={() => setClearChatFor(null)}
        />
      )}

      {/* Naming a number straight from the call history. A small sheet
          rather than a jump to the Contacts tab, so the person stays where
          they were and the number is filled in for them. */}
      {namingNumber && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 backdrop-blur-sm animate-[fade-in_0.2s_ease-out] lg:items-center">
          <form
            onSubmit={(e) => void handleSaveNumberAsContact(e)}
            className="w-full rounded-t-3xl border border-white/70 bg-white p-4 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-[0_-20px_50px_-15px_rgba(15,23,42,0.4)] animate-[slide-fade-in_0.2s_ease-out] dark:border-white/10 dark:bg-[#17181c] lg:max-w-sm lg:rounded-3xl lg:pb-4"
            role="dialog"
            aria-modal="true"
            aria-label="Save to contacts"
          >
            <div className="flex items-center gap-3">
              <Avatar label={namingName || namingNumber} size="lg" />
              <div className="min-w-0 flex-1">
                <p className="text-base font-semibold text-slate-900 dark:text-white">Save to contacts</p>
                <p className="truncate text-sm tabular-nums text-slate-500 dark:text-slate-400">{namingNumber}</p>
              </div>
            </div>

            <input
              value={namingName}
              onChange={(e) => {
                setNamingName(e.target.value);
                setNamingError(null);
              }}
              placeholder="Name"
              aria-label="Name"
              autoFocus
              className={`${INPUT_CLASS} mt-4`}
            />
            {namingError && <p className="mt-1.5 text-sm text-red-600 dark:text-red-400">{namingError}</p>}

            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={() => {
                  playTap();
                  setNamingNumber(null);
                  setNamingName("");
                  setNamingError(null);
                }}
                className="flex-1 rounded-full border border-slate-900/10 py-2.5 text-sm font-semibold text-slate-600 transition-all active:scale-[0.98] dark:border-white/10 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!namingName.trim()}
                className="flex-1 rounded-full bg-gradient-to-b from-[#e0555c] to-[#C0272D] py-2.5 text-sm font-semibold text-white transition-all active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
              >
                Save
              </button>
            </div>
          </form>
        </div>
      )}

      {/* A contact's own page. Rendered above everything else, with its own
          back button, the same way the chat layer works on a phone. */}
      {openContact && (
        <ContactDetail
          contact={openContact}
          // Every number they hold. A screen whose whole point is that one
          // person can have a work and a home line must not show only the
          // calls that came through one of them.
          calls={callLog.filter((entry) => allNumbers(openContact).some((n) => n.number === entry.with))}
          onClose={() => setOpenContactId(null)}
          onCall={(number) => {
            setOpenContactId(null);
            void dialNumber(number);
          }}
          onMessage={(number) => {
            playTap();
            setOpenContactId(null);
            setMessageTo(number);
            setActiveThread(number);
            setActiveTab("texts");
          }}
          onSave={(updated) => void handleSaveContact(updated)}
          onDelete={(contact) => {
            playTap();
            setConfirmDeleteContact(contact);
          }}
          statusLabel={callStatusLabel}
          relativeDay={relativeDay}
          isMissed={(entry) => MISSED_STATUSES.has(entry.status)}
        />
      )}

      {confirmDeleteContact && (
        <ConfirmSheet
          title={`Delete ${confirmDeleteContact.name}?`}
          body="They are removed from your Phone Book on every device. Their calls and texts stay where they are - only the saved name goes."
          options={[
            {
              label: "Delete contact",
              danger: true,
              run: () => void handleDeleteContact(confirmDeleteContact.id),
            },
          ]}
          onClose={() => setConfirmDeleteContact(null)}
        />
      )}

      {confirmDeleteChats && (
        <ConfirmSheet
          title={confirmDeleteChats.length === 1 ? "Delete this chat?" : `Delete ${confirmDeleteChats.length} chats?`}
          body="Every message in them is permanently removed from Twilio's records. The other people keep their own copies. This cannot be undone."
          options={[{ label: "Delete permanently", danger: true, run: () => void deleteChatsNow(confirmDeleteChats) }]}
          onClose={() => setConfirmDeleteChats(null)}
        />
      )}

      {confirmDelete && (
        <ConfirmSheet
          title={confirmDelete.length === 1 ? "Delete message?" : `Delete ${confirmDelete.length} messages?`}
          body="You can hide it just for you, or remove it from Twilio's records. Either way, the other person's phone keeps its own copy: a text message cannot be unsent."
          options={[
            { label: "Delete for me", detail: "Hides it on this screen only. It stays in Twilio.", run: () => deleteForMe(confirmDelete) },
            { label: "Delete permanently", detail: "Removes it from Twilio's records. This cannot be undone.", danger: true, run: () => void deletePermanently(confirmDelete) },
          ]}
          onClose={() => setConfirmDelete(null)}
        />
      )}

      {infoMessage && <MessageInfoDialog message={infoMessage} load={loadMessageInfo} onClose={() => setInfoMessage(null)} />}

      {starredOpen && (
        <StarredView
          starred={chatPrefs.prefs.starred}
          nameFor={(number) => nameForNumber(contacts, number)}
          onOpen={openStarred}
          onUnstar={(sid) => chatPrefs.unstarMany([sid])}
          onClose={() => setStarredOpen(false)}
        />
      )}

      {lockedChatsPinOpen && lockConfig && (
        <PinPromptSheet
          length={lockConfig.pin.length}
          title="Enter your PIN"
          initialWait={Math.max(0, Math.ceil((lockConfig.lockedUntil - Date.now()) / 1000))}
          onClose={() => setLockedChatsPinOpen(false)}
          onSubmit={async (pin) => {
            const res = await verifyPin(pin);
            if (res.ok) {
              setLockedChatsPinOpen(false);
              setShowLockedChats(true);
            }
            return res;
          }}
        />
      )}

      {deepLinkTarget && lockConfig && (
        <PinPromptSheet
          length={lockConfig.pin.length}
          title="Enter your PIN"
          initialWait={Math.max(0, Math.ceil((lockConfig.lockedUntil - Date.now()) / 1000))}
          onClose={() => setDeepLinkTarget(null)}
          onSubmit={async (pin) => {
            const res = await verifyPin(pin);
            if (res.ok) {
              const { number, text } = deepLinkTarget;
              setDeepLinkTarget(null);
              setMessageTo(number);
              setActiveTab("texts");
              setActiveThread(number);
              if (text) setTimeout(() => setMessageBody(text.slice(0, 1600)), 50);
            }
            return res;
          }}
        />
      )}

      {pinSetupOpen && (
        <PinSetupSheet
          title={pinSetupOpen === "change" ? "Change PIN" : "Set up a PIN"}
          onSet={(pin) => {
            void hashSecret(pin).then((hashed) => {
              const next: LockConfig = { pin: hashed, autoLockMinutes: lockConfig?.autoLockMinutes ?? 0, secret: lockConfig?.secret, failures: 0, lockedUntil: 0 };
              saveLock(signedInUsername, next);
              setLockConfig(next);
              setToast(pinSetupOpen === "change" ? "PIN changed" : "PIN set");
            });
          }}
          onClose={() => setPinSetupOpen(null)}
        />
      )}

      {secretSetupOpen && (
        <SecretSheet
          onSet={(word) => {
            if (!lockConfig) return;
            void hashSecret(word).then((hashed) => {
              const next: LockConfig = { ...lockConfig, secret: hashed };
              saveLock(signedInUsername, next);
              setLockConfig(next);
              setToast("Secret code set");
            });
          }}
          onClose={() => setSecretSetupOpen(false)}
        />
      )}

      {forwardItems !== null && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 backdrop-blur-sm animate-[fade-in_0.15s_ease-out] lg:items-center lg:p-6"
          onClick={() => setForwardItems(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Forward message"
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[80dvh] w-full flex-col overflow-hidden rounded-t-3xl border border-white/70 bg-white/95 shadow-[0_-20px_50px_-15px_rgba(15,23,42,0.4)] backdrop-blur-2xl animate-[slide-fade-in_0.2s_ease-out] dark:border-white/10 dark:bg-[#17181c]/95 lg:max-w-sm lg:rounded-3xl"
          >
            <div className="flex items-center justify-between px-4 pb-2 pt-4">
              <h2 className="text-lg font-semibold text-slate-900 dark:text-white">Forward to</h2>
              <button type="button" onClick={() => setForwardItems(null)} className={MINI_ICON_BUTTON_CLASS} aria-label="Close">
                <CloseIcon className="h-3.5 w-3.5" />
              </button>
            </div>
            <p className="mx-4 mb-2 truncate rounded-xl bg-slate-900/5 px-3 py-2 text-xs text-slate-500 dark:bg-white/5 dark:text-slate-400">{forwardItems.length > 1 ? `${forwardItems.length} messages` : forwardItems[0].text || "Attachment"}</p>
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
              {Array.from(new Set([...conversations.map((c) => c.number), ...contacts.map((c) => c.number)]))
                .filter((n) => n !== activeThread)
                .map((number) => {
                  const name = nameForNumber(contacts, number);
                  return (
                    <button
                      key={number}
                      type="button"
                      onClick={() => void forwardMessage(number, forwardItems)}
                      className="flex w-full items-center gap-3 rounded-2xl px-3 py-2.5 text-left transition-colors hover:bg-slate-900/5 dark:hover:bg-white/10"
                    >
                      <Avatar label={name ?? number} size="md" />
                      <span className="min-w-0">
                        <span className="block truncate text-[0.9375rem] font-semibold text-slate-800 dark:text-slate-100">{name ?? number}</span>
                        {name && <span className="block truncate text-xs text-slate-500 dark:text-slate-400">{number}</span>}
                      </span>
                    </button>
                  );
                })}
              {conversations.length + contacts.length === 0 && (
                <p className="p-6 text-center text-sm text-slate-400">No one to forward to yet.</p>
              )}
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div
          role="status"
          className="pointer-events-none fixed inset-x-0 bottom-24 z-[70] flex justify-center px-4 animate-[slide-fade-in_0.2s_ease-out] lg:bottom-8"
        >
          <p className="rounded-full bg-slate-900/90 px-4 py-2 text-sm font-medium text-white shadow-[0_10px_30px_-10px_rgba(0,0,0,0.6)] dark:bg-white/90 dark:text-slate-900">
            {toast}
          </p>
        </div>
      )}

      {settingsOpen && (
        <SettingsPanel
          settings={settings}
          onChange={(patch) => {
            playTap();
            updateSettings(patch);
          }}
          name={signedInLabel || signedInUsername}
          callerId={callerId}
          avatarUrl={avatarUrl}
          status={status}
          about={about}
          onEditProfile={() => {
            setSettingsOpen(false);
            setProfileOpen(true);
          }}
          onSignOut={handleSignOut}
          signOutDisabled={canHangUp}
          onClose={() => setSettingsOpen(false)}
          blocked={chatPrefs.prefs.blocked.map((number) => ({ number, name: nameForNumber(contacts, number) }))}
          dnd={dnd}
          dndBusy={dndBusy}
          onDndChange={(on) => void handleDndChange(on)}
          onUnblock={(number) => {
            void handleToggleBlock(number);
            setToast("Unblocked");
          }}
          onBackup={() => {
            const blob = new Blob([chatPrefs.exportBackup()], { type: "application/json" });
            const a = document.createElement("a");
            a.href = URL.createObjectURL(blob);
            a.download = `business-caller-backup-${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 4000);
            setToast("Backup saved");
          }}
          onRestore={(file) => {
            void file.text().then((text) => setToast(chatPrefs.importBackup(text) ? "Backup restored" : "That is not a Business Caller backup"));
          }}
          onPreviewSound={playMessageSound}
          lock={lockConfig}
          onSetupLock={() => setPinSetupOpen("create")}
          onChangePin={() => setPinSetupOpen("change")}
          onDisableLock={() => {
            saveLock(signedInUsername, null);
            setLockConfig(null);
            setAppLocked(false);
            setShowLockedChats(false);
            // Without a PIN there is no way left to prove you should see a
            // locked chat, so it would otherwise stay hidden with no way
            // back in - unlock them all rather than strand them.
            for (const number of chatPrefs.prefs.locked) chatPrefs.toggleLock(number);
            setToast("PIN turned off");
          }}
          onSetAutoLock={(minutes) => {
            if (!lockConfig) return;
            const next: LockConfig = { ...lockConfig, autoLockMinutes: minutes };
            saveLock(signedInUsername, next);
            setLockConfig(next);
          }}
          onSetupSecret={() => setSecretSetupOpen(true)}
          onClearSecret={() => {
            if (!lockConfig) return;
            const next: LockConfig = { ...lockConfig, secret: undefined };
            saveLock(signedInUsername, next);
            setLockConfig(next);
            setToast("Secret code removed");
          }}
          pushState={pushState}
          pushBusy={pushBusy}
          pushError={pushError}
          onTogglePush={(on) => void handleTogglePush(on)}
          onRequestNotifications={async () => {
            if (typeof Notification === "undefined") {
              setToast("This browser does not support notifications");
              return false;
            }
            const result = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
            if (result !== "granted") setToast("Notifications are blocked. Allow them in your browser's site settings.");
            return result === "granted";
          }}
        />
      )}

      {/* Profile panel */}
      {profileOpen && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm animate-[fade-in_0.2s_ease-out]">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="profile-title"
            className={`${CARD_CLASS} max-h-[calc(100dvh-2rem)] overflow-y-auto animate-[pop-in_0.25s_cubic-bezier(0.16,1,0.3,1)]`}
          >
            <div className="flex items-center justify-between">
              <h2 id="profile-title" className="text-lg font-semibold tracking-wide text-slate-900 dark:text-white">Profile</h2>
              <button type="button" onClick={() => setProfileOpen(false)} className={MINI_ICON_BUTTON_CLASS} aria-label="Close">
                <CloseIcon className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="mt-4 flex flex-col items-center">
              <div className="relative">
                <AvatarWithStatus label={signedInLabel || signedInUsername} photoUrl={avatarUrl} size="xl" status={status} />
                <button
                  type="button"
                  onClick={() => avatarInputRef.current?.click()}
                  disabled={avatarUploading}
                  className="absolute -bottom-1 -right-1 flex h-7 w-7 items-center justify-center rounded-full before:absolute before:-inset-2 before:content-[''] bg-gradient-to-b from-slate-800 to-slate-950 text-white shadow-[0_6px_16px_-6px_rgba(15,23,42,0.6)] transition-all hover:brightness-110 active:scale-90 disabled:opacity-50 dark:from-white dark:to-slate-100 dark:text-slate-900"
                  aria-label="Change photo"
                >
                  <CameraIcon className="h-3.5 w-3.5" />
                </button>
                <input
                  ref={avatarInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={handleAvatarFileChange}
                  className="hidden"
                />
              </div>
              <p className="mt-3 text-base font-medium text-slate-900 dark:text-white">{signedInLabel || signedInUsername}</p>
              <p className="text-xs text-slate-500 dark:text-slate-400">{callerId}</p>
              {status && (
                <p className="mt-1 max-w-full text-center text-sm text-slate-700 [overflow-wrap:anywhere] dark:text-slate-200">
                  {status.emoji} {status.text}
                </p>
              )}
              {avatarUploading && <p className="mt-1 text-xs text-slate-400 dark:text-slate-500">Uploading…</p>}
              {avatarError && <p className={`mt-1 ${COMPACT_ERROR_CLASS}`}>{avatarError}</p>}
              {avatarUrl && !avatarUploading && (
                <button
                  type="button"
                  onClick={handleRemoveAvatar}
                  className="mt-1 text-xs font-medium text-[#C0272D] dark:text-[#ff6b72] hover:underline"
                >
                  Remove photo
                </button>
              )}

              <p className="mt-4 text-xs font-medium text-slate-500 dark:text-slate-400">Or pick an avatar</p>
              {/* Wraps (rather than relying on exact-fit math) so the glow
                  rings never spill past the card's rounded edge on narrow
                  screens, where this card is well under max-w-sm wide. */}
              <div className="mt-2 flex flex-wrap justify-center gap-x-3 gap-y-2 px-2">
                {Array.from({ length: PRESET_COUNT }, (_, i) => (
                  <button
                    key={i}
                    type="button"
                    onClick={() => handleChoosePreset(i)}
                    disabled={avatarUploading}
                    className={`shrink-0 rounded-full transition-all active:scale-90 disabled:opacity-50 ${
                      avatarUrl === `preset:${i}` ? "ring-2 ring-[#C0272D] ring-offset-2 ring-offset-white dark:ring-offset-[#0c0d10]" : ""
                    }`}
                    aria-label={`Preset avatar ${i + 1}`}
                  >
                    <Avatar label="" photoUrl={`preset:${i}`} size="md" />
                  </button>
                ))}
              </div>
            </div>

            <div className="mt-5 border-t border-slate-900/5 pt-4 dark:border-white/5">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Status</p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {STATUS_PRESETS.map((preset) => {
                  const active = status?.text === preset.text && status?.emoji === preset.emoji;
                  return (
                    <button
                      key={preset.text}
                      type="button"
                      onClick={() => {
                        playTap();
                        void saveProfile({ status: active ? null : preset });
                      }}
                      aria-pressed={active}
                      className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-all active:scale-95 ${
                        active
                          ? "border-transparent bg-gradient-to-b from-[#e0555c] to-[#C0272D] text-white shadow-[0_6px_14px_-6px_rgba(192,39,45,0.7)]"
                          : "border-slate-900/10 bg-white/60 text-slate-700 hover:bg-white dark:border-white/10 dark:bg-white/5 dark:text-slate-200 dark:hover:bg-white/10"
                      }`}
                    >
                      {preset.emoji} {preset.text}
                    </button>
                  );
                })}
              </div>
              <form
                className="mt-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  const text = customStatusText.trim();
                  if (!text) return;
                  playTap();
                  void saveProfile({ status: { emoji: customStatusEmoji, text } });
                  setCustomStatusText("");
                }}
              >
                <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Status emoji">
                  {MOOD_EMOJIS.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      role="radio"
                      aria-checked={customStatusEmoji === emoji}
                      aria-label={`Use ${emoji}`}
                      onClick={() => setCustomStatusEmoji(emoji)}
                      className={`flex h-8 w-8 items-center justify-center rounded-full text-base transition-all active:scale-90 ${
                        customStatusEmoji === emoji ? "bg-[#C0272D]/15 ring-2 ring-[#C0272D]" : "hover:bg-slate-900/5 dark:hover:bg-white/10"
                      }`}
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
                <div className="mt-2 flex gap-2">
                  <input
                    value={customStatusText}
                    onChange={(e) => setCustomStatusText(e.target.value)}
                    maxLength={MAX_STATUS_TEXT_LENGTH}
                    placeholder="Or write your own status"
                    className={`flex-1 ${COMPACT_INPUT_CLASS}`}
                    aria-label="Custom status"
                  />
                  <button type="submit" disabled={!customStatusText.trim()} className={`${MINI_ICON_BUTTON_CLASS} !h-9 !w-auto px-3 text-xs font-semibold disabled:opacity-40`}>
                    Set
                  </button>
                </div>
              </form>
              {status && (
                <button
                  type="button"
                  onClick={() => void saveProfile({ status: null })}
                  className="mt-2 text-xs font-medium text-[#C0272D] dark:text-[#ff6b72] hover:underline"
                >
                  Clear status
                </button>
              )}

              <p className="mt-4 text-xs font-medium text-slate-500 dark:text-slate-400">About</p>
              <div className="relative mt-2">
                <input
                  value={aboutDraft ?? about}
                  onChange={(e) => setAboutDraft(e.target.value)}
                  onBlur={() => {
                    if (aboutDraft !== null && aboutDraft.trim() !== about) void saveProfile({ about: aboutDraft });
                    setAboutDraft(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.currentTarget.blur();
                  }}
                  maxLength={MAX_ABOUT_LENGTH}
                  placeholder="Add a short about line"
                  className={COMPACT_INPUT_CLASS}
                  aria-label="About"
                />
                <span className="pointer-events-none absolute -top-4 right-1 text-[0.625rem] text-slate-400">
                  {(aboutDraft ?? about).length}/{MAX_ABOUT_LENGTH}
                </span>
              </div>
              {profileSaveError && <p className={`mt-1.5 ${COMPACT_ERROR_CLASS}`}>{profileSaveError}</p>}
            </div>

            {biometricSupported && (
              <div className="mt-5 border-t border-slate-900/5 pt-4 dark:border-white/5">
                <div className="flex items-center justify-between">
                  <p className="flex items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">
                    <FingerprintIcon className="h-3.5 w-3.5" />
                    Face ID / Touch ID
                  </p>
                  <button
                    type="button"
                    onClick={handleEnableBiometric}
                    disabled={registeringDevice}
                    className="text-xs font-medium text-[#C0272D] dark:text-[#ff6b72] hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {registeringDevice ? "Adding…" : "+ Add this device"}
                  </button>
                </div>
                {deviceSetupMessage && (
                  <p className="mt-1.5 text-[0.6875rem] text-slate-500 dark:text-slate-400">{deviceSetupMessage}</p>
                )}
                {devices.length > 0 && (
                  <div className="mt-2 space-y-1.5">
                    {devices.map((d) => (
                      <div
                        key={d.id}
                        className="flex items-center justify-between rounded-lg bg-slate-900/5 px-2.5 py-1.5 text-xs dark:bg-white/5"
                      >
                        <span className="truncate text-slate-600 dark:text-slate-300">{d.deviceLabel}</span>
                        <button
                          type="button"
                          onClick={() => handleRemoveDevice(d.id, d.deviceLabel)}
                          className="shrink-0 text-slate-400 transition-colors hover:text-[#C0272D] dark:hover:text-[#ff6b72]"
                          aria-label={`Remove ${d.deviceLabel}`}
                        >
                          <TrashIcon className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={() => {
                playTap();
                setProfileOpen(false);
                setSettingsOpen(true);
              }}
              className={`${SMALL_BUTTON_CLASS} mt-5`}
            >
              Settings
            </button>

            <button
              type="button"
              onClick={handleSignOut}
              disabled={canHangUp}
              className={`${SMALL_BUTTON_CLASS} mt-2 !bg-none !bg-transparent !text-[#C0272D] dark:!text-[#ff6b72] !shadow-none disabled:cursor-not-allowed disabled:opacity-40`}
            >
              Sign out
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
