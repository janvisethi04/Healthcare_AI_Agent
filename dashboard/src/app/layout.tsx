import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Clinic AI — Receptionist Desk",
  description: "1-Click Walk-In Queue, Human Takeover Inbox & Shadow Mode",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: "system-ui, sans-serif", margin: 0, background: "#f8fafc", color: "#0f172a" }}>
        {children}
      </body>
    </html>
  );
}
