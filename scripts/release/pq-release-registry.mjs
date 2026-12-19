#!/usr/bin/env node
// Write a client registry derived from pq-release-roots.json (the updater build and release signing), or a synthetic fixture's inputs and key.
import {writeFileSync} from 'node:fs';
import {readReleaseInputs, registryText, syntheticFixtureInputs} from './pq-release-inputs.mjs';

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === 'registry' && rest.length >= 1 && rest.length <= 3) {
    const [kind, inputs, output] = rest;
    const text = registryText(readReleaseInputs(inputs), kind);
    if (output) writeFileSync(output, text, {flag: 'wx'});
    else process.stdout.write(text);
  } else if (command === 'fixture' && rest.length === 2) {
    const [inputs, key] = rest;
    const fixture = syntheticFixtureInputs();
    writeFileSync(key, fixture.privateKeyPem, {flag: 'wx', mode: 0o600});
    writeFileSync(inputs, `${JSON.stringify(fixture.inputs, null, 2)}\n`, {flag: 'wx'});
  } else {
    console.error('usage: pq-release-registry.mjs registry mac|cli [INPUTS] [NEW_REGISTRY]\n' +
      '       pq-release-registry.mjs fixture NEW_INPUTS NEW_PRIVATE_KEY');
    process.exitCode = 2;
  }
} catch (error) {
  console.error(`Aux release roots: ${error.message}`);
  process.exitCode = 1;
}
