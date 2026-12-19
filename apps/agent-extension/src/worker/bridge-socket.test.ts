// The bridge over a real local WebSocket, answered as the daemon reads answers (dev-ui-48): a failed command's reply
// must settle the daemon's call at once. The daemon parses each reply with
// `z.object({id: z.number(), result: z.unknown(), error: z.string().optional()})` (vendor/aux-daemon/bridge/commands.mjs);
// in Zod 4 `result` is a required key, so `{id, error}` is dropped and the call waits out its timeout.
import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {startWorker} from './main.ts';
import {bridgeServer, type Frame} from './testing/bridge-server.ts';
import {fakeBrowser, fakeDaemon} from './testing/fakes.ts';

/** The daemon's own schema when its Zod is installed beside it, else the same rule written out. */
async function daemonReads(): Promise<(reply: Frame) => boolean> {
  try {
    const zod = (await import(new URL('../../../daemon/node_modules/zod/index.js', import.meta.url).href)) as {z: {object(shape: object): {safeParse(value: unknown): {success: boolean}}; number(): object; unknown(): object; string(): {optional(): object}}};
    const {z} = zod;
    const schema = z.object({id: z.number(), result: z.unknown(), error: z.string().optional()});
    return reply => schema.safeParse(reply).success;
  } catch {
    return reply => typeof reply.id === 'number' && 'result' in reply && (reply.error === undefined || typeof reply.error === 'string');
  }
}

test("a failed command's reply reaches the daemon over a real socket in the shape it reads, as a success's does", async () => {
  const reads = await daemonReads();
  const replies = new Map<number, Frame>();
  let allAnswered = () => {};
  const answered = new Promise<void>(resolve => (allAnswered = resolve));
  const server = await bridgeServer((frame, send) => {
    if (frame.method === 'register') {
      send({method: 'registered', connectionId: frame.connectionId});
      const route = frame.route;
      send({method: 'runCommand', id: 1, route, command: {method: 'Aux.nope', params: {}}});
      send({method: 'runCommand', id: 2, route, command: {method: 'Aux.runBoundBrowserAction', params: {taskId: 'not-a-task', context: {}, command: {method: 'Aux.debuggerDispatch', params: {}}}}});
      send({method: 'runCommand', id: 3, route, command: {method: 'Aux.listTabs', params: {}}});
    } else if (typeof frame.id === 'number' && frame.method === undefined) {
      replies.set(frame.id, frame);
      if (replies.size === 3) allAnswered();
    }
  });
  const address = `ws://127.0.0.1:${(server.address() as {port: number}).port}`;
  const sockets: WebSocket[] = [];
  after(() => {
    // Stopped first, or it would keep retrying the closed server.
    worker.stop();
    sockets.forEach(socket => socket.close());
    server.closeAllConnections();
    server.close();
  });
  const browser = fakeBrowser();
  browser.addTab({id: 1, active: true});
  const life = browser.wake();
  const worker = startWorker({
    chrome: life.chrome,
    daemon: fakeDaemon().daemon,
    openSocket: (_, protocol) => (sockets.push(new WebSocket(address, protocol)), sockets.at(-1)!) as never,
    now: Date.now,
    timer: (fire, ms) => {
      const id = setTimeout(fire, ms);
      return () => clearTimeout(id);
    },
    uuid: () => crypto.randomUUID(),
    isServiceWorker: true,
    warn: () => {},
    config: {lassoErrorMarker: undefined, notificationIcon: 'icon.png', agentGroupTitle: 'Agent Tabs'},
    userAgent: 'test',
  });
  let guard: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([answered, new Promise((_, reject) => (guard = setTimeout(() => reject(new Error('not every command was answered')), 5_000)))]).finally(() => clearTimeout(guard));
  assert.deepEqual(replies.get(1), {id: 1, result: null, error: 'Unsupported command: Aux.nope'});
  assert.deepEqual([replies.get(2)?.result, typeof replies.get(2)?.error], [null, 'string']);
  assert.ok(Array.isArray((replies.get(3)?.result as {items?: unknown} | undefined)?.items));
  for (const [id, reply] of replies) assert.equal(reads(reply), true, `the daemon reads reply ${id}: ${JSON.stringify(reply)}`);
});
