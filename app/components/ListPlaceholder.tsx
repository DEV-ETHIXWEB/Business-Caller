/** Stands in for a list's rows the first time they are being fetched, at the
    size the real rows will be, so nothing jumps when they arrive. Held back a
    moment: on a fast connection it is never seen. */
export function ListPlaceholder({ avatar = true }: { avatar?: boolean }) {
  return (
    <div className="anim-fade" style={{ animationDelay: "200ms" }} role="status" aria-label="Loading">
      {Array.from({ length: 7 }, (_, i) => (
        <div
          key={i}
          className="flex items-center gap-3 border-b border-line px-4 py-4 animate-[placeholder_1.6s_ease-in-out_infinite] lg:px-6"
          style={{ animationDelay: `${i * 90}ms` }}
        >
          {avatar && <span className="h-11 w-11 shrink-0 rounded-full bg-raised" />}
          <span className="flex min-w-0 flex-1 flex-col gap-2.5">
            <span className="h-3.5 rounded bg-raised" style={{ width: `${52 - (i % 3) * 8}%` }} />
            <span className="h-3 rounded bg-raised" style={{ width: `${34 + (i % 2) * 14}%` }} />
          </span>
        </div>
      ))}
    </div>
  );
}
