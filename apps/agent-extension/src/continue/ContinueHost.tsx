// Where a page shows Continue in Aux: it listens for the request (openContinueInAux, or another part of the page sending
// `aux:continue-in-aux`) and draws the sheet over the page. The sheet's code loads the first time it opens.
import {lazy, Suspense, useEffect, useState} from 'react';
import {CONTINUE_EVENT, type ContinueRequest} from './tools.ts';
import type {SheetHost} from './ContinueSheet.tsx';

const ContinueSheet = lazy(() => import('./ContinueSheet.tsx'));

/** `initial`: a request the page's address made (`?continue=1`); `onClosed`: told when the sheet closes. */
export function ContinueHost({host, initial, onClosed}: {host: SheetHost; initial?: ContinueRequest | undefined; onClosed?(): void}) {
  // Each request opens the sheet afresh, on what it asks for.
  const [request, setRequest] = useState<{asked: ContinueRequest; serial: number}>();
  const ask = (asked: ContinueRequest) => setRequest(current => ({asked, serial: (current?.serial ?? 0) + 1}));
  useEffect(() => void (initial && ask(initial)), [initial]);
  useEffect(() => {
    const listen = (event: Event) => ask({...((event as CustomEvent<ContinueRequest | null>).detail ?? {})});
    window.addEventListener(CONTINUE_EVENT, listen);
    return () => window.removeEventListener(CONTINUE_EVENT, listen);
  }, []);
  if (!request) return null;
  return (
    <Suspense fallback={null}>
      <ContinueSheet key={request.serial} host={host} request={request.asked} onClose={() => (setRequest(undefined), onClosed?.())} />
    </Suspense>
  );
}
