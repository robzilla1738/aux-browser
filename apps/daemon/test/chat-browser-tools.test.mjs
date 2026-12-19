// An ordinary chat on Aux's daemon offers the browsing tools Aux's text names: with
// experimental.computerUse on and a browser that passes the AuxActor handshake, signed through the native host's
import assert from 'node:assert/strict';
import {generateKeyPairSync, randomBytes, randomUUID, sign, verify} from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import {after, test} from 'node:test';
import {writeFileSync} from 'node:fs';
import {WebSocketServer} from 'ws';
import {REPO, startTestDaemon} from './helpers.mjs';

const cases = await import('./sample-model.mjs');
const {nativeRun} = await import(new URL('../src/native-host.ts', import.meta.url).href);
const {nativeCdpSigner} = await import(new URL('../src/browser/installation-signer.ts', import.meta.url).href);
const {CONTRACT} = await import(path.join(REPO, 'vendor/aux-daemon/computer/operator.mjs'));
const {REQUIRED, TOOL_NAMES} = await import(path.join(REPO, 'vendor/aux-daemon/computer/runtime.mjs'));

// The native host's `cdp-sign`: the installation key (a P-256 pair here) signs the challenge's bytes.
const installation = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
const run = (command, json) => JSON.stringify(command === 'cdp-sign'
  ? {signature: sign('sha256', Buffer.from(JSON.parse(json).challenge, 'base64'), installation.privateKey).toString('base64')} : {error: `${command} is not answered here`});
let refuse = false;
const signer = challenge => {
  if (refuse) throw new Error('The installation key is not available.');
  return nativeCdpSigner(nativeRun({run}))(challenge);
};

/** The browser's authenticated DevTools port: a challenge, a session token for a
 * signature the installation key verifies, then a WebSocket whose AuxActor.getVersion answers aux.actor.v1. */
async function standInBrowser() {
  const challenges = new Map(), token = randomUUID();
  const server = http.createServer(async (request, response) => {
    const send = (status, body) => response.writeHead(status, {'content-type': 'application/json'}).end(JSON.stringify(body));
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/json/challenge') {
      const challengeId = randomUUID(), challenge = randomBytes(32);
      challenges.set(challengeId, challenge);
      return send(200, {challengeId, challenge: challenge.toString('base64')});
    }
    if (url.pathname === '/json/auth/session' && request.method === 'POST') {
      let text = '';
      for await (const chunk of request) text += chunk;
      const {challengeId, signedChallenge} = JSON.parse(text), challenge = challenges.get(challengeId);
      challenges.delete(challengeId);
      if (!challenge || !verify('sha256', challenge, installation.publicKey, Buffer.from(String(signedChallenge), 'base64'))) return send(401, {error: {message: 'bad signature'}});
      return send(200, {token_type: 'AuxSessionToken', access_token: token, expiresInSeconds: 60});
    }
    if (request.headers.authorization !== `AuxSessionToken ${token}`) return send(401, {error: {message: 'unauthorized'}});
    if (url.pathname === '/json/version') return send(200, {webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/browser/aux`});
    return send(404, {});
  });
  const sockets = new WebSocketServer({noServer: true});
  server.on('upgrade', (request, socket, head) => {
    if (request.headers.authorization !== `AuxSessionToken ${token}`) return socket.destroy();
    sockets.handleUpgrade(request, socket, head, ws => ws.on('message', data => {
      const {id, method} = JSON.parse(String(data));
      ws.send(JSON.stringify(method === 'AuxActor.getVersion' ? {id, result: {contract: CONTRACT, kinds: [...REQUIRED.kinds], actions: [...REQUIRED.actions]}}
        : {id, error: {code: -32601, message: `${method} wasn't found`}}));
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {host: `127.0.0.1:${server.address().port}`,
    /** Ends the browser's session: Computer Use's transport sees it close and checks again on its next chat. */
    drop: () => { for (const client of sockets.clients) client.terminate(); },
    close() {
      for (const client of sockets.clients) client.terminate();
      sockets.close();
      server.closeAllConnections();
      server.close();
    }};
}

const browser = await standInBrowser();
const server = await startTestDaemon({start: {browser: {host: browser.host, sign: signer}}}), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
after(async () => { browser.close(); await server.close(); });

/** One chat on the fixture model; the tools (and their descriptions) the model was given on its first request. */
async function offered(fields = {}, sessionId) {
  const realFetch = globalThis.fetch, seen = [];
  globalThis.fetch = async (url, options = {}) => {
    if (String(url) !== 'http://fixture.invalid/v1/chat/completions') return realFetch(url, options);
    seen.push(JSON.parse(options.body).tools ?? []);
    const chunk = (delta, finish = null) => `data: ${JSON.stringify({id: 'c', object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [{index: 0, delta, finish_reason: finish}]})}\n\n`;
    return new Response([chunk({role: 'assistant', content: 'Done.'}), chunk({}, 'stop'), 'data: [DONE]\n\n'].join(''), {status: 200, headers: {'content-type': 'text/event-stream'}});
  };
  try {
    const message = {role: 'user', content: [{type: 'text', text: 'Use browser_open to open https://example.com in a background tab.'}], timestamp: Date.now()};
    if (sessionId) await caller.sessions.steer({accountId: 0, sessionId, prompt: message.content[0].text});
    else {
      const chat = await caller.sessions.createAndPrompt({accountId: 0, title: 'Browse', model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false}, message, ...fields});
      sessionId = chat.session?.id ?? chat.id;
    }
    await server.running.daemon.lifecycle.waitForIdle(0, sessionId);
  } finally {
    globalThis.fetch = realFetch;
  }
  return {sessionId, tools: new Map(seen[0].map(tool => [tool.function.name, tool.function.description]))};
}
test('with Computer Use on and the browser\'s handshake signed by the native host, a chat is offered the browser tools', async () => {
  const settings = (await api.bindings()).settings(0);
  await settings.setAsync('experimental', value => ({...value, computerUse: true}));
  const {tools} = await offered();
  for (const name of [...TOOL_NAMES, 'repl']) assert.ok(tools.has(name), `${name} offered on the first request (offered: ${[...tools.keys()].join(', ')})`);
  assert.match(tools.get('browser_open'), /background tab/);
  // A private chat gets them too: private means not saved or synced, not without the browser.
  const {tools: privateTools} = await offered({incognito: true});
  assert.ok(privateTools.has('browser_open'), 'a private chat is offered browser_open');
  // Off, none: nothing touches the browser.
  await settings.setAsync('experimental', value => ({...value, computerUse: false}));
  const {tools: off} = await offered();
  assert.ok(TOOL_NAMES.every(name => !off.has(name)));
});

test('a handshake the installation key cannot sign offers no browser tools, and says so by name in the log', async () => {
  const settings = (await api.bindings()).settings(0);
  await settings.setAsync('experimental', value => ({...value, computerUse: true}));
  browser.drop();
  await new Promise(resolve => setTimeout(resolve, 100));
  refuse = true;
  try {
    const {tools, sessionId} = await offered();
    assert.ok(TOOL_NAMES.every(name => !tools.has(name)) && tools.has('repl'));
    const line = server.lines.find(entry => entry.msg === '[ComputerUse] The browser tools are not offered: the browser handshake failed');
    assert.equal(line?.detail, 'The installation key is not available.', JSON.stringify(server.lines.filter(entry => entry.lvl === 'warn').map(entry => entry.msg)));
    refuse = false;
    const recovered = await offered({}, sessionId);
    assert.ok(recovered.tools.has('browser_open'), 'the same chat recovers on its next turn');
  } finally {
    refuse = false;
    await settings.setAsync('experimental', value => ({...value, computerUse: false}));
  }
});
