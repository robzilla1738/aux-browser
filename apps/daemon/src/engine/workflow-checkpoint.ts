import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {FileJsonStoreBackend} from '../data/json-file.ts';

type Answer = {ok: boolean; output: string; error?: string; structured?: unknown};
type Step = {id: string; fingerprint: string; taskId: string; dispatched?: true; answer?: Answer};
type Result = {text: string; details: Record<string, unknown>};
type Snapshot = {format: 1; key: string; version: number; digest: string; script: string; args: unknown; steps: Step[]; result?: Result};
const STEP_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const active = new Set<string>();
const hash = (input: string) => createHash('sha256').update(input).digest('hex');
const stable = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) =>
  item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) : item);

export type CheckpointSelection = {key: string; version: number};
export type CheckpointHost = {directory: string; write<R>(work: () => R): R};
const checkpointRunId = (key: string) => `wf-${hash(key).slice(0, 24)}`;
const checkpointFile = (directory: string, key: string) => path.join(directory, `${checkpointRunId(key)}.json`);

export function checkpointedScript(directory: string, checkpoint: CheckpointSelection) {
  const saved = JSON.parse(readFileSync(checkpointFile(directory, checkpoint.key), 'utf8')) as Snapshot;
  if (saved?.format !== 1 || !STEP_ID.test(checkpoint.key) || saved.key !== checkpoint.key || saved.version !== checkpoint.version || typeof saved.script !== 'string')
    throw Error('Aux could not verify the script saved for this workflow.');
  return {script: saved.script, args: saved.args, checkpoint};
}

/** A durable receipt lives with the account's private data, outside the agent's task folder. */
export function checkpointWorkflow(host: CheckpointHost, input: {checkpoint: CheckpointSelection; script: string; args: unknown}) {
  const {key, version} = input.checkpoint;
  if (!STEP_ID.test(key) || !Number.isSafeInteger(version) || version < 1) throw Error('Give the workflow a stable key and a positive integer version.');
  const args = stable(input.args ?? null);
  if (Buffer.byteLength(input.script) + Buffer.byteLength(args) > 512 * 1024) throw Error('A checkpointed workflow script and its arguments must fit in 512 KiB.');
  const runId = checkpointRunId(key), file = checkpointFile(host.directory, key);
  const initial: Snapshot = {format: 1, key, version, digest: hash(stable([input.script, args])), script: input.script, args: input.args ?? null, steps: []};
  const backend = new FileJsonStoreBackend<Snapshot>(file, initial, {write: host.write});
  let snapshot: Snapshot;
  let existed = true;
  try {
    snapshot = JSON.parse(readFileSync(file, 'utf8')) as Snapshot;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('Aux could not verify the workflow checkpoint. No step was started.');
    snapshot = initial;
    existed = false;
  }
  if (snapshot?.format !== 1 || snapshot.key !== key || !Array.isArray(snapshot.steps) || snapshot.version !== version || snapshot.digest !== initial.digest)
    throw Error('A saved workflow uses this key with different source or arguments. Use its original version to continue it.');
  const save = (next: Snapshot) => {
    backend.withLock(() => ({result: undefined, next}));
    snapshot = next;
  };
  const issued = new Set<string>();
  return {
    runId, existed,
    get result() { return snapshot.result; },
    acquire() {
      if (active.has(file)) return false;
      if (!existed) save(snapshot);
      active.add(file);
      return true;
    },
    release() { active.delete(file); },
    step(id: unknown, fingerprintOf: unknown): {step: Step; seen: boolean} {
      if (typeof id !== 'string' || !STEP_ID.test(id) || issued.has(id)) throw Error('Each agent call in a checkpointed workflow needs a unique stable id.');
      issued.add(id);
      const fingerprint = hash(stable(fingerprintOf));
      const old = snapshot.steps.find(step => step.id === id);
      if (old) {
        if (old.fingerprint !== fingerprint) throw Error(`The input for saved step “${id}” changed. No duplicate task was started.`);
        return {step: old, seen: true};
      }
      const taskId = `wf_${hash(stable([file, id])).slice(0, 24)}`;
      const step = {id, fingerprint, taskId};
      save({...snapshot, steps: [...snapshot.steps, step]});
      return {step, seen: false};
    },
    saveAnswer(step: Step, answer: Answer) {
      if (Buffer.byteLength(stable(answer)) > 256 * 1024) return;
      save({...snapshot, steps: snapshot.steps.map(prior => prior.id === step.id ? {...prior, answer} : prior)});
    },
    markDispatched(step: Step) {
      save({...snapshot, steps: snapshot.steps.map(prior => prior.id === step.id ? {...prior, dispatched: true} : prior)});
    },
    finish(result: Result) { save({...snapshot, result}); },
  };
}
