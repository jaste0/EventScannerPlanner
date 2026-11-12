const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText, filename);

test('failed MongoDB connection can recover on a later request', async () => {
  const previousUri = process.env.MONGODB_URI;
  const originalLoad = Module._load;
  const originalNow = Date.now;
  const originalError = console.error;
  let now = 1000; let attempts = 0; let closes = 0;
  process.env.MONGODB_URI = 'mongodb://example.invalid';
  Date.now = () => now;
  console.error = () => {};
  class FakeClient {
    constructor(uri, options) { assert.equal(options.serverSelectionTimeoutMS, 5000); }
    async connect() { if (++attempts === 1) throw new Error('temporary'); return this; }
    async close() { closes++; }
    db(name) { return { name }; }
  }
  Module._load = function (id, ...args) { return id === 'mongodb' ? { MongoClient: FakeClient } : originalLoad.call(this, id, ...args); };
  try {
    const { getDatabase } = require('../lib/mongodb.ts');
    const first = getDatabase(); const concurrent = getDatabase();
    await assert.rejects(first, /temporary/); await assert.rejects(concurrent, /temporary/);
    assert.equal(attempts, 1); assert.equal(closes, 1);
    await assert.rejects(getDatabase(), /temporarily unavailable/);
    now += 1001;
    assert.equal((await getDatabase()).name, process.env.MONGODB_DB || 'CalendarUsage');
    assert.equal(attempts, 2);
  } finally {
    Module._load = originalLoad; Date.now = originalNow; console.error = originalError;
    if (previousUri === undefined) delete process.env.MONGODB_URI; else process.env.MONGODB_URI = previousUri;
    delete global._mongoClientPromise;
  }
});

test('failed index creation is retried instead of caching its rejection', async () => {
  const originalLoad = Module._load; const originalError = console.error; const previousSecret = process.env.RATE_LIMIT_SECRET;
  let calls = 0;
  const collection = {
    async createIndex() { if (++calls === 1) throw new Error('index temporary'); return 'index'; },
    async findOneAndUpdate() { return { count: 1 }; },
  };
  Module._load = function (id, ...args) { return id === './mongodb' ? { getDatabase: async () => ({ collection: () => collection }) } : originalLoad.call(this, id, ...args); };
  process.env.RATE_LIMIT_SECRET = 'test-secret'; console.error = () => {};
  try {
    const { enforceRateLimit } = require('../lib/rate-limit.ts');
    const options = { scope:'test', identifiers:['ip'], limit:5, windowMs:60000 };
    await assert.rejects(enforceRateLimit(options), /index temporary/);
    assert.equal((await enforceRateLimit(options)).allowed, true);
    assert.equal(calls, 4);
  } finally {
    Module._load = originalLoad; console.error = originalError;
    if (previousSecret === undefined) delete process.env.RATE_LIMIT_SECRET; else process.env.RATE_LIMIT_SECRET = previousSecret;
  }
});
