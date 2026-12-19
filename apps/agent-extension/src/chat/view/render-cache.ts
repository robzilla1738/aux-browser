// Logical bytes for optional reuse, not a limit on visible content or input. Chrome may
// bucket deviceMemory or omit it. Under heap pressure favour the most recent entries.
export function renderBudget(mib: number): number {
  const memory = (globalThis.navigator as {deviceMemory?: number} | undefined)?.deviceMemory ?? 8;
  return mib * 1024 * 1024 * Math.min(1, Math.max(0.25, memory / 8));
}

export function tokenBytes(source: string, lines: readonly (readonly unknown[])[]): number {
  // Source and token text, a line array and each token's object, references and colours.
  let bytes = 4 * source.length + 32 * lines.length;
  for (const line of lines) bytes += 96 * line.length;
  return bytes;
}

let checkAfter = 0;
let pressure = false;
function underPressure() {
  const now = Date.now();
  if (now >= checkAfter) {
    checkAfter = now + 5000;
    const heap = (globalThis.performance as {memory?: {usedJSHeapSize: number; jsHeapSizeLimit: number}})?.memory;
    pressure = !!heap && heap.usedJSHeapSize > heap.jsHeapSizeLimit * 0.8;
  }
  return pressure;
}

export class RenderCache<Value> {
  private readonly entries = new Map<string, {value: Value; bytes: number}>();
  private total = 0;
  readonly maxEntries: number;
  readonly budget: number;
  private readonly weight: (key: string, value: Value) => number;

  constructor(maxEntries: number, budget: number, weight: (key: string, value: Value) => number) {
    this.maxEntries = maxEntries;
    this.budget = budget;
    this.weight = weight;
  }

  get size() { return this.entries.size; }
  get bytes() { return this.total; }

  get(key: string): Value | undefined {
    const item = this.entries.get(key);
    if (!item) return;
    this.entries.delete(key);
    this.entries.set(key, item);
    return item.value;
  }

  set(key: string, value: Value): void {
    this.delete(key);
    const bytes = this.weight(key, value);
    const target = underPressure() ? this.budget / 4 : this.budget;
    if (bytes > target || !this.maxEntries) return;
    while (this.entries.size >= this.maxEntries || this.total + bytes > target) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) return;
      this.delete(oldest);
    }
    this.entries.set(key, {value, bytes});
    this.total += bytes;
  }

  delete(key: string): void {
    const item = this.entries.get(key);
    if (item) {
      this.total -= item.bytes;
      this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
    this.total = 0;
  }
}
