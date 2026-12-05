const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, filename);
const { normalizeImportUrl, siteNoticeFor } = require('../lib/import-url.ts');

test('bare addresses use HTTPS while explicit HTTP is preserved', () => {
  assert.equal(normalizeImportUrl('  example.com/events?q=1  '), 'https://example.com/events?q=1');
  assert.equal(normalizeImportUrl('example.com:443/events'), 'https://example.com/events');
  assert.equal(normalizeImportUrl('//example.com/events'), 'https://example.com/events');
  assert.equal(normalizeImportUrl('http://example.com/events'), 'http://example.com/events');
  assert.equal(normalizeImportUrl('https://example.com/events'), 'https://example.com/events');
});

test('invalid protocols and credentials cannot become website addresses', () => {
  for (const input of ['', 'ftp://example.com/a', 'javascript:alert(1)', 'https://user:pass@example.com', 'https://', 'https:/example.com']) assert.equal(normalizeImportUrl(input), null, input);
});

test('the current site is matched exactly and site rules can allow or stop scans', () => {
  const origin = 'https://calendar.example';
  assert.deepEqual(siteNoticeFor('https://calendar.example/path', origin), { message:'Nice try.', scan:false });
  assert.equal(siteNoticeFor('https://calendar.example.attacker.test/', origin), null);
  assert.equal(siteNoticeFor('https://other.example/', origin), null);
  const rules = [{ hostname:'events.example', pathPrefix:'/calendar', message:'Heads up', scan:true }, { hostname:'blocked.example', message:'Hello', scan:false }];
  assert.deepEqual(siteNoticeFor('https://events.example/calendar/week', origin, rules), { message:'Heads up', scan:true });
  assert.equal(siteNoticeFor('https://events.example/calendars', origin, rules), null);
  assert.deepEqual(siteNoticeFor('https://blocked.example/', origin, rules), { message:'Hello', scan:false });
  assert.equal(siteNoticeFor('http://localhost:3001/', 'http://localhost:3001').scan, false);
  assert.equal(siteNoticeFor('http://localhost:3002/', 'http://localhost:3001'), null);
});

test('site messages match pages and subdomains without matching unrelated domains', () => {
  const origin = 'https://calendar.example';
  for (const address of ['https://youtube.com/watch?v=1', 'https://www.youtube.com/', 'https://m.youtube.com/shorts/1', 'https://youtu.be/abc', 'https://YOUTUBE.COM./channel/1']) {
    assert.deepEqual(siteNoticeFor(address, origin), { message:'Just watch the videos.', scan:true }, address);
  }
  for (const address of ['https://google.com/', 'https://www.google.com/search?q=test', 'https://maps.google.com/location']) {
    assert.deepEqual(siteNoticeFor(address, origin), { message:'You want to search the searcher?', scan:true }, address);
  }
  for (const address of ['https://reddit.com/', 'https://old.reddit.com/r/example/', 'https://www.reddit.com/r/test/comments/123']) {
    assert.deepEqual(siteNoticeFor(address, origin), { message:'I read it.', scan:true }, address);
  }
  for (const address of ['https://notyoutube.com/', 'https://youtube.com.other.example/', 'https://fakegoogle.com/', 'https://reddit.com.example/']) {
    assert.equal(siteNoticeFor(address, origin), null, address);
  }
});
