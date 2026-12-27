"use client";

import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";

/** Rows drawn when a list opens, and how many more each time its end nears. */
export const ROWS_PER_STEP = 30;
/** How far below the visible area to start drawing the next rows. */
const LOOKAHEAD_PX = 1200;

/**
 * Draws a long list a screenful or so at a time.
 *
 * Hundreds of calls or leads used to be drawn the moment a tab was tapped.
 * A laptop shrugs that off; a phone browser has a hard memory limit and
 * closes the page when it is passed, which looks like the app crashing.
 * Only the first rows are drawn now, and the rest follow well before the
 * person scrolls to them.
 *
 * Must be a direct child of the scrolling element. Give it a `key` that
 * changes with the search text, so a new search starts from the top.
 */
export function ProgressiveRows<T>({
  items,
  rowKey,
  children,
}: {
  items: readonly T[];
  rowKey: (item: T) => string;
  children: (item: T, index: number) => ReactNode;
}) {
  const [count, setCount] = useState(ROWS_PER_STEP);
  const endRef = useRef<HTMLDivElement>(null);
  const hasMore = count < items.length;

  useEffect(() => {
    const end = endRef.current;
    if (!hasMore || !end) return;
    // Observed against the list's own scroller: with the default root the
    // scroller clips the marker, and the look-ahead margin does nothing.
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setCount((c) => c + ROWS_PER_STEP);
      },
      { root: end.parentElement, rootMargin: `0px 0px ${LOOKAHEAD_PX}px 0px` },
    );
    observer.observe(end);
    return () => observer.disconnect();
    // `count` re-arms it, so a very tall screen keeps filling until full.
  }, [hasMore, count]);

  return (
    <>
      {items.slice(0, count).map((item, i) => (
        <Fragment key={rowKey(item)}>{children(item, i)}</Fragment>
      ))}
      {hasMore && <div ref={endRef} aria-hidden className="h-px" />}
    </>
  );
}
