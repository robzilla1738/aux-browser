// BackgroundPolicy: 45-second foreground visibility lease + macOS power/thermal/lock state checks.
// Throttles ONLY opportunistic polling (git/PR/passive provider checks).
// HARD INVARIANT (Power, not nerfs): user-requested runs are NEVER delayed, paused, or capped.
import type {Daemon} from '../daemon.ts';
import {directLauncher} from '../direct-launcher.ts';
import {capture, captureWith} from '../launch.ts';
import {liveSurfaces} from '../namespaces/ui-attention.ts';

export const FOREGROUND_LEASE_MS = 45_000;
const PROBE_CACHE_MS = 15_000;
const PROBE_TIMEOUT_MS = 2_000;

export type ThermalState = 'nominal' | 'fair' | 'serious' | 'critical';
export type BackgroundWorkClass = 'user-requested' | 'opportunistic-poll';

export interface SystemPowerState {
  locked: boolean;
  onBattery: boolean;
  lowPowerMode: boolean;
  thermalState: ThermalState;
  observedAt: number;
}

export interface BackgroundDecision {
  allow: boolean;
  delayMs: number;
  multiplier: number;
  reason: string;
  foregroundLeaseActive: boolean;
  system: SystemPowerState;
}

export interface BackgroundPolicyOptions {
  now?: () => number;
  probeSystem?: () => Promise<Omit<SystemPowerState, 'observedAt'>>;
  hasForegroundSurface?: () => boolean;
  isDraining?: () => boolean;
  leaseMs?: number;
}

const DEFAULT_POWER_STATE: SystemPowerState = {
  locked: false,
  onBattery: false,
  lowPowerMode: false,
  thermalState: 'nominal',
  observedAt: 0,
};

type CommandCapture = (cmd: string, args: string[]) => Promise<string>;

const directCapture: CommandCapture = async (cmd, args) => {
  const res = await captureWith(directLauncher)(cmd, args, {timeoutMs: PROBE_TIMEOUT_MS}).catch(() => undefined);
  return res && !res.error ? res.stdout : '';
};

/** Parses macOS `pmset -g batt`, `pmset -g`, `pmset -g therm`, and `ioreg` outputs into exact power/thermal flags. */
export function parseMacPowerOutputs(outputs: {batt: string; settings: string; therm: string; ioreg: string}): Omit<SystemPowerState, 'observedAt'> {
  const onBattery = /'Battery Power'/i.test(outputs.batt);
  const lowPowerMode = /\blowpowermode\s+1\b/i.test(outputs.settings);
  const locked = /CGSSessionScreenIsLocked\s*=\s*(?:Yes|true|1)/i.test(outputs.ioreg)
    || /"CGSSessionScreenIsLocked"\s*=\s*(?:Yes|true|1)/i.test(outputs.ioreg);

  let thermalState: ThermalState = 'nominal';
  const speedMatch = /CPU_Speed_Limit\s*=\s*(\d+)/i.exec(outputs.therm);
  const levelMatch = /CPU_Thermal_Level\s*=\s*(\d+)/i.exec(outputs.therm);
  const speedLimit = speedMatch ? Number(speedMatch[1]) : 100;
  const thermalLevel = levelMatch ? Number(levelMatch[1]) : 0;
  if (speedLimit <= 40 || thermalLevel >= 80) thermalState = 'critical';
  else if (speedLimit <= 70 || thermalLevel >= 50) thermalState = 'serious';
  else if (speedLimit < 95 || thermalLevel >= 20) thermalState = 'fair';

  return {locked, onBattery, lowPowerMode, thermalState};
}

async function probeMacPower(runShort: CommandCapture): Promise<Omit<SystemPowerState, 'observedAt'>> {
  if (process.platform !== 'darwin') {
    return {locked: false, onBattery: false, lowPowerMode: false, thermalState: 'nominal'};
  }
  const [batt, settings, therm, ioreg] = await Promise.all([
    runShort('/usr/bin/pmset', ['-g', 'batt']),
    runShort('/usr/bin/pmset', ['-g']),
    runShort('/usr/bin/pmset', ['-g', 'therm']),
    runShort('/usr/sbin/ioreg', ['-n', 'Root', '-d1']),
  ]);
  return parseMacPowerOutputs({batt, settings, therm, ioreg});
}

function defaultMacProbe(): Promise<Omit<SystemPowerState, 'observedAt'>> {
  return probeMacPower(directCapture);
}

export interface BackgroundPolicy {
  noteForegroundActivity(at?: number): void;
  foregroundLeaseActive(at?: number): boolean;
  setDraining(draining: boolean): void;
  refreshSystemState(): Promise<SystemPowerState>;
  currentSystemState(): SystemPowerState;
  evaluate(workClass: BackgroundWorkClass, baseIntervalMs: number): BackgroundDecision;
  evaluateAsync(workClass: BackgroundWorkClass, baseIntervalMs: number): Promise<BackgroundDecision>;
}

export function createBackgroundPolicy(options: BackgroundPolicyOptions = {}): BackgroundPolicy {
  const nowFn = options.now ?? (() => Date.now());
  const leaseMs = options.leaseMs ?? FOREGROUND_LEASE_MS;
  const probe = options.probeSystem ?? defaultMacProbe;
  let lastForegroundAt = nowFn();
  let drainingFlag = false;
  let state: SystemPowerState = {...DEFAULT_POWER_STATE, observedAt: 0};
  let inflightProbe: Promise<SystemPowerState> | undefined;

  const isForegroundActive = (now = nowFn()): boolean => {
    if (options.hasForegroundSurface?.()) {
      lastForegroundAt = now;
      return true;
    }
    return now - lastForegroundAt <= leaseMs;
  };

  const refreshSystemState = async (): Promise<SystemPowerState> => {
    const now = nowFn();
    if (state.observedAt > 0 && now - state.observedAt < PROBE_CACHE_MS) return state;
    if (!inflightProbe) {
      inflightProbe = probe()
        .then(next => {
          state = {...next, observedAt: nowFn()};
          return state;
        })
        .catch(() => state)
        .finally(() => { inflightProbe = undefined; });
    }
    return inflightProbe;
  };

  const evaluateWith = (workClass: BackgroundWorkClass, baseIntervalMs: number, current: SystemPowerState): BackgroundDecision => {
    const safeBase = Math.max(0, Number.isFinite(baseIntervalMs) ? baseIntervalMs : 0);
    const fg = isForegroundActive();

    // HARD INVARIANT: never delay, pause, or throttle user-requested runs.
    if (workClass === 'user-requested') {
      return {
        allow: true,
        delayMs: 0,
        multiplier: 1,
        reason: 'user-requested',
        foregroundLeaseActive: fg,
        system: current,
      };
    }

    const draining = drainingFlag || options.isDraining?.() === true;
    if (draining) {
      return {allow: false, delayMs: Math.max(5_000, safeBase * 4), multiplier: 4, reason: 'draining', foregroundLeaseActive: fg, system: current};
    }
    if (current.thermalState === 'critical') {
      return {allow: false, delayMs: Math.max(30_000, safeBase * 8), multiplier: 8, reason: 'thermal-critical', foregroundLeaseActive: fg, system: current};
    }
    if (current.locked && !fg) {
      return {allow: false, delayMs: Math.max(30_000, safeBase * 6), multiplier: 6, reason: 'screen-locked', foregroundLeaseActive: fg, system: current};
    }
    if (current.lowPowerMode) {
      return {allow: true, delayMs: Math.round(safeBase * 4), multiplier: 4, reason: 'low-power-mode', foregroundLeaseActive: fg, system: current};
    }
    if (current.thermalState === 'serious') {
      return {allow: true, delayMs: Math.round(safeBase * 3), multiplier: 3, reason: 'thermal-serious', foregroundLeaseActive: fg, system: current};
    }
    if (current.onBattery && !fg) {
      return {allow: true, delayMs: Math.round(safeBase * 2), multiplier: 2, reason: 'on-battery-background', foregroundLeaseActive: fg, system: current};
    }
    if (!fg) {
      return {allow: true, delayMs: Math.round(safeBase * 1.5), multiplier: 1.5, reason: 'background-idle', foregroundLeaseActive: fg, system: current};
    }
    return {allow: true, delayMs: safeBase, multiplier: 1, reason: 'foreground-lease', foregroundLeaseActive: true, system: current};
  };

  return {
    noteForegroundActivity(at = nowFn()) {
      lastForegroundAt = Math.max(lastForegroundAt, at);
    },
    foregroundLeaseActive(at = nowFn()) {
      return isForegroundActive(at);
    },
    setDraining(draining: boolean) {
      drainingFlag = draining;
    },
    refreshSystemState,
    currentSystemState() {
      return state;
    },
    evaluate(workClass, baseIntervalMs) {
      if (workClass === 'opportunistic-poll' && nowFn() - state.observedAt >= PROBE_CACHE_MS) {
        void refreshSystemState();
      }
      return evaluateWith(workClass, baseIntervalMs, state);
    },
    async evaluateAsync(workClass, baseIntervalMs) {
      if (workClass === 'user-requested') return evaluateWith(workClass, baseIntervalMs, state);
      const latest = await refreshSystemState();
      return evaluateWith(workClass, baseIntervalMs, latest);
    },
  };
}

const policies = new WeakMap<Daemon, BackgroundPolicy>();

export function backgroundPolicyOf(daemon: Daemon): BackgroundPolicy {
  let policy = policies.get(daemon);
  if (!policy) {
    const runViaDaemon: CommandCapture = async (cmd, args) => {
      const res = await capture(daemon, cmd, args, {timeoutMs: PROBE_TIMEOUT_MS}).catch(() => undefined);
      return res && !res.error ? res.stdout : '';
    };
    policy = createBackgroundPolicy({
      probeSystem: () => probeMacPower(runViaDaemon),
      hasForegroundSurface: () => {
        const accounts = daemon.data.accounts.getAll().accounts;
        for (const acct of accounts) {
          const surfaces = liveSurfaces(daemon, acct.id);
          if (surfaces.some(s => s.focused || s.visible)) return true;
        }
        return false;
      },
    });
    policies.set(daemon, policy);
  }
  return policy;
}
