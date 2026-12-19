import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';

// SwiftPM packages only resources within a target. Keep those copies
// byte-identical to each canonical producer in the same source revision.
const sources = {
  'remote-hybrid-handshake.json': 'apps/daemon/test/remote-hybrid-handshake.json',
  'remote-pq-transcript.json': 'apps/daemon/test/remote-pq-transcript.json',
  'remote-reattach-vectors.json': 'apps/daemon/test/remote-reattach-vectors.json',
  'remote-pq-migration.json': 'apps/remote-cli/pq-migration-vector.json',
  'service-channel-vectors.json': 'packages/service-channel/vectors.json',
};
for (const [name, source] of Object.entries(sources)) {
  test(`${name} matches ${source}`, async () => {
    const reference = await readFile(new URL('../../../' + source, import.meta.url));
    const resource = await readFile(new URL('../Packages/AuxKit/Tests/AuxRemoteTests/Fixtures/' + name, import.meta.url));
    assert.ok(resource.equals(reference), `Refresh the SwiftPM fixture from ${source}`);
  });
}
