"use client";

import { Avatar } from "./Avatar";
import { ChevronRightIcon, CloseIcon } from "./icons";
import type { Settings, ThemeSetting, TextSizeSetting, WallpaperSetting, BubbleTheme, MessageSound } from "@/lib/settings";
import { prettyPhone } from "@/lib/phone";
import type { LockConfig } from "@/lib/lock";
import type { PushState } from "@/lib/notifications";

export interface ProfileStatusValue {
  emoji: string;
  text: string;
}

const SECTION_CLASS =
  "rounded-2xl bg-surface p-4";

const LABEL_CLASS = "text-base font-semibold text-ink";



export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex gap-1 rounded-xl bg-raised p-1">
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(o.value)}
            className={`min-w-0 flex-1 rounded-lg px-1 py-2 text-[0.8125rem] font-semibold transition-colors active:opacity-70 ${
              active
                ? "bg-ink text-surface"
                : "text-ink-2 hover:bg-line"
            }`}
          >
            <span className="block truncate">{o.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export function Toggle({
  label,
  hint,
  checked,
  onChange,
  disabled = false,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Used while a change is in flight, or when the browser has blocked it. */
  disabled?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-3 py-2">
      <div className="min-w-0">
        <p className="text-sm font-medium text-ink">{label}</p>
        {hint && <p className="mt-0.5 text-xs text-ink-3">{hint}</p>}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        onClick={() => onChange(!checked)}
        disabled={disabled}
        className={`relative h-7 w-12 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
          checked ? "bg-ink" : "bg-ink-3/45"
        }`}
      >
        <span
          className={`absolute top-0.5 h-6 w-6 rounded-full bg-surface transition-[left] ${
            checked ? "left-[1.375rem]" : "left-0.5"
          }`}
        />
      </button>
    </div>
  );
}

const WALLPAPER_SWATCHES: { value: WallpaperSetting; label: string; className: string }[] = [
  {
    value: "dots",
    label: "Dots",
    className:
      "bg-ground bg-[radial-gradient(circle_at_3px_3px,var(--ink-3)_0.9px,transparent_1.2px)] [background-size:12px_12px]",
  },
  {
    value: "blush",
    label: "Blush",
    className: "bg-brand-soft",
  },
  { value: "plain", label: "Plain", className: "bg-ground" },
];

export function SettingsPanel({
  settings,
  onChange,
  name,
  callerId,
  avatarUrl,
  status,
  about,
  onEditProfile,
  onSignOut,
  signOutDisabled,
  onClose,
  blocked,
  onUnblock,
  dnd,
  dndBusy,
  onDndChange,
  onBackup,
  onRestore,
  onPreviewSound,
  onRequestNotifications,
  pushState,
  pushBusy,
  pushError,
  onTogglePush,
  lock,
  onSetupLock,
  onChangePin,
  onDisableLock,
  onSetAutoLock,
  onSetupSecret,
  onClearSecret,
}: {
  settings: Settings;
  onChange: (patch: Partial<Settings>) => void;
  name: string;
  callerId: string;
  avatarUrl?: string;
  status?: ProfileStatusValue;
  about?: string;
  onEditProfile: () => void;
  onSignOut: () => void;
  signOutDisabled: boolean;
  onClose: () => void;
  blocked: { number: string; name?: string }[];
  onUnblock: (number: string) => void;
  /** Do Not Disturb, stored server-side so the call webhook can honour it. */
  dnd: boolean;
  dndBusy: boolean;
  onDndChange: (on: boolean) => void;
  onBackup: () => void;
  onRestore: (file: File) => void;
  onPreviewSound: (sound: MessageSound) => void;
  /** Asks the browser for notification permission; resolves to whether it was granted. */
  onRequestNotifications: () => Promise<boolean>;
  /** Whether this browser is signed up for push, and how to change that. */
  pushState: PushState;
  pushBusy: boolean;
  pushError: string | null;
  onTogglePush: (on: boolean) => void;
  lock: LockConfig | null;
  onSetupLock: () => void;
  onChangePin: () => void;
  onDisableLock: () => void;
  onSetAutoLock: (minutes: number) => void;
  onSetupSecret: () => void;
  onClearSecret: () => void;
}) {
  const themeOptions: { value: ThemeSetting; label: string }[] = [
    { value: "system", label: "System" },
    { value: "light", label: "Light" },
    { value: "dark", label: "Dark" },
  ];
  const sizeOptions: { value: TextSizeSetting; label: string }[] = [
    { value: "small", label: "Small" },
    { value: "medium", label: "Medium" },
    { value: "large", label: "Large" },
    { value: "xlarge", label: "Extra large" },
  ];

  return (
    <div
      className="fixed inset-0 z-40 flex items-stretch justify-center bg-black/40 animate-[fade-in_0.2s_ease-out] lg:items-center lg:p-6"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full flex-col overflow-hidden bg-ground animate-[chat-in_0.22s_ease-out] lg:h-auto lg:max-h-[calc(100dvh-3rem)] lg:max-w-md lg:rounded-3xl lg:border lg:border-line lg:animate-[pop-in_0.25s_cubic-bezier(0.16,1,0.3,1)]"
      >
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-4 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))] lg:pt-4">
          <h2 className="title-wide text-[1.625rem] leading-tight text-ink">Settings</h2>
          <button
            type="button"
            onClick={onClose}
            className="flex h-10 w-10 items-center justify-center rounded-full text-ink-2 transition-colors active:opacity-70 active:bg-raised"
            aria-label="Close settings"
          >
            <CloseIcon className="h-5 w-5" />
          </button>
        </header>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 py-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={onEditProfile}
            className={`${SECTION_CLASS} flex w-full items-center gap-3 text-left transition-colors active:opacity-70`}
          >
            <Avatar label={name} photoUrl={avatarUrl} size="xl" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-base font-semibold text-ink">{name}</span>
              <span className="block truncate text-sm text-ink-2">
                {status ? `${status.emoji} ${status.text}`.trim() : "Set your status"}
              </span>
              <span className="block truncate text-xs text-ink-3">{about || prettyPhone(callerId)}</span>
            </span>
            <ChevronRightIcon className="h-5 w-5 shrink-0 text-ink-3" />
          </button>

          <section className={SECTION_CLASS} aria-label="Appearance">
            <p className={LABEL_CLASS}>Appearance</p>

            <p className="mt-3 text-sm font-medium text-ink">Theme</p>
            <div className="mt-2">
              <Segmented label="Theme" value={settings.theme} options={themeOptions} onChange={(theme) => onChange({ theme })} />
            </div>

            <p className="mt-4 text-sm font-medium text-ink">Text size</p>
            <div className="mt-2">
              <Segmented label="Text size" value={settings.textSize} options={sizeOptions} onChange={(textSize) => onChange({ textSize })} />
            </div>

            <p className="mt-4 text-sm font-medium text-ink">Chat wallpaper</p>
            <div className="mt-2 grid grid-cols-3 gap-2" role="radiogroup" aria-label="Chat wallpaper">
              {WALLPAPER_SWATCHES.map((w) => {
                const active = settings.wallpaper === w.value;
                return (
                  <button
                    key={w.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-label={`${w.label} wallpaper`}
                    onClick={() => onChange({ wallpaper: w.value })}
                    className={`flex flex-col items-center gap-1.5 rounded-2xl p-1.5 transition-colors active:opacity-70 ${
                      active ? "ring-2 ring-ink" : ""
                    }`}
                  >
                    <span className={`block h-14 w-full rounded-xl border border-line ${w.className}`} />
                    <span className="text-xs font-medium text-ink-2">{w.label}</span>
                  </button>
                );
              })}
            </div>


            <p className="mt-4 text-sm font-medium text-ink">Bubble colour</p>
            <div className="mt-2 grid grid-cols-4 gap-2" role="radiogroup" aria-label="Bubble colour">
              {(
                [
                  ["crimson", "Crimson", "bg-[#b8262c]"],
                  ["wine", "Wine", "bg-[#6b1a28]"],
                  ["charcoal", "Charcoal", "bg-[#454b57]"],
                  ["black", "Black", "bg-[#1c1d22]"],
                ] as [BubbleTheme, string, string][]
              ).map(([value, label, colour]) => {
                const active = settings.bubbleTheme === value;
                return (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-label={`${label} bubbles`}
                    onClick={() => onChange({ bubbleTheme: value })}
                    className={`flex flex-col items-center gap-1.5 rounded-2xl p-1.5 transition-colors active:opacity-70 ${active ? "ring-2 ring-ink" : ""}`}
                  >
                    <span className={`block h-9 w-full rounded-xl ${colour}`} />
                    <span className="text-xs font-medium text-ink-2">{label}</span>
                  </button>
                );
              })}
            </div>

            <div className="chat-wallpaper mt-4 space-y-1.5 rounded-2xl border border-line p-3" aria-hidden>
              <div className="flex justify-start">
                <p className="max-w-[80%] rounded-2xl rounded-tl-none bubble-in px-3 py-1.5 text-[0.9375rem] leading-snug text-ink">
                  This is how your messages look.
                </p>
              </div>
              <div className="flex justify-end">
                <p className="max-w-[80%] rounded-2xl rounded-tr-none bubble-out px-3 py-1.5 text-[0.9375rem] leading-snug">
                  Looks great to me.
                </p>
              </div>
            </div>
          </section>

          <section className={SECTION_CLASS} aria-label="Chats">
            <p className={LABEL_CLASS}>Chats</p>
            <div className="mt-1">
              <Toggle
                label="Enter is send"
                hint="On a computer keyboard, Enter sends and Shift+Enter starts a new line."
                checked={settings.enterToSend}
                onChange={(enterToSend) => onChange({ enterToSend })}
              />
              <Toggle
                label="Send reactions as a text"
                hint="Your emoji reaction is also texted to the other person. Each one is a normal SMS and is billed as one."
                checked={settings.reactionsAsText}
                onChange={(reactionsAsText) => onChange({ reactionsAsText })}
              />
            </div>
          </section>

          <section className={SECTION_CLASS} aria-label="Media">
            <p className={LABEL_CLASS}>Media</p>
            <div className="mt-1">
              <Toggle
                label="Auto-download media"
                hint="Load photos, videos and voice notes as soon as a chat opens. Turn off to tap each one to load it and save data."
                checked={settings.autoDownload}
                onChange={(autoDownload) => onChange({ autoDownload })}
              />
            </div>
          </section>

          <section className={SECTION_CLASS} aria-label="Notifications">
            <p className={LABEL_CLASS}>Notifications</p>
            <p className="mt-3 text-sm font-medium text-ink">Message sound</p>
            <div className="mt-2">
              <Segmented
                label="Message sound"
                value={settings.messageSound}
                options={[
                  { value: "chime", label: "Chime" },
                  { value: "pop", label: "Pop" },
                  { value: "bell", label: "Bell" },
                  { value: "off", label: "Off" },
                ]}
                onChange={(messageSound) => {
                  onChange({ messageSound });
                  onPreviewSound(messageSound);
                }}
              />
            </div>
            {/* The one that works with the app shut. Everything below it
                only fires while a tab is open, which is no use when a call
                is coming in and nobody is looking at the dialer. */}
            <div className="mt-4 rounded-xl bg-raised px-3 py-2">
              {pushState === "needs-install" ? (
                <>
                  <p className="text-sm font-semibold text-ink">Alerts when the app is closed</p>
                  <p className="mt-1 text-xs leading-relaxed text-ink-2">
                    On iPhone and iPad this needs the app on your Home Screen first. Tap the Share button in Safari, choose{" "}
                    <span className="font-semibold">Add to Home Screen</span>, then open Business Caller from there and come
                    back to this setting.
                  </p>
                </>
              ) : pushState === "unsupported" ? (
                <>
                  <p className="text-sm font-semibold text-ink">Alerts when the app is closed</p>
                  <p className="mt-1 text-xs leading-relaxed text-ink-2">
                    This browser can&apos;t do it. Chrome or Edge on Android and desktop can, and so can an iPhone once the app
                    is on the Home Screen.
                  </p>
                </>
              ) : (
                <Toggle
                  label="Alerts when the app is closed"
                  hint="Shows who is calling, and who texted, even with every tab shut. This is the one that tells you the number before you pick up."
                  checked={pushState === "on"}
                  disabled={pushBusy || pushState === "denied"}
                  onChange={(on) => onTogglePush(on)}
                />
              )}
              {pushState === "denied" && (
                <p className="mt-1 text-xs font-medium text-ink">
                  Notifications are blocked for this site. Allow them in your browser settings, then turn this on.
                </p>
              )}
              {pushError && <p className="mt-1 text-xs text-brand-text">{pushError}</p>}
            </div>

            <div className="mt-2 divide-y divide-line">
              <Toggle
                label="Desktop notifications"
                hint="A pop-up for a new text while this tab is in the background. It only works while the page is open."
                checked={settings.desktopNotifications}
                onChange={async (on) => {
                  if (!on) return onChange({ desktopNotifications: false });
                  onChange({ desktopNotifications: await onRequestNotifications() });
                }}
              />
              <Toggle
                label="Show message text"
                hint="Off shows just &quot;New message&quot; in a notification."
                checked={settings.notifyPreview}
                onChange={(notifyPreview) => onChange({ notifyPreview })}
              />
            </div>
          </section>

          <section className={SECTION_CLASS} aria-label="Sounds and haptics">
            <p className={LABEL_CLASS}>Sounds and haptics</p>
            <div className="mt-1 divide-y divide-line">
              <Toggle label="Tap sounds" checked={settings.sounds} onChange={(sounds) => onChange({ sounds })} />
              <Toggle
                label="Vibration"
                hint="Works on Android. iPhones do not allow web apps to vibrate."
                checked={settings.haptics}
                onChange={(haptics) => onChange({ haptics })}
              />
            </div>
          </section>

          <section className={SECTION_CLASS} aria-label="Do not disturb">
            <p className={LABEL_CLASS}>Do not disturb</p>
            <div className="mt-1">
              <Toggle
                label="Turn away incoming calls"
                hint="Callers hear an engaged tone instead of ringing you, your phone or the dialer. Texts still arrive. This applies everywhere, not just on this device."
                checked={dnd}
                disabled={dndBusy}
                onChange={(on) => onDndChange(on)}
              />
            </div>
          </section>

          <section className={SECTION_CLASS} aria-label="Privacy">
            <p className={LABEL_CLASS}>Privacy</p>
            <p className="mt-3 text-sm font-medium text-ink">Blocked contacts</p>

            {blocked.length === 0 ? (
              <p className="mt-1 text-xs text-ink-3">No one is blocked. Block someone from their chat menu.</p>
            ) : (
              <ul className="mt-2 space-y-1.5">
                {blocked.map((b) => (
                  <li key={b.number} className="flex items-center justify-between gap-2 rounded-xl bg-raised px-3 py-2">
                    <span className="min-w-0 truncate text-sm text-ink">{b.name ?? prettyPhone(b.number)}</span>
                    <button type="button" onClick={() => onUnblock(b.number)} className="shrink-0 text-xs font-semibold text-brand-text" aria-label={`Unblock ${b.name ?? b.number}`}>
                      Unblock
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-3 text-xs leading-relaxed text-ink-3">
              A blocked number can&apos;t get through: their calls are turned away before anything rings, and their texts never notify you. The block
              applies on every device you sign in from. Their texts do still reach your number inside Twilio, which no setting can prevent.
            </p>
          
            <p className="mt-4 text-sm font-medium text-ink">App lock</p>
            {lock ? (
              <>
                <p className="mt-1 text-xs text-ink-3">A PIN protects Business Caller on this device. It is checked here, not sent anywhere.</p>
                <div className="mt-2 flex gap-2">
                  <button type="button" onClick={onChangePin} className="flex-1 rounded-xl bg-raised py-2 text-xs font-semibold text-ink active:opacity-70">
                    Change PIN
                  </button>
                  <button type="button" onClick={onDisableLock} className="flex-1 rounded-xl bg-raised py-2 text-xs font-semibold text-brand-text active:opacity-70">
                    Turn off
                  </button>
                </div>
                <p className="mt-3 text-sm font-medium text-ink">Lock again after</p>
                <div className="mt-2">
                  <Segmented
                    label="Lock again after"
                    value={String(lock.autoLockMinutes)}
                    options={[
                      { value: "0", label: "Manually" },
                      { value: "1", label: "1 min" },
                      { value: "15", label: "15 min" },
                      { value: "60", label: "1 hour" },
                    ]}
                    onChange={(v) => onSetAutoLock(Number(v))}
                  />
                </div>
                <div className="mt-3 flex items-center justify-between gap-2">
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-ink">Secret code</span>
                    <span className="block text-xs text-ink-3">Type it in the Texts search box to reveal locked chats.</span>
                  </span>
                  <button type="button" onClick={lock.secret ? onClearSecret : onSetupSecret} className="shrink-0 text-xs font-semibold text-brand-text">
                    {lock.secret ? "Remove" : "Set up"}
                  </button>
                </div>
              </>
            ) : (
              <button type="button" onClick={onSetupLock} className="mt-2 w-full rounded-xl bg-raised py-2.5 text-sm font-semibold text-ink active:opacity-70">
                Set up a PIN
              </button>
            )}
          </section>

          <section className={SECTION_CLASS} aria-label="Backup">
            <p className={LABEL_CLASS}>Backup</p>
            <p className="mt-2 text-xs leading-relaxed text-ink-3">
              Your texts already live in Twilio. This saves the rest (pins, stars, favourites, labels, drafts and so on) so you can move them to another phone or computer.
            </p>
            <div className="mt-3 flex gap-2">
              <button type="button" onClick={onBackup} className="flex-1 rounded-xl bg-raised py-2.5 text-sm font-semibold text-ink active:opacity-70">
                Back up
              </button>
              <label className="flex flex-1 cursor-pointer items-center justify-center rounded-xl bg-raised py-2.5 text-sm font-semibold text-ink active:opacity-70">
                Restore
                <input
                  type="file"
                  accept="application/json,.json"
                  className="hidden"
                  aria-label="Restore a backup file"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = "";
                    if (f) onRestore(f);
                  }}
                />
              </label>
            </div>
          </section>

          <button
            type="button"
            onClick={onSignOut}
            disabled={signOutDisabled}
            className={`${SECTION_CLASS} w-full py-3 text-center text-sm font-semibold text-brand-text transition-colors active:opacity-70 disabled:cursor-not-allowed disabled:opacity-40`}
          >
            Sign out
          </button>

          <p className="pb-2 text-center text-xs text-ink-3">Business Caller by Ethixweb</p>
        </div>
      </div>
    </div>
  );
}
