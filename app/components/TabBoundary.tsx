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
        <p className="text-sm text-ink-3">Something went wrong on this screen. The rest of the app still works.</p>
        <button
          type="button"
          onClick={() => this.setState({ failed: false })}
          className="rounded-lg bg-raised px-4 py-2.5 text-[0.8125rem] font-semibold text-ink transition-colors hover:bg-line active:bg-line"
        >
          Try again
        </button>
      </div>
    );
  }
}
