import type { Metadata, Viewport } from "next";
import "@fontsource-variable/inter";
import "@fontsource/barlow-condensed/latin-600.css";
import "@fontsource/barlow-condensed/latin-700.css";
import "@fontsource/barlow-condensed/latin-800.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import "@fontsource/ibm-plex-mono/latin-600.css";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL("https://blau.app"),
  title: { default: "Stint · 2026 Race Calendar", template: "%s · Stint" },
  description: "Explore the racing calendar, replay a Grand Prix and ride onboard with any driver.",
  icons: { icon: { url: "/stint/favicon.png", sizes: "64x64", type: "image/png" }, apple: "/stint/icon.png" },
  manifest: "/stint/site.webmanifest",
};

export const viewport: Viewport = {
  themeColor: "#08090b",
  viewportFit: "cover",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
