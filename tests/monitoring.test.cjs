const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText, filename);
const { prepareReview, replacePendingReview, sourceCandidateKey } = require('../lib/monitoring.ts');

const listing = (date) => ({ id:date, title:'Weekly yoga class', date, endDate:date, startTime:'10:00', endTime:'11:00', location:'Community center', notes:'', color:'green', confidence:'high', evidence:'schema', sourceUrl:'https://example.org/events' });
const monitored = (...events) => ({ id:'source', url:'https://example.org/events', cadence:'weekly', nextCheckAt:'2027-03-01', failureCount:0, candidates:events.map((event) => ({ key:sourceCandidateKey(event), event, included:true, calendarEventId:event.id, selectedAlternatives:{} })) });

test('a later clean scan removes a stale review without touching other sources', () => {
  const old = { id:'old', sourceId:'one', createdAt:'2027-01-01T00:00:00Z', events:[], newCount:1, changedCount:0, removedCount:0, conflictCount:0 };
  const other = { ...old, id:'other', sourceId:'two' };
  const clean = { ...old, id:'clean', createdAt:'2027-01-02T00:00:00Z', newCount:0 };
  assert.deepEqual(replacePendingReview([old, other], 'one', clean), [other]);
  const changed = { ...clean, changedCount:1 };
  assert.deepEqual(replacePendingReview([old, other], 'one', changed), [changed, other]);
});

test('rolling same-title listings retain exact matches regardless of page order', () => {
  const first = listing('2027-03-01'), second = listing('2027-03-08'), added = listing('2027-03-15');
  for (const scanned of [[added, first], [first, added]]) {
    const review = prepareReview(monitored(first, second), scanned);
    assert.equal(review.newCount, 1); assert.equal(review.changedCount, 0); assert.equal(review.removedCount, 1);
    assert.equal(review.events.find((event) => event.date === first.date).monitorPreviousKey, sourceCandidateKey(first));
    assert.equal(review.events.find((event) => event.date === added.date).monitorPreviousKey, undefined);
  }
});

test('a uniquely matched single event can still be rescheduled', () => {
  const first = listing('2027-03-01'), changed = listing('2027-03-08');
  const review = prepareReview(monitored(first), [changed]);
  assert.equal(review.newCount, 0); assert.equal(review.changedCount, 1); assert.equal(review.removedCount, 0);
  assert.equal(review.events[0].monitorPreviousKey, sourceCandidateKey(first));
});
