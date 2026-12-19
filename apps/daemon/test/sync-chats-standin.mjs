// Chat sync's stand-ins, shared by its tests: a stub of the service's session-sync and attachment routes, and a chat store.
import {createHash, randomUUID} from 'node:crypto';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

/** `full`: the service holds the most chats it keeps, and refuses a new record at the publish as today's does ('new': 409
 * SESSION_LIMIT) or as 701's did ('old': 412, as for a conflict). `cursors`: its listing gives a cursor, and `?since=<cursor>`
 * lists only the records written after it (a bad one is a 400), and each record has a metadata slot
 * (`PUT /sync/sessions/<id>/meta`); `listings` keeps each listing's query. As attachments.ts: an upload past `MAX_FILE` is
 * refused; the account's committed bytes, less what is retired, are held to `state.quota` (413 STORAGE_QUOTA, checked before
 * the rate); a chat backup, share or report starts against one rate and a sealed file or picture against another
 * (`state.rates`, what each may start this window; `state.started` what each has); a blob no binding or backup names any more
 * is retired (`retired`), and `DELETE /attachments/<id>?unbound=1` retires only such a one. A readable binding a sealing Mac
 * retires (`POST …/files/retire`, only while its sealed twin is bound) is recorded by the twin's path alone (`retiredPaths`),
 * and a lookup of a path that isn't there, asked with its twin (`&twin=`), says whether it was (`retired`); removing the twin's
 * binding drops the record. `state.legacy`: the Worker before sealing, which refuses the sealed type and has neither.
 * `state.page`: the records a listing page holds, the service's 200 unless a test pages with fewer chats. */
export const MAX_FILE = 100 * 1024 * 1024 + 65_536;
export function service() {
  const blobs = new Map(), records = new Map(), bindings = new Map(), calls = [], fail = new Set(), retired = new Set(), retiredPaths = new Set();
  const state = {full: null, cursors: false, refuseSince: false, quota: 1_073_741_824, rates: {intents: 1200, media: 2400}, started: {intents: 0, media: 0}, legacy: false, largeBackups: true, page: 200};
  const named = id => [...bindings.values()].some(bound => bound.id === id) || [...records.values()].some(record => record.blobId === id || record.parts?.includes(id));
  const retireUnnamed = id => id && blobs.has(id) && !named(id) && retired.add(id);
  const stored = () => [...blobs].filter(([id, blob]) => !retired.has(id) && blob.bytes).reduce((sum, [, blob]) => sum + blob.bytes.length, 0);
  const written = new Map(), listings = [];
  let clock = 0;
  const keep = record => (written.set(record.id, ++clock), records.set(record.id, record));
  const reply = (status, body) => Response.json(body, {status});
  const request = async (_accountId, method, target, {headers = {}, body} = {}) => {
    const url = new URL(target, 'https://api.getaux.co');
    calls.push(`${method} ${url.pathname}`);
    if (fail.has(`${method} ${url.pathname}`)) return reply(503, {error: {code: 'UNAVAILABLE', message: 'unavailable'}});
    let match;
    if (method === 'POST' && (match = url.pathname.match(/^\/attachment-sessions\/([^/]+)\/files\/retire$/))) {
      if (state.legacy) return reply(404, {error: {code: 'NOT_FOUND', message: 'no such route'}});
      const family = decodeURIComponent(match[1]), {localPath, sealedPath} = JSON.parse(body), twin = bindings.get(`${family}:${sealedPath}`), readable = bindings.get(`${family}:${localPath}`);
      if (twin?.mimeType !== SEALED) return reply(409, {error: {code: 'SEALED_TWIN_MISSING', message: 'no twin'}});
      const before = retiredPaths.has(`${family}:${sealedPath}`), removed = !!readable && readable.mimeType !== SEALED;
      if (removed) {
        bindings.delete(`${family}:${localPath}`);
        retireUnnamed(readable.id);
        retiredPaths.add(`${family}:${sealedPath}`);
        state.retirements = (state.retirements ?? 0) + 1;
      }
      return reply(200, {ok: true, removed, retired: removed || before});
    }
    if ((match = url.pathname.match(/^\/attachment-sessions\/([^/]+)\/files$/))) {
      const key = `${decodeURIComponent(match[1])}:${url.searchParams.get('path')}`;
      if (method === 'PUT') {
        const {localPath, attachmentId, blobId} = JSON.parse(body), blob = blobs.get(blobId);
        if ((blob.intent.contentType === SEALED) !== (/^sealed-[a-f0-9]{64}$/.test(attachmentId) && localPath === `attachments/${attachmentId}`)) return reply(409, {error: {code: 'SEALED_PATH', message: 'path'}});
        const at = `${decodeURIComponent(match[1])}:${localPath}`, was = bindings.get(at)?.id;
        bindings.set(at, {id: blobId, name: blob.intent.name, mimeType: blob.intent.contentType, size: blob.bytes.length, sha256: sha(blob.bytes), localPath, attachmentId});
        retired.delete(blobId);
        if (was !== blobId) retireUnnamed(was);
        return reply(200, {ok: true});
      }
      if (method === 'DELETE') {
        const was = bindings.get(key)?.id;
        bindings.delete(key);
        retiredPaths.delete(key);
        retireUnnamed(was);
        return reply(200, {ok: true});
      }
      return bindings.has(key) ? reply(200, bindings.get(key))
        : reply(404, {error: {code: 'NOT_FOUND', message: 'No private backup exists for this attachment.',
          ...state.legacy || !/^attachments\/sealed-[a-f0-9]{64}$/.test(url.searchParams.get('twin') ?? '') ? {} : {retired: retiredPaths.has(`${decodeURIComponent(match[1])}:${url.searchParams.get('twin')}`)}}});
    }
    // The private uploads the service admits (attachments.ts): sealed, named by its own sha256, or a chat backup's envelope.
    if (method === 'POST' && url.pathname === '/attachments/intents') {
      const intent = JSON.parse(body), id = randomUUID();
      const sealed = intent.contentType === SEALED && intent.name === `${intent.purpose === 'session-part' ? 'part' : intent.purpose === 'picture' ? 'picture' : 'file'}-${intent.sha256}`;
      if (intent.size > MAX_FILE || (state.legacy && intent.contentType === SEALED)) return reply(400, {error: {code: 'INVALID_INPUT', message: 'Provide name, permitted MIME type, size and SHA-256.'}});
      if (!sealed && !(['attachment', 'session-manifest'].includes(intent.purpose) && intent.name === 'encrypted-session.json' && intent.contentType === 'application/json')) {
        return reply(400, {error: {code: 'SEALED_UPLOAD_REQUIRED', message: 'sealed only'}});
      }
      if (stored() + intent.size > state.quota) return reply(413, {error: {code: 'STORAGE_QUOTA', message: 'Attachment storage limit reached.'}});
      const bucket = sealed ? 'media' : 'intents';
      if (++state.started[bucket] > state.rates[bucket]) return reply(429, {error: {code: 'RATE_LIMITED', message: 'Too many uploads started.'}});
      blobs.set(id, {intent});
      return reply(200, {id});
    }
    if (method === 'DELETE' && (match = url.pathname.match(/^\/attachments\/([a-f0-9-]{36})$/))) {
      if (!blobs.has(match[1])) return reply(404, {error: {code: 'NOT_FOUND', message: 'Attachment not found.'}});
      if (url.searchParams.get('unbound') === '1') {
        const free = !named(match[1]);
        if (free) retired.add(match[1]);
        return reply(200, {ok: true, retired: free});
      }
      blobs.delete(match[1]);
      for (const [at, bound] of bindings) if (bound.id === match[1]) bindings.delete(at);
      return reply(200, {ok: true});
    }
    if ((match = url.pathname.match(/^\/attachments\/([^/]+)\/upload-url$/))) return reply(200, {url: `${url.origin}/api/v1/attachments/${match[1]}/object-upload`});
    if ((match = url.pathname.match(/^\/attachments\/([^/]+)\/object-upload$/))) {
      const blob = blobs.get(match[1]);
      if (Buffer.byteLength(body) !== blob.intent.size) return reply(400, {error: {code: 'UPLOAD_MISMATCH', message: 'Upload headers must match the reservation.'}});
      return (blob.bytes = Buffer.from(body), reply(200, {}));
    }
    if ((match = url.pathname.match(/^\/attachments\/([^/]+)\/commit$/))) {
      const blob = blobs.get(match[1]);
      return reply(200, {id: match[1], sha256: sha(blob.bytes), size: blob.bytes.length});
    }
    if ((match = url.pathname.match(/^\/attachments\/([^/]+)\/content$/))) return new Response(blobs.get(match[1]).bytes);
    if (url.pathname === '/sync/sessions/formats/snapshot') return state.largeBackups ? reply(200, {versions: [1, 2]}) : reply(404, {});
    if (url.pathname === '/sync/sessions') {
      listings.push(url.search);
      // As session-sync.md: a full listing 200 (`state.page`) a page in id order (`?cursor=<last id>`), its first page with the
      // change position; `?since=<position>` as many a page in change order, paged by position, each page with the position to
      // ask from next. An older service (no cursors) ignores `since`.
      const since = state.cursors ? url.searchParams.get('since') : null, page = url.searchParams.get('cursor') ?? '';
      if (since !== null) {
        if (state.refuseSince || !/^c[0-9]+$/.test(since) || Number(since.slice(1)) > clock) return reply(400, {error: {code: 'INVALID_CURSOR', message: 'bad cursor'}});
        const changed = [...records.values()].filter(record => written.get(record.id) > Number(since.slice(1))).sort((left, right) => written.get(left.id) - written.get(right.id));
        const items = changed.slice(0, state.page), more = changed.length > state.page, position = more ? `c${written.get(items.at(-1).id)}` : `c${clock}`;
        return reply(200, {items, nextCursor: more ? position : null, cursor: position});
      }
      const rest = [...records.values()].filter(record => record.id > page).sort((left, right) => left.id < right.id ? -1 : 1);
      return reply(200, {items: rest.slice(0, state.page), nextCursor: rest.length > state.page ? rest[state.page - 1].id : null, ...state.cursors && !page ? {cursor: `c${clock}`} : {}});
    }
    // The record's metadata slot (a current service's): a compare-and-swap on its revision.
    if ((match = url.pathname.match(/^\/sync\/sessions\/([^/]+)\/meta$/))) {
      const held = records.get(decodeURIComponent(match[1]));
      if (!state.cursors || method !== 'PUT') return reply(404, {error: {code: 'NOT_FOUND', message: 'no such route'}});
      if (!held || held.deletedAt) return reply(404, {error: {code: 'NOT_FOUND', message: 'Session backup not found.'}});
      const {meta, metaRevision} = JSON.parse(body);
      if ((held.metaRevision ?? 0) !== metaRevision) return reply(412, {error: {code: 'PRECONDITION_FAILED', message: 'changed'}});
      keep({...held, meta, metaRevision: metaRevision + 1});
      return reply(200, {metaRevision: metaRevision + 1});
    }
    const id = decodeURIComponent(url.pathname.replace('/sync/sessions/', '')), held = records.get(id);
    if (method === 'GET') return held ? reply(200, held) : reply(404, {error: {code: 'NOT_FOUND', message: 'Session backup not found.'}});
    const first = headers['X-Aux-If-None-Match'] === '*', expected = headers['X-Aux-If-Match'];
    if (first && !held && state.full === 'new') return reply(409, {error: {code: 'SESSION_LIMIT', message: 'full'}});
    if (first && !held && state.full === 'rows') return reply(409, {error: {code: 'SESSION_ROWS_LIMIT', message: 'full'}});
    if ((first && (held || state.full === 'old')) || (expected && `"${held?.revision}"` !== expected)) return reply(412, {error: {code: 'PRECONDITION_FAILED', message: 'changed'}});
    if (method === 'PUT') {
      const {blobId, generation, parts} = JSON.parse(body), blob = blobs.get(blobId);
      if (held?.parts && headers['X-Aux-Session-Backup-Version'] !== '2') return reply(409, {error: {code: 'SESSION_BACKUP_UPDATE_REQUIRED', message: 'update'}});
      // An update keeps the record's metadata slot.
      const record = {id, revision: (held?.revision ?? 0) + 1, generation, blobId, sha256: sha(blob.bytes), size: blob.bytes.length, updatedAt: new Date().toISOString(), deletedAt: null,
        ...parts ? {parts} : {}, ...held?.meta ? {meta: held.meta, metaRevision: held.metaRevision} : {}};
      keep(record);
      retireUnnamed(held?.blobId);
      for (const part of held?.parts ?? []) retireUnnamed(part);
      return reply(200, record);
    }
    const record = {...held ?? {id, generation: 1, blobId: null, sha256: null, size: null}, revision: (held?.revision ?? 0) + 1, blobId: null, deletedAt: new Date().toISOString()};
    delete record.parts;
    keep(record);
    retireUnnamed(held?.blobId);
    for (const part of held?.parts ?? []) retireUnnamed(part);
    return reply(200, record);
  };
  /** As a build before sealing left it: `bytes` uploaded readable (`intent`: its name, type and purpose) and, unless `bind` is
   * false, bound in `family` at `localPath` under `attachmentId`. Answers the blob's id. */
  const readable = (family, localPath, bytes, {name = localPath.slice(12), contentType = 'application/octet-stream', purpose = 'attachment', attachmentId = 'att-legacy', bind = true} = {}) => {
    const id = randomUUID();
    blobs.set(id, {intent: {name, contentType, purpose, size: bytes.length, sha256: sha(bytes)}, bytes: Buffer.from(bytes)});
    if (bind) bindings.set(`${family}:${localPath}`, {id, name, mimeType: contentType, size: bytes.length, sha256: sha(bytes), localPath, attachmentId});
    return id;
  };
  /** `keep`: writes a record as the service would, so a listing since a position holds it. */
  return {records, blobs, bindings, calls, fail, state, listings, keep, request, readable, retired, retiredPaths, stored};
}
/** The content type of a sealed upload (apps/daemon/src/sync/attachment-crypto.ts). */
export const SEALED = 'application/vnd.aux.sealed';
/** The bindings `family` holds: `[localPath, binding]`. */
export const boundIn = (stub, family) => [...stub.bindings].filter(([at]) => at.startsWith(`${family}:`)).map(([at, bound]) => [at.slice(family.length + 1), bound]);

/** Rows as the real store writes them: each at its offset. */
const renumber = rows => {
  let offset = 0;
  return rows.map(({msg}) => {
    const id = String(offset);
    offset += Buffer.byteLength(`${JSON.stringify(msg)}\n`);
    return {id, msg: structuredClone(msg)};
  });
};

/** A chat store standing in for the core thread's; `projects` holds the Projects this Mac has. */
export function store() {
  const chats = new Map(), calls = [], projects = new Set();
  return {
    chats, calls, projects, failNextRestore: false,
    async snapshot(_accountId, id) {
      calls.push(['snapshot', id]);
      const chat = chats.get(id);
      return chat && !chat.incognito ? structuredClone({session: chat.session, rows: chat.rows, turns: []}) : null;
    },
    list: () => [...chats.keys()],
    // As the real store's: without the read time or whether a run is going.
    syncState(_accountId, id) {
      const held = chats.get(id);
      if (!held || held.incognito) return null;
      const {readAt: _read, wasActive: _active, ...session} = held.session;
      return sha(JSON.stringify({session, rows: held.rows.length, lastRow: held.rows.at(-1)?.id ?? null, turns: held.turns ?? []}));
    },
    exists: (_accountId, id) => chats.has(id),
    readAt: (_accountId, id) => chats.get(id) && !chats.get(id).incognito ? chats.get(id).session.readAt : null,
    setReadAt: (_accountId, id, at) => (calls.push(['setReadAt', id]), chats.get(id).session.readAt = at),
    busy: (_accountId, id) => !!chats.get(id)?.busy,
    restore(_accountId, snapshot, {existing}) {
      calls.push(['restore', snapshot.session.id, existing]);
      // As the real store: a read here later than the backup's stays.
      const readHere = chats.get(snapshot.session.id)?.session.readAt, session = structuredClone(snapshot.session);
      if (existing && readHere && Date.parse(readHere) > Date.parse(session.readAt)) session.readAt = readHere;
      chats.set(snapshot.session.id, {session, rows: renumber(snapshot.rows)});
      if (this.failNextRestore) { this.failNextRestore = false; throw Error('disk full'); }
    },
    // As the real store writes them: each row at its offset.
    rewriteRows: (_accountId, id, rows) => (calls.push(['rewriteRows', id]), chats.get(id).rows = renumber(rows)),
    remove: (_accountId, id) => (calls.push(['remove', id]), chats.delete(id)),
    moves: [],
    moveCheckpoints(_accountId, id, moves) {
      calls.push(['moveCheckpoints', id]);
      this.moves.push([id, moves]);
      return this.holdMoves ?? Promise.resolve();
    },
    hasProject: (_accountId, id) => projects.has(id),
    projectChats: (_accountId, id) => [...chats].filter(([, held]) => held.session.projectId === id).map(([chatId]) => chatId),
    linkProject(_accountId, id, projectId) {
      const held = chats.get(id);
      if (held && held.session.projectId === null && projects.has(projectId)) held.session.projectId = projectId;
      return !held || held.session.projectId !== null;
    },
  };
}


const at = '2026-11-13T12:00:00.000Z';
export const chat = (id, title, text) => ({session: {id, title, projectId: null, parentId: null, harnessId: 'v1', model: null, createdAt: at, updatedAt: at, readAt: at, archivedAt: null, pinnedAt: null, wasActive: false},
  rows: [{id: '0', msg: {role: 'user', content: text, timestamp: 1}}]});
