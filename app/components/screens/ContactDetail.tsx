"use client";

import { useState } from "react";
import { Avatar } from "../Avatar";
import { ArrowLeftIcon, MessageIcon, PencilIcon, PhoneIcon, PlusIcon, TrashIcon } from "../icons";
import { allNumbers, type Contact, type ContactNumber } from "@/lib/contacts";
import { isValidE164, normalizePhoneNumber, prettyPhone } from "@/lib/phone";
import type { CallLogEntry } from "@/lib/callLog";

// One person's page: everything known about them, and the things you'd want
// to do next.
//
// Before this, a contact was three fields in a list row with no way to open
// it and no way to edit it - a typo meant deleting and re-adding, and there
// was nowhere to note a gate code or a second number. The Phone Book had
// one contact in it across the whole team, which is what that friction
// looks like.

const LABEL_OPTIONS = ["Mobile", "Work", "Home", "Other"];

export interface ContactDetailProps {
  contact: Contact;
  /** That person's calls, newest first - already filtered by the caller. */
  calls: CallLogEntry[];
  onClose: () => void;
  onCall: (number: string) => void;
  onMessage: (number: string) => void;
  onSave: (contact: Contact) => void;
  onDelete: (contact: Contact) => void;
  /** Renders a call's status line, so this matches the Calls tab exactly. */
  statusLabel: (entry: CallLogEntry) => string;
  relativeDay: (at: number) => string;
  isMissed: (entry: CallLogEntry) => boolean;
}

const FIELD_CLASS =
  "w-full rounded-xl border border-transparent bg-field px-3.5 py-2.5 text-[0.9375rem] text-ink outline-none transition-colors placeholder:text-ink-3 focus:border-ink focus:bg-surface";

const ACTION_CLASS =
  "flex h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-raised text-[0.9375rem] font-semibold text-ink transition-colors hover:bg-line active:bg-line";

export function ContactDetail({
  contact,
  calls,
  onClose,
  onCall,
  onMessage,
  onSave,
  onDelete,
  statusLabel,
  relativeDay,
  isMissed,
}: ContactDetailProps) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(contact.name);
  const [company, setCompany] = useState(contact.company ?? "");
  const [notes, setNotes] = useState(contact.notes ?? "");
  const [primary, setPrimary] = useState(contact.number);
  const [extras, setExtras] = useState<ContactNumber[]>(contact.extraNumbers ?? []);
  const [error, setError] = useState<string | null>(null);

  const numbers = allNumbers(contact);

  function startEditing() {
    setName(contact.name);
    setCompany(contact.company ?? "");
    setNotes(contact.notes ?? "");
    setPrimary(contact.number);
    setExtras(contact.extraNumbers ?? []);
    setError(null);
    setEditing(true);
  }

  function save() {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Enter a name.");
      return;
    }
    const normalizedPrimary = normalizePhoneNumber(primary);
    if (!isValidE164(normalizedPrimary)) {
      setError("The main number needs to be in international format, e.g. +12065551234");
      return;
    }
    // A half-typed extra number is dropped rather than refused: the row is
    // optional, and failing the whole save over a blank one is worse than
    // quietly leaving it out.
    const cleanedExtras: ContactNumber[] = [];
    for (const entry of extras) {
      const normalized = normalizePhoneNumber(entry.number);
      if (!entry.number.trim()) continue;
      if (!isValidE164(normalized)) {
        setError(`"${entry.number}" is not a valid number. Use international format, e.g. +12065551234`);
        return;
      }
      // The same number twice would list it twice here and tell the lookup
      // nothing new, so refuse it rather than save a contact that looks broken.
      if (normalized === normalizedPrimary || cleanedExtras.some((n) => n.number === normalized)) {
        setError(`${normalized} is already on this contact.`);
        return;
      }
      cleanedExtras.push({ label: entry.label || "Other", number: normalized });
    }

    onSave({
      ...contact,
      name: trimmedName,
      number: normalizedPrimary,
      ...(cleanedExtras.length ? { extraNumbers: cleanedExtras } : { extraNumbers: undefined }),
      ...(notes.trim() ? { notes: notes.trim() } : { notes: undefined }),
      ...(company.trim() ? { company: company.trim() } : { company: undefined }),
    });
    setEditing(false);
  }

  return (
    <div className="fixed inset-0 z-50 flex flex-col overflow-hidden bg-surface animate-[chat-in_0.22s_ease-out]">
      <header className="flex shrink-0 items-center gap-1 border-b border-line px-2 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))]">
        <button
          type="button"
          onClick={onClose}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-ink-2 transition-colors active:opacity-70 active:bg-raised"
          aria-label="Back"
        >
          <ArrowLeftIcon className="h-5 w-5" />
        </button>
        <p className="min-w-0 flex-1 truncate pl-1 text-base font-semibold text-ink">
          {editing ? "Edit contact" : "Contact"}
        </p>
        {!editing && (
          <>
            <button
              type="button"
              onClick={startEditing}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-ink-2 transition-colors active:opacity-70 active:bg-raised"
              aria-label="Edit contact"
            >
              <PencilIcon className="h-4.5 w-4.5" />
            </button>
            <button
              type="button"
              onClick={() => onDelete(contact)}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-brand-text transition-colors active:opacity-70 active:bg-raised"
              aria-label="Delete contact"
            >
              <TrashIcon className="h-4.5 w-4.5" />
            </button>
          </>
        )}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-5">
        <div className="flex flex-col items-center text-center">
          <Avatar label={name || contact.name} size="xl" />
          {editing ? (
            <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Name" className={`${FIELD_CLASS} mt-4 text-center text-lg font-semibold`} />
          ) : (
            <h2 className="title-wide mt-3 text-2xl text-ink">{contact.name}</h2>
          )}
          {!editing && contact.company && (
            <p className="mt-0.5 text-sm text-ink-3">{contact.company}</p>
          )}
        </div>

        {!editing && (
          <div className="mt-6 flex gap-2">
            <button type="button" onClick={() => onCall(contact.number)} className={ACTION_CLASS}>
              <PhoneIcon className="h-5 w-5" />
              Call
            </button>
            <button type="button" onClick={() => onMessage(contact.number)} className={ACTION_CLASS}>
              <MessageIcon className="h-5 w-5" />
              Text
            </button>
          </div>
        )}

        {editing ? (
          <div className="mt-6 space-y-3">
            <div>
              <p className="mb-1.5 text-xs font-semibold text-ink-3">Main number</p>
              <input value={primary} onChange={(e) => setPrimary(e.target.value)} inputMode="tel" aria-label="Main number" className={FIELD_CLASS} />
            </div>

            {extras.map((entry, i) => (
              <div key={i} className="flex gap-2">
                <select
                  value={entry.label}
                  onChange={(e) => setExtras(extras.map((x, j) => (i === j ? { ...x, label: e.target.value } : x)))}
                  aria-label="Number label"
                  className={`${FIELD_CLASS} w-28 shrink-0`}
                >
                  {LABEL_OPTIONS.map((l) => (
                    <option key={l} value={l}>
                      {l}
                    </option>
                  ))}
                </select>
                <input
                  value={entry.number}
                  onChange={(e) => setExtras(extras.map((x, j) => (i === j ? { ...x, number: e.target.value } : x)))}
                  inputMode="tel"
                  placeholder="+1 555 123 4567"
                  aria-label={`${entry.label} number`}
                  className={FIELD_CLASS}
                />
                <button
                  type="button"
                  onClick={() => setExtras(extras.filter((_, j) => j !== i))}
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl text-ink-3 transition-colors active:opacity-70"
                  aria-label="Remove this number"
                >
                  <TrashIcon className="h-4 w-4" />
                </button>
              </div>
            ))}

            <button
              type="button"
              onClick={() => setExtras([...extras, { label: "Work", number: "" }])}
              className="flex items-center gap-1.5 rounded-lg border border-line bg-raised px-3 py-1.5 text-xs font-semibold text-ink-2 transition-colors active:opacity-70"
            >
              <PlusIcon className="h-3.5 w-3.5" />
              Add another number
            </button>

            <div>
              <p className="mb-1.5 text-xs font-semibold text-ink-3">Company</p>
              <input value={company} onChange={(e) => setCompany(e.target.value)} placeholder="Optional" aria-label="Company" className={FIELD_CLASS} />
            </div>
            <div>
              <p className="mb-1.5 text-xs font-semibold text-ink-3">Notes</p>
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={3}
                placeholder="Gate code, unit number, who referred them…"
                aria-label="Notes"
                className={`${FIELD_CLASS} resize-none`}
              />
            </div>

            {error && <p className="text-sm text-brand-text">{error}</p>}

            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  setEditing(false);
                  setError(null);
                }}
                className="flex-1 rounded-xl bg-raised py-3 text-sm font-semibold text-ink transition-colors hover:bg-line active:bg-line"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={save}
                className="flex-1 rounded-xl bg-brand py-3 text-sm font-semibold text-white transition-colors active:opacity-70"
              >
                Save
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="mt-6 border-t border-line">
              {numbers.map((entry, i) => (
                <div
                  key={`${entry.number}-${i}`}
                  className="flex items-center gap-2 border-b border-line py-3"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-xs text-ink-3">{entry.label}</p>
                    <p className="truncate text-[0.9375rem] tabular-nums text-ink">{prettyPhone(entry.number)}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onCall(entry.number)}
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-ink-2 transition-colors hover:bg-raised active:bg-raised"
                    aria-label={`Call ${prettyPhone(entry.number)}`}
                  >
                    <PhoneIcon className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onMessage(entry.number)}
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-ink-2 transition-colors hover:bg-raised active:bg-raised"
                    aria-label={`Text ${prettyPhone(entry.number)}`}
                  >
                    <MessageIcon className="h-4 w-4" />
                  </button>
                </div>
              ))}
            </div>

            {contact.notes && (
              <div className="border-b border-line py-3">
                <p className="text-xs font-semibold text-ink-3">Notes</p>
                <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-ink-2">{contact.notes}</p>
              </div>
            )}

            <div className="mt-7">
              <p className="text-base font-semibold text-ink">Recent calls</p>
              {calls.length === 0 ? (
                <p className="mt-2 text-sm text-ink-3">No calls with this person yet.</p>
              ) : (
                <div className="mt-1">
                  {calls.slice(0, 15).map((entry) => (
                    <div
                      key={entry.sid}
                      className="flex items-center justify-between gap-3 border-b border-line py-2.5"
                    >
                      <p
                        className={`min-w-0 flex-1 truncate text-[0.8125rem] ${
                          isMissed(entry) ? "text-brand-text" : "text-ink-2"
                        }`}
                      >
                        {statusLabel(entry)}
                      </p>
                      <span className="shrink-0 text-[0.8125rem] text-ink-3">{relativeDay(entry.at)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
