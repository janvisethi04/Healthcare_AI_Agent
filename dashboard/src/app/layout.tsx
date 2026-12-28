import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ConverseAI — Autonomous Clinic Voice & Automation Agent",
  description: "Voice-First Healthcare AI Agent with Gemini Live Speech-to-Speech & Zero-Manual Workflows",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
