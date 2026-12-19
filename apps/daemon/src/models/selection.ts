/** Older clients could save this placeholder wherever a concrete model selection was expected. */
export function isRetiredModelChoice(value: unknown): boolean {
  return typeof value === 'object' && value !== null && 'provider' in value && value.provider === 'aux-best-available' &&
    'modelId' in value && value.modelId === 'best';
}
