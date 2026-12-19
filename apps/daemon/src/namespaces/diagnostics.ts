// The `diagnostics` namespace: live daemon memory & history, descendant child process inspection with safe
// signal controls, recent trace/latency summary, and V8 heap snapshot generation for Settings › Developers › Diagnostics.
import {chmod, mkdir, open, stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import {z} from 'zod';
import type {Daemon} from '../daemon.ts';
import {DaemonError} from '../errors.ts';
import {capture} from '../launch.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

export interface MemorySample {
  at: number;
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
  arrayBuffers: number;
}

export interface ChildProcessInfo {
  pid: number;
  ppid: number;
  command: string;
  cpuPercent: number;
  rssBytes: number;
  elapsed: string;
  state: string;
  canSignal: boolean;
}

export interface TraceSpan {
  name: string;
  durationMs: number;
  ok: boolean;
  at: number;
  detail?: string;
  error?: string;
}

export interface TraceSummaryRow {
  name: string;
  count: number;
  errors: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  avgMs: number;
}

const MAX_MEMORY_SAMPLES = 120;
const MAX_TRACE_SPANS = 500;
const LOG_TAIL_BYTES = 128 * 1024;
const SAMPLE_INTERVAL_MS = 5_000;
const SAMPLER_ACTIVE_WINDOW_MS = 60_000;

const memoryHistory: MemorySample[] = [];
const traceBuffer: TraceSpan[] = [];

/** Records an in-memory span for the Diagnostics trace/latency summary. */
export function recordTraceSpan(span: Omit<TraceSpan, 'at'> & {at?: number}): void {
  traceBuffer.push({...span, at: span.at ?? Date.now()});
  if (traceBuffer.length > MAX_TRACE_SPANS) {
    traceBuffer.splice(0, traceBuffer.length - MAX_TRACE_SPANS);
  }
}

/** Captures a single memory sample and appends it to the bounded rolling history. */
export function sampleDaemonMemory(now = Date.now()): MemorySample {
  const usage = process.memoryUsage();
  const sample: MemorySample = {
    at: now,
    rss: usage.rss,
    heapUsed: usage.heapUsed,
    heapTotal: usage.heapTotal,
    external: usage.external,
    arrayBuffers: usage.arrayBuffers,
  };
  const last = memoryHistory.at(-1);
  if (!last || now - last.at >= 1_000) {
    memoryHistory.push(sample);
    if (memoryHistory.length > MAX_MEMORY_SAMPLES) {
      memoryHistory.splice(0, memoryHistory.length - MAX_MEMORY_SAMPLES);
    }
  }
  return sample;
}

/** Parses `ps -ax -o pid=,ppid=,pcpu=,rss=,etime=,state=,command=` lines and returns only strict descendants of `rootPid`. */
export function parseDescendantProcesses(psOutput: string, rootPid: number): ChildProcessInfo[] {
  interface RawRow {
    pid: number;
    ppid: number;
    cpuPercent: number;
    rssBytes: number;
    elapsed: string;
    state: string;
    command: string;
  }
  const byPid = new Map<number, RawRow>();
  const childrenOf = new Map<number, number[]>();

  for (const rawLine of psOutput.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\d+)\s+([0-9.]+)\s+(\d+)\s+(\S+)\s+(\S+)\s+([\s\S]+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid) || pid <= 1) continue;
    byPid.set(pid, {
      pid,
      ppid,
      cpuPercent: Number(match[3]) || 0,
      rssBytes: (Number(match[4]) || 0) * 1024, // `ps` rss is in KiB on macOS.
      elapsed: match[5]!,
      state: match[6]!,
      command: match[7]!.trim(),
    });
    const list = childrenOf.get(ppid);
    if (list) list.push(pid);
    else childrenOf.set(ppid, [pid]);
  }

  // BFS from rootPid to collect every direct and transitive descendant while guarding against cycles.
  const visited = new Set<number>([rootPid]);
  const queue = [...(childrenOf.get(rootPid) ?? [])];
  const descendants: ChildProcessInfo[] = [];

  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (visited.has(pid)) continue;
    visited.add(pid);
    const row = byPid.get(pid);
    if (row) {
      // Omit the transient `ps` probe itself from the snapshot.
      if (!row.command.startsWith('/bin/ps -ax -o pid=')) {
        descendants.push({...row, canSignal: pid !== rootPid && pid > 1});
      }
    }
    const next = childrenOf.get(pid);
    if (next) queue.push(...next);
  }

  return descendants.sort((a, b) => b.rssBytes - a.rssBytes || a.pid - b.pid);
}

/** Lists descendant processes of `rootPid` using native libproc when linked, else `/bin/ps`. */
export async function listDescendantProcesses(daemon: Daemon, rootPid = process.pid): Promise<ChildProcessInfo[]> {
  const res = await capture(daemon, '/bin/ps', ['-ax', '-o', 'pid=,ppid=,pcpu=,rss=,etime=,state=,command='], {timeoutMs: 3_000})
    .catch(() => ({exitCode: 1, stdout: '', stderr: ''}));
  if (res.exitCode === 0 && res.stdout) {
    return parseDescendantProcesses(res.stdout, rootPid);
  }
  // Fallback to native libproc processTable if available.
  const linked = (process as unknown as {_linkedBinding?: (name: string) => {processTable?: () => Array<{pid: number; ppid: number; command: string}>}})._linkedBinding;
  if (typeof linked === 'function') {
    try {
      const table = linked.call(process, 'aux_macos_utilities_builtin').processTable?.() ?? [];
      const childrenOf = new Map<number, typeof table>();
      for (const entry of table) {
        const list = childrenOf.get(entry.ppid);
        if (list) list.push(entry);
        else childrenOf.set(entry.ppid, [entry]);
      }
      const visited = new Set<number>([rootPid]);
      const queue = [...(childrenOf.get(rootPid) ?? [])];
      const out: ChildProcessInfo[] = [];
      while (queue.length) {
        const cur = queue.shift()!;
        if (visited.has(cur.pid)) continue;
        visited.add(cur.pid);
        out.push({pid: cur.pid, ppid: cur.ppid, command: cur.command, cpuPercent: 0, rssBytes: 0, elapsed: '-', state: 'R', canSignal: true});
        queue.push(...(childrenOf.get(cur.pid) ?? []));
      }
      return out;
    } catch {
      return [];
    }
  }
  return [];
}

function percentile(sorted: readonly number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]! * 10) / 10;
}

/** Aggregates trace spans by name with p50/p95/max/avg latency and error counts. */
export function summarizeTraces(spans: readonly TraceSpan[]): TraceSummaryRow[] {
  const groups = new Map<string, {durations: number[]; errors: number}>();
  for (const span of spans) {
    let bucket = groups.get(span.name);
    if (!bucket) groups.set(span.name, bucket = {durations: [], errors: 0});
    bucket.durations.push(Math.max(0, span.durationMs));
    if (!span.ok) bucket.errors += 1;
  }
  const rows: TraceSummaryRow[] = [];
  for (const [name, bucket] of groups) {
    const sorted = [...bucket.durations].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    rows.push({
      name,
      count: sorted.length,
      errors: bucket.errors,
      p50Ms: percentile(sorted, 50),
      p95Ms: percentile(sorted, 95),
      maxMs: Math.round((sorted.at(-1) ?? 0) * 10) / 10,
      avgMs: Math.round((sum / sorted.length) * 10) / 10,
    });
  }
  return rows.sort((a, b) => b.p95Ms - a.p95Ms || b.count - a.count);
}

const localDate = (at: Date) =>
  `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;

/** Reads recent span-like entries (lines carrying `ms` or `durationMs`) from the tail of today's daemon log. */
export async function readRecentLogSpans(controlHome: string, now = new Date()): Promise<TraceSpan[]> {
  const logFile = path.join(controlHome, 'logs', `daemon-${localDate(now)}.log`);
  let handle;
  try {
    handle = await open(logFile, 'r');
    const info = await handle.stat();
    const start = Math.max(0, info.size - LOG_TAIL_BYTES);
    const length = Math.min(info.size, LOG_TAIL_BYTES);
    if (length === 0) return [];
    const buf = Buffer.allocUnsafe(length);
    await handle.read(buf, 0, length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // Drop partial leading line.
    const spans: TraceSpan[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as Record<string, unknown>;
        const duration = typeof entry.durationMs === 'number' ? entry.durationMs
          : typeof entry.ms === 'number' ? entry.ms
          : typeof entry.elapsedMs === 'number' ? entry.elapsedMs : undefined;
        if (duration === undefined || !Number.isFinite(duration)) continue;
        const name = typeof entry.path === 'string' ? entry.path
          : typeof entry.procedure === 'string' ? entry.procedure
          : typeof entry.msg === 'string' ? entry.msg : 'daemon';
        const lvl = typeof entry.lvl === 'string' ? entry.lvl : 'info';
        const ok = lvl !== 'error' && lvl !== 'alert';
        const at = typeof entry.t === 'string' ? (Date.parse(entry.t) || Date.now()) : Date.now();
        spans.push({
          name,
          durationMs: duration,
          ok,
          at,
          ...(!ok && typeof entry.message === 'string' ? {error: entry.message} : {}),
        });
      } catch {
        // Ignore malformed log line.
      }
    }
    return spans.slice(-200);
  } catch {
    return [];
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Writes a V8 heap snapshot of the daemon process inside `<controlHome>/diagnostics/` with mode 0600. */
export async function writeDaemonHeapSnapshot(controlHome: string, now = new Date()): Promise<{
  path: string;
  filename: string;
  sizeBytes: number;
  createdAt: string;
  memory: NodeJS.MemoryUsage;
  heapStats: v8.HeapSpaceInfo[] | v8.HeapInfo;
}> {
  const dir = path.join(controlHome, 'diagnostics');
  await mkdir(dir, {recursive: true, mode: 0o700});
  const stamp = now.toISOString().replaceAll(':', '-').replace(/\.\d+Z$/, 'Z');
  const filename = `daemon-heap-${stamp}-${process.pid}.heapsnapshot`;
  const target = path.join(dir, filename);
  const writtenPath = v8.writeHeapSnapshot(target);
  await chmod(writtenPath, 0o600).catch(() => {});
  const info = await stat(writtenPath);
  return {
    path: writtenPath,
    filename: path.basename(writtenPath),
    sizeBytes: info.size,
    createdAt: now.toISOString(),
    memory: process.memoryUsage(),
    heapStats: v8.getHeapStatistics(),
  };
}

let samplerTimer: NodeJS.Timeout | undefined;
let lastViewedAt = 0;

function stopSampler() {
  if (!samplerTimer) return;
  clearInterval(samplerTimer);
  samplerTimer = undefined;
}

function touchSampler() {
  lastViewedAt = Date.now();
  if (samplerTimer) return;
  samplerTimer = setInterval(() => {
    if (Date.now() - lastViewedAt > SAMPLER_ACTIVE_WINDOW_MS) {
      stopSampler();
      return;
    }
    sampleDaemonMemory();
  }, SAMPLE_INTERVAL_MS);
  samplerTimer.unref();
}

export function create(core: Core, daemon: Daemon): ProcedureRecord {
  const {publicProcedure} = core;
  sampleDaemonMemory();
  daemon.onStop('intervals', stopSampler);

  return {
    snapshot: publicProcedure.query(async () => {
      const started = performance.now();
      touchSampler();
      const memory = sampleDaemonMemory();
      const heap = v8.getHeapStatistics();
      const cpuUsage = process.cpuUsage();
      const [children, logSpans] = await Promise.all([
        listDescendantProcesses(daemon),
        readRecentLogSpans(daemon.config.controlHome),
      ]);
      const combinedSpans = [...logSpans, ...traceBuffer].sort((a, b) => a.at - b.at).slice(-MAX_TRACE_SPANS);
      const summary = summarizeTraces(combinedSpans);
      const recent = [...combinedSpans].reverse().slice(0, 25);
      recordTraceSpan({name: 'diagnostics.snapshot', durationMs: performance.now() - started, ok: true});
      return {
        pid: process.pid,
        ppid: process.ppid,
        uptimeSeconds: Math.floor(process.uptime()),
        startedAt: daemon.startedAt.toISOString(),
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        port: daemon.port,
        ready: daemon.ready,
        runs: {
          active: daemon.runs.runningSessionCount,
          capacity: daemon.runs.capacity,
          available: daemon.runs.available,
        },
        memory,
        heapStats: {
          usedHeapSize: heap.used_heap_size,
          totalHeapSize: heap.total_heap_size,
          heapSizeLimit: heap.heap_size_limit,
          mallocedMemory: heap.malloced_memory,
          peakMallocedMemory: heap.peak_malloced_memory,
          numberOfNativeContexts: heap.number_of_native_contexts,
        },
        memoryHistory: [...memoryHistory],
        cpu: {
          userMs: Math.round(cpuUsage.user / 1000),
          systemMs: Math.round(cpuUsage.system / 1000),
          loadAvg: os.loadavg(),
        },
        osMemory: {
          freeBytes: os.freemem(),
          totalBytes: os.totalmem(),
        },
        children,
        traces: {summary, recent},
        capturedAt: Date.now(),
      };
    }),
    signalChild: publicProcedure.input(z.object({
      pid: z.number().int().min(2),
      signal: z.enum(['SIGTERM', 'SIGINT', 'SIGKILL']).optional(),
    }).strict()).mutation(async ({input}) => {
      const signal = input.signal ?? 'SIGTERM';
      if (input.pid === process.pid) {
        throw new DaemonError('FORBIDDEN', 'Cannot signal the daemon process itself.');
      }
      const descendants = await listDescendantProcesses(daemon);
      const target = descendants.find(proc => proc.pid === input.pid);
      if (!target) {
        throw new DaemonError('FORBIDDEN', `PID ${input.pid} is not a running child process of this daemon.`);
      }
      let alreadyExited = false;
      try {
        process.kill(input.pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          alreadyExited = true;
        } else {
          throw new DaemonError('INTERNAL_SERVER_ERROR', `Failed to send ${signal} to PID ${input.pid}: ${(error as Error).message}`);
        }
      }
      recordTraceSpan({name: 'diagnostics.signalChild', durationMs: 0, ok: true, detail: `${signal}:${input.pid}`});
      return {ok: true, pid: input.pid, signal, alreadyExited};
    }),
    heapSnapshot: publicProcedure.mutation(async () => {
      const started = performance.now();
      const result = await writeDaemonHeapSnapshot(daemon.config.controlHome);
      recordTraceSpan({name: 'diagnostics.heapSnapshot', durationMs: performance.now() - started, ok: true});
      return result;
    }),
  } as ProcedureRecord;
}
