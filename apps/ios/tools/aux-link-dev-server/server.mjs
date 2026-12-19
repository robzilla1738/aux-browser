#!/usr/bin/env node
// Aux Link v1 development server. Usage:
//   node tools/aux-link-dev-server/server.mjs [--port 21530] [--name "Dev Mac"] [--host 0.0.0.0] [--no-bonjour] [--no-loopback]
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_PORT } from './protocol.mjs';
import { startLinkServer } from './link-server.mjs';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: String(DEFAULT_PORT) },
    name: { type: 'string', default: 'Dev Mac' },
    host: { type: 'string', default: '0.0.0.0' },
    'state-dir': { type: 'string', default: path.join(import.meta.dirname, '.state') },
    'no-bonjour': { type: 'boolean', default: false },
    'no-loopback': { type: 'boolean', default: false },
  },
});

const server = await startLinkServer({
  port: Number(values.port),
  host: values.host,
  name: values.name,
  stateDir: path.resolve(values['state-dir']),
  bonjour: !values['no-bonjour'],
  includeLoopback: !values['no-loopback'],
});
const url = server.newInvitation();

console.log(`Aux Link dev server (development fixtures, not real browser state)`);
console.log(`  Mac ID   ${server.macID}`);
console.log(`  Listen   ${values.host}:${server.port}`);
console.log(`  Hosts    ${server.hosts.join(', ')}`);
console.log(`  Paired   ${server.phones.map((p) => p.phoneName).join(', ') || 'none yet'}`);
console.log(`\nPairing link (single use, expires in 10 minutes; also in .state/invitation.txt):\n\n${url}\n`);

const shutdown = async () => {
  await server.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
