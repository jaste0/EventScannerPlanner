const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText, filename);
const { reconstructOcrTable } = require('../lib/ocr-layout.ts');
const { extractEventsFromText, buildImageTextReview } = require('../lib/extractor.ts');

const word = (text, x, y) => ({ text, bbox: { x0:x, y0:y, x1:x + Math.max(text.length * 7, 12), y1:y + 12 } });

test('positioned words reconstruct table rows and preserve repeated names and canceled status', () => {
  const words = [
    word('Ethics',10,20),word('Commission',60,20),word('11/26/2026',300,20),word('Canceled',450,20),word('Council',550,20),word('Chambers',610,20),
    word('Planning',10,50),word('Commission',80,50),word('11/25/2026',300,50),word('7:00',450,50),word('PM',490,50),word('Council',550,50),word('Chambers',610,50),
    word('Ethics',10,80),word('Commission',60,80),word('11/25/2026',300,80),word('6:30',450,80),word('PM',490,80),word('Council',550,80),word('Chambers',610,80),
  ].reverse();
  const reconstructed = reconstructOcrTable(words);
  assert.equal(reconstructed.rows, 3);
  const allEvents = extractEventsFromText(reconstructed.text, 'image');
  assert.equal(allEvents.length, 3, 'table rows should not be re-parsed as duplicate flat-text events');
  const events = allEvents.filter((event) => event.evidence === 'OCR aligned table row');
  assert.equal(events.length, 3);
  assert.equal(events[1].title, 'Planning Commission');
  assert.equal(events[1].startTime, '19:00');
  assert.equal(events[1].location, 'Council Chambers');
  assert.equal(events[0].confidence, 'medium');
  assert.ok(events[0].fieldAlternatives.notes.some((note) => note.value === 'Canceled'));
  assert.equal(buildImageTextReview(reconstructed.text, events).lines[1].status, 'evidence');
});

test('unrelated non-table text does not trigger row reconstruction', () => {
  const words = [word('Read',10,10),word('our',50,10),word('schedule',80,10),word('March',10,40),word('12',55,40),word('7:00',80,40),word('PM',120,40),word('More',10,70),word('information',50,70)];
  assert.equal(reconstructOcrTable(words), null);
});

test('recognizable canceled and postponed rows remain visible and offer status as a note', () => {
  const text = ['Art Workshop | 11/25/2026 | Cancellation Community Center', 'Library Board | 11/26/2026 | 7:00 PM Postponed Council Chambers'].join('\n');
  const events = extractEventsFromText(text, 'image').filter((event) => event.evidence === 'OCR aligned table row');
  assert.equal(events.length, 2);
  assert.ok(events.every((event) => event.confidence === 'medium'));
  assert.ok(events[0].fieldAlternatives.notes.some((note) => note.value === 'Cancellation'));
  assert.ok(events[1].fieldAlternatives.notes.some((note) => note.value === 'Postponed'));
  assert.equal(events[1].location, 'Council Chambers');
});

test('similar repeated table labels are only offered as alternatives', () => {
  const text = ['Planni Commis | 11/25/2026 | 7:00 PM Council Chambers','Planning Commission | 11/18/2026 | 7:00 PM Council Chambers','Other Workshop | 11/18/2026 | 6:00 PM Library'].join('\n');
  const events = extractEventsFromText(text, 'image');
  const short = events.find((event) => event.evidence === 'OCR aligned table row' && event.title === 'Planni Commis');
  assert.ok(short);
  assert.ok(short.fieldAlternatives?.title?.some((option) => option.value === 'Planning Commission' && option.confidence === 'low'));
  assert.ok(events.some((event) => event.title === 'Other Workshop' && event.date === '2026-11-18'));
});
