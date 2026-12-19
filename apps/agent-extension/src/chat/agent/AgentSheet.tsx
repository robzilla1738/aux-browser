import {lazy, Suspense, useState} from 'react';
import type {Routine} from '../../settings/pages/routines.ts';
import {t} from '../../strings/t.ts';
import type {Chat} from '../session/store.ts';

const AgentSheetDialog = lazy(() => import('./AgentSheetDialog.tsx'));

export type AgentCalls = {
  readInstructions(): Promise<string>;
  writeInstructions(content: string): Promise<unknown>;
  /** One of the account's new-chat defaults (`settings.set`), which every open chat hears. */
  setDefault(key: 'defaultModel' | 'defaultPermissionMode', value: unknown): Promise<unknown>;
  routines(): Promise<Routine[]>;
  setRoutineStatus(routine: Routine, status: 'active' | 'paused'): Promise<unknown>;
  startRoutineChat(): Promise<void>;
  /** A Settings page in a tab (`routines`, `routines?mode=create`, `agent`). */
  openSettings(path: string): void;
};

/** The header's "Aux", which opens Customize. */
export function AgentTitle({chat, calls}: {chat: Chat; calls: AgentCalls}) {
  const [isOpen, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="kit-button kit-button--ghost kit-button--sm agent-title" aria-label={t('Customize Aux')} title={t('Customize Aux')} aria-haspopup="dialog" aria-expanded={isOpen} onClick={() => setOpen(true)}>
        <span>Aux</span>
      </button>
      {isOpen ? (
        <Suspense fallback={null}>
          <AgentSheetDialog chat={chat} calls={calls} onClose={() => setOpen(false)} />
        </Suspense>
      ) : null}
    </>
  );
}
