// Refresh Aux's offline public metadata floor. No provider credential is involved.
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {descriptions, MODELS_DEV_URL} from '../../vendor/aux-daemon/models/models-dev.mjs';

const response = await fetch(MODELS_DEV_URL, {headers: {accept: 'application/json'}, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(20000)});
if (!response.ok) throw Error(`models.dev returned ${response.status}`);
const body = await response.text();
if (Buffer.byteLength(body) > 16 * 1024 * 1024) throw Error('models.dev response exceeds 16 MB');
const described = descriptions(JSON.parse(body));
const {STATIC_BUILT_IN_PROVIDER_IDS} = JSON.parse(await readFile(new URL('../../apps/daemon/src/models/catalog-data.json', import.meta.url), 'utf8'));
const output = fileURLToPath(new URL('../../vendor/aux-daemon/models/models-dev-snapshot.json', import.meta.url));
// What models.dev no longer lists stays as the snapshot had it: dropping an entry says nothing of whether the provider still
// serves the model, and readers check the provider's own list where it matters (apps/daemon/src/models/image-models.ts).
const previous = JSON.parse(await readFile(output, 'utf8')).providers ?? {};
if (!STATIC_BUILT_IN_PROVIDER_IDS.some(id => described[id])) throw Error('models.dev returned no usable text models');
const providers = Object.fromEntries(STATIC_BUILT_IN_PROVIDER_IDS.filter(id => described[id] || previous[id]).map(id => [id, {...previous[id], ...described[id]}]));
const snapshot = {version: 1, source: MODELS_DEV_URL, sourceSha256: createHash('sha256').update(body).digest('hex'),
  generatedAt: new Date().toISOString(), providers};
await writeFile(output, `${JSON.stringify(snapshot)}\n`);
console.log(`Updated ${output}: ${Object.keys(providers).length} providers`);
