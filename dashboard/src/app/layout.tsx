import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "ConverseAI — Autonomous Clinic Voice & Automation Agent",
  description: "Universal Healthcare AI Agent with Gemini Live Speech-to-Speech & Autonomous Clinic Workflows",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: "Inter, system-ui, sans-serif", margin: 0, background: "#070b14", color: "#e2e8f0" }}>
        {children}
      </body>
    </html>
  );
}
