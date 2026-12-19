import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {cpSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import test from 'node:test';

const inputs = [
  'package.json', 'scripts/generate.mjs', 'scripts/contracts', '../shared/thinking-level.ts',
  'src/contract/api.json', 'src/data/schema/state.ts', 'src/data/schema/ledger.ts',
];
const outputs = [
  'browser/bridge-schemas.json', 'computer/helper-lines.schema.json', 'engine/toolsets.json',
  'models/catalog-data.json', 'schemas/bound-schemas.json', 'schemas/settings-schema.json',
  'contract/http.gen.ts', 'contract/table.gen.ts', 'data/schema/ddl.ts',
];

test('daemon contracts regenerate from declarations alone, with no prior outputs', () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'aux-contracts-'));
  const root = realpathSync(temp.path);
  const daemon = resolve(import.meta.dirname, '..');
  const cwd = join(root, 'daemon');
  const packages = realpathSync(join(daemon, 'node_modules'));
  for (const file of inputs) cpSync(join(daemon, file), join(cwd, file), {recursive: true});
  symlinkSync(packages, join(cwd, 'node_modules'), 'dir');
  for (const file of outputs) mkdirSync(join(cwd, 'src', dirname(file)), {recursive: true});

  execFileSync(process.execPath, [
    '--permission', '--allow-fs-read=' + root, '--allow-fs-read=' + packages,
    '--allow-fs-write=' + join(cwd, 'src'), 'scripts/generate.mjs',
  ], {cwd, env: {}});
  for (const file of outputs) {
    assert.equal(readFileSync(join(cwd, 'src', file), 'utf8'), readFileSync(join(daemon, 'src', file), 'utf8'), file);
  }
});
