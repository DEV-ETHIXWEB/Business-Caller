import Image from "next/image";

// Flat colours from the brand's own range, deep enough that white initials
// read clearly on every one. Picked deterministically per name, so the same
// person always looks the same.
const PALETTE = [
  "bg-[#b3262c]", // crimson
  "bg-[#6e1a24]", // maroon
  "bg-[#96483b]", // brick
  "bg-[#4b4e58]", // graphite
  "bg-[#24262c]", // near-black
];

export const PRESET_COUNT = PALETTE.length;

function presetIndex(photoUrl: string | undefined): number | null {
  const match = photoUrl ? /^preset:(\d+)$/.exec(photoUrl) : null;
  if (!match) return null;
  const index = Number(match[1]);
  return index >= 0 && index < PALETTE.length ? index : null;
}

// The glyph for the preset avatars.
function PersonGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor">
      <circle cx="12" cy="8.25" r="4.25" />
      <path d="M3.5 21c.6-4.6 4-7 8.5-7s7.9 2.4 8.5 7z" />
    </svg>
  );
}

function hashSeed(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return hash;
}

function initialsFor(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return "?";
  // A phone number (starts with +) gets its last two digits rather than
  // "+1" - more identifiable at a glance in a call/message list.
  if (trimmed.startsWith("+")) {
    const digits = trimmed.replace(/\D/g, "");
    return digits.slice(-2) || "#";
  }
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

const SIZE_CLASSES: Record<"sm" | "md" | "lg" | "xl", string> = {
  sm: "h-7 w-7 text-[0.6875rem]",
  md: "h-9 w-9 text-xs",
  lg: "h-11 w-11 text-sm",
  xl: "h-20 w-20 text-xl",
};

export function Avatar({
  label,
  photoUrl,
  size = "md",
  className = "",
}: {
  label: string;
  photoUrl?: string;
  size?: "sm" | "md" | "lg" | "xl";
  className?: string;
}) {
  const sizeClass = SIZE_CLASSES[size];

  const preset = presetIndex(photoUrl);
  if (preset !== null) {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center rounded-full text-white ${PALETTE[preset]} ${sizeClass} ${className}`}
        aria-hidden
      >
        <PersonGlyph className="h-[56%] w-[56%]" />
      </span>
    );
  }

  if (photoUrl) {
    const px = size === "xl" ? 80 : size === "lg" ? 48 : size === "md" ? 36 : 28;
    return (
      <span
        className={`inline-block shrink-0 overflow-hidden rounded-full ${sizeClass} ${className}`}
      >
        <Image
          src={photoUrl}
          alt={label}
          width={px}
          height={px}
          unoptimized
          className="h-full w-full object-cover"
        />
      </span>
    );
  }

  // Someone you have saved gets a colour; a bare number stays neutral, so a
  // list shows at a glance which calls are from people you know.
  const tone = label.trim().startsWith("+")
    ? "bg-raised text-ink-2"
    : `${PALETTE[hashSeed(label) % PALETTE.length]} text-white`;
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center rounded-full font-semibold tabular-nums ${tone} ${sizeClass} ${className}`}
      aria-hidden
    >
      {initialsFor(label)}
    </span>
  );
}
