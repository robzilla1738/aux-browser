/** A chat's runs on its SSH Project's host: the dev servers its agent starts and a worktree's setup,
 * each one of the chat's runs as on this Mac (code-scripts.mjs `startRun` with `remote`), with its output, Stop and end, the
 * program in a group of its own on the host (apps/daemon/src/ssh/remote-servers.ts). A server's ports there are forwarded
 * here over the host's ControlMaster (`ssh -O forward -L`, ssh/port-forward.ts) to the same port when it is free and
 * another free one when not, so its line in the chat and its preview open on this Mac; a forward goes when its port closes,
 * its server ends or is stopped, or the host drops. */
import {randomBytes} from 'node:crypto';
import net from 'node:net';
import {homedir} from 'node:os';

/** How long a server's ports, as last read on its host, serve the chat's line before they are read again. */
const PORTS_FRESH_MS = 1_500;

/** Whether nothing here listens on `port` on the loopback. */
const freeHere = port => new Promise(resolve => {
  const probe = net.createServer();
  probe.unref();
  probe.once('error', () => resolve(false));
  probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
});

export function createSshRuns({ssh, services, scriptRuns, notify, logger, waitMs = 15_000}) {
  /** Each run on a host by its id: where it runs, the token its group is known by there, and its forwards by host port. */
  const hosted = new Map();

  /** A chat's place on its Project's host: the workspace, and the folder its key names there; undefined for a chat here. */
  const placeOf = (accountId, chat) => {
    const workspace = chat?.projectId ? ssh?.workspaceFor(accountId, services.ProjectStore?.get?.(accountId, chat.projectId)) : undefined;
    if (!workspace) return undefined;
    const key = ssh.parseHostIdentity(chat.cwd);
    return {workspace, folder: key?.hostId === workspace.hostId ? key.folder : workspace.folder};
  };

  const unforward = records => Promise.all(records.map(record => ssh.forwards.stopForward(record.id).catch(error =>
    logger?.warn?.('[code] a forward from the host stayed', {error: error.message}))));
  /** A run that ended: its forwards go. */
  const release = id => {
    const run = hosted.get(id);
    if (!run) return;
    hosted.delete(id);
    return unforward([...run.forwards.values()]);
  };

  /** Starts `script` in `folder` on the host, as the chat's run keyed by `root` (code-scripts.mjs keys a run by its folder). */
  const start = async (accountId, sessionId, root, {workspace, folder}, script, options = {}) => {
    await workspace.ready();
    const token = randomBytes(16).toString('hex');
    const {entry, existing} = await scriptRuns.startRun(accountId, sessionId, root, script, {...options,
      remote: {cwd: homedir(), argv: (file, args) => workspace.runArgv({argv: [file, ...args], cwd: folder, token})}});
    if (!existing && entry.child) {
      hosted.set(entry.id, {accountId, workspace, token, forwards: new Map(), ports: [], at: 0, reading: null});
      void entry.exited.then(() => release(entry.id));
    }
    notify?.(accountId, sessionId);
    return {entry, existing};
  };

  const view = run => ({host: run.ports, here: run.ports.flatMap(port => run.forwards.get(port)?.localPort ?? [])});
  /** A run's ports on the host and the ports here that reach them, read again once PORTS_FRESH_MS old: a port that opened is
   * forwarded, one that closed no longer is. Undefined for a run on this Mac. */
  const portsOf = id => {
    const run = hosted.get(id);
    if (!run) return undefined;
    if (run.reading || Date.now() - run.at < PORTS_FRESH_MS) return run.reading ?? Promise.resolve(view(run));
    run.at = Date.now();
    return run.reading = (async () => {
      try {
        const ports = await run.workspace.runPorts(run.token), profile = ssh.storeFor(run.accountId).get(run.workspace.hostId);
        const closed = [...run.forwards].filter(([port]) => !ports.includes(port));
        for (const [port] of closed) run.forwards.delete(port);
        await unforward(closed.map(([, record]) => record));
        for (const port of ports) {
          if (run.forwards.has(port) || !profile) continue;
          try {
            run.forwards.set(port, await ssh.forwards.startLocalForward(profile, {remotePort: port, ...await freeHere(port) ? {localPort: port} : {}}));
          } catch (error) {
            logger?.warn?.('[code] a server port on the host could not be forwarded', {port, error: error.message});
          }
        }
        run.ports = ports;
        // It ended while its ports were forwarded: those go too.
        if (hosted.get(id) !== run) await unforward([...run.forwards.values()]);
      } catch (error) {
        logger?.warn?.('[code] a server’s ports on the host could not be read', {error: error.message});
      } finally {
        run.reading = null;
      }
      return view(run);
    })();
  };

  /** The chat's agent starts a dev server on the host (code.mjs `devServer` for a chat there): answered once it listens there,
   * ends, or `waitMs` has passed, with the host's ports (where the agent's own commands reach it) and the ports here. */
  const devServer = async (accountId, sessionId, chat, place, {command}) => {
    const {entry, existing} = await start(accountId, sessionId, chat.cwd, place, {name: command, command, runner: 'shell'}, {server: true});
    let ports = {host: [], here: []};
    for (const deadline = Date.now() + waitMs; entry.phase !== 'exited' && Date.now() < deadline;) {
      ports = await portsOf(entry.id) ?? ports;
      if (ports.host.length) break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    return {id: entry.id, action: 'start', command, existing: !!existing, running: entry.phase !== 'exited', exitCode: entry.exitCode, ports: ports.host, localPorts: ports.here, cwd: place.folder,
      host: place.workspace.label, output: entry.output.slice(-4000)};
  };

  return {placeOf, start, portsOf, devServer};
}
