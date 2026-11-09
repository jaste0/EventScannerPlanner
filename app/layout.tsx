import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "CalendarScannerPlanner — scan, review, and plan",
  description: "A focused calendar workspace for scanning public schedules, reviewing results, and exporting events.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
