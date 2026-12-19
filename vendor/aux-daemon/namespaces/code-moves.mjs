/** What the Code card's state machines share: how an illegal move is refused. */
/** A machine's illegal move: it throws in tests (`strict`) and is logged once, holding the state, otherwise. */
let warn = (message, details) => console.warn(message, details);
const refused = new Set();
export function refuseMove(machine, state, event, strict) {
  const what = `${machine}: no move for ${event.type} from ${state.phase}`;
  if (strict) throw new Error(what);
  if (!refused.has(what)) { refused.add(what); warn('[code] illegal move', {machine, phase: state.phase, event: event.type}); }
  return {state, effects: []};
}

/** Illegal moves go to the daemon's log once it has one. */
export const logIllegalMoves = log => { warn = log; };
