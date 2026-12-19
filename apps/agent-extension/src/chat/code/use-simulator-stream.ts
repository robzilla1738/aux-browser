import {useEffect, useState} from 'react';
import {base64ToBytes} from '../../platform/base64.ts';
import {codeError} from './code.ts';
import type {CodeApi} from './data.ts';

type Result = {deviceId: string; frame?: string; error?: string};
type Frame = {sequence: number; image: string; mimeType?: string};

// Keep at most one frame request outstanding. Closing a pane or hiding the
// document releases its lease; returning to it starts a fresh reader.
export function useSimulatorStream(api: CodeApi, deviceId: string | undefined, enabled: boolean, highRes = false) {
  const [result, setResult] = useState<Result>();
  useEffect(() => {
    if (!enabled || !deviceId) return;
    let release: (() => void) | undefined;
    function syncVisibility() {
      release?.();
      release = undefined;
      setResult(undefined);
      if (document.visibilityState !== 'visible' || !deviceId) return;
      const id = deviceId;
      const input = {deviceId: id, viewerId: crypto.randomUUID(), ...(highRes ? {highRes: true} : {})};
      let active = true;
      let retry: ReturnType<typeof setTimeout>;
      let after = 0;
      let delay = 500;
      let frame: string | undefined;
      async function next() {
        try {
          const reply = await api.mutate<Frame | null>('simulatorStream', {...input, after});
          if (!active) return;
          if (reply) {
            const mimeType = reply.mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
            const nextFrame = URL.createObjectURL(new Blob([base64ToBytes(reply.image)], {type: mimeType}));
            if (frame) URL.revokeObjectURL(frame);
            frame = nextFrame;
            after = reply.sequence;
            setResult({deviceId: id, frame});
          }
          delay = 500;
          void next();
        } catch (error) {
          if (!active) return;
          setResult({deviceId: id, ...(frame ? {frame} : {}), error: codeError(error)});
          retry = setTimeout(next, delay);
          delay = Math.min(8000, delay * 2);
        }
      }
      release = () => {
        active = false;
        clearTimeout(retry);
        if (frame) URL.revokeObjectURL(frame);
        void api.mutate('simulatorStream', {deviceId: id, viewerId: input.viewerId, close: true}).catch(() => {});
      };
      void next();
    }
    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    return () => { document.removeEventListener('visibilitychange', syncVisibility); release?.(); };
  }, [api, deviceId, enabled, highRes]);
  const view = enabled && result?.deviceId === deviceId ? result : undefined;
  return {frame: view?.frame, error: view?.error};
}
