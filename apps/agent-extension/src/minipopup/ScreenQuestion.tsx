import {ArrowUp, Mic} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import {cleanDictatedText, readDictationPreferences} from '../chat/composer/dictation-api.ts';
import {useChatQoL} from '../chat/composer/qol-context.ts';
import {useDictation} from '../chat/composer/view/Dictation.tsx';
import {t} from '../strings/t.ts';
import {AuxMark} from './Launcher.tsx';

type Props = {
  ready: boolean;
  text: string;
  onConfirm(text: string, action: 'expand' | 'send'): void;
  onFailure(message: string): void;
};

export function ScreenQuestion({ready, text, onConfirm, onFailure}: Props) {
  const field = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(text);
  const [voice, setVoice] = useState<'idle' | 'starting' | 'recording' | 'stopping'>('idle');
  const api = useDictation();
  const qol = useChatQoL();
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  useEffect(() => () => {
    if (api && voice === 'recording' && !active.current) {
      api.discard?.();
      void api.stop().catch(() => {});
    }
  }, [voice, api]);

  async function dictate() {
    if (!api) return;
    try {
      if (voice === 'idle') {
        setVoice('starting');
        await api.start();
        if (!active.current) {
          api.discard?.();
          return void await api.stop().catch(() => {});
        }
        setVoice('recording');
      } else if (voice === 'recording') {
        setVoice('stopping');
        const result = await api.stop();
        const raw = (typeof result === 'string' ? result : result?.text ?? '').trim();
        const alreadyCleaned = Boolean(result && typeof result === 'object' && result.alreadyCleaned);
        const words = !raw ? '' : alreadyCleaned ? raw : await cleanDictatedText(raw, readDictationPreferences(), qol.daemon);
        api.discard?.();
        if (!active.current) return;
        if (words) setValue(current => [current, words].filter(Boolean).join(' '));
        setVoice('idle');
        field.current?.focus();
      }
    } catch (failure) {
      api.discard?.();
      setVoice('idle');
      if (active.current) onFailure(failure instanceof Error ? failure.message : String(failure));
    }
  }
  const idle = voice === 'idle';
  return <form className="mini-screen" onSubmit={event => {
    event.preventDefault();
    if (ready && idle && value.trim()) onConfirm(value, 'send');
  }}>
    <button type="button" title={t('Add selection to message')} aria-label={t('Add selection to message')} disabled={!ready || !idle} onClick={() => onConfirm(value, 'expand')}><AuxMark /></button>
    <input ref={field} autoFocus value={value} placeholder={t('Ask about this…')} aria-label={t('Ask about this…')} onChange={event => setValue(event.target.value)}/>
    {api && <button type="button" aria-label={idle ? t('Dictate') : t('Stop')} title={idle ? t('Dictate') : t('Stop')} aria-pressed={!idle} disabled={voice === 'starting' || voice === 'stopping'} onClick={() => void dictate()}><Mic size={17}/></button>}
    <button type="submit" aria-busy={!ready} disabled={!ready || !idle || !value.trim()} aria-label={t('Send')}><ArrowUp size={18}/></button>
  </form>;
}
