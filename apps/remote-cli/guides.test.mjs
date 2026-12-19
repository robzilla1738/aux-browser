// Hermetic: the Personal Assistants' guides (apps/daemon/resources/help/) tell each assistant to use commands this CLI
// has, with the {email} and {host} the Channels page fills in, as the supplied manual view extracts them.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {parse} from './aux.mjs';

const guides = ['grok-bot', 'dots', 'muse', 'duet'];
const prompt = name => {
  const lines = readFileSync(new URL(`../daemon/resources/help/channels-${name}.md`, import.meta.url), 'utf8').split('\n');
  return lines.slice(lines.findIndex(line => line.startsWith('````text')) + 1, lines.indexOf('````')).join('\n');
};

test('each assistant installs the CLI, signs in and pairs with {email} in one confirmation, and works on {host}', () => {
  for (const name of guides) {
    const text = prompt(name);
    assert.match(text, /curl -fsSL https:\/\/getaux\.co\/cli\/install\.sh \| sh/, name);
    assert.match(text, /aux login --email \{email\}/, name);
    assert.match(text, /aux exec --host "\{host\}"/, name);
    assert.match(text, /Settings > Account/, name);
    assert.match(text, /signs you in and pairs you with my Mac, so don't ask me for a pairing link/, name);
    assert.doesNotMatch(text, /Pair phone|<the pairing link/, name);
    assert.match(text, /run aux pair --name "[^"]+" and ask me to confirm its code/, name);
    const commands = [...text.matchAll(/^\s+(aux [^\n]+)$/gm)].map(match => match[1]);
    assert.deepEqual(commands.map(command => command.split(' ')[1]), ['login', 'host', 'exec', 'repl'], name);
    for (const command of commands) {
      const {command: verb, words, options} = parse(command.replace(/^aux /, '').match(/"[^"]*"|\S+/g).map(word => word.replace(/^"|"$/g, '')));
      assert.ok(['login', 'host', 'exec', 'repl'].includes(verb), `${name}: ${command}`);
      if (verb === 'host') assert.equal(words[0], 'list', command);
      if (verb === 'login') assert.ok(options.email && options.name, command);
    }
  }
});
