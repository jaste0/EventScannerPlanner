// Small, browser-safe layout reconstruction for OCR output. No image leaves
// the browser; this receives only Tesseract's recognized words and positions.
export type OcrWord = { text: string; bbox: { x0: number; y0: number; x1: number; y1: number } };
type Row = { words: OcrWord[]; y: number; height: number };

export function reconstructOcrTable(input: OcrWord[]): { text: string; rows: number } | null {
  const words = input.filter((word) => word.text.trim() && [word.bbox.x0, word.bbox.y0, word.bbox.x1, word.bbox.y1].every(Number.isFinite) && word.bbox.y1 > word.bbox.y0);
  if (words.length < 9 || words.length > 10000) return null;
  const heights = words.map((word) => word.bbox.y1 - word.bbox.y0).sort((a, b) => a - b);
  const tolerance = Math.max(3, heights[Math.floor(heights.length / 2)] * 0.65);
  const rows: Row[] = [];
  for (const word of [...words].sort((a, b) => (a.bbox.y0 + a.bbox.y1) - (b.bbox.y0 + b.bbox.y1))) {
    const middle = (word.bbox.y0 + word.bbox.y1) / 2;
    const row = rows[rows.length - 1];
    if (row && Math.abs(middle - row.y) <= Math.min(tolerance, row.height * 0.8)) {
      row.words.push(word);
      row.y = (row.y * (row.words.length - 1) + middle) / row.words.length;
    } else rows.push({ words: [word], y: middle, height: word.bbox.y1 - word.bbox.y0 });
  }
  rows.forEach((row) => row.words.sort((a, b) => a.bbox.x0 - b.bbox.x0));
  const datePattern = /^(?:\d{1,2}[/.\-]\d{1,2}[/.\-]\d{2,4})$/;
  const timedOrStatus = /(?:\b\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)\b|\b(?:cancelled|canceled|cancellation|postponed|postponement|rescheduled)\b)/i;
  const possible = rows.flatMap((row, index) => {
    const dateIndex = row.words.findIndex((word) => datePattern.test(word.text.trim()));
    if (dateIndex < 1) return [];
    const before = row.words.slice(0, dateIndex).map((word) => word.text).join(" ");
    const after = row.words.slice(dateIndex + 1).map((word) => word.text).join(" ");
    if (!/[A-Za-z]{3}/.test(before) || !timedOrStatus.test(after)) return [];
    return [{ index, dateIndex, x: row.words[dateIndex].bbox.x0 }];
  });
  // Require a recurring date column, not merely unrelated text at similar y.
  if (possible.length < 3) return null;
  const positions = possible.map((item) => item.x).sort((a, b) => a - b);
  const median = positions[Math.floor(positions.length / 2)];
  const imageWidth = Math.max(...words.map((word) => word.bbox.x1));
  const aligned = possible.filter((item) => Math.abs(item.x - median) <= Math.max(12, imageWidth * 0.025));
  if (aligned.length < 3 || aligned.length / possible.length < 0.7) return null;
  const tableRows = new Map(aligned.map((item) => [item.index, item]));
  const text = rows.map((row, index) => {
    const found = tableRows.get(index);
    if (!found) return row.words.map((word) => word.text.trim()).join(" ");
    const before = row.words.slice(0, found.dateIndex).map((word) => word.text.trim()).join(" ");
    const date = row.words[found.dateIndex].text.trim();
    const after = row.words.slice(found.dateIndex + 1).map((word) => word.text.trim()).join(" ");
    return `${before} | ${date} | ${after}`;
  }).join("\n");
  return { text, rows: aligned.length };
}
