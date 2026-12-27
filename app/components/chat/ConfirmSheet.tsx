"use client";

import { Layer } from "../Layer";
import { useEffect } from "react";
import { createPortal } from "react-dom";

export interface ConfirmOption {
  label: string;
  detail?: string;
  danger?: boolean;
  run: () => void;
}

// A bottom sheet on phones, a small dialog on a computer, for decisions that
// need more than OK / Cancel (like "delete for me" versus "delete permanently").
export function ConfirmSheet({ title, body, options, onClose }: { title: string; body?: string; options: ConfirmOption[]; onClose: () => void }) {
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return createPortal(
    <Layer className="fixed inset-0 z-[65] flex items-end justify-center bg-black/40 anim-fade lg:items-center lg:p-6" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        data-panel
        className="w-full rounded-t-3xl bg-surface p-4 pb-[max(1rem,var(--inset-bottom))] shadow-sheet anim-sheet lg:anim-dialog lg:max-w-sm lg:rounded-3xl lg:pb-4"
      >
        <h2 className="title-wide text-xl text-ink">{title}</h2>
        {body && <p className="mt-1 text-sm leading-relaxed text-ink-3">{body}</p>}
        <div className="mt-3 space-y-1.5">
          {options.map((o) => (
            <button
              key={o.label}
              type="button"
              onClick={() => {
                onClose();
                o.run();
              }}
              className={`block w-full rounded-2xl px-4 py-3 text-left press-wide hover:bg-raised ${
                o.danger ? "text-brand-text" : "text-ink"
              }`}
            >
              <span className="block text-[0.9375rem] font-semibold">{o.label}</span>
              {o.detail && <span className="mt-0.5 block text-xs font-normal text-ink-3">{o.detail}</span>}
            </button>
          ))}
          <button
            type="button"
            onClick={onClose}
            className="press-wide block w-full rounded-2xl bg-raised px-4 py-3 text-center text-[0.9375rem] font-semibold text-ink-2"
          >
            Cancel
          </button>
        </div>
      </div>
    </Layer>,
    document.body,
  );
}
