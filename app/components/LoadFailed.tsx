"use client";

/** Shown in place of an empty list when the list could not be fetched, so a
 * dropped connection never reads as "you have no calls". */
export function LoadFailed({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 p-6 text-center" role="alert">
      <p className="text-sm text-ink-3">Couldn&apos;t load your {what}. Check your connection and try again.</p>
      <button
        type="button"
        onClick={onRetry}
        className="rounded-lg bg-raised px-4 py-2.5 text-[0.8125rem] font-semibold text-ink transition-colors hover:bg-line active:bg-line"
      >
        Try again
      </button>
    </div>
  );
}
