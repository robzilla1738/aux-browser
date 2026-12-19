import type {Lease} from './lease.ts';

export const LOGIN_HINT_KEY = 'aux.loginHint.v1';
export const LOGIN_HINT = {title: 'Aux doesn’t save passwords', message: 'Add a password manager like 1Password or Bitwarden, and it fills your logins here.'};
/** The password managers whose extension, when enabled, means the hint isn't needed. */
export const PASSWORD_MANAGERS = /1password|bitwarden|dashlane|lastpass|proton pass|nordpass|keeper|enpass/i;

export type LoginHintDeps = {
  local: {get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void>};
  lease: Lease;
  /** chrome.management.getAll (the `management` permission). */
  extensions(): Promise<{name: string; enabled: boolean}[]>;
  show(notice: {title: string; message: string}, windowId: number | undefined): Promise<unknown>;
};

export function createLoginHint(deps: LoginHintDeps) {
  let turn: Promise<unknown> = Promise.resolve();
  /** A page reported a login form (`aux-login-form-seen`). */
  return (windowId: number | undefined) => {
    const next = turn.then(async () => {
      if ((await deps.local.get(LOGIN_HINT_KEY))[LOGIN_HINT_KEY] !== undefined) return;
      await deps.lease.physical('chrome-local-set', () => deps.local.set({[LOGIN_HINT_KEY]: true}));
      const extensions = await deps.extensions().catch(() => []);
      if (extensions.some(extension => extension.enabled && PASSWORD_MANAGERS.test(extension.name))) return;
      await deps.show(LOGIN_HINT, windowId);
    });
    turn = next.catch(() => {});
    return next;
  };
}
