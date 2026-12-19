export const THINKING_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const rank = (level: string) => THINKING_ORDER.indexOf(level);
const highest = (levels: readonly string[]) => levels.toSorted((a, b) => rank(b) - rank(a))[0];

/** The level asked for when nothing names one; where the model is known it is fitted (`fitThinkingLevel`). */
export const PREFERRED_THINKING_LEVEL = 'high';

/** A thinking level the model has: the one asked for, else `high`, else its highest below `max`, else its highest. */
export function fitThinkingLevel(levels: readonly string[], wanted?: string) {
  if (wanted !== undefined && levels.includes(wanted)) return wanted;
  if (levels.includes(PREFERRED_THINKING_LEVEL)) return PREFERRED_THINKING_LEVEL;
  return highest(levels.filter(level => rank(level) < rank('max'))) ?? highest(levels) ?? 'off';
}
