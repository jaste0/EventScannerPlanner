const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText, filename);
const { isPublicAddress, isPublicUrl, isStandardWebPort, pinnedLookup, fetchPublicPage, PrivateAddressError, UnsupportedPortError } = require('../lib/public-fetch.ts');
const { readLimitedJson, RequestTooLargeError } = require('../lib/request-body.ts');

test('private, reserved and IPv4-mapped addresses cannot be fetched', () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.1.1', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1', '2002:7f00:1::1', '2001:db8::1']) assert.equal(isPublicAddress(address), false, address);
  assert.equal(isPublicAddress('8.8.8.8'), true);
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
  assert.equal(isPublicUrl(new URL('https://127.0.0.1')), false);
  assert.equal(isPublicUrl(new URL('https://user:password@example.com')), false);
});

test('connection lookup returns the validated address without resolving the hostname again', () => {
  const lookup = pinnedLookup({ address:'8.8.8.8', family:4 });
  lookup('example.org', {}, (error, address, family) => { assert.equal(error, null); assert.equal(address, '8.8.8.8'); assert.equal(family, 4); });
  lookup('example.org', { all:true }, (error, addresses) => { assert.equal(error, null); assert.deepEqual(addresses, [{ address:'8.8.8.8', family:4 }]); });
});

test('only standard HTTP and HTTPS ports are accepted', () => {
  for (const url of ['http://example.org', 'http://example.org:80', 'https://example.org', 'https://example.org:443']) {
    assert.equal(isStandardWebPort(new URL(url)), true, url);
    assert.equal(isPublicUrl(new URL(url)), true, url);
  }
  for (const url of ['http://example.org:8080', 'https://example.org:8443', 'http://example.org:443', 'https://example.org:80']) {
    assert.equal(isStandardWebPort(new URL(url)), false, url);
    assert.equal(isPublicUrl(new URL(url)), false, url);
  }
});

test('request body size is enforced even without a content-length header', async () => {
  const good = new Request('https://example.com', { method:'POST', body:'{"text":"ok"}' });
  assert.deepEqual(await readLimitedJson(good, 20), { text:'ok' });
  const oversized = new Request('https://example.com', { method:'POST', body:'{"text":"too big"}' });
  await assert.rejects(readLimitedJson(oversized, 8), RequestTooLargeError);
});

test('redirects are resolved and checked independently while each connection stays pinned', async () => {
  const dns = require('node:dns/promises'); const https = require('node:https');
  const { EventEmitter } = require('node:events'); const { Readable } = require('node:stream');
  const originalLookup = dns.lookup, originalRequest = https.request; const connections = [];
  dns.lookup = async (host) => [{ address: host === 'private.example' ? '127.0.0.1' : host === 'next.example' ? '1.1.1.1' : '8.8.8.8', family:4 }];
  https.request = (url, options, callback) => {
    options.lookup(url.hostname, { all:true }, (_error, addresses) => connections.push({ host:url.hostname, address:addresses[0].address, agent:options.agent }));
    const req = new EventEmitter();
    req.end = () => { const response = Readable.from(url.hostname === 'start.example' ? [] : [Buffer.from('ok')]); response.statusCode = url.hostname === 'start.example' ? 302 : 200; response.headers = url.hostname === 'start.example' ? { location:'https://next.example/events' } : { 'content-type':'text/html' }; process.nextTick(() => callback(response)); };
    return req;
  };
  try {
    const result = await fetchPublicPage(new URL('https://start.example/'), 100);
    assert.equal(result.body, 'ok'); assert.deepEqual(connections, [{ host:'start.example', address:'8.8.8.8', agent:false }, { host:'next.example', address:'1.1.1.1', agent:false }]);
    https.request = (url, options, callback) => { const req = new EventEmitter(); req.end = () => { const response = Readable.from([]); response.statusCode = 302; response.headers = { location:'https://private.example/' }; process.nextTick(() => callback(response)); }; return req; };
    await assert.rejects(fetchPublicPage(new URL('https://start.example/'), 100), PrivateAddressError);
    let requested = 0;
    https.request = (url, options, callback) => { requested++; const req = new EventEmitter(); req.end = () => { const response = Readable.from([]); response.statusCode = 302; response.headers = { location:'https://next.example:8443/' }; process.nextTick(() => callback(response)); }; return req; };
    await assert.rejects(fetchPublicPage(new URL('https://start.example/'), 100), UnsupportedPortError);
    assert.equal(requested, 1, 'redirect must be rejected before a second connection');
  } finally { dns.lookup = originalLookup; https.request = originalRequest; }
});
