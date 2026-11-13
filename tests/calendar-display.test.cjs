const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText, filename);
const { displayEventsForDay, displayOccurrence, upcomingEvents } = require('../lib/calendar-display.ts');
const base = { id:'a', title:'Workshop', date:'2027-03-12', endDate:'2027-03-12', startTime:'23:30', endTime:'23:45', location:'', notes:'', color:'blue' };

test('a visual shift crosses midnight without changing the saved event', () => {
  assert.equal(displayEventsForDay([base], '2027-03-12', 60).length, 0);
  const shifted = displayEventsForDay([base], '2027-03-13', 60)[0];
  assert.equal(shifted.startTime, '00:30'); assert.equal(shifted.endTime, '00:45');
  assert.equal(base.date, '2027-03-12'); assert.equal(base.startTime, '23:30');
  assert.equal(displayOccurrence(base, base.date, -15).startTime, '23:15');
});

test('all-day events remain on their dates and midnight endings do not add a day', () => {
  const allDay = { ...base, allDay:true };
  assert.equal(displayEventsForDay([allDay], '2027-03-12', 120).length, 1);
  assert.equal(displayEventsForDay([allDay], '2027-03-13', 120).length, 0);
  const midnight = { ...base, startTime:'23:00', endTime:'00:00', endDate:'2027-03-13' };
  assert.equal(displayEventsForDay([midnight], '2027-03-13', 0).length, 0);
});

test('weekly occurrences shift to the following calendar day', () => {
  const weekly = { ...base, recurrenceRule:'FREQ=WEEKLY;BYDAY=FR' };
  assert.equal(displayEventsForDay([weekly], '2027-03-20', 60)[0].startTime, '00:30');
  assert.equal(displayEventsForDay([weekly], '2027-03-19', 60).length, 0);
});

test('upcoming finds future weekly occurrences and respects visual shifts', () => {
  const weekly = { ...base, recurrenceRule:'FREQ=WEEKLY;BYDAY=FR' };
  assert.equal(upcomingEvents([weekly], '2027-03-15', 0)[0].date, '2027-03-19');
  assert.equal(upcomingEvents([weekly], '2027-03-20', 60)[0].date, '2027-03-20');
  assert.equal(upcomingEvents([weekly], '2035-01-01', 0)[0].date, '2035-01-05');
});

test('upcoming includes ongoing multi-day events but not midnight endings', () => {
  const allDay = { ...base, allDay: true, date:'2027-03-10', endDate:'2027-03-14' };
  const midnight = { ...base, date:'2027-03-11', endDate:'2027-03-12', endTime:'00:00' };
  assert.equal(upcomingEvents([allDay], '2027-03-12', 0).length, 1);
  assert.equal(upcomingEvents([midnight], '2027-03-12', 0).length, 0);
  assert.equal(upcomingEvents([{ ...allDay, recurrenceRule:'FREQ=WEEKLY;BYDAY=WE' }], '2027-03-18', 0)[0].date, '2027-03-17');
});

test('daily, biweekly, monthly and yearly repeats obey their end dates', () => {
  const daily = { ...base, recurrenceRule:'FREQ=DAILY;UNTIL=20270314T235959' };
  assert.equal(displayEventsForDay([daily], '2027-03-14', 0).length, 1);
  assert.equal(displayEventsForDay([daily], '2027-03-15', 0).length, 0);
  const biweekly = { ...base, recurrenceRule:'FREQ=WEEKLY;INTERVAL=2;BYDAY=FR' };
  assert.equal(displayEventsForDay([biweekly], '2027-03-19', 0).length, 0);
  assert.equal(displayEventsForDay([biweekly], '2027-03-26', 0).length, 1);
  const monthly = { ...base, date:'2027-01-31', endDate:'2027-01-31', recurrenceRule:'FREQ=MONTHLY' };
  assert.equal(displayEventsForDay([monthly], '2027-02-28', 0).length, 0);
  assert.equal(displayEventsForDay([monthly], '2027-03-31', 0).length, 1);
  const leap = { ...base, date:'2028-02-29', endDate:'2028-02-29', recurrenceRule:'FREQ=YEARLY' };
  assert.equal(upcomingEvents([leap], '2029-01-01', 0)[0].date, '2032-02-29');
});
