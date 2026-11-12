const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText, filename);
const { validStoredEvent, readStoredArray, validStoredSource, validStoredReview, readLocalValue, writeLocalValue, probeLocalStorage } = require('../lib/local-storage.ts');
const event = { id:'a', title:'Workshop', date:'2027-03-12', endDate:'2027-03-12', startTime:'19:00', endTime:'20:00', location:'', notes:'', color:'blue' };

test('damaged saved records do not prevent recovery of valid events', () => {
  const raw = JSON.stringify([event, { ...event, color:'invalid' }, null, { ...event, date:'not-a-date' }]);
  assert.deepEqual(readStoredArray(raw, validStoredEvent), { values:[event], damaged:true });
  assert.deepEqual(readStoredArray('{broken', validStoredEvent), { values:[], damaged:true });
  assert.deepEqual(readStoredArray(null, validStoredEvent), { values:[], damaged:false });
});

test('malformed monitoring data is rejected before rendering', () => {
  assert.equal(validStoredSource({ id:'x', cadence:'daily', candidates:null }), false);
  assert.equal(validStoredReview({ id:'x', events:[null] }), false);
  const skipped = { ...event, date:'', confidence:'low', evidence:'text', sourceUrl:'https://example.org' };
  const source = { id:'x', url:'https://example.org', cadence:'daily', nextCheckAt:'2027-01-01', failureCount:0, candidates:[{ key:'k', included:false, event:skipped, selectedAlternatives:{} }] };
  assert.equal(validStoredSource(source), true, 'a skipped candidate can remain incomplete');
});

test('storage failures are reported without deleting the original data', () => {
  const saved = new Map([['events', 'original']]); let failures = 0;
  const full = { getItem:(key) => saved.get(key) ?? null, setItem:() => { throw new Error('quota'); }, removeItem:(key) => saved.delete(key) };
  assert.equal(readLocalValue(() => full, 'events', () => failures++), 'original');
  writeLocalValue(() => full, 'events', 'replacement', () => failures++);
  probeLocalStorage(() => full, 'test', () => failures++);
  assert.equal(saved.get('events'), 'original'); assert.equal(failures, 2);
  assert.equal(readLocalValue(() => { throw new Error('blocked'); }, 'events', () => failures++), null);
  assert.equal(failures, 3);
});
