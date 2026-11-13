const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, filename);
const { applyEventAppearance, applyImportedCategories, matchesLabels, matchingLabelEventIds, preserveEventLabels, searchEvents, validEventLabel } = require('../lib/organize.ts');
const { validStoredEvent } = require('../lib/local-storage.ts');
const event = { id:'a', title:'Workshop', date:'2027-03-12', endDate:'2027-03-12', startTime:'19:00', endTime:'20:00', location:'Library', notes:'Bring paper', color:'blue', labelIds:['school','important'] };

test('calendar filters use any selected label and leave unfiltered events visible', () => {
  assert.equal(matchesLabels(event, []), true);
  assert.equal(matchesLabels(event, ['other','school']), true);
  assert.equal(matchesLabels(event, ['other']), false);
  assert.equal(matchesLabels({ ...event, labelIds:undefined }, []), true);
  assert.equal(matchesLabels({ ...event, labelIds:undefined }, ['school']), false);
});
test('search finds names, locations and notes and sorts without changing events', () => {
  const earlier = { ...event, id:'b', title:'Assembly', date:'2027-02-01', endDate:'2027-02-01', location:'Campus', notes:'' };
  assert.deepEqual(searchEvents([event,earlier], 'PAPER', 'date').map((item) => item.id), ['a']);
  assert.deepEqual(searchEvents([event,earlier], 'library', 'name').map((item) => item.id), ['a']);
  assert.deepEqual(searchEvents([event,earlier], '', 'date').map((item) => item.id), ['b','a']);
  assert.deepEqual(searchEvents([event,earlier], '', 'name').map((item) => item.id), ['b','a']);
});
test('older events remain valid and malformed labels are not accepted', () => {
  assert.equal(validStoredEvent(event), true);
  assert.equal(validStoredEvent({ ...event, labelIds:undefined }), true);
  assert.equal(validStoredEvent({ ...event, labelIds:[42] }), false);
  assert.equal(validEventLabel({ id:'x', name:'School' }), true);
  assert.equal(validEventLabel({ id:'', name:'School' }), false);
  assert.equal(validEventLabel({ id:'x', name:'School', color:'#d85b85' }), true);
  assert.equal(validEventLabel({ id:'x', name:'School', color:'hotpink' }), true);
  assert.equal(validEventLabel({ id:'x', name:'School', color:'red' }), false);
  assert.equal(validEventLabel({ id:'x', name:'School', color:'#12' }), false);
});
test('imported categories reuse existing labels without changing their colors', () => {
  let counter = 0;
  const result = applyImportedCategories([event], { a:[{name:'School', color:'coral'}, {name:'Music', color:'orchid'}] }, [{id:'existing',name:'school',color:'blue'}], () => `new-${++counter}`);
  assert.deepEqual(result.events[0].labelIds, ['school','important','existing','new-1']);
  assert.deepEqual(result.labels, [{id:'existing',name:'school',color:'blue'}, {id:'new-1',name:'Music',color:'orchid'}]);
});
test('export label selection finds any matching label without duplicating events', () => {
  const other = { ...event, id:'b', labelIds:['work'] };
  const unlabeled = { ...event, id:'c', labelIds:[] };
  assert.deepEqual(matchingLabelEventIds([event,other,unlabeled], []), []);
  assert.deepEqual(matchingLabelEventIds([event,other,unlabeled], ['school','important','work']), ['a','b']);
  assert.deepEqual(matchingLabelEventIds([event,other,unlabeled], ['work']), ['b']);
});
test('a monitored-source update preserves personal labels', () => {
  const updated = preserveEventLabels(event, { ...event, title:'Updated workshop', labelIds:undefined });
  assert.equal(updated.title, 'Updated workshop');
  assert.deepEqual(updated.labelIds, ['school','important']);
});
test('import appearance preserves monitored choices unless explicitly changed', () => {
  const incoming = { ...event, color:'green', labelIds:undefined, title:'Updated workshop' };
  assert.deepEqual(applyEventAppearance(incoming, {}, event), { ...incoming, color:'blue', labelIds:['school','important'] });
  assert.deepEqual(applyEventAppearance(incoming, { color:'coral', labelIds:[] }, event), { ...incoming, color:'coral', labelIds:[] });
  assert.deepEqual(applyEventAppearance(incoming, { labelIds:['school'] }).labelIds, ['school']);
});
