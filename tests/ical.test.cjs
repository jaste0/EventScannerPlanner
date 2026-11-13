const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText, filename);
const { parseIcal, eventsToIcal, withoutIcalDuplicates, completeIcalendar, canReplaceCalendar } = require('../lib/ical.ts');
const calendar = (...blocks) => `BEGIN:VCALENDAR\r\n${blocks.map((block) => `BEGIN:VEVENT\r\n${block}\r\nEND:VEVENT`).join('\r\n')}\r\nEND:VCALENDAR`;

test('missing end, explicit duration, full UIDs, and cancellation survive import', () => {
  const result = parseIcal(calendar('UID:a@one.org\r\nDTSTART:20270312T190000\r\nSUMMARY:First\r\nSTATUS:CANCELLED', 'UID:a@two.org\r\nDTSTART:20270312T233000\r\nDURATION:PT2H\r\nSUMMARY:Second'));
  assert.equal(result.events.length, 2);
  const [first, second] = result.events;
  assert.notEqual(first.id, second.id); assert.equal(first.sourceUid, 'a@one.org'); assert.equal(second.sourceUid, 'a@two.org');
  assert.equal(first.endTime, '20:00'); assert.equal(first.endTimeInferred, true); assert.equal(first.status, 'cancelled');
  assert.equal(second.endDate, '2027-03-13'); assert.equal(second.endTime, '01:30'); assert.equal(second.endTimeInferred, false);
  const roundtrip = parseIcal(eventsToIcal(result.events));
  assert.equal(roundtrip.events[0].sourceUid, 'a@one.org'); assert.equal(roundtrip.events[0].status, 'cancelled');
  assert.equal(withoutIcalDuplicates([first], result.events).length, 1);
});

test('all-day events use exclusive iCalendar ends and validate dates', () => {
  const result = parseIcal(calendar('UID:days@example\r\nDTSTART;VALUE=DATE:20270312\r\nDTEND;VALUE=DATE:20270315', 'UID:bad@example\r\nDTSTART:20270230T190000'));
  assert.equal(result.invalid, 1); assert.equal(result.events[0].endDate, '2027-03-14');
  assert.equal(parseIcal(eventsToIcal(result.events)).events[0].endDate, '2027-03-14');
});

test('unsupported recurrence and exceptions skip the entire affected series', () => {
  const result = parseIcal(calendar('UID:series@example\r\nDTSTART:20270312T190000\r\nRRULE:FREQ=WEEKLY;BYDAY=FR', 'UID:series@example\r\nRECURRENCE-ID:20270319T190000\r\nDTSTART:20270319T200000', 'UID:hourly@example\r\nDTSTART:20270312T190000\r\nRRULE:FREQ=HOURLY', 'UID:weekly@example\r\nDTSTART:20270312T190000\r\nRRULE:FREQ=WEEKLY;BYDAY=FR'));
  assert.equal(result.unsupported, 3); assert.deepEqual(result.events.map((event) => event.sourceUid), ['weekly@example']);
});

test('UTC and named timezone dates are converted to local time consistently', () => {
  const result = parseIcal(calendar('UID:utc@example\r\nDTSTART:20270312T190000Z', 'UID:zone@example\r\nDTSTART;TZID=America/Los_Angeles:20270312T110000'));
  assert.equal(result.events.length, 2);
  assert.equal(result.events[0].date, result.events[1].date);
  assert.equal(result.events[0].startTime, result.events[1].startTime);
  assert.equal(parseIcal(calendar('UID:utc@example\r\nDTSTART:20270312T190000Z'), 'America/Los_Angeles').events[0].startTime, '11:00');
  assert.equal(parseIcal(calendar('UID:utc@example\r\nDTSTART:20270312T190000Z'), 'America/Los_Angeles').events[0].timeZoneOptions.source.startTime, '19:00');
});

test('an exported local event is recognized on reimport', () => {
  const local = { id:'local-123', title:'Workshop', date:'2027-03-12', endDate:'2027-03-12', startTime:'19:00', endTime:'20:00', location:'', notes:'', color:'blue' };
  assert.equal(withoutIcalDuplicates([local], parseIcal(eventsToIcal([local])).events).length, 0);
});

test('replacement files must have balanced calendar components', () => {
  assert.equal(completeIcalendar(calendar('UID:a@example\r\nDTSTART:20270312T190000')), true);
  assert.equal(completeIcalendar('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART:20270312T190000\r\nEND:VCALENDAR'), false);
  assert.equal(completeIcalendar('not a calendar'), false);
  assert.equal(canReplaceCalendar(parseIcal(calendar('UID:a@example\r\nDTSTART:20270312T190000'))), true);
  assert.equal(canReplaceCalendar(parseIcal(calendar('UID:a@example\r\nDTSTART:20270230T190000'))), false);
  assert.equal(canReplaceCalendar(parseIcal(calendar('UID:a@example\r\nDTSTART:20270312T190000\r\nRRULE:FREQ=HOURLY'))), false);
  assert.equal(canReplaceCalendar(parseIcal('BEGIN:VCALENDAR\r\nEND:VCALENDAR')), false);
});

test('export preserves a known instant and app-specific status and color', () => {
  const input = calendar('UID:utc@example\r\nDTSTART:20270312T190000Z\r\nDTEND:20270312T200000Z\r\nSUMMARY:Workshop');
  const event = parseIcal(input, 'America/Los_Angeles').events[0];
  event.color = 'coral'; event.status = 'rescheduled'; event.locationType = 'online';
  const output = eventsToIcal([event]);
  assert.match(output, /DTSTART:20270312T190000Z/); assert.match(output, /DTEND:20270312T200000Z/);
  const restored = parseIcal(output, 'America/New_York').events[0];
  assert.equal(restored.startTime, '14:00'); assert.equal(restored.color, 'coral'); assert.equal(restored.status, 'rescheduled'); assert.equal(restored.locationType, 'online');
  const edited = eventsToIcal([{ ...event, startTime:'10:00' }]);
  assert.match(edited, /DTSTART:20270312T100000\r\n/);
});

test('labels and CSS colors round-trip with escaped and folded categories', () => {
  const labels = [{ id:'one', name:'Arts, music; and \\ more', color:'hotpink' }, { id:'two', name:'École très longue '.repeat(3).trim(), color:'#aabbcc' }];
  const event = { id:'cat-123', title:'Meeting', date:'2027-03-12', endDate:'2027-03-12', startTime:'19:00', endTime:'20:00', location:'', notes:'', color:'teal', labelIds:['one','two'] };
  const output = eventsToIcal([event], labels);
  assert.match(output, /COLOR:teal\r\n/);
  assert.match(output, /CATEGORIES:Arts\\, music\\; and/);
  assert.ok(output.split('\r\n').every((line) => Buffer.byteLength(line, 'utf8') <= 75));
  const parsed = parseIcal(output);
  assert.equal(parsed.events[0].color, 'teal');
  assert.deepEqual(parsed.categoriesByEventId[parsed.events[0].id], labels.map(({ name, color }) => ({ name, color })));
});

test('external categories and named event colors import without private metadata', () => {
  const parsed = parseIcal(calendar('UID:external@example\r\nDTSTART:20270312T190000\r\nSUMMARY:Event\r\nCOLOR:orchid\r\nCATEGORIES:Work\\, School,Personal\r\nCATEGORIES:More'));
  assert.equal(parsed.events[0].color, 'orchid');
  assert.deepEqual(parsed.categoriesByEventId[parsed.events[0].id], [{ name:'Work, School' }, { name:'Personal' }, { name:'More' }]);
});

test('literal backslashes in categories are not mistaken for escapes', () => {
  const labels = [{ id:'x', name:'Files \\next, \\notes', color:'teal' }];
  const event = { id:'x', title:'Test', date:'2027-03-12', endDate:'2027-03-12', startTime:'19:00', endTime:'20:00', location:'', notes:'', color:'green', labelIds:['x'] };
  const parsed = parseIcal(eventsToIcal([event], labels));
  assert.deepEqual(parsed.categoriesByEventId[parsed.events[0].id], [{name:labels[0].name,color:'teal'}]);
});

test('older numeric source offsets can be recovered without guessing a named zone', () => {
  const event = parseIcal(calendar('UID:old@example\r\nDTSTART:20270312T190000Z'), 'America/Los_Angeles').events[0];
  delete event.timeZoneOptions.utcStart; delete event.timeZoneOptions.utcEnd;
  assert.match(eventsToIcal([event]), /DTSTART:20270312T190000Z/);
  event.timeZoneOptions.sourceLabel = 'Source time (America/Los Angeles)';
  assert.doesNotMatch(eventsToIcal([event]), /DTSTART:20270312T190000Z/);
});

test('supported repeats and inclusive end dates survive iCalendar export and import', () => {
  for (const rule of ['FREQ=DAILY;UNTIL=20270314T235959', 'FREQ=WEEKLY;INTERVAL=2;BYDAY=FR', 'FREQ=MONTHLY', 'FREQ=YEARLY']) {
    const input = calendar(`UID:repeat@example\r\nDTSTART:20270312T190000\r\nDTEND:20270312T200000\r\nRRULE:${rule}`);
    const parsed = parseIcal(input); assert.equal(parsed.events.length, 1, rule);
    assert.equal(parseIcal(eventsToIcal(parsed.events)).events[0].recurrenceRule, rule);
  }
  const allDay = parseIcal(calendar('UID:days@example\r\nDTSTART;VALUE=DATE:20270312\r\nRRULE:FREQ=DAILY;UNTIL=20270314'));
  assert.match(eventsToIcal(allDay.events), /RRULE:FREQ=DAILY;UNTIL=20270314\r\n/);
  const overnight = parseIcal(calendar('UID:night@example\r\nDTSTART:20270312T230000\r\nDTEND:20270313T010000\r\nRRULE:FREQ=DAILY'));
  assert.equal(overnight.events.length, 1);
  assert.equal(parseIcal(eventsToIcal(overnight.events)).events[0].endDate, '2027-03-13');
});
