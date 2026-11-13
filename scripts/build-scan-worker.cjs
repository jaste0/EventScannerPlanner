// Build a small Node worker with the project's existing TypeScript compiler.
// No browser bundle or additional runtime compiler is needed.
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const root = path.join(__dirname, '..');
const output = path.join(root, '.scan-worker');
fs.mkdirSync(output, { recursive: true });
for (const file of ['types', 'event-time', 'recurrence', 'scan-limits', 'extractor', 'ical', 'scan-worker']) {
  const source = fs.readFileSync(path.join(root, 'lib', `${file}.ts`), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
  const destination = path.join(output, `${file}.js`);
  const temporary = `${destination}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, compiled.outputText);
  fs.renameSync(temporary, destination);
}
