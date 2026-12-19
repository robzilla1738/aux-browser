import {GripVertical, Image, Languages, Pencil, Plus, Sparkles, SquareTerminal, Text, Trash2, type LucideIcon} from 'lucide-react';
import {useRef, useState} from 'react';
import {useSlice, type Env} from '../env.ts';
import {Confirm, Dialog, Group, Page, Row, RowMenu, Section, Select, Spinner, Switch, TilePicture, useMovedHandleFocus} from '../kit/Kit.tsx';
import {TokenField} from '../../chat/composer/rich/TokenField.tsx';
import {actionOf, allowed, offered, canSave, draftOf, hotkeyDescription, hotkeyOptions, moved, removed, ROWS, saved, shown, textError, toPatch, whyNotSaved, toSave, type Action, type Draft, type Kind, type Lasso as Setting, type Shortcut, type Shown} from './lasso.ts';
import {t} from '../../strings/t.ts';

const ACTIONS: {value: Action['type']; label: string}[] = [
  {value: 'prompt', label: t('Prompt')},
  {value: 'open-url', label: t('Open URL')},
  {value: 'copy', label: t('Copy')},
];


/** A shortcut's own icon, by the name it saves (settings-lasso.md: sparkles, summary, translate, terminal, image). */
const SHORTCUT_ICONS: Readonly<Record<string, LucideIcon>> = {sparkles: Sparkles, summary: Text, translate: Languages, terminal: SquareTerminal, image: Image};
const ShortcutIcon = ({icon}: {icon: string}) => {
  const Icon = SHORTCUT_ICONS[icon] ?? Sparkles;
  return <Icon className="settings-lasso__icon" size={20} strokeWidth={1.75} aria-hidden />;
};
function ShortcutDialog({editing, kind, isSaving, onSave, onClose}: {editing: Shortcut | undefined; kind: Kind; isSaving: boolean; onSave(shortcut: Shortcut): void; onClose(): void}) {
  const [draft, setDraft] = useState<Draft>(() => (editing ? draftOf(editing) : {name: '', kind, action: 'prompt', text: ''}));
  const error = textError(draft);
  const save = () => onSave({id: editing?.id ?? crypto.randomUUID(), icon: editing?.icon ?? 'sparkles', color: editing?.color ?? 'mono', type: kind, name: draft.name.trim(), action: actionOf(draft)});
  return (
    <Dialog
      title={editing ? t('Edit {1}', editing.name) : t('Add shortcut')}
      isOpen
      canDismiss={!isSaving}
      // Escape belongs to the fields inside: the dialog closes by Cancel, by saving, or by pressing outside.
      closesOnEscape={false}
      onClose={onClose}
      width={448}
      why={isSaving ? undefined : whyNotSaved(draft)}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={isSaving} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={!canSave(draft) || isSaving} onClick={save}>
            {isSaving ? <Spinner /> : null}
            {t('Save')}
          </button>
        </>
      }
    >
      <div className="settings-form">
        <input className="kit-input" aria-label={t('Name')} aria-invalid={draft.name.trim() === ''} placeholder={t('e.g. Summarize')} value={draft.name} onChange={event => setDraft({...draft, name: event.target.value})} />
        <label className="settings-form__field">
          <span>{t('Action')}</span>
          {/* Changing the action resets its text. */}
          <Select label={t('Action')} value={draft.action} options={ACTIONS} onChange={action => setDraft({...draft, action, text: ''})} />
        </label>
        {draft.action === 'copy' ? null : (
          <TokenField
            key={draft.action}
            text={draft.text}
            onText={text => setDraft({...draft, text})}
            label={draft.action === 'prompt' ? t('Prompt') : t('URL')}
            placeholder={draft.action === 'prompt' ? t('e.g. Summarize this text: {text}') : t('e.g. https://google.com?q={text}')}
            offered={query => offered(kind, draft.action, query)}
            isSingleLine={draft.action === 'open-url'}
          />
        )}
        {/* The line has its room reserved, so the dialog does not jump when it appears. */}
        <p className="settings-form__error" role={error ? 'alert' : undefined}>
          {error ?? (draft.action === 'copy' ? '' : t('Placeholders: {1}', allowed(kind, draft.action).join(' ')))}
        </p>
      </div>
    </Dialog>
  );
}

/** `latest()`: this kind's list in the order last saved or being saved, which a drag starts from, so it never undoes a move
 * still on its way. */
function ShortcutList({kind, shortcuts, latest, onMove, onReorder, onEdit, onDelete, onAdd}: {kind: Kind; shortcuts: Shortcut[]; latest(): Shortcut[]; onMove(id: string, step: -1 | 1): void; onReorder(ordered: Shortcut[]): void; onEdit(shortcut: Shortcut): void; onDelete(shortcut: Shortcut): void; onAdd(): void}) {
  const [drag, setDrag] = useState<{index: number; list: Shortcut[]; from: Shortcut[]}>();
  const shownList = drag?.list ?? shortcuts;
  const focus = useMovedHandleFocus(shownList.map(shortcut => shortcut.id));
  const startDrag = (id: string) => {
    const from = latest(), index = from.findIndex(each => each.id === id);
    // A row whose delete is on its way is in no list being saved: it is not dragged.
    if (index >= 0) setDrag({index, list: from, from});
  };
  const finishDrag = () => {
    if (!drag) return;
    const changed = drag.list.some((item, at) => item.id !== drag.from[at]?.id);
    const next = drag.list;
    setDrag(undefined);
    if (changed) onReorder(next);
  };
  return (
    <Group>
      {shownList.map((shortcut, index) => (
        <div
          key={shortcut.id}
          className="settings-row settings-lasso__row"
          data-dragged={drag?.index === index}
          draggable
          onDragStart={() => startDrag(shortcut.id)}
          onDragEnd={finishDrag}
          onDrop={event => (event.preventDefault(), finishDrag())}
          onDragOver={event => {
            event.preventDefault();
            if (!drag || drag.index === index) return;
            const next = [...drag.list];
            const [item] = next.splice(drag.index, 1);
            next.splice(index, 0, item!);
            setDrag({...drag, index, list: next});
          }}
        >
          <button
            ref={focus.ref(shortcut.id)}
            type="button"
            className="kit-button kit-button--ghost kit-button--icon-xs settings-languages__handle"
            aria-label={t('Move {1}. Arrow up and down reorder.', shortcut.name)}
            onKeyDown={event => {
              if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
              event.preventDefault();
              focus.moved(shortcut.id);
              onMove(shortcut.id, event.key === 'ArrowUp' ? -1 : 1);
            }}
          >
            <GripVertical size={14} strokeWidth={1.75} aria-hidden />
          </button>
          <ShortcutIcon icon={shortcut.icon} />
          <div className="settings-row__label">
            <span className="settings-row__title">{shortcut.name}</span>
          </div>
          <RowMenu
            label={t('{1} actions', shortcut.name)}
            actions={[
              {label: t('Edit'), icon: <Pencil size={16} strokeWidth={1.75} aria-hidden />, onPress: () => onEdit(shortcut)},
              {label: t('Delete'), icon: <Trash2 size={16} strokeWidth={1.75} aria-hidden />, isDestructive: true, onPress: () => onDelete(shortcut)},
            ]}
          />
        </div>
      ))}
      <button type="button" className="settings-row settings-row--pressable settings-row--action" data-kind={kind} onClick={onAdd}>
        <Plus size={16} strokeWidth={1.75} aria-hidden />
        <span className="settings-row__title">{t('Add shortcut')}</span>
      </button>
    </Group>
  );
}

export function Lasso({env}: {env: Env}) {
  const setting = useSlice(env.settings.settings)?.lasso as Setting | undefined;
  const isSaving = useSlice(env.settings.pending).has('lasso');
  const value = shown(setting);
  const latestShortcuts = useRef(value.shortcuts);
  if (!isSaving) latestShortcuts.current = value.shortcuts;
  const [editing, setEditing] = useState<{kind: Kind; shortcut?: Shortcut}>();
  const [deleting, setDeleting] = useState<Shortcut>();
  const save = (change: Partial<Shown>) => {
    if (change.shortcuts) latestShortcuts.current = change.shortcuts;
    return setting?.enabled === undefined ? env.settings.patch('lasso', toPatch(change)) : env.settings.set('lasso', toSave(setting, value, change));
  };
  const list = (kind: Kind) => (
    <ShortcutList
      kind={kind}
      shortcuts={value.shortcuts.filter(shortcut => shortcut.type === kind)}
      latest={() => latestShortcuts.current.filter(shortcut => shortcut.type === kind)}
      onMove={(id, step) => void save({shortcuts: moved(latestShortcuts.current, kind, id, step)})}
      onReorder={ordered => {
        let index = 0;
        void save({shortcuts: latestShortcuts.current.map(item => (item.type === kind ? ordered[index++]! : item))});
      }}
      onEdit={shortcut => setEditing({kind, shortcut})}
      onDelete={setDeleting}
      onAdd={() => setEditing({kind})}
    />
  );
  return (
    <Page title={t('Lasso')}>
      <Group>
        <div className="settings-tile">
          <div className="settings-tile__text">
            <p className="settings-tile__title">{t('Select and take action')}</p>
            <p className="settings-tile__description">{t('Select text or circle an area to ask Aux about it or run a shortcut.')}</p>
          </div>
          <TilePicture url={env.host.lassoPictureUrl} />
        </div>
      </Group>
      <Section title={t('Text selection')}>
        <Group>
          <Row {...ROWS.text}>
            <Switch label={ROWS.text.title} isOn={value.textSelectionEnabled} isDisabled={isSaving} onChange={textSelectionEnabled => void save({textSelectionEnabled})} />
          </Row>
        </Group>
        {list('text-selection')}
      </Section>
      <Section title={t('Lasso selection')}>
        <Group>
          <Row title={ROWS.lasso.title}>
            <Switch label={ROWS.lasso.title} isOn={value.lassoSelectionEnabled} isDisabled={isSaving} onChange={lassoSelectionEnabled => void save({lassoSelectionEnabled})} />
          </Row>
          <Row title={ROWS.hotkey.title} description={hotkeyDescription(value.hotkey, env.isMac)}>
            <Select label={t('Lasso hotkey')} value={value.hotkey} options={hotkeyOptions(env.isMac, value.hotkey)} isDisabled={!value.lassoSelectionEnabled || isSaving} onChange={hotkey => void save({hotkey})} />
          </Row>
        </Group>
        {list('lasso')}
      </Section>
      {editing ? (
        <ShortcutDialog
          editing={editing.shortcut}
          kind={editing.kind}
          isSaving={isSaving}
          onClose={() => setEditing(undefined)}
          onSave={async shortcut => {
            if ((await save({shortcuts: saved(latestShortcuts.current, shortcut)})) !== false) setEditing(undefined);
          }}
        />
      ) : null}
      <Confirm
        question={deleting && {title: t('Are you sure you want to delete \'{1}\'?', deleting.name), description: t('This action cannot be undone.'), action: t('Delete')}}
        onAnswer={isConfirmed => {
          if (isConfirmed && deleting) void save({shortcuts: removed(latestShortcuts.current, deleting.id)});
          setDeleting(undefined);
        }}
      />
    </Page>
  );
}
