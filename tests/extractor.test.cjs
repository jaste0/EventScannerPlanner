const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');

// Run the project's TypeScript with its existing compiler, without another
// test-runner dependency or generated files in the repository.
require.extensions['.ts'] = (module, filename) => {
  const source = fs.readFileSync(filename, 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } });
  module._compile(compiled.outputText, filename);
};
const { extractEventsFromHtml, extractEventsFromText } = require('../lib/extractor.ts');
const { matchDetailEvent, withDetailOptions } = require('../lib/event-detail.ts');
const { prepareReview, sourceCandidateKey } = require('../lib/monitoring.ts');
const url = 'https://example.org/calendar';

test('plain language daily schedules produce a daily recurrence', () => {
  const events = extractEventsFromText('Library opens daily at 2:00 PM.');
  assert.ok(events.some((event) => event.recurrenceRule === 'FREQ=DAILY' && event.startTime === '14:00'));
});

test('impossible structured and natural-language dates are not converted into real events', () => {
  const html = '<script type="application/ld+json">{"@type":"Event","name":"Science Workshop","startDate":"2027-02-30"}</script>';
  assert.ok(!extractEventsFromHtml(html, url).some((event) => event.evidence === 'Schema.org event data'));
  const events = extractEventsFromText('Science Workshop\nFebruary 30, 2027\n7 PM', 'text');
  assert.ok(!events.some((event) => event.date === '2027-03-02' || event.date === '2027-02-30'));
});

test('structured missing end is estimated and cancellation stays explicit', () => {
  const html = '<script type="application/ld+json">{"@type":"Event","name":"Science Workshop","startDate":"2027-03-12T23:30","eventStatus":"https://schema.org/EventCancelled"}</script>';
  const event = extractEventsFromHtml(html, url).find((item) => item.evidence === 'Schema.org event data');
  assert.equal(event.status, 'cancelled');
  assert.equal(event.endTimeInferred, true);
  assert.equal(event.endDate, '2027-03-13');
  assert.equal(event.endTime, '00:30');
});

test('structured timestamps with offsets use the browser time zone', () => {
  const html = '<script type="application/ld+json">{"@type":"Event","name":"Science Workshop","startDate":"2027-03-13T02:00:00Z","endDate":"2027-03-13T03:00:00Z"}</script>';
  const event = extractEventsFromHtml(html, url, 'America/Los_Angeles').find((item) => item.evidence === 'Schema.org event data');
  assert.equal(event.date, '2027-03-12'); assert.equal(event.startTime, '18:00'); assert.equal(event.endTime, '19:00');
  assert.deepEqual(event.timeZoneOptions.source, { date:'2027-03-13', startTime:'02:00', endDate:'2027-03-13', endTime:'03:00' });
  assert.deepEqual(event.timeZoneOptions.local, { date:'2027-03-12', startTime:'18:00', endDate:'2027-03-12', endTime:'19:00' });
});

test('event-bound HTML time tags can provide a paired source and local time', () => {
  const html = '<article><h2>Science Workshop</h2><time datetime="2027-03-13T02:00:00Z">7 PM</time></article>';
  const event = extractEventsFromHtml(html, url, 'America/Los_Angeles').find((item) => item.evidence === 'HTML event block');
  assert.equal(event?.startTime, '18:00'); assert.equal(event?.timeZoneOptions?.source.date, '2027-03-13');
});

test('multiple unlabelled HTML timestamps are not assumed to be one time-zone interval', () => {
  const html = '<article><h2>Science Workshop</h2><time datetime="2027-03-13T02:00:00Z">First session</time><time datetime="2027-03-14T02:00:00Z">Second session</time></article>';
  const event = extractEventsFromHtml(html, url, 'America/Los_Angeles').find((item) => item.evidence === 'HTML event block');
  assert.ok(!event?.timeZoneOptions);
});

test('monitoring remembers the source-time choice across a later scan', () => {
  const html = '<script type="application/ld+json">{"@type":"Event","name":"Science Workshop","startDate":"2027-03-13T02:00:00Z"}</script>';
  const found = extractEventsFromHtml(html, url, 'America/Los_Angeles').find((event) => event.evidence === 'Schema.org event data');
  const chosen = { ...found, ...found.timeZoneOptions.source, timeZoneChoice:'source' };
  const previous = { key:sourceCandidateKey(chosen), event:chosen, listingEvent:chosen, included:true, calendarEventId:'local-id', selectedAlternatives:{} };
  const source = { id:'source', url, cadence:'daily', candidates:[previous], nextCheckAt:'2027-01-01', failureCount:0 };
  const review = prepareReview(source, [found]);
  assert.equal(review.newCount, 0); assert.equal(review.removedCount, 0); assert.equal(review.changedCount, 0);
  assert.equal(review.events[0].date, '2027-03-13'); assert.equal(review.events[0].startTime, '02:00');
});

test('shared meridiems and explicit overnight ranges use sensible dates', () => {
  const daytime = extractEventsFromText('October 21, 2027\nArt Workshop • 11 - 1 PM', 'text').find((event) => event.title === 'Art Workshop');
  assert.equal(daytime?.startTime, '11:00');
  assert.equal(daytime?.endTime, '13:00');
  const overnight = extractEventsFromText('October 21, 2027\nArt Workshop • 11 PM - 1 AM', 'text').find((event) => event.title === 'Art Workshop');
  assert.equal(overnight?.startTime, '23:00');
  assert.equal(overnight?.endDate, '2027-10-22');
  assert.equal(overnight?.endTime, '01:00');
});

test('JSON-LD parses valid JSON before decoding entities within its values', () => {
  const html = '<script type="application/ld+json">{"@type":"Event","name":"The &quot;Workshop&quot;","startDate":"2027-03-12T19:00"}</script>';
  assert.equal(extractEventsFromHtml(html, url).find((event) => event.evidence === 'Schema.org event data')?.title, 'The "Workshop"');
});

test('undoing and reapplying detail enrichment preserves later user edits', () => {
  const { toggleDetailPreservingEdits } = require('../lib/event-detail.ts');
  const original = { id:'a', title:'Original', date:'2027-03-12', endDate:'2027-03-12', startTime:'14:00', endTime:'15:00', location:'', notes:'', color:'blue', confidence:'medium', evidence:'listing', sourceUrl:url };
  const enriched = { ...original, location:'North Hall', detailScanned:true };
  const edited = { ...enriched, title:'My title' };
  const undone = toggleDetailPreservingEdits(edited, enriched, original);
  assert.equal(undone.title, 'My title'); assert.equal(undone.location, '');
  const reapplied = toggleDetailPreservingEdits({ ...undone, notes:'My note' }, original, enriched);
  assert.equal(reapplied.title, 'My title'); assert.equal(reapplied.notes, 'My note'); assert.equal(reapplied.location, 'North Hall');
});

test('poor scan notice uses the requested confidence thresholds', () => {
  const { isPoorImportResult } = require('../lib/import-quality.ts');
  const candidates = (high, medium, low) => [...Array(high).fill({ confidence:'high' }), ...Array(medium).fill({ confidence:'medium' }), ...Array(low).fill({ confidence:'low' })];
  assert.equal(isPoorImportResult(candidates(0, 0, 0)), true);
  assert.equal(isPoorImportResult(candidates(0, 0, 3)), true);
  assert.equal(isPoorImportResult(candidates(0, 1, 5)), true);
  assert.equal(isPoorImportResult(candidates(0, 1, 4)), false);
  assert.equal(isPoorImportResult(candidates(0, 2, 9)), false);
  assert.equal(isPoorImportResult(candidates(1, 0, 9)), false);
});

test('import blockers identify only selected candidate issues and allow confirmed statuses', () => {
  const { candidateImportProblem } = require('../lib/import-quality.ts');
  const event = { title:'Community event', date:'2027-03-12', endDate:'2027-03-12', startTime:'19:00', endTime:'20:00' };
  assert.equal(candidateImportProblem(event), undefined);
  assert.match(candidateImportProblem({ ...event, title:' ' }), /event name/i);
  assert.match(candidateImportProblem({ ...event, endTime:'19:00' }), /end time/i);
  assert.match(candidateImportProblem({ ...event, status:'cancelled' }), /confirm/i);
  assert.equal(candidateImportProblem({ ...event, status:'cancelled' }, 'cancelled'), undefined);
  assert.match(candidateImportProblem({ ...event, status:'postponed' }), /confirm/i);
  assert.equal(candidateImportProblem({ ...event, status:'rescheduled' }), undefined);
});

test('a rescheduled schema event with a valid new date remains importable', () => {
  const { candidateImportProblem } = require('../lib/import-quality.ts');
  const html = '<script type="application/ld+json">{"@type":"Event","name":"Community Concert","eventStatus":"https://schema.org/EventRescheduled","previousStartDate":"2027-03-12T19:00","startDate":"2027-04-02T19:00"}</script>';
  const event = extractEventsFromHtml(html, url).find((item) => item.evidence === 'Schema.org event data');
  assert.equal(event.status, 'rescheduled');
  assert.equal(event.date, '2027-04-02');
  assert.equal(candidateImportProblem(event), undefined);
});

test('schedule connectors distinguish bullet-separated details from time ranges', () => {
  for (const separator of ['•', '·', '‣', '▪']) {
    const events = extractEventsFromText(`October 21, 2027\nArt Workshop ${separator} 6 PM`, 'text');
    assert.ok(events.some((event) => event.title === 'Art Workshop' && event.startTime === '18:00'), separator);
  }
  for (const dash of ['-', '‐', '‑', '‒', '–', '—', '―', '−']) {
    const events = extractEventsFromText(`October 21, 2027\nArt Workshop ${dash} 6 ${dash} 8 PM`, 'text');
    assert.ok(events.some((event) => event.title === 'Art Workshop' && event.startTime === '18:00' && event.endTime === '20:00'), dash);
  }
});

test('detail note options select the strongest medium or high candidate while respecting edits', () => {
  const listing = { id:'a', title:'Science Workshop', date:'2027-03-12', endDate:'2027-03-12', startTime:'14:00', endTime:'15:00', location:'', notes:'', color:'blue', confidence:'medium', evidence:'listing', sourceUrl:url };
  const detail = { ...listing, confidence:'high', fieldAlternatives:{ notes:[{ value:'Low certainty', confidence:'low' }, { value:'Useful instructions', confidence:'medium' }, { value:'Official description', confidence:'high' }] } };
  const result = withDetailOptions(listing, detail);
  assert.equal(result.notes, 'Official description');
  assert.equal(result.fieldDefaults.notes, '');
  assert.equal(result.fieldAlternatives.notes.find((option) => option.value === 'Official description').source, 'detail');
  assert.equal(withDetailOptions(listing, detail, new Set(['notes'])).notes, '');
  assert.equal(withDetailOptions(listing, { ...detail, fieldAlternatives:{ notes:[{value:'Low certainty', confidence:'low'}] } }).notes, '');
  assert.equal(withDetailOptions({ ...listing, notes:'My notes', confidence:'high' }, detail).notes, 'My notes');
  assert.equal(withDetailOptions({ ...listing, confidence:'high' }, detail).notes, 'Official description');
});

test('event detail links come from event data or the matching title link', () => {
  const html = `<html><head><script type="application/ld+json">{"@type":"Event","name":"Science Workshop","startDate":"2027-03-12T14:00","url":"/events/science"}</script></head><body><article><h2><a href="/events/science">Science Workshop</a></h2><time datetime="2027-03-12T14:00">2 PM</time><a href="/venues/hall">Venue</a></article></body></html>`;
  const event = extractEventsFromHtml(html, url).find((item) => item.title === 'Science Workshop' && item.confidence === 'high');
  assert.equal(event.eventPageUrl, 'https://example.org/events/science');
});

test('detail matching requires a unique matching title and date and options do not overwrite the listing', () => {
  const listing = { id:'a', title:'Science Workshop', date:'2027-03-12', endDate:'2027-03-12', startTime:'14:00', endTime:'15:00', location:'', notes:'', color:'blue', confidence:'medium', evidence:'listing', sourceUrl:url };
  const detail = { ...listing, id:'b', location:'Room 3', notes:'Bring supplies', confidence:'high' };
  assert.equal(matchDetailEvent(listing, [detail])?.id, 'b');
  assert.equal(matchDetailEvent(listing, [detail, { ...detail, id:'c' }]), undefined);
  assert.equal(matchDetailEvent(listing, [{ ...detail, date:'2027-03-13' }]), undefined);
  const result = withDetailOptions(listing, detail);
  assert.equal(result.location, '');
  assert.ok(result.fieldAlternatives.location.some((option) => option.value === 'Room 3'));
  assert.ok(result.fieldAlternatives.notes.some((option) => option.value === 'Bring supplies'));
});

test('higher-confidence detail selects only explicit unedited fields, retaining the listing default', () => {
  const listing = { id:'a', title:'Science Workshop', date:'2027-03-12', endDate:'2027-03-12', startTime:'14:00', endTime:'15:00', location:'North Hall', notes:'', color:'blue', confidence:'medium', evidence:'listing', sourceUrl:url };
  const detail = { ...listing, id:'b', endTime:'16:00', location:'South Hall', confidence:'high', explicitFields:['location'] };
  const result = withDetailOptions(listing, detail);
  assert.equal(result.location, 'South Hall');
  assert.equal(result.fieldDefaults.location, 'North Hall');
  assert.equal(result.endTime, '15:00');
  assert.ok(result.fieldAlternatives.endTime.some((option) => option.value === '16:00'));
  assert.equal(withDetailOptions(listing, detail, new Set(['location'])).location, 'North Hall');
  assert.equal(withDetailOptions({ ...listing, confidence:'high' }, detail).location, 'North Hall');
  assert.equal(listing.location, 'North Hall');
});

test('monitor retains reviewed detail when an unrelated listing field changes', () => {
  const listing = { id:'a', title:'Science Workshop', date:'2027-03-12', endDate:'2027-03-12', startTime:'14:00', endTime:'15:00', location:'', notes:'', color:'blue', confidence:'medium', evidence:'listing', sourceUrl:url };
  const reviewed = { ...listing, location:'Room 3', detailScanned:true };
  const source = { id:'s', url, cadence:'daily', candidates:[{ key:sourceCandidateKey(reviewed), event:reviewed, listingEvent:listing, included:true, selectedAlternatives:{} }], nextCheckAt:'2027-01-01', failureCount:0 };
  const review = prepareReview(source, [{ ...listing, startTime:'15:00' }]);
  assert.equal(review.events[0].location, 'Room 3');
  assert.equal(review.events[0].startTime, '15:00');
  assert.equal(review.events[0].previouslyDetailScanned, true);
});

test('repeated list cards recognize explicitly marked names and date-only events', () => {
  const html = `<main><ul>
    <li><span itemprop="name">Science Fair</span><time datetime="2027-03-12">March 12</time></li>
    <li><span itemprop="name">Community Festival</span><time datetime="2027-03-13">March 13</time></li>
  </ul></main>`;
  const events = extractEventsFromHtml(html, url);
  for (const [title, date] of [['Science Fair', '2027-03-12'], ['Community Festival', '2027-03-13']]) {
    assert.ok(events.some((event) => event.title === title && event.date === date && event.allDay && (event.evidence === 'Repeated HTML cards' || event.supportingEvidence?.includes('Repeated HTML cards'))), title);
  }
});

test('a date-only machine value with a visible time is timed, not all-day', () => {
  const html = `<main><section><div><h3>Science Workshop</h3><time datetime="2027-03-12">March 12</time><span>2:00 PM</span></div><div><h3>Poetry Reading</h3><time datetime="2027-03-13">March 13</time><span>7:00 PM</span></div></section></main>`;
  const events = extractEventsFromHtml(html, url);
  assert.ok(events.some((event) => event.title === 'Science Workshop' && event.date === '2027-03-12' && !event.allDay && event.startTime === '14:00'));
});

test('matched repeated cards offer explicit location and conflicting visible time without overwriting structured fields', () => {
  const html = `<html><head><script type="application/ld+json">{"@type":"Event","name":"Science Workshop","startDate":"2027-03-12T14:00","location":"North Campus"}</script></head><body><main><section>
    <div><h3>Science Workshop</h3><time datetime="2027-03-12T14:00">3:00 PM</time><address>South Campus</address></div>
    <div><h3>Poetry Reading</h3><time datetime="2027-03-13T19:00">7:00 PM</time><address>Town Hall</address></div>
  </section></main></body></html>`;
  const events = extractEventsFromHtml(html, url);
  const event = events.find((item) => item.evidence === 'Schema.org event data' && item.title === 'Science Workshop');
  assert.ok(event);
  assert.equal(event.startTime, '14:00');
  assert.equal(event.location, 'North Campus');
  assert.ok(event.fieldAlternatives?.startTime?.some((option) => option.value === '15:00' && option.confidence === 'low'));
  assert.ok(event.fieldAlternatives?.location?.some((option) => option.value === 'South Campus' && option.confidence === 'low'));
  const other = events.find((item) => item.evidence === 'Repeated HTML cards' && item.title === 'Poetry Reading');
  assert.equal(other?.location, 'Town Hall');
  assert.ok(!other?.fieldAlternatives?.startTime);
});

test('repeated cards record exact agreement without changing confidence or adding duplicates', () => {
  const html = `<html><head><script type="application/ld+json">{"@type":"Event","name":"Science Workshop","startDate":"2027-03-12T14:00","description":"Supplies included."}</script></head><body><main><section>
    <div><h3>Science Workshop</h3><time datetime="2027-03-12T14:00">Friday</time></div>
    <div><h3>Poetry Reading</h3><time datetime="2027-03-13T19:00">Saturday</time></div>
  </section></main></body></html>`;
  const matches = extractEventsFromHtml(html, url).filter((event) => event.title === 'Science Workshop' && event.date === '2027-03-12' && event.startTime === '14:00');
  assert.equal(matches.length, 1);
  assert.equal(matches[0].confidence, 'high');
  assert.equal(matches[0].notes, 'Supplies included.');
  assert.ok(matches[0].supportingEvidence?.includes('Repeated HTML cards'));
});

test('repeated-card agreement requires matching time and does not alter other dates', () => {
  const html = `<html><head><script type="application/ld+json">{"@type":"Event","name":"Science Workshop","startDate":"2027-03-12T15:00"}</script></head><body><main><section>
    <div><h3>Science Workshop</h3><time datetime="2027-03-12T14:00">Friday</time></div>
    <div><h3>Science Workshop</h3><time datetime="2027-03-13T14:00">Saturday</time></div>
  </section></main></body></html>`;
  const events = extractEventsFromHtml(html, url);
  const structured = events.find((event) => event.evidence === 'Schema.org event data');
  assert.ok(structured);
  assert.ok(!structured.supportingEvidence?.includes('Repeated HTML cards'));
  assert.ok(events.some((event) => event.evidence === 'Repeated HTML cards' && event.startTime === '14:00' && event.date === '2027-03-12'));
  assert.ok(events.some((event) => event.evidence === 'Repeated HTML cards' && event.date === '2027-03-13'));
});

test('repeated unmarked cards offer separate low-confidence event candidates', () => {
  const html = `<main><h1>Campus activities</h1><section>
    <div><h3>Science Workshop</h3><time datetime="2027-03-12T14:00">Friday afternoon</time></div>
    <div><h3>Poetry Reading</h3><time datetime="2027-03-13T19:00">Saturday evening</time></div>
  </section></main>`;
  const events = extractEventsFromHtml(html, url);
  for (const [title, date, startTime] of [['Science Workshop', '2027-03-12', '14:00'], ['Poetry Reading', '2027-03-13', '19:00']]) {
    const event = events.find((item) => item.evidence === 'Repeated HTML cards' && item.title === title);
    assert.ok(event, title);
    assert.equal(event.date, date);
    assert.equal(event.startTime, startTime);
    assert.equal(event.confidence, 'low');
  }
});

test('repeated navigation, undated cards, and isolated structures do not become repeated-card events', () => {
  const html = `<main><nav><div><h3>Upcoming Events</h3><time datetime="2027-03-12T14:00">Friday</time></div><div><h3>Community Calendar</h3><time datetime="2027-03-13T14:00">Saturday</time></div></nav><section><div><h3>Library Resources</h3></div><div><h3>Student Services</h3></div></section><section><div><h3>Special Workshop</h3><time datetime="2027-03-14T14:00">Sunday</time></div><div><h3>Other Resources</h3></div></section></main>`;
  assert.ok(!extractEventsFromHtml(html, url).some((event) => event.evidence === 'Repeated HTML cards'));
});

test('same-name repeated events on different dates remain separate', () => {
  const html = `<main><section><div><h3>Science Workshop</h3><time datetime="2027-03-12T14:00">Friday</time></div><div><h3>Science Workshop</h3><time datetime="2027-03-13T14:00">Saturday</time></div></section></main>`;
  const events = extractEventsFromHtml(html, url).filter((event) => event.evidence === 'Repeated HTML cards');
  assert.deepEqual(events.map((event) => event.date), ['2027-03-12', '2027-03-13']);
});

test('explicit multi-day card ranges set an end date and omit date-only notes', () => {
  const html = `<html><body><article><h2>Community Workshop</h2><p>Friday, November 13, 2026 -</p><p>Sunday, November 15, 2026 12:00pm</p><p>Bring your own supplies.</p></article></body></html>`;
  const event = extractEventsFromHtml(html, url).find((item) => item.title === 'Community Workshop' && (item.evidence === 'HTML event block' || item.mergedFrom?.some((source) => source.evidence === 'HTML event block')));
  assert.ok(event);
  assert.equal(event.date, '2026-11-13');
  assert.equal(event.endDate, '2026-11-15');
  assert.equal(event.endTime, '12:00');
  assert.ok(event.fieldAlternatives?.notes?.some((option) => option.value.includes('Bring your own supplies.')));
  assert.ok(!event.fieldAlternatives?.notes?.some((option) => option.value.includes('Sunday, November 15')));
});

test('unconnected adjacent dates are not assumed to be an event range', () => {
  const html = `<html><body><article><h2>Community Workshop</h2><p>November 13, 2026</p><p>November 15, 2026</p></article></body></html>`;
  const event = extractEventsFromHtml(html, url).find((item) => item.evidence === 'HTML event block');
  assert.ok(event);
  assert.equal(event.endDate, event.date);
});

test('date ranges accept dash variants but not bullets as range evidence', () => {
  for (const connector of ['–', '—', '−', '‑']) {
    const html = `<article><h2>Community Workshop</h2><p>November 13, 2026 ${connector} November 15, 2026</p></article>`;
    const event = extractEventsFromHtml(html, url).find((item) => item.evidence === 'HTML event block');
    assert.equal(event?.endDate, '2026-11-15', connector);
  }
  const html = '<article><h2>Community Workshop</h2><p>November 13, 2026 • November 15, 2026</p></article>';
  const event = extractEventsFromHtml(html, url).find((item) => item.evidence === 'HTML event block');
  assert.equal(event?.endDate, event?.date);
});

test('explicitly typed event cards with a heading and machine-readable date have high confidence', () => {
  const html = `<html><body><article itemscope itemtype="https://schema.org/Event"><h2>Science Workshop</h2><time datetime="2027-03-12T14:00">March 12</time></article><article><h2>Music Workshop</h2><time datetime="2027-03-13T14:00">March 13</time></article></body></html>`;
  const events = extractEventsFromHtml(html, url);
  assert.equal(events.find((event) => event.title === 'Science Workshop')?.confidence, 'high');
  assert.equal(events.find((event) => event.title === 'Music Workshop')?.confidence, 'medium');
});

test('card headings and datetime attributes bind each event to its own time', () => {
  const html = `<html><body><h1>Community calendar</h1><div class="schedule">
    <article><h2>Robotics Workshop</h2><time datetime="2027-03-12T14:30">Friday afternoon</time></article>
    <article><h2>Poetry Reading</h2><time datetime="2027-03-13T19:00">Saturday evening</time></article>
  </div></body></html>`;
  const events = extractEventsFromHtml(html, url);
  for (const [title, date, time] of [['Robotics Workshop', '2027-03-12', '14:30'], ['Poetry Reading', '2027-03-13', '19:00']]) {
    assert.ok(events.some((event) => event.title === title && event.date === date && event.startTime === time && event.confidence !== 'low'), title);
    assert.ok(!events.some((event) => event.title === title && event.evidence === 'HTML event block' && event.date !== date), title);
  }
});

test('a date heading supplies context to time-only schedule rows', () => {
  const html = `<html><body><h1>School program</h1><h2>March 12, 2027</h2><ul>
    <li>Science Workshop 2:00 PM</li><li>Music Performance 4:00 PM</li>
  </ul></body></html>`;
  const events = extractEventsFromHtml(html, url);
  assert.ok(events.some((event) => event.title.includes('Science Workshop') && event.date === '2027-03-12'));
  assert.ok(events.some((event) => event.title.includes('Music Performance') && event.date === '2027-03-12'));
});

test('OCR nearby text stays optional and structured descriptions stay selected', () => {
  const ocr = extractEventsFromText('Apr 23, 2027\nSpring Workshop\n7:45 PM\nBring your own supplies', 'image');
  const candidate = ocr.find((event) => event.title === 'Spring Workshop' && event.evidence.includes('OCR'));
  assert.ok(candidate);
  assert.equal(candidate.notes, '');
  assert.ok(candidate.fieldAlternatives?.notes?.some((option) => option.value.includes('Bring your own supplies')));
  const html = `<html><head><script type="application/ld+json">{"@type":"Event","name":"Spring Workshop","startDate":"2027-04-23T19:45","description":"Bring your own supplies"}</script></head><body></body></html>`;
  const structured = extractEventsFromHtml(html, url).find((event) => event.evidence === 'Schema.org event data');
  assert.equal(structured.notes, 'Bring your own supplies');
});

test('matching structured and HTML events keep independent note evidence', () => {
  const html = `<html><head><script type="application/ld+json">{"@type":"Event","name":"Science Workshop","startDate":"2027-03-12T14:00","description":"Materials are included."}</script></head><body>
    <article><h2>Science Workshop</h2><time datetime="2027-03-12T14:00">March 12, 2027 2:00 PM</time><p>Registration opens next week.</p></article>
  </body></html>`;
  const event = extractEventsFromHtml(html, url).find((item) => item.title === 'Science Workshop' && item.confidence === 'high');
  assert.ok(event);
  assert.equal(event.notes, 'Materials are included.');
  assert.ok(event.mergedFrom?.some((item) => item.evidence === 'HTML event block'));
  assert.ok(event.fieldAlternatives?.notes?.some((option) => option.value.includes('Registration opens next week.')));
});
