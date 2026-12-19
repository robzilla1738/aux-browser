#!/usr/bin/env node
// Wake and reconnect time of the worker's core: from `startWorker` to its first routed message.
//
//   node build/worker/bench.mjs [runs]
//
// What it times, per wake: the listeners attached; a runtime message (`extension-bridge:ensure`) answered,
// which is the bridge registered over a real local WebSocket; and the first bridge command (`Aux.listTabs`)
// answered. A "cold" wake starts from empty storage; a "restart" wake follows a killed worker on the same
// browser, with its alarms, menus and session state already there.
//
// What it does not time: Chromium starting the service worker and compiling the script, the daemon's token
// exchange (the stand-in daemon has none), and real chrome.* calls (the stand-in browser answers at once).
// So this is the floor the worker's own code adds, to set beside a measurement of today's build on screen.
import {performance} from 'node:perf_hooks';
import {startWorker} from '../../src/worker/main.ts';
import {bridgeServer} from '../../src/worker/testing/bridge-server.ts';
import {fakeBrowser, fakeDaemon} from '../../src/worker/testing/fakes.ts';

const RUNS = Number(process.argv[2] ?? 200);
const TABS = 40;

let commandAnswered = () => {};
const server = await bridgeServer((frame, send) => {
  if (frame.method === 'register') {
    send({method: 'registered', connectionId: frame.connectionId});
    send({method: 'runCommand', id: 1, route: frame.route, command: {method: 'Aux.listTabs', params: {}}});
  } else if (frame.id === 1) commandAnswered();
});
const address = `ws://127.0.0.1:${server.address().port}`;

function wake(browser) {
  const {daemon} = fakeDaemon();
  const life = browser.wake();
  const sockets = [];
  const answered = new Promise(resolve => (commandAnswered = () => resolve(performance.now())));
  const from = performance.now();
  startWorker({
    chrome: life.chrome,
    daemon,
    openSocket: (_, protocol) => (sockets.push(new WebSocket(address, protocol)), sockets.at(-1)),
    now: Date.now,
    timer: (fire, ms) => {
      const id = setTimeout(fire, ms);
      return () => clearTimeout(id);
    },
    uuid: () => crypto.randomUUID(),
    isServiceWorker: true,
    warn: (message, detail) => console.error(message, detail),
    config: {lassoErrorMarker: undefined, notificationIcon: 'icon.png', agentGroupTitle: 'Agent Tabs'},
    userAgent: 'bench',
  });
  const listeners = performance.now() - from;
  return {
    async times() {
      const reply = await life.send({type: 'extension-bridge:ensure'});
      if (reply?.ok !== true) throw new Error(`The bridge did not come up: ${JSON.stringify(reply)}`);
      const message = performance.now() - from;
      const command = (await answered) - from;
      return {listeners, message, command};
    },
    kill: () => sockets.forEach(socket => socket.close()),
  };
}

const samples = {cold: [], restart: []};
for (let run = 0; run < RUNS; run++) {
  const browser = fakeBrowser();
  for (let id = 1; id <= TABS; id++) browser.addTab({id, active: id === 1});
  const first = wake(browser);
  samples.cold.push(await first.times());
  first.kill();
  const second = wake(browser);
  samples.restart.push(await second.times());
  second.kill();
}
server.close();
server.closeAllConnections();

const at = (values, share) => values.toSorted((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * share))];
const record = {runs: RUNS, tabs: TABS, node: process.version, milliseconds: {}};
for (const [kind, taken] of Object.entries(samples)) {
  // The first runs include the engine warming up; a service worker's wake is closer to them than to the median, so both are given.
  record.milliseconds[kind] = Object.fromEntries(['listeners', 'message', 'command'].map(step => [step, {first: +taken[0][step].toFixed(2), median: +at(taken.map(sample => sample[step]), 0.5).toFixed(2), p95: +at(taken.map(sample => sample[step]), 0.95).toFixed(2)}]));
}
console.log(JSON.stringify(record, null, 2));
// The upgraded sockets are the server's to forget, not the event loop's.
process.exit(0);
