import Image from "next/image";
import { Layer } from "./Layer";

/** What the app opens on while it signs back in: the wordmark draws itself
    from its three-bar E, then the whole screen dissolves into the app, which
    is already in place underneath. */
export function LaunchScreen() {
  return (
    <Layer
      className="fixed inset-0 z-[110] flex items-center justify-center bg-surface [--exit:fade-out]"
      role="status"
      aria-label="Loading"
    >
      <Image
        src="/ethixweb-logo.png"
        alt="Ethixweb"
        width={240}
        height={36}
        priority
        className="h-auto w-44 animate-[wordmark-in_0.7s_var(--glide)_backwards] dark:invert"
      />
    </Layer>
  );
}
