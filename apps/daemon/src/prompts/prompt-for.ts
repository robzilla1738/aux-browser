import * as prompts from './index.ts';

export function promptFor<T>(_context: unknown, fallback: T, pick: (set: typeof prompts) => T | undefined): T {
  return pick(prompts) ?? fallback;
}
