import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import { Archivo, Geist_Mono } from "next/font/google";
import { SURFACE_COLOR } from "@/lib/theme";
import "./globals.css";

// The width axis is the point: titles are set wide to sit with the extended
// lettering of the Ethixweb wordmark, everything else at normal width.
const archivo = Archivo({
  variable: "--font-archivo",
  subsets: ["latin"],
  axes: ["wdth"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Business Caller",
  description: "Browser-based outbound dialer for the business Twilio line.",
  // Lets "Add to Home Screen" on iOS launch full-screen with our icon and
  // no Safari chrome, instead of opening as a plain bookmark.
  appleWebApp: {
    capable: true,
    title: "Business Caller",
    // Not "black-translucent": that draws the clock and battery in white
    // whatever is behind them, which on a light screen hides them, and it
    // sets off the short-page bug described at --app-height in globals.css.
    // iPhones keep whatever this said when the icon was added.
    statusBarStyle: "default",
  },
};

export const viewport: Viewport = {
  // The browser bars take the colour of the app's own surface. Settings >
  // Theme overrides these (applySettings in lib/settings.ts).
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: SURFACE_COLOR.light },
    { media: "(prefers-color-scheme: dark)", color: SURFACE_COLOR.dark },
  ],
  width: "device-width",
  initialScale: 1,
  // Deliberately no `maximumScale`. Pinning it to 1 blocks pinch-zoom
  // entirely, which fails WCAG 2.1 AA (1.4.4 Resize Text) and makes the
  // app unusable for anyone who needs to magnify it. The reason it was
  // here - iOS Safari zooming into a focused field - is already handled by
  // the 16px minimum font size for inputs in globals.css, which is what
  // actually suppresses that behaviour.
  // Draw under the notch/home-indicator; the UI pads for the safe areas.
  viewportFit: "cover",
  // Android Chrome: shrink the layout when the keyboard opens instead of
  // covering the bottom of the page.
  interactiveWidget: "resizes-content",
};

// Runs before first paint so the saved theme, text size and wallpaper are
// already on <html> when the page appears (no light flash in dark mode).
// Mirrors applySettings() in lib/settings.ts.
const SETTINGS_BOOT_SCRIPT = `(function(){try{var s={};try{s=JSON.parse(localStorage.getItem("dialer_settings")||"{}")||{};}catch(x){}var r=document.documentElement;var d=s.theme==="dark"||((s.theme===undefined||s.theme==="system")&&window.matchMedia("(prefers-color-scheme: dark)").matches);if(d)r.classList.add("dark");r.dataset.textSize=s.textSize||"medium";r.dataset.wallpaper=s.wallpaper||"dots";r.dataset.bubble=s.bubbleTheme||"crimson";}catch(e){}})();`;

// See --app-height in globals.css. If the page is told to be taller than the
// phone will show, the bottom of the tab bar would be cut off - so check, and
// fall back to the height the phone reports. A phone takes the new height
// within about a tenth of a second; asking sooner always says "short".
const VIEWPORT_CHECK_SCRIPT = `addEventListener("load",function(){setTimeout(function(){var r=document.documentElement;if(innerHeight+1<r.getBoundingClientRect().height)r.dataset.viewport="short"},800)});`;

export default async function RootLayout({ children }: LayoutProps<"/">) {
  // Set per request by proxy.ts. The settings script below runs before
  // first paint and is inline by necessity, so it carries the nonce the
  // Content-Security-Policy names; without it the browser refuses to run
  // it and the app flashes light before switching to the saved theme.
  const nonce = (await headers()).get("x-nonce") ?? undefined;

  return (
    <html
      lang="en"
      className={`${archivo.variable} ${geistMono.variable} antialiased`}
      suppressHydrationWarning
    >
      <head>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: `${SETTINGS_BOOT_SCRIPT}${VIEWPORT_CHECK_SCRIPT}` }} />
      </head>
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
