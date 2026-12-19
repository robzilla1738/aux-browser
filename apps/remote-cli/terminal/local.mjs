// The terminal client's way to this Mac's daemon.
//
// The client never holds the installation key and never reads a token from its environment, arguments or a file. The
// native `aux` asks Aux over its authenticated CLI port; Aux checks the caller is the person's own terminal and asks the
// daemon for a session as the browser (`cli.terminalSession`), and native `aux` hands it to this process on an inherited
// socket, file descriptor 3: one JSON line, `{token, port, accountId, expiresInSeconds, profileId}`. A line `{"renew":true}`
// written back asks for a fresh one, before it ends or after the daemon restarts (a restart forgets every token). The
// daemon admits it as any client: loopback, its Host, the token.
//
// A process Aux started (a chat's command, or the shell in Aux's own terminal) gets no session, so it can't answer its
// own chat's approvals: the first line is `{"calls":true}`, and each call this client makes goes back on the socket,
// `{"call":"cli.code","input":{...}}`, for Aux to run (only the cli.* calls `aux code`, `continue` and `sessions` make).
// Its chats open in Aux.
import net from 'node:net';

export class DaemonError extends Error {
  constructor(message, {code, status} = {}) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** The socket the native `aux` passed: `first()` the line it wrote, `renew()` another session, `call()` Aux's answer to one. */
export function credentialChannel(fd = 3) {
  let socket;
  try {
    socket = new net.Socket({fd, readable: true, writable: true});
  } catch {
    // Run by hand, with no socket from the native aux on this descriptor.
    throw new DaemonError(`Run this through aux: it reads Aux's terminal session from the aux command on file descriptor ${fd}.`, {code: 'NO_SESSION'});
  }
  const lines = [], waiting = [];
  let buffer = '', ended;
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    buffer += chunk;
    for (let at; (at = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (waiting.length) waiting.shift().resolve(line); else lines.push(line);
    }
    if (!waiting.length) socket.unref();
  });
  const end = () => {
    ended = new DaemonError('The aux command that opened this chat has ended.', {code: 'CLOSED'});
    for (const each of waiting.splice(0)) each.reject(ended);
  };
  socket.on('end', end);
  socket.on('error', end);
  // The channel keeps the process alive only while an answer on it is awaited: idle, it must not hold a finished command open.
  const next = () => lines.length ? Promise.resolve(lines.shift()) : ended ? Promise.reject(ended)
    : new Promise((resolve, reject) => { waiting.push({resolve, reject}); socket.ref(); });
  socket.unref();
  const ask = request => {
    if (ended) return Promise.reject(ended);
    socket.write(`${JSON.stringify(request)}\n`);
    return next();
  };
  return {
    first: next,
    renew: () => ask({renew: true}),
    call: (path, input) => ask({call: path, input}),
    close: () => socket.destroy(),
  };
}

/** The calls that open or browse in a data group: they act in the one the native `aux` chose (`--profile`, else the front
 * window's, else the main one), as Aux's own calls for a terminal it started do. */
const IN_GROUP = new Set(['cli.code', 'cli.continue', 'cli.open']);

/** Aux's answer on the channel, or the reason it gave. */
const answerOf = line => {
  const value = JSON.parse(line);
  if (value?.ok === false || value?.error) throw new DaemonError(value.detail || value.error || 'Aux refused.', {code: value.error});
  return value;
};
const sessionOf = value => {
  if (typeof value?.token !== 'string' || !Number.isInteger(value.port) || !Number.isInteger(value.accountId)) throw new DaemonError('Aux sent an unreadable terminal session.');
  return value;
};

/** The transport for a terminal Aux started: Aux makes each call; there is no stream to show a chat in. */
function auxCalls(channel) {
  const call = async (path, input) => answerOf(await channel.call(path, input)).result;
  return {
    where: 'aux',
    query: call,
    mutate: call,
    socket() { throw new DaemonError('This terminal is one Aux started, so the chat shows in Aux.', {code: 'IN_AUX'}); },
    close: () => channel.close(),
  };
}

/**
 * This Mac's daemon, as the native `aux` hands it over: over loopback HTTP and WebSockets with the session, renewed as
 * needed, or through Aux for a terminal it started.
 */
export async function localTransport(channel, {now = Date.now} = {}) {
  const first = answerOf(await channel.first());
  if (first.calls === true) return auxCalls(channel);
  let credential = sessionOf(first), issuedAt = now(), renewing, renewTimer;
  const schedule = () => {
    clearTimeout(renewTimer);
    // A few minutes before it ends, or halfway through a short one.
    const ms = Math.max(5_000, Math.min(credential.expiresInSeconds * 500, (credential.expiresInSeconds - 300) * 1000));
    renewTimer = setTimeout(() => void renew().catch(() => {}), ms);
    renewTimer.unref?.();
  };
  const renew = () => renewing ??= channel.renew().then(line => sessionOf(answerOf(line))).then(next => {
    credential = next;
    issuedAt = now();
    schedule();
  }).finally(() => { renewing = undefined; });
  schedule();
  const origin = () => `http://127.0.0.1:${credential.port}`;
  const headers = () => ({authorization: `AuxDaemonSessionToken ${credential.token}`});

  async function request(method, path, input, retried = false) {
    const payload = {accountId: credential.accountId, ...credential.profileId && IN_GROUP.has(path) ? {profileId: credential.profileId} : {}, ...input};
    const url = method === 'GET' ? `${origin()}/trpc/${path}?input=${encodeURIComponent(JSON.stringify(payload))}` : `${origin()}/trpc/${path}`;
    let response;
    try {
      response = await fetch(url, {method, headers: {...headers(), ...method === 'POST' ? {'content-type': 'application/json'} : {}},
        ...method === 'POST' ? {body: JSON.stringify(payload)} : {}});
    } catch {
      // The daemon is restarting, or Aux has quit: a renewal says which.
      if (retried) throw new DaemonError('Aux isn’t answering. Is it still open?', {code: 'UNAVAILABLE'});
      await renew();
      return request(method, path, input, true);
    }
    if (response.status === 401 && !retried) {
      await renew();
      return request(method, path, input, true);
    }
    const body = await response.json().catch(() => undefined);
    if (!response.ok || body?.error) {
      const error = body?.error ?? {};
      throw new DaemonError(error.message || `Aux answered ${response.status}.`, {code: error.data?.code ?? error.code, status: response.status});
    }
    return body?.result?.data;
  }

  return {
    where: 'local',
    get accountId() { return credential.accountId; },
    query: (path, input) => request('GET', path, input),
    mutate: (path, input) => request('POST', path, input),
    socket(path, {onOpen, onMessage, onClose}) {
      const url = `ws://127.0.0.1:${credential.port}${path}${path.includes('?') ? '&' : '?'}accountId=${credential.accountId}`;
      const socket = new WebSocket(url, [`aux.daemon.auth.${credential.token}`]);
      const openedAt = now();
      socket.onopen = () => onOpen?.();
      socket.onmessage = event => {
        let frame;
        try { frame = JSON.parse(String(event.data)); } catch { return; }
        onMessage?.(frame);
      };
      socket.onclose = event => {
        // Refused at the upgrade (1006 at once): the session may have ended with a daemon restart.
        if (event.code === 1006 && now() - openedAt < 2_000 && now() - issuedAt > 2_000) void renew().catch(() => {});
        onClose?.(event.code);
      };
      return {
        send: frame => socket.send(JSON.stringify(frame)),
        close: () => { try { socket.close(); } catch { /* already closed */ } },
      };
    },
    close() {
      clearTimeout(renewTimer);
      channel.close();
    },
  };
}
