import type {NativeRun} from '../native-host.ts';

type Warn = {warn(message: string, fields?: Record<string, unknown>): void};

export function nativeCdpSigner(run: NativeRun, {assertOwner, logger}: {assertOwner?: () => void; logger?: Warn} = {}): (challenge: string) => string {
  return challenge => {
    try {
      assertOwner?.();
      const {signature} = run('cdp-sign', {challenge});
      if (typeof signature !== 'string' || !signature) throw new Error('The installation key gave no signature');
      return signature;
    } catch (error) {
      logger?.warn('[Browser] The installation key could not sign the browser\'s DevTools challenge', {error: error instanceof Error ? error.message : String(error)});
      throw error;
    }
  };
}
