// How the always-on content script and its features find each other. They are separate files injected into
// the same isolated world at different times, so they meet at one symbol on that world's global object.
// The page's own scripts live in another world and cannot see it.

/** What a feature gets from the core. */
export type FeatureContext = {
  chrome: ContentChrome;
  /** Sends the worker a message; resolves with its answer, or undefined when there is none. */
  send(message: object): Promise<unknown>;
};

export type Feature = {dispose(): void} & Record<string, unknown>;

export type Registry = {
  /** A feature file calls this as it loads. */
  define(name: string, start: (context: FeatureContext) => Feature): void;
  starters: Map<string, (context: FeatureContext) => Feature>;
  /** Removes everything this injection added: listeners, elements, features. */
  dispose(): void;
};

export type ContentChrome = {
  runtime: {
    id: string;
    getURL(path: string): string;
    sendMessage(message: object): Promise<unknown>;
    onMessage: {addListener(listener: ContentListener): void; removeListener(listener: ContentListener): void};
  };
  storage: {
    local: {get(keys: string | string[]): Promise<Record<string, unknown>>};
    onChanged: {addListener(listener: StorageListener): void; removeListener(listener: StorageListener): void};
  };
};
export type ContentListener = (message: unknown, sender: unknown, respond: (response: unknown) => void) => boolean | undefined;
export type StorageListener = (changes: Record<string, {newValue?: unknown}>, area: string) => void;

const KEY = Symbol.for('aux.content');
type Holder = {[KEY]?: Registry};

export const currentRegistry = (scope: object = globalThis): Registry | undefined => (scope as Holder)[KEY];

/** Installs a registry for this injection, after the one an earlier injection left has cleaned up after itself. */
export function installRegistry(dispose: () => void, scope: object = globalThis): Registry {
  currentRegistry(scope)?.dispose();
  const starters = new Map<string, (context: FeatureContext) => Feature>();
  const registry: Registry = {
    starters,
    define: (name, start) => void starters.set(name, start),
    dispose() {
      if (currentRegistry(scope) === registry) delete (scope as Holder)[KEY];
      dispose();
    },
  };
  (scope as Holder)[KEY] = registry;
  return registry;
}

/** For a feature file: registers itself with the core that asked for it. */
export function defineFeature(name: string, start: (context: FeatureContext) => Feature) {
  currentRegistry()?.define(name, start);
}
