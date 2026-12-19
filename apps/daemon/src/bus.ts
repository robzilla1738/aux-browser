import Emittery from 'emittery';

export type EventData = Record<string, unknown>;
export type EventBus = Emittery<Record<string, EventData>>;

export const createEventBus = (): EventBus => new Emittery<Record<string, EventData>>();

/** Whether an event name matches a subscriber's pattern: `*` stands for any run of characters, the rest is literal. */
export function matchesPattern(pattern: string, name: string): boolean {
  if (!pattern.includes('*')) return pattern === name;
  return new RegExp(`^${pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(name);
}
