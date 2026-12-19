import {useEffect, useMemo, useRef, useState} from 'react';
import {t} from '../strings/t.ts';
import type {AudioBrainClient} from './api.ts';
import type {AudioBrainSessionDetail} from './types.ts';

type SaveState = 'clean' | 'saving' | 'saved' | 'failed';

/** Edits belong to the recording that received them, even after a switch. Never replace
 * a live transcript with the snapshot from when the writer started. */
export function useRecordingNotes(client: AudioBrainClient, detail: AudioBrainSessionDetail | null,
    onUpdate?: (next: AudioBrainSessionDetail) => void, onNotify?: (message: string, kind?: 'error') => void) {
  const current = useRef({detail, onUpdate, onNotify});
  current.current = {detail, onUpdate, onNotify};
  const [draft, setDraft] = useState<{id: string; value: string; status: SaveState}>();
  const id = detail?.id;
  const editor = useMemo(() => {
    let pending: string | undefined;
    let running: Promise<void> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = async (): Promise<void> => {
      clearTimeout(timer);
      if (running) return running.then(flush);
      if (!id || pending === undefined) return;
      const notesMarkdown = pending;
      pending = undefined;
      running = client.updateSession(id, {notesMarkdown}).then(() => {
        const latest = current.current;
        if (latest.detail?.id !== id || pending !== undefined) return;
        latest.onUpdate?.({...latest.detail, notesMarkdown});
        setDraft(before => before?.id === id && before.value === notesMarkdown ? {...before, status: 'saved'} : before);
      }).catch(() => {
        if (pending !== undefined) return;
        pending = notesMarkdown;
        current.current.onNotify?.(t('Could not save meeting notes.'), 'error');
        setDraft(before => before?.id === id ? {...before, status: 'failed'} : before);
      }).finally(() => { running = undefined; });
      return running;
    };
    return {
      flush,
      change(value: string) {
        if (!id) return;
        pending = value;
        setDraft({id, value, status: 'saving'});
        clearTimeout(timer);
        timer = setTimeout(() => void flush(), 650);
      },
    };
  }, [client, id]);

  useEffect(() => {
    const flush = () => void editor.flush();
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [editor]);

  const active = draft?.id === id ? draft : undefined;
  return {...editor, value: active && active.status !== 'saved' ? active.value : detail?.notesMarkdown ?? '', status: active?.status ?? 'clean'};
}
