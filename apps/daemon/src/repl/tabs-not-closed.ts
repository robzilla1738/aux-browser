// The one way a REPL session's dispose leaves it as it was (repl/session.ts), kept apart so the CLI namespace can tell it
// without loading the REPL.

/** `dispose('close-owned-tabs')` could not close every tab the REPL opened, and cleaned up nothing, so it can be tried again. */
export class TabsNotClosed extends AggregateError {
  constructor(failures: unknown[]) {
    super(failures, 'Could not close every temporary CLI tab.');
  }
}
