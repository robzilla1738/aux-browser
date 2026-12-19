import {slice, type Slice} from '../platform/slice.ts';

export type Toast = {id: number; kind: 'error' | 'warning' | 'success'; title: string; description?: string; action?: {label: string; run(): void};
  /** How long it stays, where the act it offers to undo has its own window (a settle's five seconds). */
  ms?: number};
export type Toaster = {toasts: Slice<readonly Toast[]>; show(toast: Omit<Toast, 'id'>): void; dismiss(id: number): void};

export const messageOf = (failure: unknown): string => (failure instanceof Error ? failure.message : typeof failure === 'string' ? failure : '');

/** Internals no person should read: a stack, a bare code, an error class's name, JSON, a system call's code, a network failure. */
const INTERNAL = /\n|^\s*at\s|\(\S+:\d+:\d+\)|^[A-Z][A-Z0-9_]+$|^\w*Error\b|^[{[]|\bE[A-Z]{3,}\b|fetch failed|Failed to fetch|NetworkError/;

/** A failure's own words where they read as a plain sentence (the daemon's refusals), else `fallback`. */
export function plainMessage(failure: unknown, fallback: string): string {
  const message = messageOf(failure).trim();
  return message && message.length <= 300 && !INTERNAL.test(message) ? message : fallback;
}

export const TOAST_MS = 3_000;
export const ACTION_TOAST_MS = 8_000;

export function createToaster(): Toaster {
  const toasts = slice<readonly Toast[]>([]);
  let nextId = 1;
  const leaving = new Map<number, ReturnType<typeof setTimeout>>();
  const dismiss = (id: number) => {
    clearTimeout(leaving.get(id));
    leaving.delete(id);
    toasts.set(toasts.get().filter(toast => toast.id !== id));
  };
  return {
    toasts,
    show: toast => {
      // The same thing said again while it is still on screen is that one toast, staying its time over: never a stack of
      // it. One that offers an action is its own: each Undo undoes a different act.
      const same = toast.action ? undefined : toasts.get().find(shown => !shown.action && shown.kind === toast.kind && shown.title === toast.title && shown.description === toast.description);
      const id = same?.id ?? nextId++;
      if (same) clearTimeout(leaving.get(id));
      else toasts.set([...toasts.get(), {...toast, id}]);
      const timer = setTimeout(() => dismiss(id), toast.ms ?? (toast.action ? ACTION_TOAST_MS : TOAST_MS));
      // A test's process is not held open by the timer.
      (timer as {unref?(): void}).unref?.();
      leaving.set(id, timer);
    },
    dismiss,
  };
}
