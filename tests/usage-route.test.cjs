const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText, filename);

test('invalid reports avoid database work, and a failed usage index is retried', async () => {
  const originalLoad = Module._load; const originalError = console.error;
  const oldUri = process.env.MONGODB_URI; const oldSecret = process.env.RATE_LIMIT_SECRET;
  let rateCalls = 0; let databaseCalls = 0; let indexCalls = 0; let writes = 0; let visitorRecord;
  const collection = {
    async createIndex() { if (++indexCalls === 1) throw new Error('temporary index error'); return 'daily_metric'; },
    async updateOne() { writes++; },
  };
  Module._load = function (id, ...args) {
    if (id === 'next/server') return { NextResponse: { json: (data, init) => Response.json(data, init) } };
    if (id === '../../../lib/mongodb') return { getDatabase: async () => { databaseCalls++; return { collection: (name) => name === 'usage_visitors' ? { updateOne: async (filter, update) => { visitorRecord = { filter, update }; } } : collection }; } };
    if (id === '../../../lib/rate-limit') return { clientAddress: () => 'test', usageLimitPerHour: 240, enforceRateLimit: async () => { rateCalls++; return { allowed: true }; } };
    return originalLoad.call(this, id, ...args);
  };
  process.env.MONGODB_URI = 'test'; process.env.RATE_LIMIT_SECRET = 'test'; console.error = () => {};
  const request = (body) => new Request('http://localhost/api/usage', { method: 'POST', body });
  try {
    const { POST } = require('../app/api/usage/route.ts');
    assert.equal((await POST(request('x'.repeat(1025)))).status, 413);
    assert.equal((await POST(request('{broken'))).status, 400);
    assert.equal((await POST(request('null'))).status, 400);
    assert.equal((await POST(request(JSON.stringify({ action:'invalid', outcome:'success' })))).status, 400);
    assert.equal(rateCalls, 0); assert.equal(databaseCalls, 0);
    const valid = JSON.stringify({ action:'ics_import', outcome:'success', source:'ics' });
    assert.equal((await POST(request(valid))).status, 503);
    assert.equal((await POST(request(valid))).status, 202);
    assert.equal(indexCalls, 2); assert.equal(writes, 1); assert.equal(rateCalls, 2);
    const visitorId = '12345678-1234-4234-8234-123456789abc';
    assert.equal((await POST(request(JSON.stringify({ action:'calendar_event_save', outcome:'success', visitorId })))).status, 202);
    assert.notEqual(visitorRecord.filter._id, visitorId);
    assert.match(visitorRecord.update.$setOnInsert.firstSeenDay, /^\d{4}-\d{2}-\d{2}$/);
    const beforeInvalid = rateCalls;
    assert.equal((await POST(request(JSON.stringify({ action:'calendar_event_save', outcome:'success', visitorId:'not-valid' })))).status, 400);
    assert.equal(rateCalls, beforeInvalid);
  } finally {
    Module._load = originalLoad; console.error = originalError;
    if (oldUri === undefined) delete process.env.MONGODB_URI; else process.env.MONGODB_URI = oldUri;
    if (oldSecret === undefined) delete process.env.RATE_LIMIT_SECRET; else process.env.RATE_LIMIT_SECRET = oldSecret;
  }
});
