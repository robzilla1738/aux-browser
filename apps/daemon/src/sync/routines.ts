import {z} from 'zod';
import {openEntity, sealEntity} from './sync-crypto.ts';

export const ROUTINE_SYNC_TEXT = Object.freeze({
  register: 'Register this device before syncing routines',
  adoption: 'Routine adoption identity mismatch',
  changed: 'The service returned a different routine than this Mac sent',
  settings: 'Failed to read user settings',
  key: 'This Mac has no sync key for this account. Recover it in Settings › Account.',
});

const stamp = z.string().datetime({offset: true});
/** What the service runs on, which every Mac reads even when it cannot open the sealed record. */
const controlSchema = z.object({id: z.string(), environment: z.string(), deviceId: z.string().nullable(), revision: z.number().int().positive(), status: z.string(),
  pausedAt: stamp.nullable(), deletedAt: stamp.nullable()}).passthrough();
/** The service's routine (`routineV2Schema`). */
export const serviceRoutineSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), type: z.string(), environment: z.enum(['cloud', 'device']), deviceId: z.string().uuid().nullable(),
  revision: z.number().int().positive(), appliedRevision: z.number().int().positive().nullable(),
  name: z.string().trim().min(1).max(200), prompt: z.string().trim().min(1), rrule: z.string(),
  parentSessionId: z.string().min(1).nullable(), channelId: z.string().min(1).nullable(), projectId: z.string().min(1).nullable(),
  status: z.string(), nextRunAt: stamp.nullable(), pausedAt: stamp.nullable(), deletedAt: stamp.nullable(), createdAt: stamp, updatedAt: stamp,
  metadata: z.record(z.string(), z.unknown()), sessionConfig: z.record(z.string(), z.unknown()),
}).passthrough();
export type ServiceRoutine = z.infer<typeof serviceRoutineSchema>;
/** What a routine's sealed record holds, with the limits the service held it to while it could read it (routines-1852.ts at
 * 717): a write past them is refused here, as it was there. */
const reference = z.string().min(1).max(256);
const model = z.object({provider: z.string().max(200), modelId: z.string().min(1).max(300), thinkingLevel: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']), fastMode: z.boolean().optional()}).strict();
const origin = z.discriminatedUnion('type', [z.object({type: z.literal('user')}).strict(), z.object({type: z.literal('session-message'), sessionId: reference, messageId: z.string().min(1).max(256)}).strict(),
  z.object({type: z.literal('channel-message'), channelId: reference, messageId: z.string().min(1).max(256)}).strict()]);
export const sealedRoutineSchema = z.object({
  name: z.string().trim().min(1).max(200), prompt: z.string().trim().min(1).max(100_000), rrule: z.string().min(1).max(2000),
  parentSessionId: reference.nullable(), channelId: reference.nullable(), projectId: reference.nullable(),
  metadata: z.object({origin: origin.optional(), memoryPath: z.string().max(1024).optional(), spaceId: reference.optional()}).strict(),
  sessionConfig: z.object({model: model.optional(), harnessId: z.enum(['v1', 'orchestrator', 'worker', 'coder']).optional(), permissionMode: z.enum(['read-only', 'guard', 'full-access']).optional(), notificationsEnabled: z.boolean().optional()}).strict(),
}).strict();
type Content = z.input<typeof sealedRoutineSchema>;
/** Inside the sealed record beside its content: the revision the owner's write gives the routine. The service bumps the
 * revision itself for a status change from elsewhere and never changes the record, so a record's `contentRevision` is at
 * most the row's revision, and a Mac never takes a record older than one it has already opened for that routine: a sealed
 * record the service replays under a newer revision is refused. */
const contentRevision = z.number().int().positive();
/** A refused record names its fields only: Zod's own messages can carry the values (a prompt, a model). */
const fieldsOf = (error: z.ZodError) => [...new Set(error.issues.map(issue => issue.path.join('.') || '(record)'))].join(', ');
const SEALED_FIELDS = ['name', 'prompt', 'rrule', 'parentSessionId', 'channelId', 'projectId', 'metadata', 'sessionConfig'] as const;
/** Other devices' readable rows sealed per pass (LEGACY). */
export const REENCODE_BATCH = 50;

type Row = {id: string; type: string; environment: string; deviceId: string | null; name: string; prompt: string; rrule: string; parentSessionId: string | null; projectId: string | null;
  channelId: string | null; status: string; nextRunAt: string | null; pausedAt: Date | null; deletedAt: Date | null; createdAt: Date; updatedAt: Date; metadata: Record<string, unknown>;
  sessionConfig: Record<string, unknown>; revision: number | null; syncDefinition: {rrule: string; status: string} | null};
type Settings = {get(key: string): unknown; setAsync(key: string, update: (value: unknown) => unknown): Promise<unknown>};
export type Device = {id: string; isCurrent?: boolean};

export type RoutineSyncDeps = {
  /** An authenticated JSON call to the service. */
  json<T>(accountId: number, method: string, route: string, body?: unknown): Promise<T>;
  /** The account's signed-in user and the access token's sync generation, or undefined. */
  identity(accountId: number): {userId: string; generation: number} | undefined;
  /** The account's sync key (32 bytes, the caller wipes it), or undefined when this Mac has none. */
  key(accountId: number): Promise<Buffer | undefined>;
  settings(accountId: number): Settings;
  /** The account is signed in with sync on. */
  syncOn(accountId: number): boolean;
  /** The account's devices, each with `isCurrent`, and this Mac's registration (or null). */
  devices(accountId: number): Promise<{devices: Device[]; registration: unknown | null}>;
  rows: {
    get(accountId: number, id: string): Row | undefined;
    all(accountId: number): Row[];
    upsert(accountId: number, row: Row): void;
    update(accountId: number, id: string, changes: Partial<Row>): void;
  };
  chatExists(accountId: number, chatId: string): boolean;
  store: {rememberRoutineElsewhere(accountId: number, routine: unknown): Promise<unknown>; forgetRoutineElsewhere(accountId: number, id: string): unknown;
    stopRoutineRuns(accountId: number, id: string): Promise<unknown>};
  changed(accountId: number, id: string): void;
  getNextRunAt(rrule: string, from: Date, options: {timezone: string}): Date | null | undefined;
  logger?: {warn(message: string, fields?: object): void};
  now?(): number;
};

const FLOATING_START = /^DTSTART:\d{8}T\d{6}(?:\r?\n|$)/;
/** What a routine runs: its name, prompt, schedule and the model and access its run gets. */
type Definition = Pick<Row, 'name' | 'prompt' | 'rrule' | 'sessionConfig'>;
/** A definition this Mac wrote to the service, and the status it asked for with it. */
type Sent = {definition: Definition; status?: string};
const definitionOf = ({name, prompt, rrule, sessionConfig}: Definition): Definition => ({name, prompt, rrule, sessionConfig});
/** One spelling of a definition, whatever the key order (the service stores JSON its own way) and outer spaces (it trims them). */
const spelled = ({name, prompt, rrule, sessionConfig}: Definition) => JSON.stringify([name.trim(), prompt.trim(), rrule, sessionConfig], (_key, part: unknown) =>
  part && typeof part === 'object' && !Array.isArray(part) ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : part);
const date = (value: string | null) => value === null ? null : new Date(value);
/** Fast Action IDs refer to this Mac’s computer-playbooks.json. Like triggers
 * and run state, keep the whole link local, including its parameters. Use the
 * latest local values on apply so an edit in flight cannot undo an unlink. */
function routineMetadata(source: Row['metadata'], local?: Row['metadata']) {
  const metadata = {...source};
  for (const field of ['lastSkip', 'githubTrigger', 'memoryPath', 'triggers', 'playbook']) {
    if (local && Object.hasOwn(local, field)) metadata[field] = local[field];
    else delete metadata[field];
  }
  return metadata;
}
/** What this Mac seals for a routine: its local row, with `changes` over it. */
const contentOf = (local: Row, changes: Partial<Definition> = {}): Content => ({name: changes.name ?? local.name, prompt: changes.prompt ?? local.prompt, rrule: changes.rrule ?? local.rrule,
  parentSessionId: local.parentSessionId, channelId: local.channelId, projectId: local.projectId, metadata: routineMetadata(local.metadata), sessionConfig: changes.sessionConfig ?? local.sessionConfig} as Content);

/** The account's key for one piece of work: routines opened from what the service sends, and records sealed for it. */
type Codec = {
  /** The routine, or undefined when it does not open here (no key, another key, another id); `legacy` for a readable row. */
  open(entry: unknown): {routine: ServiceRoutine; legacy: boolean} | undefined;
  /** `revision`: the routine's revision once the write carrying this record is taken. */
  seal(id: string, content: Content, revision: number): string;
  /** Whether this Mac has the key to seal with. */
  sealing: boolean;
};
async function withCodec<T>(deps: RoutineSyncDeps, accountId: number, opened: Map<string, number>, work: (codec: Codec) => Promise<T>): Promise<T> {
  // A key lookup that fails (the service updating, the escrow unavailable, the network) leaves this pass key-less, as a Mac
  // without the key: pauses from elsewhere and the device report still go through, as at 717.
  const who = deps.identity(accountId), key = who ? await deps.key(accountId).catch(() => undefined) : undefined;
  const context = (id: string) => ({userId: who!.userId, generation: who!.generation, kind: 'routine' as const, id});
  try {
    return await work({
      sealing: !!key,
      open(entry) {
        const value = entry as Record<string, unknown> | null;
        if (!value || typeof value !== 'object') return undefined;
        if (typeof value.sealed !== 'string') return {routine: serviceRoutineSchema.parse(value), legacy: true};
        if (!key || typeof value.id !== 'string') return undefined;
        try {
          const {sealed, ...clear} = value, content = openEntity(key, context(value.id), sealed) as Record<string, unknown>;
          const parsed = serviceRoutineSchema.safeParse({...clear, ...Object.fromEntries(SEALED_FIELDS.map(field => [field, content?.[field]]))});
          const version = contentRevision.safeParse(content?.contentRevision), seen = `${accountId}:${value.id}`;
          if (!parsed.success || !version.success || version.data > parsed.data.revision || version.data < (opened.get(seen) ?? 0)) return undefined;
          opened.set(seen, version.data);
          return {routine: parsed.data, legacy: false};
        } catch {
          return undefined;
        }
      },
      seal(id, content, revision) {
        if (!key) throw new Error(ROUTINE_SYNC_TEXT.key);
        const checked = sealedRoutineSchema.safeParse(content);
        if (!checked.success) throw new Error(`This routine can't be synced: ${fieldsOf(checked.error)} out of bounds.`);
        return sealEntity(key, context(id), {...checked.data, contentRevision: revision});
      },
    });
  } finally {
    key?.fill(0);
  }
}

export function createRoutineSync(deps: RoutineSyncDeps) {
  const now = deps.now ?? Date.now, running = new Map<number, Promise<void>>();
  /** The newest sealed record opened per routine (`<account>:<id>` → its contentRevision), for the whole process. */
  const newest = new Map<string, number>();
  const codecFor = <T>(accountId: number, work: (codec: Codec) => Promise<T>) => withCodec(deps, accountId, newest, work);
  /** This Mac's own writes to the service under way, by account and routine: what the service says of one meanwhile waits for it. */
  const writing = new Map<string, Promise<unknown>>();
  /** Sync on, and the settings category of sync on. */
  const on = (accountId: number) => deps.syncOn(accountId) && ((deps.settings(accountId).get('experimental') ?? {}) as {syncSettings?: boolean}).syncSettings !== false;
  const zone = (accountId: number) => (deps.settings(accountId).get('timezone') as string | undefined) ?? 'UTC';
  const here = (accountId: number) => deps.settings(accountId).get('routineDeviceId') as string | undefined;

  /** A floating rule's next run again from now in the routine time zone, for this device's active routines. */
  function refreshRoutineTimezone(accountId: number) {
    const device = here(accountId);
    for (const row of deps.rows.all(accountId)) {
      if (row.environment !== 'device' || row.deviceId !== device || row.status !== 'active' ||
          (row.metadata.githubTrigger as {eventOnly?: boolean} | undefined)?.eventOnly || !FLOATING_START.test(row.rrule)) continue;
      const next = deps.getNextRunAt(row.rrule, new Date(now()), {timezone: zone(accountId)}) ?? null, at = next ? next.toISOString() : null;
      if (at === row.nextRunAt) continue;
      deps.rows.update(accountId, row.id, at ? {nextRunAt: at} : {nextRunAt: null, status: 'completed'});
      deps.changed(accountId, row.id);
    }
  }

  /** The service's settings: a different time zone taken (with settings sync on); `false` when sync is off there. */
  async function userSettings(accountId: number) {
    const remote = await deps.json<{sync?: boolean; timezone?: unknown} | null>(accountId, 'GET', '/users/settings').catch(error => {
      throw Object.assign(new Error(ROUTINE_SYNC_TEXT.settings), {cause: error});
    });
    const timezone = remote?.timezone;
    if (typeof timezone === 'string' && timezone.trim() && timezone !== zone(accountId)) {
      await deps.settings(accountId).setAsync('timezone', () => timezone);
      refreshRoutineTimezone(accountId);
    }
    return remote?.sync !== false;
  }

  /** `applyServerRoutine`: another device's is remembered as running elsewhere; this device's is upserted when newer.
   * A routine is an unattended agent run on this Mac, so this Mac alone says what one runs. The service's copy is taken
   * where it says what this Mac sent (`sent`: the answer to its own write) or what this Mac already has; it can pause
   * or delete a routine besides. A copy that says anything else is never run: a routine this Mac never made is not
   * made, a paused one is not resumed, and a changed one is set back on the service to what this Mac has. */
  async function applyServerRoutine(accountId: number, routine: ServiceRoutine, sent?: Sent, codec?: Codec): Promise<void> {
    if (routine.environment !== 'device' || routine.deviceId !== here(accountId)) return void await deps.store.rememberRoutineElsewhere(accountId, routine);
    deps.store.forgetRoutineElsewhere(accountId, routine.id);
    if (!sent) await writing.get(`${accountId}:${routine.id}`)?.catch(() => {});
    const local = deps.rows.get(accountId, routine.id);
    if (sent?.status === 'deleted' && routine.status !== 'deleted') throw new Error(ROUTINE_SYNC_TEXT.changed);
    if (local && (local.revision ?? 0) >= routine.revision) return;
    // An initial upload can finish after a local delete. The next pass sends
    // the tombstone to the service. Never bring the schedule back meanwhile.
    if (local?.status === 'deleted' && routine.status !== 'deleted') return;
    const mine = sent?.definition ?? (local && definitionOf(local));
    if (!mine) return;
    const paused = (sent?.status ?? local?.syncDefinition?.status ?? local?.status) === 'paused';
    if (spelled(routine) !== spelled(mine) || routine.status === 'active' && paused) {
      if (sent) throw new Error(ROUTINE_SYNC_TEXT.changed);
      const back = {...mine, ...paused ? {status: 'paused'} : {}};
      // Setting it back is sealing what this Mac has, which needs the key; without it the copy is still never run.
      if (routine.status !== 'deleted' && codec?.sealing && local) return void await write(accountId, routine.id, back, () => patch(accountId, routine.id, routine.revision, {status: back.status, content: contentOf(local)}, codec));
      if (routine.status !== 'deleted') return;
    }
    // What this Mac did not send says nothing of what the routine is: only its revision, status and times are taken.
    if (!sent && local) routine = {...routine, ...mine, type: local.type, parentSessionId: local.parentSessionId, projectId: local.projectId, channelId: local.channelId, metadata: local.metadata};
    const definition = {rrule: routine.rrule, status: routine.status}, live = routine.status !== 'paused' && routine.status !== 'deleted';
    const keep = !!local && live && (local.revision !== null ? JSON.stringify(local.syncDefinition) === JSON.stringify(definition) : local.rrule === routine.rrule);
    const githubTrigger = local?.metadata?.githubTrigger as {eventOnly?: boolean} | undefined;
    // The service has no rule engine: it only keeps the next run this Mac reports. A routine resumed or given a new rule here
    // is scheduled from now, as `updateRoutine` does with sync off; one with no time left completes.
    const next = keep ? local.nextRunAt : routine.status === 'active' && !githubTrigger?.eventOnly ? deps.getNextRunAt(routine.rrule, new Date(now()), {timezone: zone(accountId)})?.toISOString() ?? null : null;
    const status = keep ? local.status : routine.status === 'active' && !githubTrigger?.eventOnly && next === null ? 'completed' : routine.status;
    deps.rows.upsert(accountId, {
      id: routine.id, type: routine.type, environment: routine.environment, deviceId: routine.deviceId, name: routine.name, prompt: routine.prompt, rrule: routine.rrule,
      parentSessionId: routine.parentSessionId, projectId: routine.projectId, channelId: routine.channelId,
      status, nextRunAt: githubTrigger?.eventOnly ? null : next,
      pausedAt: date(routine.pausedAt), deletedAt: date(routine.deletedAt), createdAt: new Date(routine.createdAt), updatedAt: new Date(routine.updatedAt),
      metadata: routineMetadata(routine.metadata, local?.metadata), sessionConfig: routine.sessionConfig, revision: routine.revision, syncDefinition: definition,
    });
    deps.changed(accountId, routine.id);
    if (!live) await deps.store.stopRoutineRuns(accountId, routine.id);
  }

  /** One of this Mac's own routines whose sealed record does not open here (no key yet, or a record older than one it has
   * opened): its definition is left as this Mac has it, and a pause or delete made elsewhere (a phone, another Mac) is still
   * taken from the clear fields, so it never keeps running unattended. A resume never is. */
  async function applyControl(accountId: number, entry: unknown) {
    const clear = controlSchema.safeParse(entry);
    if (!clear.success) return;
    const routine = clear.data, local = deps.rows.get(accountId, routine.id);
    if (!local || routine.environment !== 'device' || routine.deviceId !== here(accountId) || (local.revision ?? 0) >= routine.revision) return;
    if (routine.status !== 'deleted' && (routine.status !== 'paused' || local.status === 'deleted')) return;
    deps.rows.update(accountId, routine.id, {revision: routine.revision, status: routine.status, nextRunAt: null, pausedAt: date(routine.pausedAt), deletedAt: date(routine.deletedAt),
      syncDefinition: {rrule: local.rrule, status: routine.status}});
    deps.changed(accountId, routine.id);
    await deps.store.stopRoutineRuns(accountId, routine.id);
  }

  /** This Mac's device on the service and its registration; either missing refuses. */
  async function currentDevice(accountId: number) {
    const {devices, registration} = await deps.devices(accountId), device = devices.find(entry => entry.isCurrent);
    if (!device || !registration) throw new Error(ROUTINE_SYNC_TEXT.register);
    return {device, registration};
  }

  /** `PATCH /routines/<id>`: a status, and what the run is sealed whole (`content`), which carries this Mac's registration. */
  async function patch(accountId: number, id: string, revision: number, {status, content}: {status?: string | undefined; content?: Content}, codec: Codec) {
    const body: Record<string, unknown> = {revision, ...status === undefined ? {} : {status}};
    if (content) Object.assign(body, {sealed: codec.seal(id, content, revision + 1), device: (await currentDevice(accountId)).registration});
    return opened(codec, await deps.json(accountId, 'PATCH', `/routines/${encodeURIComponent(id)}`, body));
  }
  /** The service's answer to this Mac's own write, opened. */
  const opened = (codec: Codec, answer: unknown) => {
    const found = codec.open(answer);
    if (!found) throw new Error(ROUTINE_SYNC_TEXT.changed);
    return found.routine;
  };

  /** One of this Mac's own writes of a routine, and its answer applied as what was sent (`changes` over what is here). */
  function write(accountId: number, id: string, changes: Partial<Definition> & {status?: string}, send: () => Promise<ServiceRoutine>, codec?: Codec) {
    const key = `${accountId}:${id}`, local = deps.rows.get(accountId, id);
    const given = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)) as Partial<Definition> & {status?: string};
    const made: Promise<ServiceRoutine> = (async () => {
      if (!local) throw new Error(ROUTINE_SYNC_TEXT.changed);
      const routine = await send();
      await applyServerRoutine(accountId, routine, {definition: definitionOf({...local, ...given}), ...given.status === undefined ? {} : {status: given.status}}, codec);
      return routine;
    })().finally(() => void (writing.get(key) === made && writing.delete(key)));
    writing.set(key, made);
    return made;
  }

  async function pass(accountId: number, isCurrent: () => boolean, pushLocal: boolean) {
    const still = () => on(accountId) && isCurrent();
    if (!still() || !await userSettings(accountId) || !still()) return;
    const {device, registration} = await currentDevice(accountId);
    if (!still()) return;
    // Adopt the device: routines made before this Mac was registered move to its id.
    const previous = here(accountId);
    if (previous?.startsWith('local:')) {
      for (const row of deps.rows.all(accountId).filter(row => row.deviceId === previous)) {
        deps.rows.update(accountId, row.id, {deviceId: device.id});
        deps.changed(accountId, row.id);
      }
      await deps.settings(accountId).setAsync('routineDeviceId', () => device.id);
    }
    await codecFor(accountId, async codec => {
      const answer = await deps.json(accountId, 'GET', '/routines'), entries = Array.isArray(answer) ? answer : (answer as {routines?: unknown} | null)?.routines;
      if (!still()) return;
      // A routine this Mac cannot open is neither shown nor run, and its id is not taken for one to push.
      const known = new Set<string>(), remote: {routine: ServiceRoutine; legacy: boolean}[] = [], locked: unknown[] = [];
      for (const entry of z.array(z.unknown()).parse(entries ?? [])) {
        const id = (entry as {id?: unknown})?.id, found = codec.open(entry);
        if (typeof id === 'string') known.add(id);
        if (found) remote.push(found);
        else locked.push(entry);
      }
      for (const entry of locked) {
        if (!still()) return;
        await applyControl(accountId, entry);
      }
      // Without the key this Mac's new routines wait here (as Pending sync) until the words bring it.
      if (pushLocal && codec.sealing) {
        for (const row of deps.rows.all(accountId).filter(row => row.environment === 'device' && row.deviceId === device.id && row.revision === null && !known.has(row.id))) {
          await write(accountId, row.id, {status: row.status}, async () => {
            const sent = opened(codec, await deps.json(accountId, 'POST', '/routines', {id: row.id, type: row.type, environment: row.environment, deviceId: row.deviceId, status: row.status,
              nextRunAt: row.nextRunAt, pausedAt: row.pausedAt?.toISOString() ?? null, deletedAt: row.deletedAt?.toISOString() ?? null, createdAt: row.createdAt.toISOString(), sealed: codec.seal(row.id, contentOf(row), 1)}));
            if (sent.id !== row.id || sent.deviceId !== device.id) throw new Error(ROUTINE_SYNC_TEXT.adoption);
            return sent;
          }, codec);
          if (!still()) return;
        }
      }
      let reencoded = 0;
      for (const {routine, legacy} of remote) {
        if (!still()) return;
        // LEGACY: another device's readable row (its Mac may be gone for good) is sealed as it is, a batch a pass, so it does
        // not stay readable on the service. A re-encoding, not an edit: its own fields verbatim, its clear fields untouched
        // (the service keeps them), `contentRevision` its revision. It changes nothing any Mac runs: the owning Mac takes no
        // definition but its own and resets the row to it if it ever differs. Another Mac doing it first (412) or a row
        // already sealed (403) is left as it is.
        if (legacy && routine.environment === 'device' && routine.deviceId !== device.id && pushLocal && codec.sealing && reencoded < REENCODE_BATCH) {
          reencoded++;
          const sealed = (() => {
            try {
              return codec.seal(routine.id, Object.fromEntries(SEALED_FIELDS.map(field => [field, routine[field]])) as Content, routine.revision);
            } catch (error) {
              deps.logger?.warn('A readable routine could not be sealed', {accountId, routineId: routine.id, error: (error as Error).message});
              return undefined;
            }
          })();
          const answer = sealed && await deps.json(accountId, 'PATCH', `/routines/${encodeURIComponent(routine.id)}`, {revision: routine.revision, sealed}).catch(() => undefined);
          if (!still()) return;
          await applyServerRoutine(accountId, (answer ? codec.open(answer)?.routine : undefined) ?? routine, undefined, codec);
          continue;
        }
        const local = deps.rows.get(accountId, routine.id), mine = routine.environment === 'device' && routine.deviceId === device.id;
        const removed = local?.status === 'deleted' && (local.revision ?? 0) < routine.revision;
        if (local && mine && routine.status !== 'deleted' && (removed || local.parentSessionId && !deps.chatExists(accountId, local.parentSessionId))) {
          await write(accountId, routine.id, {status: 'deleted'}, () => patch(accountId, routine.id, routine.revision, {status: 'deleted'}, codec), codec);
        } else if (legacy && local && mine && pushLocal && codec.sealing && (local.revision ?? 0) <= routine.revision) {
          // LEGACY: this Mac's readable row goes back sealed, as what this Mac has (a pause from elsewhere kept).
          const paused = routine.status === 'active' && (local.syncDefinition?.status ?? local.status) === 'paused' ? 'paused' : undefined;
          await write(accountId, routine.id, {...definitionOf(local), ...paused ? {status: paused} : {}}, () => patch(accountId, routine.id, routine.revision, {status: paused, content: contentOf(local)}, codec), codec);
        } else await applyServerRoutine(accountId, routine, undefined, codec);
      }
    });
    if (!still()) return;
    const mine = deps.rows.all(accountId).filter(row => row.environment === 'device' && row.deviceId === device.id && row.revision !== null);
    await deps.json(accountId, 'POST', '/routines/device-sync', {device: registration, routines: mine.map(row => ({id: row.id, revision: row.revision, status: row.status, nextRunAt: row.nextRunAt}))});
  }

  return {
    refreshRoutineTimezone,
    applyServerRoutine,
    /** Whether routines sync with the service for the account. */
    isSyncEnabled: on,
    /** One pass at a time per account; a second call gets the one running. */
    syncRoutines(accountId: number, isCurrent: () => boolean = () => true, pushLocal = true): Promise<void> {
      const current = running.get(accountId);
      if (current) return current;
      const made = pass(accountId, isCurrent, pushLocal).finally(() => running.delete(accountId));
      running.set(accountId, made);
      return made;
    },
    /** `routine:<id>`: the service's routine, applied while sync is on and the poller current. */
    async refreshRoutine(accountId: number, id: string, isCurrent: () => boolean = () => true) {
      if (!deps.syncOn(accountId)) return;
      await codecFor(accountId, async codec => {
        const entry = await deps.json(accountId, 'GET', `/routines/${encodeURIComponent(id)}`), found = codec.open(entry);
        if (!isCurrent() || !deps.syncOn(accountId)) return;
        if (found) await applyServerRoutine(accountId, found.routine, undefined, codec);
        else await applyControl(accountId, entry);
      });
    },
    /** A change to a synced routine, through the service (`PATCH /routines/<id>`), then applied here. */
    async updateServerRoutine(accountId: number, id: string, revision: number, changes: {name?: string; prompt?: string; rrule?: string; sessionConfig?: unknown; status?: string}) {
      const local = deps.rows.get(accountId, id);
      // The editor sends a patch. Use the same complete definition for the
      // write and the echoed response check, including fields the editor hides.
      const given = {...changes} as Partial<Definition> & {status?: string};
      if (local && given.sessionConfig) given.sessionConfig = {...local.sessionConfig, ...given.sessionConfig};
      const reshaped = (['name', 'prompt', 'rrule', 'sessionConfig'] as const).some(field => given[field] !== undefined);
      return codecFor(accountId, codec => write(accountId, id, given, () => patch(accountId, id, revision, {status: given.status, ...reshaped && local ? {content: contentOf(local, given)} : {}}, codec), codec));
    },
  };
}
export type RoutineSync = ReturnType<typeof createRoutineSync>;
