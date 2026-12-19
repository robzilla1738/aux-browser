// The pages' entry files: a comma left inside JSX after an element is drawn as text on the page.
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

test('no entry file leaves a comma between an element and the closing tag around it', () => {
  const source = import.meta.dirname;
  const entries = readdirSync(source, {recursive: true, encoding: 'utf8'}).filter(file => /(^|\/)(main|mount|page)\.tsx$/.test(file));
  const stray = entries.flatMap(file =>
    readFileSync(path.join(source, file), 'utf8')
      .split('\n')
      .flatMap((line, index, lines) => (/^\s*(\/>|<\/[\w.]*>),\s*$/.test(line) && /^\s*<\//.test(lines[index + 1] ?? '') ? [`${file}:${index + 1}`] : [])),
  );
  assert.deepEqual(stray, []);
});
