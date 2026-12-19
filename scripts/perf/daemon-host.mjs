// A daemon build run as its own process outside the browser's native host, as the perf harnesses need it:
//
//   AUX_HOME=<home> AUX_PORT=<port> AUX_PERF_KEY_FILE=<installation key, PKCS#8 PEM> node daemon-host.mjs <daemon build>
//
// The key stands in for the one the browser holds: the daemon admits clients that sign with it and proves itself with
// it, as the native host's `cdp-sign` does inside Aux. The daemon looks for no agent CLIs (that scan reads this machine's
// login shell and starts what it finds). SIGINT or SIGTERM stops it cleanly.
import {createPrivateKey, createPublicKey, sign} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {daemonEntry} from './inputs.mjs';

const privateKey = createPrivateKey(readFileSync(process.env.AUX_PERF_KEY_FILE, 'utf8'));
delete process.env.AUX_PERF_KEY_FILE;
const bundle = await import(daemonEntry(process.argv[2]));
const running = await bundle.startDaemon(bundle.readConfig(process.env, () => undefined), {
  nativeStandIn: true,
  keys: bundle.staticKeys([createPublicKey(privateKey).export({type: 'spki', format: 'pem'})]),
  prove: bytes => sign('sha256', bytes, {key: privateKey, dsaEncoding: 'der'}).toString('base64'),
  detectAgentClis: async () => ({directories: [], loginShellPath: false, providers: []}),
  exit: status => process.exit(status),
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void running.daemon.shutdown(signal));
await running.closed;
