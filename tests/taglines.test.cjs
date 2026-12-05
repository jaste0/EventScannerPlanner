const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021 } }).outputText, filename);
const { selectTagline, DEFAULT_TAGLINE, taglines, taglineWordLists } = require('../lib/taglines.ts');

test('save-time message is eligible after both import types', () => {
  const entry = taglines.find((line) => line.id === 'save-time');
  assert.equal(entry.text, "it's that easy to save time.");
  assert.equal(selectTagline('import', undefined, () => 0, [entry]).text, entry.text);
  assert.equal(selectTagline('smart-import', undefined, () => 0, [entry]).text, entry.text);
  assert.equal(selectTagline('startup', undefined, () => 0, [entry]).text, DEFAULT_TAGLINE);
});

test('the new startup and post-import messages only appear for their specified actions', () => {
  for (const id of ['shall-we', 'jot-this-down', 'thank-you']) {
    const entry = taglines.find((line) => line.id === id);
    assert.equal(selectTagline('startup', undefined, () => 0, [entry]).text, entry.text);
    assert.equal(selectTagline('import', undefined, () => 0, [entry]).text, DEFAULT_TAGLINE);
  }
  for (const id of ['my-lord', 'time-flies', 'cooking', 'timed-saved']) {
    const entry = taglines.find((line) => line.id === id);
    assert.equal(selectTagline('import', undefined, () => 0, [entry]).text, entry.text);
    assert.equal(selectTagline('smart-import', undefined, () => 0, [entry]).text, entry.text);
    assert.equal(selectTagline('startup', undefined, () => 0, [entry]).text, DEFAULT_TAGLINE);
  }
});

test('rare messages and temporary substitutions use the intended catalog rules', () => {
  for (const id of ['terraria', 'minecraft', 'digital-importer']) assert.equal(taglines.find((line) => line.id === id).weight, 0.15);
  for (const [id, list] of [['greetings', 'names'], ['more-time', 'things']]) {
    const entry = taglines.find((line) => line.id === id);
    assert.equal(entry.fill, list);
    assert.ok(selectTagline('startup', undefined, () => 0, [entry]).text.includes(taglineWordLists[list][0]));
    assert.equal(selectTagline('startup', undefined, () => 0, [entry], { [list]:[] }).text, DEFAULT_TAGLINE);
  }
  assert.equal(new Set(taglines.map((line) => line.id)).size, taglines.length);
  assert.equal(taglines.some((line) => line.id === 'zero-test'), false);
});

test('trigger-only lines do not appear for other actions', () => {
  const catalog = [{ id:'startup', text:'Welcome', onlyAfter:['startup'] }, { id:'scan', text:'Imported', onlyAfter:['smart-import'] }];
  assert.equal(selectTagline('startup', undefined, () => 0, catalog).text, 'Welcome');
  assert.equal(selectTagline('smart-import', undefined, () => 0, catalog).text, 'Imported');
  assert.equal(selectTagline('export', undefined, () => 0, catalog).text, DEFAULT_TAGLINE);
});

test('weights and substitutions work, including a chance to repeat', () => {
  const catalog = [{ id:'first', text:'First', weight:1 }, { id:'second', text:'Time to {choice}', weight:3, fill:'activities' }];
  const lists = { activities:['relax', 'create'] };
  assert.equal(selectTagline('export', undefined, () => 0.4, catalog, lists).text, 'Time to relax');
  assert.equal(selectTagline('export', 'first', () => 0.9, catalog, lists).text, 'Time to create');
  assert.equal(selectTagline('export', 'second', () => 0.9, catalog, lists).text, 'Time to create');
});

test('general taglines remain eligible alongside action-specific ones', () => {
  const catalog = [{ id:'general', text:'General' }, { id:'startup', text:'Startup', onlyAfter:['startup'] }, { id:'scan', text:'Scan', onlyAfter:['smart-import'] }];
  assert.equal(selectTagline('startup', undefined, () => 0, catalog).text, 'General');
  assert.equal(selectTagline('startup', undefined, () => 0.99, catalog).text, 'Startup');
  assert.equal(selectTagline('smart-import', undefined, () => 0, catalog).text, 'General');
  assert.equal(selectTagline('smart-import', undefined, () => 0.99, catalog).text, 'Scan');
});
