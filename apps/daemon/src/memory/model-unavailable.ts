import {markSettledBrokerError} from '../boundary.ts';

/** Raised when no model can save or curate memory (none is set, or the one set could not be read): the procedure answers
 * it as a request the user can fix, and the scheduler tries again later. The write boundary takes it as a known outcome, not
 * unknown work, so a quit after it stays clean (702's quit with no model: broker.failed, then the 15 s budget): extraction
 * raises it before writing anything, and the writes curation makes after it (its dream state, its failed history entry)
 * each go through the boundary on their own. */
export class DreamingModelResolveError extends Error {
  override name = 'DreamingModelResolveError';
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    markSettledBrokerError(this);
  }
}
