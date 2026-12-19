import {ConfigError, dropProviderVariables, readConfig} from './config.ts';
import {nativeBinding} from './native.ts';
import {startupLogLine} from './startup/log.ts';
import type {Launcher} from './tools/shell.ts';
import {KeptExistingDaemon, startDaemon} from './start.ts';
import {processHandlers, quietStdio} from './stdio.ts';

export async function main(): Promise<void> {
  process.title = 'Aux Daemon';
  // A reader that has gone costs the console output, never the process (EPIPE).
  quietStdio();
  dropProviderVariables();
  let running;
  // Every program the daemon starts goes through the provider-CLI process module's supervised launch (provider-clis.md
  // 10a): the native policy refuses a direct spawn. The adapter loads after ready (before-ready bytes); until then this
  // refuses, and nothing in 10a.5 launches before ready.
  let product: Launcher | undefined;
  const launcher: Launcher = Object.assign((file: string, args: string[], options: Parameters<Launcher>[2]) => {
    if (!product) throw Object.assign(new Error('Aux is still starting.'), {code: 'EAGAIN'});
    return product(file, args, options);
  }, {[Symbol.for('aux.productLauncher')]: true});
  // The adapter is loaded once: after ready, or sooner by a start that finds the port taken and has to ask the system who
  // holds it (server/port-owner.ts: `lsof` and `codesign`, which only the supervised launch may start).
  let loading: ReturnType<typeof import('./launcher.ts').loadProductLauncher> | undefined;
  const loadLauncher = () => loading ??= import('./launcher.ts').then(module => module.loadProductLauncher());
  const identify = async (port: number) => {
    const [{portOwner}, {captureWith}, {launcher: supervised}] = await Promise.all([import('./server/port-owner.ts'), import('./launch.ts'), loadLauncher()]);
    return portOwner(captureWith(supervised))(port);
  };
  try {
    const config = readConfig();
    // Packaged Aux Daemon enables V8 compile cache natively in C++ under ~/Library/Caches/dev.aux.daemon-compile-cache;
    // standalone launches (no native binding) enable it here (honors NODE_DISABLE_COMPILE_CACHE). Packaged mode must
    // never fall back to JS caching, avoiding both ~/Library/Caches/Aux fresh-home races and bypassing native hardening.
    if (!nativeBinding()) await import('./startup/compile-cache.ts').then(cc => cc.enableStandaloneCompileCache(config.compileCacheRoot, import.meta.filename)).catch(() => {});
    running = await startDaemon(config, {exit: status => process.exit(status), launcher, takeover: {identify}});
  } catch (error) {
    if (error instanceof KeptExistingDaemon) process.exit(0);
    // Before the logger exists, or when the port cannot be had: one line on stderr and a failing exit.
    const text = error instanceof ConfigError || error instanceof Error && /^Port is already in use/.test(error.message) ? (error as Error).message : (error as Error).stack ?? String(error);
    process.stderr.write(`aux-daemon: ${text}\n`);
    startupLogLine(`start-up failed: ${text}`);
    process.exit(1);
  }
  const {daemon, closed} = running;
  // Scripts quit Aux with SIGINT; SIGTERM gets the same clean stop. Register immediately so early signals never wait.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void daemon.shutdown(signal));
  if (process.execArgv.includes('--disable-sigusr1')) process.on('SIGUSR1', () => {});
  const handlers = processHandlers(daemon);
  process.on('unhandledRejection', handlers.rejection);
  process.on('uncaughtException', handlers.exception);
  const loaded = await loadLauncher();
  product = loaded.launcher;
  // If shutdown already began while loading, stop immediately; otherwise register the stop handler.
  if (daemon.shuttingDown) {
    await loaded.stop();
  } else {
    daemon.onStop('provider-cli', () => loaded.stop());
  }
  await closed;
  process.exit(0);
}

