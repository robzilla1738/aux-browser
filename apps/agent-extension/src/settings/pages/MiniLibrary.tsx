import {FolderOpen, Pencil, Plus, Trash2} from 'lucide-react';
import {useId, useState, type ReactNode} from 'react';
import {useLoaded, type Env} from '../env.ts';
import {Confirm, Dialog, Group, Row, RowMenu, Section, Select, Spinner, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {builtInAiCommands, miniLibraryKeys, parseAiCommands, parseQuicklinks, parseSnippets, type AiCommand, type ClipboardStatus, type Quicklink, type ScriptsReply, type Snippet} from '../../minipopup/library.ts';
import {t} from '../../strings/t.ts';

type Kind = 'quicklinks' | 'snippets' | 'aiCommands';
type Item = Quicklink | Snippet | AiCommand;
type Field = {key: string; label: string; placeholder?: string; isLong?: boolean; isMono?: boolean; isOptional?: boolean; hint?: string};

const icon = (Symbol: typeof Pencil) => <Symbol size={16} strokeWidth={1.75} aria-hidden />;

/** The fields each kind's dialog asks for, in order. */
function fieldsOf(kind: Kind): Field[] {
  switch (kind) {
    case 'quicklinks':
      return [
        {key: 'name', label: t('Name'), placeholder: t('Search GitHub')},
        {key: 'url', label: t('Address'), placeholder: 'https://github.com/search?q={query}', isMono: true, hint: t('Put {query} where the words you type after the keyword go.')},
        {key: 'keyword', label: t('Keyword'), placeholder: 'gh', isOptional: true, hint: t('Type the keyword, a space and your words in Mini to go straight there.')},
      ];
    case 'snippets':
      return [
        {key: 'name', label: t('Name'), placeholder: t('Email signature')},
        {key: 'text', label: t('Text'), isLong: true, hint: t('{clipboard}, {date}, {time}, {datetime}, {day} and {uuid} are filled in as the snippet is pasted.')},
        {key: 'keyword', label: t('Keyword'), placeholder: 'sig', isOptional: true, hint: t('Type the keyword in Mini to find the snippet first.')},
      ];
    case 'aiCommands':
      return [
        {key: 'name', label: t('Name'), placeholder: t('Turn into a tweet')},
        {key: 'prompt', label: t('Instructions'), isLong: true, placeholder: t('Rewrite the text below as a short, punchy post.'), hint: t('Aux follows these with the text selected in the app in front, or what you copied last.')},
      ];
  }
}

const titles: Record<Kind, {add: string; edit: string; gone: string}> = {
  get quicklinks() { return {add: t('Add Quicklink'), edit: t('Edit Quicklink'), gone: t('Mini won’t offer this quicklink any more.')}; },
  get snippets() { return {add: t('Add Snippet'), edit: t('Edit Snippet'), gone: t('Mini won’t offer this snippet any more.')}; },
  get aiCommands() { return {add: t('Add AI Command'), edit: t('Edit AI Command'), gone: t('Mini won’t offer this AI command any more.')}; },
};

function ItemDialog({kind, item, onClose, onSave}: {kind: Kind; item: Item | undefined; onClose(): void; onSave(item: Item): Promise<void>}) {
  const form = useId();
  const fields = fieldsOf(kind);
  const [draft, setDraft] = useState<Record<string, string>>(() => Object.fromEntries(fields.map(field => [field.key, String((item as Record<string, unknown> | undefined)?.[field.key] ?? '')])));
  const [failure, setFailure] = useState<string>();
  const [isSaving, setSaving] = useState(false);
  const missing = fields.find(field => !field.isOptional && !draft[field.key]?.trim());
  const isLinkBad = kind === 'quicklinks' && !!draft.url?.trim() && !/^[a-z][a-z0-9+.-]*:/i.test(draft.url.trim());
  const keywordHasSpace = /\s/.test(draft.keyword?.trim() ?? '');
  const why = missing ? t('Fill in “{1}”.', missing.label) : isLinkBad ? t('Start the address with https:// or another scheme.') : keywordHasSpace ? t('Use one word for the keyword.') : undefined;
  const save = async () => {
    setSaving(true);
    setFailure(undefined);
    try {
      const trimmed = Object.fromEntries(Object.entries(draft).map(([key, value]) => [key, key === 'text' ? value : value.trim()]));
      await onSave({id: item?.id ?? crypto.randomUUID(), ...trimmed} as Item);
      onClose();
    } catch (error) {
      setFailure(messageOf(error) || t('This couldn’t be saved.'));
      setSaving(false);
    }
  };
  return (
    <Dialog
      title={item ? titles[kind].edit : titles[kind].add}
      isOpen
      canDismiss={!isSaving}
      onClose={onClose}
      width={480}
      error={failure}
      why={why}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={isSaving} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button form={form} type="submit" className="kit-button kit-button--default" disabled={!!why || isSaving}>
            {item ? t('Save') : t('Add')}
          </button>
        </>
      }
    >
      <form id={form} className="settings-form" onSubmit={event => {
        event.preventDefault();
        if (!why && !isSaving) void save();
      }}>
        {fields.map((field, index) => {
          const change = (value: string) => (setDraft(current => ({...current, [field.key]: value})), setFailure(undefined));
          const className = field.isMono ? 'kit-input settings-textarea settings-textarea--mono' : 'kit-input settings-textarea';
          return (
            <label key={field.key} className="settings-form__field">
              <span>{field.isOptional ? t('{1} (optional)', field.label) : field.label}</span>
              {field.isLong ? (
                <textarea className={className} rows={4} autoFocus={index === 0} placeholder={field.placeholder} value={draft[field.key]} onChange={event => change(event.target.value)} />
              ) : (
                <input className="kit-input" dir={field.isMono ? 'ltr' : undefined} spellCheck={!field.isMono && field.key !== 'keyword'} autoComplete="off" autoFocus={index === 0} placeholder={field.placeholder} value={draft[field.key]} onChange={event => change(event.target.value)} />
              )}
              {field.hint ? <span className="settings-form__hint">{field.hint}</span> : null}
            </label>
          );
        })}
      </form>
    </Dialog>
  );
}

/** What a row says under the item's name. */
function detailOf(kind: Kind, item: Item): string {
  if (kind === 'quicklinks') {
    const link = item as Quicklink;
    return link.keyword ? link.keyword + '  ·  ' + link.url : link.url;
  }
  if (kind === 'snippets') {
    const snippet = item as Snippet;
    const line = snippet.text.split('\n').find(each => each.trim())?.trim() ?? '';
    return snippet.keyword ? snippet.keyword + '  ·  ' + line : line;
  }
  return (item as AiCommand).prompt.split('\n')[0]!;
}

/** One editable list: its rows, its Add button, and its dialogs. */
function ItemSection({env, kind, title, description, empty, extra}: {env: Env; kind: Kind; title: string; description: string; empty: string; extra?: ReactNode}) {
  const {profile} = env;
  const parse = kind === 'quicklinks' ? parseQuicklinks : kind === 'snippets' ? parseSnippets : parseAiCommands;
  const loaded = useLoaded(async () => {
    const key = miniLibraryKeys((await env.daemon.binding()).chatSpace)[kind];
    return {key, items: parse(await profile?.get(key))};
  }, [env.daemon, profile, kind]);
  const [editing, setEditing] = useState<{item?: Item}>();
  const [deleting, setDeleting] = useState<Item>();
  const items = loaded.value?.items;
  if (!profile) return null;
  const write = async (next: Item[]) => {
    if (!loaded.value) throw new Error(t('This couldn’t be saved.'));
    await profile.set(loaded.value.key, next);
    loaded.reread();
  };
  const saveItem = (item: Item) => {
    const list = items ?? [];
    return write(list.some(each => each.id === item.id) ? list.map(each => (each.id === item.id ? item : each)) : [...list, item]);
  };
  const remove = async (item: Item) => {
    try {
      await write((items ?? []).filter(each => each.id !== item.id));
      env.toaster.show({kind: 'success', title: t('Deleted {1}', item.name)});
    } catch (error) {
      env.toaster.show({kind: 'error', title: t('Couldn’t delete {1}', item.name), description: messageOf(error)});
    }
  };
  return (
    <Section
      title={title}
      count={items?.length}
      action={
        <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={!items} onClick={() => setEditing({})}>
          <Plus size={14} strokeWidth={1.75} aria-hidden />
          {titles[kind].add}
        </button>
      }
    >
      <Group>
        <Row title={title} description={description} />
        {extra}
        {loaded.failure ? (
          <Row title={loaded.failure}>
            <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={loaded.retry}>
              {t('Retry')}
            </button>
          </Row>
        ) : !items ? (
          <Row title={t('Loading…')}><Spinner /></Row>
        ) : items.length ? (
          items.map(item => (
            <Row key={item.id} title={item.name} description={detailOf(kind, item)}>
              <RowMenu
                label={t('Open actions for {1}', item.name)}
                actions={[
                  {label: t('Edit'), icon: icon(Pencil), onPress: () => setEditing({item})},
                  {label: t('Delete'), icon: icon(Trash2), isDestructive: true, onPress: () => setDeleting(item)},
                ]}
              />
            </Row>
          ))
        ) : (
          <Row title={empty} />
        )}
      </Group>
      {editing ? <ItemDialog kind={kind} item={editing.item} onClose={() => setEditing(undefined)} onSave={saveItem} /> : null}
      <Confirm
        question={deleting && {title: t('Delete {1}?', deleting.name), description: titles[kind].gone, action: t('Delete')}}
        onAnswer={isConfirmed => {
          if (isConfirmed && deleting) void remove(deleting);
          setDeleting(undefined);
        }}
      />
    </Section>
  );
}

function retentionLabel(days: number): string {
  if (days === 1) return t('1 day');
  if (days === 7) return t('1 week');
  if (days === 30) return t('1 month');
  if (days === 90) return t('3 months');
  if (days === 365) return t('1 year');
  return t('{1} days', days);
}

function ClipboardSection({env}: {env: Env}) {
  const status = useLoaded(async () => (await env.daemon.query('mini.clipboardStatus')) as ClipboardStatus);
  const [isSaving, setSaving] = useState(false);
  const [isClearing, setClearing] = useState(false);
  const [isEditingApps, setEditingApps] = useState(false);
  const value = status.value;
  const configure = async (change: Partial<ClipboardStatus['config']>) => {
    setSaving(true);
    try {
      await env.daemon.mutate('mini.clipboardConfigure', change);
      status.reread();
    } catch (error) {
      env.toaster.show({kind: 'error', title: t('Couldn’t update clipboard history'), description: messageOf(error)});
    } finally {
      setSaving(false);
    }
  };
  const clear = async () => {
    try {
      await env.daemon.mutate('mini.clipboardClear', {keepPinned: true});
      env.toaster.show({kind: 'success', title: t('Clipboard history cleared')});
      status.reread();
    } catch (error) {
      env.toaster.show({kind: 'error', title: t('Couldn’t clear clipboard history'), description: messageOf(error)});
    }
  };
  return (
    <Section title={t('Clipboard History')}>
      <Group>
        {status.failure !== undefined ? (
          <Row title={t('Couldn’t read clipboard history')} description={status.failure}>
            <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={status.retry}>
              {t('Retry')}
            </button>
          </Row>
        ) : !value ? (
          <Row title={t('Keep clipboard history')}><Spinner /></Row>
        ) : !value.available ? (
          <Row title={t('Keep clipboard history')} description={t('Clipboard history works on macOS.')} />
        ) : (
          <>
            <Row title={t('Keep clipboard history')} description={t('Find anything you copied in Mini’s Clipboard History. It stays on this Mac.')}>
              <Switch label={t('Keep clipboard history')} isOn={value.config.enabled} isDisabled={isSaving} onChange={enabled => void configure({enabled})} />
            </Row>
            {value.config.enabled ? (
              <>
                <Row title={t('Keep entries for')} description={t('Pinned entries stay until you unpin them.')}>
                  <Select
                    label={t('Keep entries for')}
                    value={value.config.retentionDays}
                    options={[...new Set([...value.retentionChoices, value.config.retentionDays])].sort((a, b) => a - b).map(days => ({value: days, label: retentionLabel(days)}))}
                    isDisabled={isSaving}
                    isSmall
                    onChange={retentionDays => void configure({retentionDays})}
                  />
                </Row>
                <Row title={t('Ignored apps')} description={t('Copies from these apps are never kept. Password managers are on the list from the start, and anything an app marks as private is skipped too.')}>
                  <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => setEditingApps(true)}>
                    {t('Edit ({1})', value.config.ignoredApps.length)}
                  </button>
                </Row>
              </>
            ) : null}
            <Row title={t('Clear history')} description={value.count ? t('{1} entries kept. Pinned entries stay.', value.count) : t('Nothing kept yet.')}>
              <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={!value.count} onClick={() => setClearing(true)}>
                {t('Clear…')}
              </button>
            </Row>
          </>
        )}
      </Group>
      {isEditingApps && value ? <IgnoredApps apps={value.config.ignoredApps} onClose={() => setEditingApps(false)} onSave={ignoredApps => configure({ignoredApps})} /> : null}
      <Confirm
        question={isClearing ? {title: t('Clear clipboard history?'), description: t('Every entry that isn’t pinned is deleted. This can’t be undone.'), action: t('Clear')} : undefined}
        onAnswer={isConfirmed => {
          if (isConfirmed) void clear();
          setClearing(false);
        }}
      />
    </Section>
  );
}

function IgnoredApps({apps, onClose, onSave}: {apps: string[]; onClose(): void; onSave(apps: string[]): Promise<void>}) {
  const [text, setText] = useState(apps.join('\n'));
  const [isSaving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    await onSave([...new Set(text.split(/[\n,]/).map(each => each.trim()).filter(Boolean))]);
    onClose();
  };
  return (
    <Dialog
      title={t('Ignored Apps')}
      description={t('One app bundle ID per line, like com.agilebits.onepassword7. To find an app’s bundle ID, run osascript -e \'id of app "Notes"\' in Terminal.')}
      isOpen
      canDismiss={!isSaving}
      onClose={onClose}
      width={480}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={isSaving} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={isSaving} onClick={() => void save()}>
            {t('Save')}
          </button>
        </>
      }
    >
      <div className="settings-form">
        <label className="settings-form__field">
          <span>{t('Bundle IDs')}</span>
          <textarea className="kit-input settings-textarea settings-textarea--mono" dir="ltr" rows={8} spellCheck={false} autoFocus value={text} onChange={event => setText(event.target.value)} />
        </label>
      </div>
    </Dialog>
  );
}

function ScriptsSection({env}: {env: Env}) {
  const scripts = useLoaded(async () => (await env.daemon.query('mini.scripts')) as ScriptsReply);
  const [isAdding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string>();
  const value = scripts.value;
  const setFolders = async (folders: string[]) => {
    await env.daemon.mutate('mini.setScriptFolders', {folders});
    scripts.reread();
  };
  const reveal = (folder: string) =>
    void env.daemon.mutate('mini.revealScriptFolder', {folder}).catch(error => env.toaster.show({kind: 'error', title: t('Couldn’t open the folder'), description: messageOf(error)}));
  const countIn = (folder: string) => value?.commands.filter(command => command.path.startsWith(folder.replace(/\/$/, '') + '/')).length ?? 0;
  return (
    <Section
      title={t('Script Commands')}
      count={value?.commands.length}
      action={
        <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={!value} onClick={() => setAdding(true)}>
          <Plus size={14} strokeWidth={1.75} aria-hidden />
          {t('Add Folder')}
        </button>
      }
    >
      <Group>
        <Row title={t('Script Commands')} description={t('Run your own scripts from Mini. Put a script with Raycast-style “@raycast” comments in one of these folders and it shows up as a command.')} />
        {scripts.failure !== undefined ? (
          <Row title={t('Couldn’t read your script folders')} description={scripts.failure}>
            <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={scripts.retry}>
              {t('Retry')}
            </button>
          </Row>
        ) : !value ? (
          <Row title={t('Loading…')}><Spinner /></Row>
        ) : value.folders.length ? (
          value.folders.map(folder => (
            <Row key={folder} title={folder.replace(/^\/Users\/[^/]+/, '~')} description={t('{1} commands', countIn(folder))}>
              <RowMenu
                label={t('Open actions for {1}', folder)}
                actions={[
                  {label: t('Show in Finder'), icon: icon(FolderOpen), onPress: () => reveal(folder)},
                  {label: t('Remove'), icon: icon(Trash2), isDestructive: true, onPress: () => setRemoving(folder)},
                ]}
              />
            </Row>
          ))
        ) : (
          <Row title={t('No script folders yet')} />
        )}
      </Group>
      {isAdding && value ? <AddFolder suggested={value.folders.includes(value.defaultFolder) ? '' : value.defaultFolder} onClose={() => setAdding(false)} onSave={folder => setFolders([...value.folders, folder])} /> : null}
      <Confirm
        question={removing ? {title: t('Remove this folder?'), description: t('Its scripts leave Mini. The folder and its files stay on your Mac.'), action: t('Remove')} : undefined}
        onAnswer={isConfirmed => {
          if (isConfirmed && removing && value)
            void setFolders(value.folders.filter(folder => folder !== removing)).catch(error => env.toaster.show({kind: 'error', title: t('Couldn’t remove the folder'), description: messageOf(error)}));
          setRemoving(undefined);
        }}
      />
    </Section>
  );
}

function AddFolder({suggested, onClose, onSave}: {suggested: string; onClose(): void; onSave(folder: string): Promise<void>}) {
  const [folder, setFolder] = useState(suggested);
  const [failure, setFailure] = useState<string>();
  const [isSaving, setSaving] = useState(false);
  const isFull = /^(\/|~(\/|$))/.test(folder.trim());
  const save = async () => {
    setSaving(true);
    setFailure(undefined);
    try {
      await onSave(folder.trim());
      onClose();
    } catch (error) {
      setFailure(messageOf(error) || t('This folder couldn’t be added.'));
      setSaving(false);
    }
  };
  return (
    <Dialog
      title={t('Add a Script Folder')}
      description={t('Mini finds the script commands in this folder each time it opens. The folder is made if it isn’t there yet.')}
      isOpen
      canDismiss={!isSaving}
      onClose={onClose}
      width={448}
      error={failure}
      why={folder.trim() && !isFull ? t('Give the full path, starting with / or ~.') : undefined}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={isSaving} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={!isFull || isSaving} onClick={() => void save()}>
            {t('Add')}
          </button>
        </>
      }
    >
      <div className="settings-form">
        <label className="settings-form__field">
          <span>{t('Folder')}</span>
          <input className="kit-input" dir="ltr" placeholder="~/Scripts" spellCheck={false} autoComplete="off" autoFocus value={folder} onChange={event => (setFolder(event.target.value), setFailure(undefined))} />
        </label>
      </div>
    </Dialog>
  );
}

/** Everything Mini keeps, under the Mini popup's own switch and shortcut. */
export function MiniLibrary({env}: {env: Env}) {
  const builtIns = builtInAiCommands().length;
  return (
    <>
      <ClipboardSection env={env} />
      <ItemSection env={env} kind="quicklinks" title={t('Quicklinks')} description={t('Open a site or search it from Mini. Type a keyword, a space and your words, or pick the quicklink and type them next.')} empty={t('No quicklinks yet')} />
      <ItemSection env={env} kind="snippets" title={t('Snippets')} description={t('Text you paste often. Pick one in Mini and it’s pasted into the app you were in.')} empty={t('No snippets yet')} />
      <ItemSection env={env} kind="aiCommands" title={t('AI Commands')} description={t('Ask Aux to work on the text you selected. {1} commands are built in; yours show up beside them.', builtIns)} empty={t('No commands of your own yet')} />
      <ScriptsSection env={env} />
    </>
  );
}
