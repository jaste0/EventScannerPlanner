const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, filename);
const { runScan, ScanTimeoutError, ScanRejectedError } = require('../lib/scan-execution.ts');

test('scanner worker processes ordinary text and returns candidates', async () => {
  const result = await runScan({ kind:'text', input:'March 12, 2027\nCommunity Workshop • 7 PM', sourceUrl:'pasted-text' });
  assert.ok(result.events.some((event) => event.title === 'Community Workshop'));
});

test('scanner rejects oversized text and overly deep HTML', async () => {
  await assert.rejects(runScan({ kind:'text', input:'x'.repeat(64001), sourceUrl:'pasted-text' }), ScanRejectedError);
  await assert.rejects(runScan({ kind:'html', input:'<div>'.repeat(70) + 'text' + '</div>'.repeat(70), sourceUrl:'https://example.org' }), ScanRejectedError);
});

test('a complete page above the old 750 KB limit can still be scanned', async () => {
  const html = `<html><head><script>${'x'.repeat(800_000)}</script><script type="application/ld+json">{"@type":"Event","name":"Community Workshop","startDate":"2027-03-12T19:00"}</script></head><body></body></html>`;
  const result = await runScan({ kind:'html', input:html, sourceUrl:'https://example.org', timeZone:'UTC' });
  assert.ok(result.events.some((event) => event.title === 'Community Workshop'));
  assert.equal(result.truncated, false);
});

test('scanner stops generating candidates before reconciling an oversized event list', async () => {
  const data = Array.from({ length:401 }, (_, index) => ({ '@type':'Event', name:`Workshop ${index}`, startDate:'2027-03-12T19:00' }));
  const html = `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
  await assert.rejects(runScan({ kind:'html', input:html, sourceUrl:'https://example.org', timeZone:'UTC' }), ScanRejectedError);
});

test('scanner worker can be forcibly stopped by a deadline', async () => {
  await assert.rejects(runScan({ kind:'text', input:'March 12, 2027\nCommunity Workshop • 7 PM', sourceUrl:'pasted-text' }, 1), ScanTimeoutError);
});
