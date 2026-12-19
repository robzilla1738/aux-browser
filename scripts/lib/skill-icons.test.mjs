// The built-in skill icons the build draws are exactly the ones the skills' front matter names.
import assert from 'node:assert/strict';
import {globSync, readFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {SKILLS, tile} from '../make-skill-icons.mjs';
import {repoRoot} from './repo-root.mjs';

test('every skill icon is drawn and every drawn icon is named by a skill', () => {
  const named = globSync('vendor/aux-skills/builtin/**/SKILL.md', {cwd: repoRoot})
    .map(file => /^icon: "\/builtin-skills\/v1\/([^"]+)"$/m.exec(readFileSync(path.join(repoRoot, file), 'utf8'))?.[1])
    .filter(Boolean);
  assert.deepEqual(new Set(SKILLS.map(([file]) => file)), new Set(named));
  assert.equal(new Set(SKILLS.map(([file]) => file)).size, SKILLS.length);
});

test('every glyph resolves in the locked packages', () => {
  for (const [, spec] of SKILLS) tile(spec, false);
});
