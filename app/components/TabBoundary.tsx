"use client";

import { Component, type ReactNode } from "react";

/**
 * Keeps a fault in one tab inside that tab. Without it, an error while
 * drawing a single row takes down the whole page - and with it any call in
 * progress, since the call lives in the same page.
 */
export class TabBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error("[dialer] A tab failed to draw:", error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="flex flex-col items-center gap-3 p-6 text-center" role="alert">
        <p className="text-sm text-slate-500 dark:text-slate-400">Something went wrong on this screen. The rest of the app still works.</p>
        <button
          type="button"
          onClick={() => this.setState({ failed: false })}
          className="rounded-full border border-white/60 bg-white/70 px-4 py-2 text-xs font-semibold text-slate-600 transition-all active:scale-95 dark:border-white/10 dark:bg-white/5 dark:text-slate-300"
        >
          Try again
        </button>
      </div>
    );
  }
}
