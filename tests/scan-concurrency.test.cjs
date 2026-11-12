const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, filename);
const db = require('../lib/mongodb.ts');
const { acquireScanSlot } = require('../lib/scan-concurrency.ts');

test('scan slots cap local concurrency, release safely, and use expiring database leases', async () => {
  const priorUri = process.env.MONGODB_URI, priorSecret = process.env.RATE_LIMIT_SECRET, priorDb = db.getDatabase;
  const slots = new Map();
  process.env.MONGODB_URI = 'test-only'; process.env.RATE_LIMIT_SECRET = 'test-only';
  db.getDatabase = async () => ({ collection: () => ({
    findOneAndUpdate: async (filter, update) => {
      const previous = slots.get(filter._id);
      if (previous && previous.expiresAt > filter.expiresAt.$lte) { const error = new Error('duplicate'); error.code = 11000; throw error; }
      const slot = { _id:filter._id, ...update.$set }; slots.set(filter._id, slot); return slot;
    },
    deleteOne: async (filter) => { if (slots.get(filter._id)?.owner === filter.owner) slots.delete(filter._id); },
  }) });
  try {
    const first = await acquireScanSlot(); const second = await acquireScanSlot();
    assert.equal(typeof first, 'function'); assert.equal(typeof second, 'function'); assert.equal(slots.size, 2);
    assert.equal(await acquireScanSlot(), null);
    await first(); await first(); assert.equal(slots.size, 1);
    const replacement = await acquireScanSlot(); assert.equal(typeof replacement, 'function');
    await second(); await replacement(); assert.equal(slots.size, 0);
  } finally {
    db.getDatabase = priorDb;
    if (priorUri === undefined) delete process.env.MONGODB_URI; else process.env.MONGODB_URI = priorUri;
    if (priorSecret === undefined) delete process.env.RATE_LIMIT_SECRET; else process.env.RATE_LIMIT_SECRET = priorSecret;
  }
});
