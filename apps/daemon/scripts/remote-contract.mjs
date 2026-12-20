// On macOS, first build the daemon, then: node apps/daemon/scripts/remote-contract.mjs <ios-checkout>
// Builds the iOS checkout's AuxRemote module and runs it against this daemon. No phone, linked account, installed CLI or
// real update is needed.
import {execFileSync} from 'node:child_process';
import {readdirSync} from 'node:fs';
import path from 'node:path';
import {startTestDaemon, REPO} from '../test/helpers.mjs';
import {seedLongChat} from '../test/long-chat-fixture.mjs';
import {createUpdateJobs} from '../src/namespaces/updates.ts';

if (!process.argv[2]) throw Error('Usage: node apps/daemon/scripts/remote-contract.mjs <ios-checkout>');
const sources = path.resolve(process.argv[2], 'Packages/AuxKit/Sources/AuxRemote');
const swift = () => readdirSync(sources).filter(name => name.endsWith('.swift')).map(name => path.join(sources, name));

const server = await startTestDaemon();
try {
  const api = await server.running.api(), bindings = await api.bindings(), {daemon} = server.running;
  const Transcripts = (await import(path.join(REPO, 'vendor/aux-daemon/stores/transcripts.mjs'))).create(bindings), transcripts = new Transcripts(0);
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const {scope} = await seedLongChat({caller, daemon, transcripts});
  const page = await caller.sessions.turns.list({...scope, limit: 8, includeActivity: true, includeRows: true});
  const earlier = await caller.sessions.turns.list({...scope, limit: 8, includeActivity: true, includeRows: true, cursor: page.nextCursor});

  // Pause a synthetic batch between targets, then load its durable record twice to simulate restarts.
  const manager = createUpdateJobs(daemon);
  const resume = Promise.withResolvers();
  const start = await manager.run(0, {async: true}, 'all:false', [], async report => {
    const results = [{id: 'one', product: 'First', ok: true}];
    report({results, targets: ['one', 'two']});
    await resume.promise;
    return {ok: false, results: [...results, {id: 'two', product: 'Second', ok: false, error: 'mixed'}]};
  });
  const progress = {jobs: structuredClone(manager.list(0))};
  const unknown = {jobs: createUpdateJobs(daemon).list(0)};
  resume.resolve();
  await new Promise(resolve => setImmediate(resolve));
  const done = {jobs: createUpdateJobs(daemon).list(0)};

  const check = path.join(server.home, 'remote-contract'), library = path.join(server.home, 'aux-remote');
  const swiftc = (...args) => execFileSync('xcrun', ['swiftc', '-target', 'arm64-apple-macos26.0', '-swift-version', '6',
    '-module-cache-path', path.join(server.home, 'modules'), ...args]);
  // The package's AuxRemote target as a static library, the same way on every Swift toolchain.
  swiftc('-parse-as-library', '-module-name', 'AuxRemote', '-emit-module', '-emit-module-path', path.join(library, 'AuxRemote.swiftmodule'),
    '-emit-library', '-static', '-o', path.join(library, 'libAuxRemote.a'), ...swift());
  swiftc('-I', library, '-L', library, '-lAuxRemote', path.join(import.meta.dirname, 'remote-contract.swift'), '-o', check);
  execFileSync(check, [], {input: JSON.stringify({page, earlier, start, progress, unknown, done}), stdio: ['pipe', 'inherit', 'inherit']});
} finally {
  await server.close();
}
