// Persisted Read Aloud preferences shared between Settings › Voice and live chat playback.

export type SpeechVoiceOption = {
  id: string;
  name: string;
  locale: string;
  engine: 'kokoro' | 'piper' | 'macos-say' | 'custom' | 'openai' | 'elevenlabs' | 'browser';
  quality?: 'neural' | 'enhanced' | 'standard';
};

export type ReadAloudPreferences = {
  voice: string;
  rate: number;
  skipCodeBlocks: boolean;
};

export const READ_ALOUD_SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;

export const READ_ALOUD_PREFS_KEY = 'aux.speech.read-aloud-prefs.v1';

const READ_ALOUD_PREFS_EVENT = 'aux:read-aloud-prefs';

export const DEFAULT_READ_ALOUD_PREFS: ReadAloudPreferences = {
  voice: '',
  rate: 1,
  skipCodeBlocks: true,
};

export function formatReadAloudSpeed(rate: number): string {
  return `${rate}×`;
}

export function nextReadAloudSpeed(rate: number): number {
  const index = READ_ALOUD_SPEEDS.indexOf(rate as (typeof READ_ALOUD_SPEEDS)[number]);
  return READ_ALOUD_SPEEDS[(index + 1) % READ_ALOUD_SPEEDS.length]!;
}

export function prevReadAloudSpeed(rate: number): number {
  const index = READ_ALOUD_SPEEDS.indexOf(rate as (typeof READ_ALOUD_SPEEDS)[number]);
  const base = index < 0 ? 1 : index;
  return READ_ALOUD_SPEEDS[(base - 1 + READ_ALOUD_SPEEDS.length) % READ_ALOUD_SPEEDS.length]!;
}

function defaultStorage(): Storage | undefined {
  if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  if (typeof localStorage !== 'undefined') return localStorage;
  return undefined;
}

export function readReadAloudPreferences(storage?: Pick<Storage, 'getItem'>): ReadAloudPreferences {
  try {
    const store = storage ?? defaultStorage();
    const raw = store?.getItem(READ_ALOUD_PREFS_KEY);
    if (!raw) return {...DEFAULT_READ_ALOUD_PREFS};
    const parsed = JSON.parse(raw) as Partial<ReadAloudPreferences>;
    const rate = typeof parsed.rate === 'number' && Number.isFinite(parsed.rate) && parsed.rate >= 0.5 && parsed.rate <= 2.5
      ? parsed.rate
      : DEFAULT_READ_ALOUD_PREFS.rate;
    return {
      voice: typeof parsed.voice === 'string' ? parsed.voice : DEFAULT_READ_ALOUD_PREFS.voice,
      rate,
      skipCodeBlocks: typeof parsed.skipCodeBlocks === 'boolean' ? parsed.skipCodeBlocks : DEFAULT_READ_ALOUD_PREFS.skipCodeBlocks,
    };
  } catch {
    return {...DEFAULT_READ_ALOUD_PREFS};
  }
}

export function writeReadAloudPreferences(prefs: ReadAloudPreferences, storage?: Pick<Storage, 'setItem'>): void {
  try {
    const store = storage ?? defaultStorage();
    store?.setItem(READ_ALOUD_PREFS_KEY, JSON.stringify(prefs));
    if (!storage && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(READ_ALOUD_PREFS_EVENT));
    }
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

export function subscribeReadAloudPreferences(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === READ_ALOUD_PREFS_KEY) listener();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(READ_ALOUD_PREFS_EVENT, listener);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(READ_ALOUD_PREFS_EVENT, listener);
  };
}
