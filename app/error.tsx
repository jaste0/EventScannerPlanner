"use client";

import { useEffect } from "react";

export default function ErrorBoundary({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  useEffect(() => {
    // Keep diagnostics available to the browser console without exposing an
    // implementation error message in the public interface.
    console.error(error);
  }, [error]);

  return (
    <main className="app-shell grid min-h-screen place-items-center p-6">
      <section className="w-full max-w-md rounded-xl border border-[var(--line)] bg-[var(--card)] p-7 text-center shadow-[0_14px_50px_rgba(21,24,29,.07)]">
        <p className="eyebrow">EventScannerPlanner</p>
        <h1 className="serif mt-3 text-3xl">Something went wrong</h1>
        <p className="mt-3 text-sm text-[var(--muted)]">Your saved calendar is still stored in this browser. Try loading the workspace again.</p>
        <button type="button" className="button primary mt-6" onClick={retry}>Try again</button>
      </section>
    </main>
  );
}
