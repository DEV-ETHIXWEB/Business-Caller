"use client";

/** Shown in place of an empty list when the list could not be fetched, so a
 * dropped connection never reads as "you have no calls". */
export function LoadFailed({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 p-6 text-center" role="alert">
      <p className="text-sm text-slate-500 dark:text-slate-400">Couldn&apos;t load your {what}. Check your connection and try again.</p>
      <button
        type="button"
        onClick={onRetry}
        className="rounded-full border border-white/60 bg-white/70 px-4 py-2 text-xs font-semibold text-slate-600 transition-all active:scale-95 dark:border-white/10 dark:bg-white/5 dark:text-slate-300"
      >
        Try again
      </button>
    </div>
  );
}
