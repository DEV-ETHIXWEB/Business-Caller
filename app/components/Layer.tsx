"use client";

import { useLayoutEffect, useRef, type ComponentProps } from "react";

/** Longer than --leave in globals.css, in case "animation finished" never comes. */
const EXIT_LIMIT_MS = 1500;

let exitsOff = false;

/** The phone has already animated this change itself (the swipe back from the
    screen's edge), so closing layers should just be gone. */
export function skipExitAnimations() {
  exitsOff = true;
  setTimeout(() => {
    exitsOff = false;
  }, 100);
}

/** Calls `go` once the next frame is on screen, however long it takes to
    draw, or after a second if none comes (the app is in the background). */
function afterNextFrame(go: () => void) {
  requestAnimationFrame(() => requestAnimationFrame(go));
  setTimeout(go, 1000);
}

/**
 * A layer over the app - a sheet, a dialog, a full screen - that animates out
 * when it closes instead of vanishing.
 *
 * React removes a closed element at once. This puts the removed element back
 * on the page, switched off, just long enough to play its way out: the
 * anim-* utility on it, and on the child marked `data-panel`, says how. It is
 * the same element, not a redrawn copy, so it cannot flicker or show
 * anything newer than what was on screen - and everything else about closing
 * (state, timers, the camera or microphone) happens straight away.
 */
export function Layer({ exit = true, ...props }: ComponentProps<"div"> & { exit?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const exitRef = useRef(exit);
  useLayoutEffect(() => {
    exitRef.current = exit;
  }, [exit]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el) {
      // Held at its starting point until drawn, or a heavy screen (a long
      // chat) would spend its whole entrance being built and just appear.
      el.dataset.entering = "";
      afterNextFrame(() => delete el.dataset.entering);
    }
    return () => {
      if (!el || !exitRef.current || exitsOff) return;
      // Taking an element off the page resets its scrolling.
      const scrolled = [el, ...el.querySelectorAll<HTMLElement>("*")]
        .filter((n) => n.scrollTop > 0 || n.scrollLeft > 0)
        .map((n) => [n, n.scrollTop, n.scrollLeft] as const);

      // After React has finished, and before the screen is next painted.
      queueMicrotask(() => {
        if (el.isConnected) return;
        el.inert = true;
        el.setAttribute("aria-hidden", "true");
        el.dataset.leaving = "wait";
        document.body.appendChild(el);
        for (const [n, top, left] of scrolled) {
          n.scrollTop = top;
          n.scrollLeft = left;
        }
        // The page underneath has to be drawn first, for the same reason.
        afterNextFrame(() => (el.dataset.leaving = "go"));
        const done = () => el.remove();
        el.addEventListener("animationend", (e) => {
          if (e.target === el) done();
        });
        setTimeout(done, EXIT_LIMIT_MS);
      });
    };
  }, []);

  return <div ref={ref} {...props} />;
}
