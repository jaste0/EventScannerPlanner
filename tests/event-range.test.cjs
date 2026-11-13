const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, filename);
const { adjustEventRange } = require('../lib/event-time.ts');
const event = { date:'2027-03-12', endDate:'2027-03-12', startTime:'09:00', endTime:'10:00' };

test('start and end edits repair reversed times including midnight', () => {
  assert.deepEqual(adjustEventRange({ ...event, startTime:'23:30' }, 'startTime'), { ...event, startTime:'23:30', endDate:'2027-03-13', endTime:'00:30' });
  assert.deepEqual(adjustEventRange({ ...event, endTime:'00:30' }, 'endTime'), { ...event, date:'2027-03-11', startTime:'23:30', endTime:'00:30' });
});
test('date edits keep a valid range, preserve valid times and tolerate incomplete fields', () => {
  assert.deepEqual(adjustEventRange({ ...event, date:'2027-03-14' }, 'date'), { ...event, date:'2027-03-14', endDate:'2027-03-14' });
  assert.deepEqual(adjustEventRange({ ...event, endDate:'2027-03-10' }, 'endDate'), { ...event, date:'2027-03-10', endDate:'2027-03-10' });
  const blank = { ...event, date:'' }; assert.deepEqual(adjustEventRange(blank, 'date'), blank);
  const allDay = { ...event, date:'2027-03-14', startTime:'23:00', allDay:true };
  assert.equal(adjustEventRange(allDay, 'date').endDate, '2027-03-14');
  assert.equal(adjustEventRange(allDay, 'date').endTime, '10:00');
});
test('calendar boundaries do not produce unsupported years', () => {
  const last = { ...event, date:'9999-12-31', endDate:'9999-12-31', startTime:'23:00' };
  assert.deepEqual(adjustEventRange(last, 'startTime'), last);
  const first = { ...event, date:'1000-01-01', endDate:'1000-01-01', endTime:'00:30' };
  assert.deepEqual(adjustEventRange(first, 'endTime'), first);
});
