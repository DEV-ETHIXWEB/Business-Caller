"use client";

import { Layer } from "../Layer";
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { CloseIcon } from "../icons";

// The shell every small dialog shares: a bottom sheet on a phone, a centred
// card on a computer. Portalled to the page root so the blurred panels around
// the chat cannot trap it, and closable with Escape or a tap outside.
export function Sheet({
  title,
  onClose,
  children,
  footer,
  z = 65,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  z?: number;
}) {
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return createPortal(
    <Layer
      className="fixed inset-0 flex items-end justify-center bg-black/40 anim-fade lg:items-center lg:p-6"
      style={{ zIndex: z }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        data-panel
        className="flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-3xl bg-surface shadow-sheet anim-sheet lg:anim-dialog lg:max-w-md lg:rounded-3xl"
      >
        <div className="flex shrink-0 items-center justify-between px-5 pb-2 pt-4">
          <h2 className="title-wide text-xl text-ink">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-full text-ink-3 hover:bg-raised"
            aria-label="Close"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-4">{children}</div>
        {footer && <div className="shrink-0 border-t border-line px-5 pb-[max(1rem,var(--inset-bottom))] pt-3">{footer}</div>}
      </div>
    </Layer>,
    document.body,
  );
}

export const FIELD_CLASS =
  "block w-full rounded-xl border border-transparent bg-field px-3.5 py-2.5 text-base text-ink outline-none transition-colors placeholder:text-ink-3 focus:border-ink focus:bg-surface";

export const PRIMARY_CLASS =
  "w-full rounded-xl bg-brand py-3.5 text-[0.9375rem] font-semibold text-white press-wide hover:bg-brand-strong active:bg-brand-strong disabled:opacity-40";
