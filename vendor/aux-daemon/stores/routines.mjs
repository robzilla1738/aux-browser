/** The routine store and its scheduler: the `routines` table, routines on this device only. A
 * standalone routine owns a task that holds its prompt and runs; a child routine runs in a parent
 * task. The scheduler checks every 30 seconds for routines due on this device and runs each once,
 * moving it to its next time first. The recurrence rules, the run itself, routine memory and cloud
 * routine sync stay the supplied ones; queries use the supplied query builder and table.
 * Aux change (D4): a routine synced from another Mac is kept read-only in routines-elsewhere.json beside the
 * account, never in the routines table, so this Mac lists it with the Mac it runs on and can never schedule
 * or run it. */
import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {nanoid} from '../own-layer/packages/aux.mjs';

/** The device id routines here run on; a routine bound elsewhere (or to the cloud) is refused. */
export function requireCurrentDeviceRoutine(settings, accountId, routine) {
  const deviceId = settings(accountId).get('routineDeviceId');
  if (typeof deviceId !== 'string' || !deviceId.trim()) throw Error('Local scheduling device is not initialized.');
  if (routine && (routine.environment !== 'device' || routine.deviceId !== deviceId)) throw Error('Only routines on this computer are available. Cloud routines are preserved and unavailable.');
  return deviceId;
}

/** A routine's status and next run together (SM-08): an active calendar routine always has a next run, and one with
 * none left completes; a paused, completed or deleted routine has none. Every write of the two goes through
 * this, and a Project's deletion pauses its active routines the same way (namespaces/projects.mjs). */
export function nextRoutineState(status, next, waitsForEvent = false) {
  if (status !== 'active') return {status, next: null};
  if (waitsForEvent) return {status, next: null};
  return next ? {status, next} : {status: 'completed', next: null};
}

/** The access modes, narrowest first. */
const ACCESS_MODES = ['read-only', 'guard', 'full-access'];

export function create({stateDb, stores: {routines: r}}) {
  const {RoutineTable: routines, SessionTable: sessions} = r.tables;
  const {eq, and, isNull, desc, inArray, lte} = r.operators;
  const timezone = accountId => r.settings(accountId).get('timezone') ?? 'UTC';
  const requireDevice = (accountId, routine) => requireCurrentDeviceRoutine(r.settings, accountId, routine);
  const fromRow = row => r.routineSchema.parse({...row, nextRunAt: row.nextRunAt ? new Date(row.nextRunAt) : null});
  const changed = (accountId, routineId) => r.EventBus.emit('routine:changed', {accountId, routineId});

  const listRoutines = (accountId, options = {}) => {
    const conditions = options.chatSpace ? [options.chatSpace.routineCondition] : [];
    if (!options.includeDeleted) conditions.push(isNull(routines.deletedAt));
    if (options.projectId !== undefined) conditions.push(options.projectId === null ? isNull(routines.projectId) : eq(routines.projectId, options.projectId));
    if (options.parentSessionId) conditions.push(eq(routines.parentSessionId, options.parentSessionId));
    if (options.type) conditions.push(eq(routines.type, options.type));
    const rows = stateDb(accountId).select().from(routines).where(and(...conditions)).orderBy(desc(routines.createdAt)).all().map(fromRow);
    if (!options.withActivity || !rows.length) return rows;
    // Keep run history in SQLite. Read only the most recent status in the
    // current Space using the sessions table's routine index.
    const zone = timezone(accountId), db = stateDb(accountId);
    return rows.map(row => {
      const lastRun = db.select({at: sessions.createdAt, status: sessions.status}).from(sessions)
        .where(and(eq(sessions.routineId, row.id), options.chatSpace?.condition))
        .orderBy(desc(sessions.createdAt), desc(sessions.id)).limit(1).get();
      return {...row, lastRun: lastRun ?? null, timezone: zone};
    });
  };
  const getRoutine = (accountId, routineId, scope) => {
    const row = stateDb(accountId).select().from(routines).where(eq(routines.id, routineId)).get();
    if (!row || scope?.projectId !== undefined && row.projectId !== scope.projectId) return undefined;
    return fromRow(row);
  };
  /** With payments off there is no plan limit; the supplied free-plan limit is kept for when there is. */
  const assertCapacity = accountId => {
    if (!r.launchPolicy.paymentsEnabled) return;
    if ((r.AccountRegistry.getAccount(accountId)?.subscriptionPlan ?? 'free') === 'free' && listRoutines(accountId).filter(routine => routine.status === 'active').length >= 3)
      throw Error('This account can have three active routines. Pause one to make room.');
  };
  /** Drops the routine's pending notifications from its parent task and stops its running tasks. */
  const stopRoutineRuns = async (accountId, routineId) => {
    const routine = getRoutine(accountId, routineId);
    if (routine?.parentSessionId) {
      const parent = r.SessionStore.get(accountId, routine.parentSessionId), agent = r.GlobalAgentSessionServer.getLoadedAgent(accountId, routine.parentSessionId);
      if (agent) agent.discardRoutineNotifications(routineId);
      else if (parent) {
        const kept = parent.queuedMessages.filter(message => message.role !== 'system-message' || message.kind !== 'routine_notification' || message.metadata.routineId !== routineId);
        if (kept.length !== parent.queuedMessages.length) r.SessionStore.update(accountId, parent.id, {queuedMessages: kept});
      }
    }
    const running = stateDb(accountId).select({id: sessions.id}).from(sessions).where(and(eq(sessions.routineId, routineId), inArray(sessions.status, ['running', 'suspended']))).all();
    await Promise.all(running.map(session => r.GlobalAgentSessionServer.abort(accountId, session.id)));
  };

  const agentMode = (accountId, sessionId, asked, kept, ownerAllowed = false) => {
    const chat = r.SessionStore.get(accountId, sessionId);
    if (!chat) throw Error('The chat changing this routine is unavailable.');
    const own = chat.toolState?.plan === true ? 'read-only' : chat.permissionMode ?? 'guard';
    const ceiling = ACCESS_MODES.indexOf(own), rank = ACCESS_MODES.indexOf(asked ?? kept ?? own);
    if (rank < 0 || (rank > ceiling && !ownerAllowed)) throw Error(asked === undefined ? 'This routine has more access than this chat, so this chat cannot change it. It can be changed in Settings.'
      : 'A routine cannot have more access than the chat that sets it.');
    return ACCESS_MODES[rank];
  };

  const createRoutine = async (accountId, given) => {
    const {agentSessionId, ownerAllowed, ...input} = given;
    if (agentSessionId !== undefined) input.sessionConfig = {...input.sessionConfig, permissionMode: agentMode(accountId, agentSessionId, input.sessionConfig?.permissionMode, undefined, ownerAllowed === true)};
    if (input.environment !== undefined && input.environment !== 'device') throw Error('Only device routines are available. Cloud routines are preserved.');
    if (r.isSyncEnabled(accountId)) await r.syncRoutines(accountId);
    if (!input.name.trim() || !input.prompt.trim()) throw Error('name and prompt are required.');
    const deviceId = requireDevice(accountId);
    const now = new Date(), rrule = r.normalizeRRule(input.rrule, now, timezone(accountId));
    const {status, next} = nextRoutineState(input.status === 'paused' ? 'paused' : 'active', r.getNextRunAt(rrule, now, {timezone: timezone(accountId)}));
    if (status === 'active') assertCapacity(accountId);
    const type = input.type ?? 'standalone';
    let task = input.parentSessionId ? r.SessionStore.get(accountId, input.parentSessionId) : undefined;
    if (input.parentSessionId && (!task || task.archivedAt)) throw Error('Parent task is unavailable.');
    if (type === 'child' && !task) throw Error('Child routines require a parent task.');
    const id = nanoid();
    if (type === 'standalone') {
      task = await r.createSession(accountId, {title: input.name, projectId: input.projectId, browserBinding: input.browserBinding, ...input.sessionConfig,
        trigger: {type: 'standalone-routine', routineId: id}});
      await r.SessionStore.startLatestTurn(accountId, task.id, now);
      r.SessionStore.appendMessage(accountId, task.id, {role: 'user', content: input.prompt, timestamp: now.getTime()});
      r.SessionStore.finalizeLatestTurn(accountId, task.id, now);
    }
    requireDevice(accountId, {environment: 'device', deviceId});
    // The parent is authoritative here. A read-only entry on another Mac can
    // arrive without its chat, so carry its Space inside the sealed metadata.
    const spaceId = task?.browserBinding?.spaceId ?? task?.toolState?.memory?.space ?? input.browserBinding?.spaceId;
    stateDb(accountId).insert(routines).values({id, name: input.name, prompt: input.prompt, rrule, type, environment: 'device', deviceId, parentSessionId: task?.id ?? null,
      projectId: task?.projectId ?? input.projectId ?? null, channelId: null, status, nextRunAt: next?.toISOString() ?? null,
      sessionConfig: task ? {model: task.model, harnessId: task.harnessId, permissionMode: task.permissionMode, ...input.sessionConfig} : input.sessionConfig ?? {},
      metadata: {...input.metadata ?? {origin: {type: 'user'}}, ...spaceId && {spaceId}}, createdAt: now, updatedAt: now, pausedAt: status === 'paused' ? now : null, deletedAt: null}).run();
    const created = getRoutine(accountId, id);
    changed(accountId, id);
    await r.ensureRoutineMemory(accountId, created);
    if (r.isSyncEnabled(accountId)) await r.syncRoutines(accountId);
    r.notifyAgentFileChange(accountId);
    return getRoutine(accountId, id);
  };

  /** A synced routine changes through the server; a local one here. A new rule or resuming
   * reschedules it; a rule with no next time completes it. */
  const updateRoutine = async (accountId, routineId, given) => {
    const {agentSessionId, ownerAllowed, ...changes} = given, routine = getRoutine(accountId, routineId);
    if (!routine || routine.status === 'deleted') throw Error('Routine not found.');
    requireDevice(accountId, routine);
    if (agentSessionId !== undefined) {
      const kept = routine.sessionConfig?.permissionMode, mode = agentMode(accountId, agentSessionId, changes.sessionConfig?.permissionMode, kept, ownerAllowed === true);
      // The whole config goes with the mode: a synced routine's change replaces its config (sync/routines.ts).
      if (changes.sessionConfig || mode !== kept) changes.sessionConfig = {...routine.sessionConfig, ...changes.sessionConfig, permissionMode: mode};
    }
    const now = new Date();
    const resumed = routine.status === 'paused' && changes.status === 'active' && routine.metadata?.githubTrigger;
    const rearm = metadata => ({...metadata, githubTrigger: {...metadata.githubTrigger, armedAt: now.getTime()}});
    if (routine.revision) {
      // As the local path below: the rule with its start from now when it names none, and a completed routine given a new rule
      // active again. The next run is this Mac's to work out when the answer is applied (sync/routines.ts).
      const sent = changes.rrule === undefined ? changes : {...changes, rrule: r.normalizeRRule(changes.rrule, now, timezone(accountId)),
        ...(changes.status ?? routine.status) === 'completed' ? {status: 'active'} : {}};
      const result = await r.updateServerRoutine(accountId, routineId, changes.revision ?? routine.revision, sent);
      const current = resumed && getRoutine(accountId, routineId);
      if (current?.status === 'active' && current.metadata?.githubTrigger?.armedAt === resumed.armedAt)
        stateDb(accountId).update(routines).set({metadata: rearm(current.metadata)}).where(eq(routines.id, routineId)).run();
      return result;
    }
    const rrule = changes.rrule === undefined ? routine.rrule : r.normalizeRRule(changes.rrule, now, timezone(accountId));
    let wanted = changes.status ?? routine.status;
    if (changes.rrule !== undefined && wanted === 'completed') wanted = 'active';
    const rescheduled = wanted === 'active' && (changes.rrule !== undefined || changes.status === 'active');
    const {status, next} = nextRoutineState(wanted, rescheduled ? r.getNextRunAt(rrule, now, {timezone: timezone(accountId)}) : routine.nextRunAt,
      routine.metadata?.githubTrigger?.eventOnly === true);
    if (status === 'active' && routine.status !== 'active') assertCapacity(accountId);
    stateDb(accountId).update(routines).set({...changes, ...changes.sessionConfig ? {sessionConfig: {...routine.sessionConfig, ...changes.sessionConfig}} : {},
      ...resumed ? {metadata: rearm(routine.metadata)} : {}, rrule, status,
      nextRunAt: next?.toISOString() ?? null, pausedAt: status === 'paused' ? routine.pausedAt ?? now : null, updatedAt: now}).where(eq(routines.id, routineId)).run();
    changed(accountId, routineId);
    if (status === 'paused') await stopRoutineRuns(accountId, routineId);
    if (routine.type === 'standalone' && routine.parentSessionId && changes.name) r.SessionStore.update(accountId, routine.parentSessionId, {title: changes.name});
    r.notifyAgentFileChange(accountId);
    return getRoutine(accountId, routineId);
  };

  const deleteRoutine = async (accountId, routineId) => {
    const routine = getRoutine(accountId, routineId);
    if (!routine) throw Error('Routine not found.');
    requireDevice(accountId, routine);
    if (routine.revision) {
      await r.updateServerRoutine(accountId, routineId, routine.revision, {status: 'deleted'});
      return;
    }
    stateDb(accountId).update(routines).set({status: 'deleted', deletedAt: new Date(), nextRunAt: null, updatedAt: new Date()}).where(eq(routines.id, routineId)).run();
    changed(accountId, routineId);
    await stopRoutineRuns(accountId, routineId);
    r.notifyAgentFileChange(accountId);
  };

  const listDueRoutines = (accountId, at) => {
    const deviceId = r.settings(accountId).get('routineDeviceId');
    if (!deviceId) return [];
    return stateDb(accountId).select().from(routines).where(and(eq(routines.status, 'active'), eq(routines.environment, 'device'), eq(routines.deviceId, deviceId),
      lte(routines.nextRunAt, at.toISOString()))).all().map(fromRow);
  };
  /** Runs a due routine once, if it is still active here and its parent task is still open. */
  const runDueRoutine = async (accountId, due, at) => {
    const current = getRoutine(accountId, due.id);
    if (current?.status !== 'active' || !current.nextRunAt || current.nextRunAt > at ||
        current.metadata?.githubTrigger?.eventOnly || current.environment !== 'device' ||
        !current.deviceId || current.deviceId !== r.settings(accountId).get('routineDeviceId')) return;
    const {status, next} = nextRoutineState('active', r.getNextRunAt(current.rrule, at, {timezone: timezone(accountId)}));
    stateDb(accountId).update(routines).set({nextRunAt: next?.toISOString() ?? null, status, updatedAt: at}).where(eq(routines.id, current.id)).run();
    changed(accountId, current.id);
    // The occurrence is advanced whether or not it can run. An archived or
    // missing parent skips this run rather than making every later tick due.
    const skipped = reason => {
      const latest = getRoutine(accountId, current.id);
      if (!latest || latest.status === 'deleted') return;
      const lastSkip = {at: (reason === 'failed' || reason === 'unavailable' ? new Date() : at).toISOString(), reason};
      stateDb(accountId).update(routines).set({metadata: {...latest.metadata, lastSkip}}).where(eq(routines.id, current.id)).run();
      changed(accountId, current.id);
    };
    if (current.parentSessionId) {
      const parent = r.SessionStore.get(accountId, current.parentSessionId);
      if (!parent || parent.archivedAt) return skipped(parent ? 'archived' : 'missing');
    }
    try {
      const occurrence = current.nextRunAt.toISOString();
      if (await r.runRoutine(accountId, current, occurrence, 'scheduled') === false) {
        // A linked Fast Action can finish with an error. Its run already
        // records that outcome. Only a missing start counts as a skip.
        const run = stateDb(accountId).select({id: sessions.id}).from(sessions)
          .where(and(eq(sessions.routineId, current.id), eq(sessions.triggerIdempotencyKey, 'scheduled:' + occurrence))).get();
        if (!run) return skipped('unavailable');
      }
      changed(accountId, current.id);
    } catch (error) {
      skipped('failed');
      throw error;
    }
  };

  let started = false, checking = false;
  /** Once per daemon: archiving a parent stops its routines' runs, deleting it deletes them, and due routines run. */
  const startRoutineScheduler = () => {
    if (started) return;
    started = true;
    r.auxManagedEvent(r.EventBus, 'session:updated', async ({data: {accountId, sessionId, session}}) => {
      if (session.archivedAt) for (const routine of listRoutines(accountId, {parentSessionId: sessionId})) await stopRoutineRuns(accountId, routine.id);
    });
    r.auxManagedEvent(r.EventBus, 'session:deleted', async ({data: {accountId, sessionId}}) => {
      for (const routine of listRoutines(accountId, {parentSessionId: sessionId})) await deleteRoutine(accountId, routine.id).catch(async error => {
        await stopRoutineRuns(accountId, routine.id);
        r.logger.warn('[RoutineScheduler] Parent deletion will sync on reconnect', {routineId: routine.id, error});
      });
    });
    r.auxManagedInterval(() => {
      if (checking) return checking;
      checking = true;
      return (async () => {
        for (const account of r.AccountRegistry.getAll().accounts) {
          const now = new Date();
          for (const due of listDueRoutines(account.id, now)) {
            try {
              await runDueRoutine(account.id, due, now);
            } catch (error) {
              r.logger.warn('[RoutineScheduler] Run failed', {accountId: account.id, routineId: due.id, error});
            }
          }
        }
      })().catch(error => r.logger.warn('[RoutineScheduler] Check failed', {error})).finally(() => { checking = false; });
    }, 3e4);
  };

  const elsewherePath = accountId => path.join(r.getAccountRoot(accountId), 'routines-elsewhere.json');
  const readElsewhere = accountId => {
    try {
      const saved = JSON.parse(readFileSync(elsewherePath(accountId), 'utf8'));
      return saved?.version === 1 && saved.routines && typeof saved.routines === 'object' ? saved.routines : {};
    } catch { return {}; }
  };
  const writeElsewhere = (accountId, entries) => {
    const file = elsewherePath(accountId), temporary = `${file}.${process.pid}.tmp`;
    mkdirSync(path.dirname(file), {recursive: true});
    writeFileSync(temporary, JSON.stringify({version: 1, routines: entries}), {mode: 0o600});
    renameSync(temporary, file);
  };
  const deviceNames = new Map();
  /** The account's device names, refreshed at most every five minutes; a failed read keeps no name. */
  const deviceName = async (accountId, deviceId) => {
    const cached = deviceNames.get(accountId);
    if (!cached || Date.now() - cached.at > 300_000) {
      let names = cached?.names ?? {};
      try {
        const response = await r.fetchAuxAPIAuthenticatedRequest(accountId, '/auth/devices', {method: 'GET', fallbackErrorMessage: 'Failed to read devices'});
        const {devices} = await response.json();
        names = Object.fromEntries((Array.isArray(devices) ? devices : []).filter(device => typeof device?.id === 'string')
          .map(device => [device.id, typeof device.deviceName === 'string' ? device.deviceName.slice(0, 200) : null]));
      } catch (error) { r.logger.warn('[Routines] Device names unavailable', {accountId, code: error?.code ?? error?.status}); }
      deviceNames.set(accountId, {at: Date.now(), names});
    }
    return deviceNames.get(accountId).names[deviceId] ?? null;
  };
  /** Keeps a routine bound to another Mac as a read-only listing entry; a deleted one is dropped. The file is
   * written only when the entry changed. */
  const rememberRoutineElsewhere = async (accountId, routine) => {
    if (routine?.environment !== 'device' || typeof routine.deviceId !== 'string' || !routine.deviceId) return;
    if (routine.status === 'deleted') return forgetRoutineElsewhere(accountId, routine.id);
    const entry = {routine, deviceName: await deviceName(accountId, routine.deviceId)}, entries = readElsewhere(accountId);
    if (isDeepStrictEqual(entries[routine.id], entry)) return;
    entries[routine.id] = entry;
    writeElsewhere(accountId, entries);
  };
  const forgetRoutineElsewhere = (accountId, routineId) => {
    const entries = readElsewhere(accountId);
    if (!(routineId in entries)) return;
    delete entries[routineId];
    writeElsewhere(accountId, entries);
  };
  /** Other Macs' routines for a signed-in account, never one bound to this Mac. */
  const listRoutinesElsewhere = (accountId, chatSpace) => {
    const account = r.AccountRegistry.getAccount(accountId);
    if (account?.mode !== 'cloud' || account.authStatus !== 'active') return [];
    const here = r.settings(accountId).get('routineDeviceId'), entries = readElsewhere(accountId);
    return Object.values(entries).map(entry => entry?.routine)
      .filter(routine => routine?.environment === 'device' && routine.deviceId && routine.deviceId !== here && routine.status !== 'deleted')
      .filter(routine => {
        if (!chatSpace) return true;
        if (routine.parentSessionId && stateDb(accountId).select({id: sessions.id}).from(sessions).where(eq(sessions.id, routine.parentSessionId)).get()) {
          return chatSpace.includes(routine.parentSessionId);
        }
        return (routine.metadata?.spaceId ?? chatSpace.homeSpaceId) === chatSpace.spaceId;
      })
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .map(routine => ({...routine, readOnly: true, runsOn: {deviceId: routine.deviceId, deviceName: entries[routine.id].deviceName ?? null}}));
  };

  return {
    rememberRoutineElsewhere, forgetRoutineElsewhere, listRoutinesElsewhere,
    listRoutines, getRoutine, assertCapacity, stopRoutineRuns, createRoutine, updateRoutine, deleteRoutine, listDueRoutines, runDueRoutine, startRoutineScheduler,
    /** The same rule, for the routine tool to apply before it shows its card: the mode the change would give, or its refusal. */
    agentAccessMode: agentMode,
    getRoutineDetail(accountId, routineId, chatSpace) {
      const routine = getRoutine(accountId, routineId);
      if (!routine) return undefined;
      const runs = r.SessionStore.listPreviewItems(accountId, {routineId, parent: 'all', limit: 50, pinnedFirst: false, chatSpace});
      return {...routine, runs: chatSpace ? runs.map(chatSpace.present) : runs};
    },
    getRoutineSummary(accountId, routineId, chatSpace) {
      const routine = getRoutine(accountId, routineId);
      if (!routine || routine.status === 'deleted') return undefined;
      const last = stateDb(accountId).select({createdAt: sessions.createdAt}).from(sessions).where(and(eq(sessions.routineId, routineId), chatSpace?.condition)).orderBy(desc(sessions.createdAt)).limit(1).get();
      return {...routine, lastRunAt: last?.createdAt ?? null,
        isCurrentDevice: routine.environment === 'device' && !!routine.deviceId && routine.deviceId === r.settings(accountId).get('routineDeviceId')};
    },
  };
}
