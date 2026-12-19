import {Copy, RefreshCw, Share2, Trash2} from 'lucide-react';
import {useRef, useState} from 'react';
import {parseWidgetSpec, widgetSpec, type Widget, type WidgetSpec} from '../../../../../shared/widgets.ts';
import {t} from '../../../strings/t.ts';
import {templateTask} from '../../../widgets/templates.ts';
import {WidgetCard} from '../../../widgets/WidgetCard.tsx';
import type {Env} from '../../env.ts';
import {BackLink, Confirm, Group, Page, Row, Spinner} from '../../kit/Kit.tsx';
import {messageOf} from '../../toasts.ts';
import {RoutineDialog} from '../RoutineDialog.tsx';
import {example, WIDGETS, type Client} from './common.ts';
import {Fold} from './Fields.tsx';
import {Layout, Placement} from './Layout.tsx';
import {ShareWidget} from './Sharing.tsx';
import {Source} from './Source.tsx';

type Props = {env: Env; client: Client; reload(): void; initial: WidgetSpec; widget?: Widget; importing?: boolean};
const when = (at: number) => new Date(at).toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'});

function Activity({widget, restore}: {widget: Widget; restore(revision: number): void}) {
  return <Group>
    <Fold title={t('Update history')} value={widget.refreshedAt ? when(widget.refreshedAt) : undefined}>
      {widget.nextAt ? <Row title={t('Next update')} description={when(widget.nextAt)} /> : null}
      {widget.runs?.length ? widget.runs.map((run, index) => <Row key={index}
        title={run.error ? t('Update failed') : run.changed ? t('Data changed') : t('No changes')}
        description={[when(run.at), run.error, run.tokens !== undefined ? t('{1} tokens', run.tokens) : ''].filter(Boolean).join(' · ')} />)
        : <Row title={t('No updates yet')} />}
    </Fold>
    <Fold title={t('Version history')} value={t('Version {1}', widget.revision)}>
      <Row title={t('Current version')} description={when(widget.updatedAt)} />
      {widget.versions?.filter(version => version.revision !== widget.revision).map(version => <Row key={version.revision} title={t('Version {1}', version.revision)} description={when(version.at)}>
        <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => restore(version.revision)}>{t('Restore')}</button>
      </Row>)}
    </Fold>
  </Group>;
}

function Preview({widget, spec, isTemplate, importing}: {widget?: Widget; spec: WidgetSpec; isTemplate: boolean; importing: boolean}) {
  const [allowed, setAllowed] = useState(false);
  const [mini, setMini] = useState(() => !spec.pins.home && spec.pins.mini);
  if (importing && spec.kind === 'custom' && !allowed) return <Group>
    <Row title={t('Custom code')} description={t('Review the code under Layout before running it in the isolated preview.')}>
      <button type="button" className="kit-button kit-button--outline" onClick={() => setAllowed(true)}>{t('Run preview')}</button>
    </Row>
  </Group>;
  // Unpublished API changes must never appear to be live. Manual edits preview immediately.
  const cached = widget && spec.source.kind !== 'manual' && JSON.stringify(widget.source) === JSON.stringify(spec.source);
  const sample = !widget && isTemplate && spec.source.kind !== 'manual' && spec.kind !== 'clock';
  const preview = cached ? {...widget, ...spec} : sample ? example(spec) : spec;
  return <div className="wgt-stage" data-mini={mini}>
    <div className="wgt-tabs" role="group" aria-label={t('Preview')}>
      <button type="button" aria-pressed={!mini} onClick={() => setMini(false)}>{t('New Tab')}</button>
      <button type="button" aria-pressed={mini} onClick={() => setMini(true)}>{t('Mini')}</button>
    </div>
    <div className="wgt-preview">
      <figure><div><WidgetCard widget={preview} /></div><figcaption>{t('New Tab')}</figcaption></figure>
      <figure><div><WidgetCard widget={preview} compact /></div><figcaption>{t('Mini')}</figcaption></figure>
    </div>
    {sample ? <p className="wgt-note wgt-center">{t('Example data')}</p> : null}
  </div>;
}

export function WidgetEditor({env, client, reload, initial, widget, importing = false}: Props) {
  // Keep the revision the draft began with, even while scheduled runs or a chat update the library.
  const [base, setBase] = useState(widget);
  const [spec, setSpec] = useState(() => widget ? widgetSpec(widget) : initial);
  const [secret, setSecret] = useState<string>();
  const [share, setShare] = useState<WidgetSpec>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [routine, setRoutine] = useState(false);
  const [removal, setRemoval] = useState<string>();
  const form = useRef<HTMLFormElement>(null);
  const current = widget && widget.revision === base?.revision ? widget : base;
  const conflict = !!(base && widget && widget.revision > base.revision);
  const update = (change: Partial<WidgetSpec>) => {setSpec(previous => ({...previous, ...change})); setError(undefined);};
  const back = () => env.navigate(WIDGETS);
  const accept = (saved: Widget) => {
    setBase(saved);
    setSpec(widgetSpec(saved));
    setSecret(undefined);
    setError(undefined);
  };
  const perform = async (task: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await task();
    } catch (reason) {
      const title = messageOf(reason) || t('Could not update the widget.');
      setError(title);
      env.toaster.show({kind: 'error', title});
    } finally {
      setBusy(false);
    }
  };
  const save = (mode: 'done' | 'duplicate' | 'refresh' | 'routine' = 'done') => {
    if (form.current && !form.current.reportValidity()) return;
    const invalidColor = form.current?.querySelector<HTMLInputElement>('.settings-theme-color__hex[aria-invalid="true"]');
    if (invalidColor) {
      const fold = invalidColor.closest('details');
      if (fold) fold.open = true;
      invalidColor.focus();
      return;
    }
    void perform(async () => {
      const parsed = parseWidgetSpec(importing ? {...spec, paused: true} : spec);
      const different = !base || secret !== undefined || JSON.stringify(widgetSpec(base)) !== JSON.stringify(parsed);
      const saved = mode === 'duplicate'
        ? await client.save({spec: {...parsed, title: t('{1} copy', parsed.title), order: undefined, paused: true, pins: {home: false, mini: false}}})
        : different ? await client.save({spec: parsed, id: base?.id, revision: base?.revision, secret}) : base;
      if (different || mode === 'duplicate') reload();
      if (mode === 'routine') {
        accept(saved);
        setRoutine(true);
        return;
      }
      if (mode !== 'refresh') {
        if (mode === 'duplicate') env.toaster.show({kind: 'success', title: t('Copy saved. Connect it to your data when ready.')});
        back();
        return;
      }
      // A refresh can fail after saving. Retain the id and revision so retries update this same copy.
      accept(saved);
      const refreshed = await client.refresh(saved.id);
      accept(refreshed);
      reload();
      if (refreshed.error) setError(refreshed.error);
      else env.toaster.show({kind: 'success', title: t('Widget refreshed')});
    });
  };
  const restore = (revision: number) => void perform(async () => {
    if (!base) return;
    accept(await client.restore(base.id, revision));
    reload();
    env.toaster.show({kind: 'success', title: t('Restored version {1}', revision)});
  });
  const confirmRemoval = (id: string) => void perform(async () => {
    const names = await client.removingRoutines(id);
    const description = t('This removes the widget, its saved edits, pins and versions.');
    const list = new Intl.ListFormat().format(names.map(name => '“' + name + '”'));
    setRemoval(list ? description + ' ' + t('This also removes {1} from Routines.', list) : description);
  });
  const openShare = () => void perform(async () => setShare(parseWidgetSpec(spec)));
  const edited = {env, spec, update};
  return <div className="wgt-settings">
    <BackLink label={t('Widgets')} onPress={back} />
    <Page title={importing && !base ? t('Review widget') : spec.title || t('New widget')} beside={base ?
      <button type="button" className="kit-button kit-button--outline kit-button--sm wgt-tools" disabled={busy} onClick={openShare}><Share2 size={15} />{t('Share')}</button> : null}>
      <form ref={form} onSubmit={event => {event.preventDefault(); save();}} onInvalid={event => {
        const fold = (event.target as HTMLElement).closest('details');
        if (fold) fold.open = true;
      }}>
        <fieldset disabled={busy} className="wgt-form">
          {importing && !base ? <Group>
            <Row title={spec.title} description={t('This copy starts paused. Review its layout, code and schedule, then choose your own data and pins.')} />
            <Fold title={t('Imported definition')}><pre className="wgt-payload" tabIndex={0}>{JSON.stringify(initial, null, 2)}</pre></Fold>
          </Group> : null}
          {conflict ? <Group><Row title={t('This widget changed elsewhere')} description={t('Reload to discard this draft, or duplicate it to keep your changes.')}>
            <button type="button" className="kit-button kit-button--outline" onClick={() => accept(widget!)}>{t('Reload')}</button>
          </Row></Group> : null}
          <Preview widget={current} spec={spec} isTemplate={env.query.has('template')} importing={importing && !base} />
          {error || current?.error ? <div className="wgt-error" role="alert">{error || current?.error}</div> : null}
          <Layout {...edited} expanded={!base} />
          <Placement {...edited} />
          <Source {...edited} importing={importing && !base} key={base?.revision} expanded={!base} saved={base} secret={secret} setSecret={setSecret} />
          {spec.source.kind === 'agent' && !importing ? <Group>
            <Row title={t('Update with a routine')} description={t('Use connected apps on a separate schedule. Choose Manually for Refresh if only the routine should fetch updates.')}>
              <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => save('routine')}>{t('Save & set up routine')}</button>
            </Row>
          </Group> : null}
          {current ? <Activity widget={current} restore={restore} /> : null}
          <div className="wgt-between">
            {base ? <div className="settings-buttons">
              <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm wgt-delete" aria-label={t('Remove widget')} title={t('Remove widget')} onClick={() => confirmRemoval(base.id)}><Trash2 size={16} /></button>
              <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => save('duplicate')}><Copy size={15} />{t('Duplicate')}</button>
            </div> : <button type="button" className="kit-button kit-button--ghost" onClick={back}>{t('Cancel')}</button>}
            <div className="settings-buttons">
              {busy ? <Spinner /> : null}
              {base ? <button type="button" className="kit-button kit-button--outline" onClick={() => save('refresh')}><RefreshCw size={15} />{t('Save & refresh')}</button> : null}
              <button type="submit" className="kit-button kit-button--default">{base ? t('Done') : importing ? t('Install paused') : t('Add widget')}</button>
            </div>
          </div>
        </fieldset>
      </form>
    </Page>
    {routine && base ? <RoutineDialog env={env} routineId={undefined}
      widget={{id: base.id, title: base.title, instruction: base.instruction ?? templateTask(env.query.get('template')), model: base.model}}
      onClose={() => {
        setRoutine(false);
        if (!widget) env.navigate(WIDGETS, {edit: base.id}, 'replace');
      }}
      onSaved={() => env.toaster.show({kind: 'success', title: t('Routine created. Manage it in Routines.')})} /> : null}
    {share ? <ShareWidget env={env} spec={share} onClose={() => setShare(undefined)} /> : null}
    <Confirm question={removal ? {title: t('Remove {1}?', spec.title), description: removal, action: t('Remove')} : undefined}
      onAnswer={yes => {
        setRemoval(undefined);
        if (yes && base) void perform(async () => {await client.remove(base.id); reload(); back();});
      }} />
  </div>;
}
