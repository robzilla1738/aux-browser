// The headless Chrome for Testing the layout tests run in: the build to use, and one launched and spoken to over its DevTools
// socket. The page tests run on happy-dom, which has no layout; these see what a person would.
import {existsSync, readdirSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {launchGuardedBrowser} from '../../../scripts/lib/guarded-browser.mjs';

const BINARY = 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';

/** AUX_TEST_CHROME, or Playwright's newest Chrome for Testing; undefined when there is none. */
export function findChrome() {
  if (process.env.AUX_TEST_CHROME) return process.env.AUX_TEST_CHROME;
  const cache = path.join(homedir(), 'Library/Caches/ms-playwright');
  if (!existsSync(cache)) return undefined;
  const builds = readdirSync(cache).filter(name => /^chromium-\d+$/.test(name)).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
  return builds.map(build => path.join(cache, build, BINARY)).find(existsSync);
}

/** Chrome for Testing, headless, guarded (scripts/lib/guarded-browser.mjs: its own home and profile, a mock Keychain,
 * its own process group ended on every way out), with `args` before its first page: a DevTools call, its events and a stop. */
export async function launchChrome(chrome, args, prefix) {
  const {child, close: stop} = launchGuardedBrowser(chrome, ['--headless=new', '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', ...args, 'about:blank'], {prefix});
  const endpoint = await new Promise((resolve, reject) => {
    let log = '';
    child.stderr.on('data', chunk => {
      log += chunk;
      const found = /DevTools listening on (ws:\/\/\S+)/.exec(log);
      if (found) resolve(found[1]);
    });
    child.once('exit', code => reject(new Error(`Chrome for Testing exited (${code}): ${log.slice(-400)}`)));
  }).catch(error => (stop(), Promise.reject(error)));
  const socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => ((socket.onopen = resolve), (socket.onerror = reject)));
  const waiting = new Map(), listeners = new Set();
  let serial = 0;
  socket.onmessage = ({data}) => {
    const message = JSON.parse(data);
    if (message.id === undefined) for (const listener of listeners) listener(message);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++serial;
      waiting.set(id, message => (message.error ? reject(new Error(message.error.message)) : resolve(message.result)));
      socket.send(JSON.stringify({id, method, params, ...(sessionId ? {sessionId} : {})}));
    });
  /** Every DevTools event (`{method, params, sessionId}`) until the returned function is called. */
  const on = listener => (listeners.add(listener), () => listeners.delete(listener));
  return {send, on, close: () => (socket.close(), stop())};
}
