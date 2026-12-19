// Produce a local unpacked-extension identity. Keep only the public portion.
import {createHash, generateKeyPairSync} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';

const directory = new URL('../out/', import.meta.url);
const identity = new URL('extension-identities.json', directory);
await mkdir(directory, {recursive: true, mode: 0o700});
const idFor = key => createHash('sha256').update(key).digest('hex').slice(0, 32)
  .replace(/[0-9a-f]/g, value => String.fromCharCode(97 + parseInt(value, 16)));
try {
  const {agent} = JSON.parse(await readFile(identity, 'utf8'));
  if (agent.id !== idFor(Buffer.from(agent.key, 'base64'))) throw Error('Invalid local agent identity');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  const {publicKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
  const bytes = publicKey.export({type: 'spki', format: 'der'});
  const agent = {id: idFor(bytes), key: bytes.toString('base64')};
  await writeFile(identity, JSON.stringify({agent}, null, 2) + '\n', {flag: 'wx', mode: 0o600});
}
console.log('Development identity ready under out/extension-identities.json');
