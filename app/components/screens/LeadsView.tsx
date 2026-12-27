"use client";

import { LoadFailed } from "../LoadFailed";
import { ListPlaceholder } from "../ListPlaceholder";
import { ProgressiveRows } from "../ProgressiveRows";
import { MapPinIcon, MessageIcon, PhoneIcon, SearchIcon } from "../icons";
import { numberMatches } from "@/lib/contacts";
import { prettyPhone } from "@/lib/phone";
import { isUnreadLead, mapLink, unreadUrgentCount, type Lead, type LeadPriority } from "@/lib/leads";

// The day's new work, as a list of jobs rather than a chat thread.
//
// These summaries have always arrived - the answering service texts one
// over every time it takes a call - but they arrived as plain text in the
// Texts tab, so acting on one meant reading a paragraph to find the number,
// copying the address out by hand, and scrolling back to check which was
// urgent. Everything here was already in that text. None of it was usable.

// Three stacked bars, borrowed from the E in the Ethixweb wordmark, filled to
// say how pressing the job is. The word always sits beside it, so nothing
// depends on reading the bars or seeing the red.
const PRIORITY: Record<LeadPriority, { bars: 1 | 2 | 3; label: string }> = {
  urgent: { bars: 3, label: "Urgent" },
  estimate: { bars: 2, label: "Estimate" },
  routine: { bars: 1, label: "Routine" },
};

function PriorityMark({ priority }: { priority: LeadPriority }) {
  const { bars, label } = PRIORITY[priority];
  const urgent = priority === "urgent";
  return (
    <span className={`flex items-center gap-1.5 font-semibold ${urgent ? "text-brand-text" : "text-ink-2"}`}>
      <span className="flex w-3 flex-col-reverse gap-[2px]" aria-hidden>
        {[1, 2, 3].map((n) => (
          <span key={n} className={`h-[2.5px] ${n <= bars ? "bg-current" : "bg-line"}`} />
        ))}
      </span>
      {label}
    </span>
  );
}

const ICON_ACTION_CLASS =
  "flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-raised text-ink press hover:bg-line active:bg-line";

export interface LeadsViewProps {
  leads: Lead[];
  loading: boolean;
  /** The last fetch did not succeed. */
  failed: boolean;
  onRetry: () => void;
  search: string;
  onSearchChange: (value: string) => void;
  onCall: (number: string) => void;
  onMessage: (number: string) => void;
  /** Texts the claim word back to the answering service. */
  onClaim: (lead: Lead) => void;
  claimedSids: string[];
  /** Leads that arrived at or before this were marked read. */
  readUpTo: number;
  /** Clears the badge without removing any lead. */
  onMarkAllRead: () => void;
  relativeDay: (at: number) => string;
}

export function LeadsView({
  leads,
  loading,
  failed,
  onRetry,
  search,
  onSearchChange,
  onCall,
  onMessage,
  onClaim,
  claimedSids,
  readUpTo,
  onMarkAllRead,
  relativeDay,
}: LeadsViewProps) {
  const q = search.trim().toLowerCase();
  const visible = q
    ? leads.filter(
        (l) =>
          [l.customerName, l.problem, l.address, l.jobType].some((v) => v?.toLowerCase().includes(q)) ||
          // Digits only, so "(720) 783" finds +17207832385 as it is shown.
          (l.customerNumber && !/[a-z]/.test(q) ? numberMatches(l.customerNumber, q) : false),
      )
    : leads;

  // The same number as the nav badge, so the two never disagree.
  const urgentCount = unreadUrgentCount(leads, readUpTo, claimedSids);
  const hasUnread = leads.some((l) => isUnreadLead(l, readUpTo, claimedSids));

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-h-10 items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5">
          <h1 className="title-wide text-[1.625rem] leading-tight text-ink">Leads</h1>
          <p className="text-[0.8125rem] text-ink-3" role="status">
            {urgentCount > 0 && <span className="font-semibold text-brand-text">{urgentCount} new urgent</span>}
          </p>
        </div>
        {hasUnread && (
          <button
            type="button"
            onClick={onMarkAllRead}
            title="Clear the new-lead count. Your leads stay in the list."
            aria-label="Mark all leads as read"
            className="-mr-2 shrink-0 rounded-lg px-2 py-2.5 text-[0.8125rem] font-semibold text-ink-2 press hover:bg-raised hover:text-ink active:bg-raised"
          >
            Mark all read
          </button>
        )}
      </div>

      <div className="relative mt-3">
        <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-3" />
        <input
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder="Search leads"
          aria-label="Search leads"
          className="w-full rounded-xl border border-transparent bg-field py-2.5 pl-9 pr-3 text-sm text-ink outline-none transition-colors placeholder:text-ink-3 focus:border-ink focus:bg-surface"
        />
      </div>

      <div className="-mx-4 mt-3 min-h-0 flex-1 overflow-y-auto border-t border-line pb-24 lg:-mx-6 lg:-mb-6 lg:rounded-b-3xl lg:pb-4">
        {!loading && failed && leads.length === 0 && <LoadFailed what="leads" onRetry={onRetry} />}
        {!loading && !(failed && leads.length === 0) && visible.length === 0 && (
          <p className="mx-auto max-w-xs px-4 py-10 text-center text-sm leading-relaxed text-ink-3">
            {leads.length === 0
              ? "No leads yet. When the answering service takes a call, the job shows up here for you to call, map and claim."
              : "No leads match your search."}
          </p>
        )}

        {loading && leads.length === 0 && <ListPlaceholder avatar={false} />}
        <ProgressiveRows query={q} items={visible} rowKey={(lead) => lead.sid}>
          {(lead) => {
            const claimed = claimedSids.includes(lead.sid);
            const unread = isUnreadLead(lead, readUpTo, claimedSids);
            return (
              <article key={lead.sid} className={`border-b border-line px-4 pb-4 pt-3.5 lg:px-6 ${claimed ? "opacity-60" : ""}`}>
                <div className="flex items-center gap-1.5 text-[0.8125rem] leading-5 text-ink-3">
                  <PriorityMark priority={lead.priority} />
                  {lead.jobType && <span className="min-w-0 truncate">{sentenceCase(lead.jobType)}</span>}
                  <span className="ml-auto shrink-0 pl-2 tabular-nums">
                    {claimed ? (
                      <span className="font-semibold text-ink-2">Claimed </span>
                    ) : (
                      unread && <span className="font-semibold text-ink">New </span>
                    )}
                    {relativeDay(lead.at)}
                  </span>
                </div>

                <h2 className={`mt-1.5 truncate text-[1.0625rem] leading-snug text-ink ${unread ? "font-semibold" : "font-medium"}`}>
                  {lead.customerName}
                </h2>

                {lead.problem && (
                  <p className="mt-0.5 text-[0.9375rem] leading-snug text-ink-2 [overflow-wrap:anywhere]">{lead.problem}</p>
                )}
                {lead.address && (
                  <p className="mt-1.5 text-[0.8125rem] leading-snug text-ink-3 [overflow-wrap:anywhere]">{lead.address}</p>
                )}

                <div className="mt-3 flex flex-wrap gap-2">
                  {lead.customerNumber && (
                    <>
                      {/* The number is the button: what you read is what you call. It
                          takes the spare width, unless Claim wraps onto its own line. */}
                      <button
                        type="button"
                        onClick={() => onCall(lead.customerNumber!)}
                        aria-label={`Call ${lead.customerName} on ${prettyPhone(lead.customerNumber)}`}
                        className="flex h-11 min-w-0 grow-[999] basis-36 items-center justify-center gap-2 rounded-xl bg-raised px-2.5 text-sm font-semibold tabular-nums text-ink press-wide hover:bg-line active:bg-line lg:max-w-60"
                      >
                        <PhoneIcon className="h-4 w-4 shrink-0" />
                        <span className="truncate">{prettyPhone(lead.customerNumber)}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onMessage(lead.customerNumber!)}
                        aria-label={`Text ${lead.customerName}`}
                        title="Text"
                        className={ICON_ACTION_CLASS}
                      >
                        <MessageIcon className="h-[1.125rem] w-[1.125rem]" />
                      </button>
                    </>
                  )}
                  {lead.address && (
                    <a
                      href={mapLink(lead.address)}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`Directions to ${lead.address}`}
                      title="Directions"
                      className={ICON_ACTION_CLASS}
                    >
                      <MapPinIcon className="h-[1.125rem] w-[1.125rem]" />
                    </a>
                  )}
                  {lead.claimWord && lead.fromNumber && !claimed && (
                    <button
                      type="button"
                      onClick={() => onClaim(lead)}
                      className="h-11 shrink-0 grow rounded-xl bg-ink px-4 text-sm font-semibold text-surface press-wide hover:opacity-90 lg:ml-auto lg:grow-0"
                    >
                      {sentenceCase(lead.claimWord)}
                    </button>
                  )}
                </div>
              </article>
            );
          }}
        </ProgressiveRows>
      </div>
    </div>
  );
}

/** "CLAIM" -> "Claim". The answering service writes some words in capitals. */
function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();
}
