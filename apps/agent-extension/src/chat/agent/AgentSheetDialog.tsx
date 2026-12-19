import {Check, MessageSquare, Plus, X} from 'lucide-react';
import {useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent} from 'react';
import {MenuShortcut, menuShortcutAttrs} from '../../kit/menu-keys.ts';
import {instructionsFile, instructionsOf} from '../../settings/pages/agent.ts';
import {description, split, STATE, type Routine} from '../../settings/pages/routines.ts';
import {t} from '../../strings/t.ts';
import type {AccessMode} from '../composer/access.ts';
import {projectModelChoice, type ModelChoice} from '../composer/models.ts';
import {ACCESS_MODES, Menu, ModelMenu} from '../composer/view/Menus.tsx';
import type {Chat} from '../session/store.ts';
import type {AgentCalls} from './AgentSheet.tsx';
import './agent-sheet.css';

const useSlice = <Value,>(slice: {get(): Value; subscribe(listener: () => void): () => void}) => useSyncExternalStore(slice.subscribe, slice.get);

type Instructions = {preamble: string; saved: string; text: string};

export default function AgentSheetDialog({chat, calls, onClose}: {chat: Chat; calls: AgentCalls; onClose(): void}) {
  const sheet = useRef<HTMLDivElement>(null);
  const [instructions, setInstructions] = useState<Instructions | 'failed'>();
  const [asked, setAsked] = useState(0);
  const [isSaving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [isConfirming, setConfirming] = useState(false);
  const written = typeof instructions === 'object' ? instructions : undefined;
  const isDirty = !!written && written.text !== written.saved;

  // Modal over the chat: focus moves to it as it opens, Tab stays inside it, and goes back to "Aux" when it closes.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    sheet.current?.focus();
    return () => void (before?.isConnected ? before.focus() : undefined);
  }, []);
  const keepInside = (event: ReactKeyboardEvent) => {
    if (event.key !== 'Tab') return;
    const stops = [...(sheet.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled)') ?? [])];
    const [first, last] = [stops[0], stops.at(-1)];
    if (sheet.current?.contains(document.activeElement) && document.activeElement !== (event.shiftKey ? first : last)) return;
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  };

  // The instructions are AGENTS.md; until it is read, nothing can be written over it.
  useEffect(() => {
    void calls.readInstructions().then(content => {
      const {preamble, body} = instructionsOf(content);
      setInstructions({preamble, saved: body, text: body});
    }, () => setInstructions('failed'));
  }, [asked]);

  const save = async () => {
    if (!written || isSaving) return;
    setSaving(true);
    setError('');
    try {
      await calls.writeInstructions(instructionsFile(written.preamble, written.text));
      setInstructions(value => typeof value === 'object' ? {...value, saved: written.text} : value);
    } catch (problem) {
      setError((problem instanceof Error && problem.message) || t('Could not save.'));
    } finally {
      setSaving(false);
    }
  };
  const close = () => (isDirty ? setConfirming(true) : onClose());
  // Escape closes, and asks first when the instructions have unsaved changes; a menu open inside takes its own Escape.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('.agent-sheet :popover-open')) return;
      if (isConfirming) setConfirming(false);
      else close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <div ref={sheet} className="agent-sheet" role="dialog" aria-modal="true" aria-labelledby="agent-sheet-title" tabIndex={-1} onKeyDown={keepInside}>
      <header className="agent-sheet__strip">
        <h2 id="agent-sheet-title">{t('Customize Aux')}</h2>
        <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill" aria-label={t('Close')} onClick={close}>
          <X size={16} strokeWidth={1.75} aria-hidden />
        </button>
      </header>
      <div className="agent-sheet__body">
        <section className="agent-sheet__section" aria-labelledby="agent-sheet-instructions">
          <h3 id="agent-sheet-instructions">{t('Instructions')}</h3>
          {instructions === 'failed' ? (
            <div className="agent-sheet__failed" role="alert">
              <p>{t('Couldn’t load instructions.')}</p>
              <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => setAsked(asked + 1)}>{t('Retry')}</button>
            </div>
          ) : (
            <textarea className="kit-input agent-sheet__instructions" rows={5} aria-labelledby="agent-sheet-instructions" disabled={!written} value={written?.text ?? ''}
              placeholder={t('Anything {1} should always keep in mind. "Show prices in USD." "I prefer primary sources."', 'Aux')}
              onChange={event => written && setInstructions({...written, text: event.target.value})}
              onKeyDown={event => {
                if (event.key === 's' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void save();
                }
              }} />
          )}
          <div className="agent-sheet__instructions-foot">
            {error ? <p className="agent-sheet__error" role="alert">{error}</p> : <p className="agent-sheet__hint">{t('Aux follows these in every chat, with every model.')}</p>}
            {isDirty ? (
              <span className="agent-sheet__actions">
                <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={isSaving} onClick={() => written && setInstructions({...written, text: written.saved})}>{t('Revert')}</button>
                <button type="button" className="kit-button kit-button--default kit-button--sm" aria-busy={isSaving} disabled={isSaving} onClick={() => void save()}>{t('Save')}</button>
              </span>
            ) : null}
          </div>
        </section>
        <Defaults chat={chat} calls={calls} />
        <Routines calls={calls} />
      </div>
      {isConfirming ? (
        <div className="agent-sheet__confirm" role="alertdialog" aria-label={t('Discard your changes?')}>
          <p>{t('Discard your changes to the instructions?')}</p>
          <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => setConfirming(false)}>{t('Keep editing')}</button>
          <button type="button" className="kit-button kit-button--default kit-button--sm" onClick={onClose}>{t('Discard')}</button>
        </div>
      ) : null}
    </div>
  );
}

/** The model, effort and access a new chat starts with, on the composer's own menus. */
function Defaults({chat, calls}: {chat: Chat; calls: AgentCalls}) {
  const available = useSlice(chat.models);
  const defaults = useSlice(chat.defaults);
  // Shown at once, before the change comes back from the daemon.
  const [chosen, setChosen] = useState<{model?: ModelChoice; access?: AccessMode}>({});
  const model = chosen.model ?? projectModelChoice(available, defaults.model, undefined);
  const access = ACCESS_MODES.find(option => option.mode === (chosen.access ?? defaults.permissionMode ?? 'guard')) ?? ACCESS_MODES[1]!;
  const [failure, setFailure] = useState('');
  const writes = useRef(Promise.resolve());
  function persist(key: 'defaultModel' | 'defaultPermissionMode', value: ModelChoice | AccessMode) {
    setFailure('');
    writes.current = writes.current.then(async () => {
      try {
        await calls.setDefault(key, value);
      } catch {
        const field = key === 'defaultModel' ? 'model' : 'access';
        setChosen(current => {
          if (current[field] !== value) return current;
          const next = {...current};
          delete next[field];
          return next;
        });
        setFailure(t('Could not save the new chat default. Please try again.'));
      }
    });
  }
  const setModel = (next: ModelChoice) => {
    setChosen(current => ({...current, model: next}));
    persist('defaultModel', next);
  };
  const setAccess = (mode: AccessMode) => {
    setChosen(current => ({...current, access: mode}));
    persist('defaultPermissionMode', mode);
  };
  return (
    <section className="agent-sheet__section" aria-labelledby="agent-sheet-defaults">
      <h3 id="agent-sheet-defaults">{t('New chats')}</h3>
      {failure && <p className="agent-sheet__error" role="alert">{failure}</p>}
      <div className="agent-sheet__rows">
        <div className="agent-sheet__row">
          <span>{t('Model')}</span>
          <ModelMenu available={available} current={model} onChoose={setModel} onEffort={setModel} onSettings={() => calls.openSettings('model')} />
        </div>
        <div className="agent-sheet__row">
          <span>{t('Access')}</span>
          <Menu label={access.label} icon={access.icon} triggerClassName="kit-button kit-button--ghost kit-button--xs kit-button--pill composer-trigger composer-trigger--access">
            <div className="kit-menu__label">{t('Access')}</div>
            <div role="radiogroup" aria-label={t('Access')}>
              {ACCESS_MODES.map(option => (
                <button key={option.mode} type="button" role="radio" aria-checked={option.mode === access.mode} className="kit-menu__item" title={option.hint} {...menuShortcutAttrs(option.shortcutKey)} onClick={() => setAccess(option.mode)}>
                  <option.icon size={16} strokeWidth={1.75} aria-hidden />
                  {option.label}
                  {option.mode === access.mode ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
                  <MenuShortcut shortcutKey={option.shortcutKey} />
                </button>
              ))}
            </div>
          </Menu>
        </div>
      </div>
    </section>
  );
}

/** The routines of this Mac's account: each with its schedule and a switch, and the way to make one or see them all. */
function Routines({calls}: {calls: AgentCalls}) {
  const [starting, setStarting] = useState(false);
  const [routines, setRoutines] = useState<Routine[] | 'failed'>();
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState('');
  const [asked, setAsked] = useState(0);
  useEffect(() => void calls.routines().then(list => setRoutines(split(list).mine), () => setRoutines('failed')), [asked]);
  const start = async () => {
    setStarting(true);
    setError('');
    try {
      await calls.startRoutineChat();
    } catch (error) {
      setError(error instanceof Error && error.message ? error.message : t('Could not start a chat.'));
    } finally {
      setStarting(false);
    }
  };
  const toggle = async (routine: Routine) => {
    const status = routine.status === 'active' ? 'paused' : 'active';
    setBusy(previous => new Set(previous).add(routine.id));
    setError('');
    try {
      await calls.setRoutineStatus(routine, status);
      setRoutines(list => Array.isArray(list) ? list.map(each => each.id === routine.id ? {...each, status} : each) : list);
    } catch {
      setError(t('Could not update {1}. Try again.', routine.name));
    } finally {
      setBusy(previous => {
        const next = new Set(previous);
        next.delete(routine.id);
        return next;
      });
    }
  };
  return (
    <section className="agent-sheet__section" aria-labelledby="agent-sheet-routines">
      <div className="agent-sheet__section-head">
        <h3 id="agent-sheet-routines">{t('Routines')}</h3>
        <button type="button" className="kit-button kit-button--ghost kit-button--xs kit-button--pill" disabled={starting} aria-busy={starting} onClick={() => void start()}>
          <MessageSquare size={14} strokeWidth={1.75} aria-hidden />{t('Set up in chat')}
        </button>
      </div>
      {routines === undefined ? (
        <div className="agent-sheet__rows" aria-busy="true">
          {[0, 1].map(row => <div key={row} className="agent-sheet__routine"><span className="kit-skeleton agent-sheet__skeleton" /></div>)}
        </div>
      ) : routines === 'failed' ? (
        <div className="agent-sheet__failed" role="alert">
          <p>{t('Could not load routines.')}</p>
          <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => setAsked(asked + 1)}>{t('Retry')}</button>
        </div>
      ) : routines.length ? (
        <ul className="agent-sheet__rows" aria-labelledby="agent-sheet-routines">
          {routines.map(routine => (
            <li key={routine.id} className="agent-sheet__routine">
              <span className="agent-sheet__routine-words">
                <span className="agent-sheet__routine-name" title={routine.name}>{routine.name}</span>
                <span className="agent-sheet__routine-when">{description(routine).join(' · ')}</span>
              </span>
              <input type="checkbox" role="switch" className="kit-switch" aria-label={`${routine.name}: ${STATE[routine.status].toLowerCase()}`} checked={routine.status === 'active'}
                disabled={busy.has(routine.id) || routine.environment !== 'device' || routine.status === 'completed'} onChange={() => void toggle(routine)} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="agent-sheet__hint">{t('Schedule a check-in or recurring task on this Mac.')}</p>
      )}
      {error && <p role="alert" className="agent-sheet__error">{error}</p>}
      <div className="agent-sheet__section-head">
        <button type="button" className="kit-button kit-button--ghost kit-button--sm agent-sheet__more" onClick={() => calls.openSettings('routines')}>{t('Manage routines')}</button>
        <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => calls.openSettings('routines?mode=create')}>
          <Plus size={14} aria-hidden />{t('Create manually')}
        </button>
      </div>
    </section>
  );
}
