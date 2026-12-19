
export type Resume = {
  /** The first restore waits again (progress.ts `resumeFirstRestore`). */
  restore(): void;
  /** Each phase's run now: the agent's files, the chats, the Spaces and settings. */
  phases: Record<string, () => Promise<unknown>>;
  /** The first restore's card, once the phases have run. */
  reconcile(): void;
  warn(phase: string, error: unknown): void;
};

/** Runs every phase, whichever fails; a failure is logged and that phase's own retries go on. */
export async function resumeWithKey({restore, phases, reconcile, warn}: Resume) {
  try {
    restore();
  } catch (error) {
    warn('restore', error);
  }
  await Promise.all(Object.entries(phases).map(([phase, run]) => run().catch(error => warn(phase, error))));
  reconcile();
}
