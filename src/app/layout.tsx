import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Verbatim — Spoken. Verified. On record.",
  description: "Voice-first audit and vendor operations agent. Talk. Verify. Done.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
