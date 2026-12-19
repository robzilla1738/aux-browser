import {createContext, Script} from 'node:vm';

export const PATTERN_BUDGET_MS = 500;
const context = createContext({});
const script = new Script('Array.prototype.map.call(texts, text => text.search(pattern))');

/** The position of the first match in each text, or -1 (its `g` and `y` flags dropped, so no match depends on the last); a pattern that
 * takes longer than the budget over all of them is refused. */
export function matchPositions(pattern: RegExp, texts: readonly string[], ms = PATTERN_BUDGET_MS): number[] {
  context.pattern = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''));
  context.texts = texts;
  try {
    return Array.from(script.runInContext(context, {timeout: ms}) as ArrayLike<number>);
  } catch (error) {
    if ((error as {code?: string}).code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error;
    throw new Error(`The pattern ${String(pattern)} took longer than ${ms} ms to match and was stopped. Use a simpler one.`);
  } finally {
    context.pattern = undefined;
    context.texts = undefined;
  }
}

export function testAll(pattern: RegExp, texts: readonly string[], ms = PATTERN_BUDGET_MS): boolean[] {
  return matchPositions(pattern, texts, ms).map(position => position >= 0);
}
