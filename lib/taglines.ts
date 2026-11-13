export const DEFAULT_TAGLINE = "Make room for what matters.";

// Add named triggers here as the application gains new screens or actions.
export type TaglineTrigger = "startup" | "smart-import" | "import" | "export" | "settings" | "monitor-check" | "calendar-change" | "navigation";
type WordList = string;
type Tagline = { id: string; text: string; weight?: number; onlyAfter?: TaglineTrigger[]; fill?: WordList };

// Placeholder text for now. In a line with {choice}, set fill to a list name.
export const taglineWordLists: Record<WordList, string[]> = {
  activities: ["explore", "relax", "create"],
};

// weight defaults to 1; 2 is twice as likely as 1, and 0.5 is half as likely.
// Omit onlyAfter for a general line; otherwise list the allowed triggers.
export const taglines: Tagline[] = [
  { id: "matters", text: DEFAULT_TAGLINE },
  { id: "started", text: "Let's get started.", onlyAfter: ["startup"] },
  { id: "work-for-you", text: "Have your calendar work for you." },
  { id: "paste-parse-plan", text: "Paste, parse, plan." },
  { id: "anything", text: "Make room for anything", weight: 0.15 },
  { id: "zero-test", text: "000 00000 0000 00 0000 000000 000 0000 000000000 00 00000 0000000 0000. 0000000." },
  { id: "save-time", text: "It's that easy to save time.", onlyAfter: ["import", "smart-import"] },
  { id: "activity", text: "Give yourself more time to {choice}.", fill: "activities" },
];

export function selectTagline(trigger: TaglineTrigger, _previousId?: string, random: () => number = Math.random, catalog: Tagline[] = taglines, lists: Record<WordList, string[]> = taglineWordLists) {
  const eligible = catalog.filter((entry) => (!entry.onlyAfter || entry.onlyAfter.includes(trigger)) && Number.isFinite(entry.weight ?? 1) && (entry.weight ?? 1) > 0 && (!entry.fill || lists[entry.fill]?.length));
  const pool = eligible;
  if (!pool.length) return { id: "fallback", text: DEFAULT_TAGLINE };
  const total = pool.reduce((sum, entry) => sum + (entry.weight ?? 1), 0);
  let point = Math.max(0, Math.min(0.999999999, random())) * total;
  const choice = pool.find((entry) => { point -= entry.weight ?? 1; return point < 0; }) || pool[pool.length - 1];
  const options = choice.fill ? lists[choice.fill] : [];
  const text = options.length ? choice.text.replaceAll("{choice}", options[Math.min(options.length - 1, Math.floor(Math.max(0, random()) * options.length))]) : choice.text;
  return { id: choice.id, text };
}
