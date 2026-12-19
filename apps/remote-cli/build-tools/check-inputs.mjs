import assert from 'node:assert/strict';
import { VERSION } from '../aux.mjs';
import { installedCliRoots } from '../pq-update.mjs';
import { PRODUCTION_INPUTS, cliReleaseNumber } from '../../../scripts/release/pq-release-inputs.mjs';
import { PRODUCTION_AUDIENCES } from '../../../packages/service-channel/protocol.ts';
import { SERVICE_TRUST } from '../../../packages/service-channel/roots.ts';
import { trustFor } from '../../../packages/service-channel/trust.ts';

// Validate the same public verification material the CLI loads at runtime.
// No signing input or service connection is needed to build a release candidate.
const release = cliReleaseNumber(VERSION);
assert.equal(PRODUCTION_INPUTS.purpose, 'production', 'production verification roots required');
const registry = installedCliRoots();
assert.equal(registry.kind, 'cli');
assert.ok(release >= registry.minimumBuild, 'CLI version predates the installed release floor');
assert.ok(PRODUCTION_AUDIENCES.length > 0);
for (const audience of PRODUCTION_AUDIENCES) {
  const trust = trustFor(SERVICE_TRUST, `https://${audience}`);
  assert.ok(trust.rootSpki && !trust.custom && trust.audience === audience, `missing service verification root for ${audience}`);
}
if (process.argv[2]) assert.equal(VERSION, process.argv[2], 'requested version must equal the CLI version');
console.log(VERSION);
