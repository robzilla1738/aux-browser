// Run the Swift client against a temporary development server and a local page.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempDisposableSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startLinkServer} from './aux-link-dev-server/link-server.mjs';

using state = mkdtempDisposableSync(join(tmpdir(), 'aux-link-'));
const host = '127.0.0.1';
const page = createServer((_, response) => {
  response.writeHead(200, {'content-type': 'text/html'});
  response.end('<title>Field notes</title><main>The trail opens at sunrise.</main>');
});
const link = await startLinkServer({
  host, port: 0, stateDir: state.path, bonjour: false, log() {},
});
try {
  page.listen(0, host);
  await once(page, 'listening');
  const child = spawn('swift', ['test', '--filter', 'AuxLinkTests.EndToEndTests'], {
    cwd: new URL('../Packages/AuxKit/', import.meta.url),
    stdio: 'inherit',
    env: {...process.env, AUX_LINK_E2E: '1', AUX_LINK_URL: link.newInvitation(),
      AUX_LINK_PAGE_URL: `http://${host}:${page.address().port}/`},
  });
  const [status] = await once(child, 'exit');
  process.exitCode = status ?? 1;
} finally {
  page.close();
  await link.close();
}
