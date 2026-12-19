import {existsSync} from 'node:fs';
import path from 'node:path';

export interface StepTimer {
  /** A stage, noted the first time it happens. */
  stage(name: string): void;
  /** A tool step, noted every time. */
  step(name: string): void;
  /** Writes the line and starts over. */
  end(stage?: string): void;
}
const OFF: StepTimer = {stage() {}, step() {}, end() {}};

export function stepTimers({home, log, now = () => performance.now(), enabled}: {home: string; log(line: string): void; now?: () => number; enabled?: boolean}) {
  const on = enabled ?? existsSync(path.join(home, 'step-timers'));
  return {
    on,
    /** A timer for `label` (a turn, an openTab, an ensurePage). */
    start(label: string): StepTimer {
      if (!on) return OFF;
      let started = now(), seen = new Set<string>(), marks: string[] = [];
      const note = (name: string) => marks.push(`${name.replace(/\s+/g, '_')}=${Math.round(now() - started)}`);
      return {
        stage(name) {
          if (seen.has(name)) return;
          seen.add(name);
          note(name);
        },
        step: note,
        end(stage) {
          if (stage) note(stage);
          if (marks.length) log(`[timing] ${label} ${marks.join(' ')}`);
          started = now();
          seen = new Set();
          marks = [];
        },
      };
    },
  };
}
export type StepTimers = ReturnType<typeof stepTimers>;
