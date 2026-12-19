import {readFileSync} from 'node:fs';

const [, , file] = process.argv;
if (!file) {
  console.error('Usage: node validate-frontmatter.mjs <SKILL.md>');
  process.exit(2);
}

const fields = new Set(['name', 'description', 'icon', 'library']);

function validate(text) {
  const seen = new Set();
  const [opening, ...lines] = text.split(/\r?\n/);
  const end = lines.findIndex(line => line === '---');
  if (opening !== '---' || end < 0) throw new Error('Expected a YAML header delimited by --- lines');

  for (const line of lines.slice(0, end)) {
    const [, key, literal] = /^([a-z]+):\s*(.*)$/.exec(line) ?? [];
    if (!fields.has(key)) continue;
    if (seen.has(key)) throw new Error(`The YAML header repeats ${key}`);
    let value;
    try {
      value = JSON.parse(literal);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (typeof value !== 'string' || !value.trim()) throw new Error(`Use a nonempty double-quoted string for ${key}`);
    seen.add(key);
  }
  for (const key of ['name', 'description']) {
    if (!seen.has(key)) throw new Error(`The YAML header needs ${key}`);
  }
}

try {
  validate(readFileSync(file, 'utf8'));
} catch (error) {
  console.error(`${file}: ${error.message}`);
  process.exitCode = 1;
}
