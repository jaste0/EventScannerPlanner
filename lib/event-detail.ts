import type { ExtractedEvent, ExtractedFieldAlternative } from "./extractor";

type Field = "title" | "date" | "endDate" | "startTime" | "endTime" | "location" | "locationUrl" | "recurrenceRule" | "notes";
const fields: Field[] = ["title", "date", "endDate", "startTime", "endTime", "location", "locationUrl", "recurrenceRule", "notes"];

// Compare with the version that was displayed when the scan was toggled on or
// off. Values changed afterwards belong to the user, not the enrichment.
export function toggleDetailPreservingEdits(current: ExtractedEvent, displayed: ExtractedEvent, target: ExtractedEvent): ExtractedEvent {
  const result = { ...target };
  for (const field of [...fields, "allDay", "locationType", "timeZoneChoice"] as const) {
    if (current[field] !== displayed[field]) (result as unknown as Record<string, unknown>)[field] = current[field];
  }
  return result;
}
const identity = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const rank = (confidence: ExtractedFieldAlternative["confidence"]) => confidence === "high" ? 3 : confidence === "medium" ? 2 : 1;

export function matchDetailEvent(listing: ExtractedEvent, candidates: ExtractedEvent[]) {
  const listingDate = listing.timeZoneChoice === "source" ? listing.timeZoneOptions?.local.date || listing.date : listing.date;
  const matches = candidates.filter((candidate) => candidate.date === listingDate && identity(candidate.title) === identity(listing.title));
  return matches.length === 1 ? matches[0] : undefined;
}

export function withDetailOptions(listing: ExtractedEvent, detail: ExtractedEvent, editedFields: ReadonlySet<string> = new Set()): ExtractedEvent {
  const result: ExtractedEvent = { ...listing, status: detail.status || listing.status, detailScanned: true, fieldDefaults: { ...listing.fieldDefaults }, fieldAlternatives: { ...listing.fieldAlternatives } };
  if (!result.timeZoneOptions && detail.timeZoneOptions && listing.date === detail.timeZoneOptions.local.date && listing.startTime === detail.timeZoneOptions.local.startTime) { result.timeZoneOptions = detail.timeZoneOptions; result.timeZoneChoice = "local"; }
  for (const field of fields) {
    // All-day placeholder times are not evidence of a real time.
    if ((field === "startTime" || field === "endTime") && (listing.allDay || detail.allDay)) continue;
    const current = String(listing[field] || "");
    const candidate = String(detail[field] || "");
    const choices: ExtractedFieldAlternative[] = [...(result.fieldAlternatives?.[field] || [])];
    const add = (value: string, confidence: ExtractedFieldAlternative["confidence"]) => {
      if (!value || value === current) return;
      const index = choices.findIndex((item) => item.value === value);
      if (index >= 0) choices[index] = { ...choices[index], source: "detail", confidence: rank(confidence) > rank(choices[index].confidence) ? confidence : choices[index].confidence };
      else choices.push({ value, confidence, source: "detail" });
    };
    add(candidate, detail.confidence);
    for (const choice of detail.fieldAlternatives?.[field] || []) add(choice.value, choice.confidence);
    if (choices.length) {
      result.fieldDefaults![field] = result.fieldDefaults![field] ?? current;
      result.fieldAlternatives![field] = choices;
      // Event-level confidence alone is not field-level proof: in particular,
      // inferred end times must never replace a user's value automatically.
      const untouched = !editedFields.has(field) && (listing.fieldDefaults?.[field] === undefined || listing.fieldDefaults[field] === current);
      if (field === "notes" && untouched) {
        const detailNotes: ExtractedFieldAlternative[] = [
          ...(candidate && detail.explicitFields?.includes("notes") ? [{ value: candidate, confidence: detail.confidence }] : []),
          ...(detail.fieldAlternatives?.notes || []),
        ];
        const best = detailNotes.filter((option) => option.value && rank(option.confidence) >= 2).sort((a, b) => rank(b.confidence) - rank(a.confidence))[0];
        if (best && (!current || rank(best.confidence) > rank(listing.confidence))) result.notes = best.value;
      } else if (candidate && detail.confidence === "high" && listing.confidence !== "high" && detail.explicitFields?.includes(field) && untouched && field !== "title" && field !== "date") {
        (result as unknown as Record<string, unknown>)[field] = candidate;
      }
    }
  }
  return result;
}
