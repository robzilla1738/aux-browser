/* See THIRD_PARTY.md for applicable source credits. */
export const REWIND_PHASES = Object.freeze(['idle', 'staged', 'committing']);
export const REWIND_TIMEOUT_MS = 30_000;
export const initialRewind = () => Object.freeze({phase: 'idle', attempt: 0, boundary: null, priors: Object.freeze([])});

const IDLE = Object.freeze({phase: 'idle', boundary: null, priors: Object.freeze([])});

/** `{state, effects}` after `event`. Effects: `hide` (a boundary is staged or moved), `show` (none is staged any
 * more), `cut` (commit the boundary in `state`), `fail`, `refuse`, `wait`. */
export function stepRewind(state, event) {
  const unchanged = (...effects) => ({state, effects});
  const at = (next, ...effects) => ({state: Object.freeze({...state, ...next}), effects});
  switch (event.type) {
    case 'stage':
      if (state.phase === 'committing') return unchanged('refuse');
      // A staged rewind leaves only the messages before its boundary to rewind to.
      if (state.phase === 'staged' && event.boundary.offset >= state.boundary.offset) return unchanged('refuse');
      return at({phase: 'staged', boundary: event.boundary, priors: Object.freeze(state.phase === 'staged' ? [...state.priors, state.boundary] : [])}, 'hide');
    case 'undo':
      if (state.phase !== 'staged') return unchanged('refuse');
      return state.priors.length ? at({boundary: state.priors.at(-1), priors: Object.freeze(state.priors.slice(0, -1))}, 'hide') : at(IDLE, 'show');
    case 'commit':
      if (state.phase === 'committing') return unchanged('wait');
      if (state.phase === 'idle') return unchanged();
      return at({phase: 'committing', attempt: state.attempt + 1}, 'cut');
    case 'committed':
      if (state.phase !== 'committing' || event.attempt !== state.attempt) return unchanged();
      return at(IDLE, 'show');
    case 'failed':
    case 'timed-out':
      // The turns stay hidden and staged: Undo or the next run tries again.
      if (state.phase !== 'committing' || event.attempt !== state.attempt) return unchanged();
      return at({phase: 'staged'}, 'fail');
    case 'drop':
      return state.phase === 'idle' ? unchanged() : at(IDLE, 'show');
    default:
      return unchanged('refuse');
  }
}

/** A staged boundary as the procedures return it: `steps` is how many Redo walks back through. */
export const rewindView = state => state?.boundary && state.phase !== 'idle'
  ? {messageId: state.boundary.messageId, turnId: state.boundary.turnId, stagedAt: state.boundary.stagedAt, steps: state.priors.length + 1, files: state.boundary.files === true} : null;

/** What the chat's row keeps of a rewind (the `staged_rewind` column): its boundary and the ones under it, or null when
 * none is staged. A commit under way is kept as staged, so a restart that cuts it short leaves it staged. */
export const REWIND_VERSION = 1;
export const persistedRewind = state => state?.boundary && state.phase !== 'idle' ? {version: REWIND_VERSION, boundary: state.boundary, priors: state.priors} : null;

const isBoundary = value => !!value && typeof value === 'object' && typeof value.messageId === 'string' && Number.isSafeInteger(value.turnRowId)
  && typeof value.turnId === 'string' && Number.isSafeInteger(value.offset) && value.offset >= 0 && Number.isFinite(value.stagedAt);

/** A kept rewind as a staged state again, or null when there is none or it isn't one this build wrote. Each boundary
 * is further back than the one staged before it, as `stage` keeps them. */
export function restoredRewind(kept) {
  if (!kept || typeof kept !== 'object' || kept.version !== REWIND_VERSION || !isBoundary(kept.boundary) || !Array.isArray(kept.priors)) return null;
  const chain = [...kept.priors, kept.boundary];
  if (!chain.every(isBoundary) || chain.some((boundary, index) => index > 0 && boundary.offset >= chain[index - 1].offset)) return null;
  const clean = boundary => Object.freeze({messageId: boundary.messageId, turnRowId: boundary.turnRowId, turnId: boundary.turnId, offset: boundary.offset,
    stagedAt: boundary.stagedAt, files: boundary.files === true});
  return Object.freeze({phase: 'staged', attempt: 0, boundary: clean(kept.boundary), priors: Object.freeze(kept.priors.map(clean))});
}
