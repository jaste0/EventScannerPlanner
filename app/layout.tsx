import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "EventScannerPlanner — Easy Calendar Builder + Importer",
  description: "Calendar workspace for scanning schedules and importing events.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
