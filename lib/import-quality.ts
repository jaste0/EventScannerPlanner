type Confidence = "high" | "medium" | "low";
import { eventTimeProblem } from "./event-time";
import { recurrenceProblem } from "./recurrence";

// Judge the scan, not the user's subsequent decisions to skip or include rows.
export function isPoorImportResult(candidates: readonly { confidence: Confidence }[]): boolean {
  const counts = { high: 0, medium: 0, low: 0 };
  for (const candidate of candidates) counts[candidate.confidence]++;
  return counts.high === 0 && (counts.medium === 0 || (counts.medium === 1 && counts.low > 4));
}

export function candidateImportProblem(event: { title: string; date: string; endDate: string; allDay?: boolean; startTime: string; endTime: string; recurrenceRule?: string; status?: string }, acknowledgedStatus?: string): string | undefined {
  if (!event.title.trim()) return "Enter an event name.";
  const timeProblem = eventTimeProblem(event);
  if (timeProblem) return timeProblem;
  const repeatProblem = recurrenceProblem(event.recurrenceRule, event.date, event.endDate);
  if (repeatProblem) return repeatProblem;
  if (event.status && event.status !== "rescheduled" && acknowledgedStatus !== event.status) return `Confirm whether to include this ${event.status} event.`;
}
