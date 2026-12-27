"use client";

import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";

/** Rows drawn when a list opens, and how many more each time its end nears. */
const ROWS_PER_STEP = 30;
/** How far below the visible area to start drawing the next rows. */
const LOOKAHEAD_PX = 1200;
/** The last row's delay plus its animation (.list-enter in globals.css). */
const ENTRANCE_MS = 700;

/**
 * Draws a long list a screenful or so at a time.
 *
 * Hundreds of calls or leads used to be drawn the moment a tab was tapped.
 * A laptop shrugs that off; a phone browser has a hard memory limit and
 * closes the page when it is passed, which looks like the app crashing.
 * Only the first rows are drawn now, and the rest follow well before the
 * person scrolls to them.
 *
 * Must be a direct child of the scrolling element. `query` is whatever the
 * list is filtered by: when it changes, the list starts from the top again.
 */
export function ProgressiveRows<T>({
  items,
  rowKey,
  query = "",
  children,
}: {
  items: readonly T[];
  rowKey: (item: T) => string;
  query?: string;
  children: (item: T, index: number) => ReactNode;
}) {
  const [drawn, setDrawn] = useState({ query, count: ROWS_PER_STEP });
  const count = drawn.query === query ? drawn.count : ROWS_PER_STEP;
  const wrapRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const hasMore = count < items.length;

  // Rows arrive one after another the first time there are any, and never
  // again: not while typing a search, scrolling, or when a new call lands.
  const [entering, setEntering] = useState(true);
  const hasRows = items.length > 0;
  useEffect(() => {
    if (!hasRows) return;
    const timer = setTimeout(() => setEntering(false), ENTRANCE_MS);
    return () => clearTimeout(timer);
  }, [hasRows]);

  useEffect(() => {
    const end = endRef.current;
    if (!hasMore || !end) return;
    // Observed against the list's own scroller: with the default root the
    // scroller clips the marker, and the look-ahead margin does nothing.
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setDrawn({ query, count: count + ROWS_PER_STEP });
      },
      { root: wrapRef.current?.parentElement, rootMargin: `0px 0px ${LOOKAHEAD_PX}px 0px` },
    );
    observer.observe(end);
    return () => observer.disconnect();
    // `count` re-arms it, so a very tall screen keeps filling until full.
  }, [hasMore, query, count]);

  return (
    <div ref={wrapRef} className={entering ? "list-enter" : undefined}>
      {items.slice(0, count).map((item, i) => (
        <Fragment key={rowKey(item)}>{children(item, i)}</Fragment>
      ))}
      {hasMore && <div ref={endRef} aria-hidden className="h-px" />}
    </div>
  );
}
