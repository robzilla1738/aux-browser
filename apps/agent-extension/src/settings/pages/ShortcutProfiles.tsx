import {useEffect, useRef, useState} from 'react';
import {Keycaps} from '../../kit/Keycaps.tsx';
import {call, type Api, type Env} from '../env.ts';
import {Group, Row} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {checkedProfile, exportedShortcuts, importedMappings, isShortcutsFile, review, reviewSummary, shownKeys, type Profile, type ShortcutsFile} from './shortcuts.ts';
import {t} from '../../strings/t.ts';

type Review = {heading: string; mappings: Record<string, string> | 'reset'};

export function ShortcutProfiles({env, prefs, isDisabled, onApplied}: {env: Env; prefs: Api; isDisabled: boolean; onApplied(): void}) {
  const [profile, setProfile] = useState<Profile>();
  const [failure, setFailure] = useState('');
  const [isBusy, setBusy] = useState(false);
  const [reviewed, setReviewed] = useState<Review>();
  const firstGeneration = useRef<Profile['ownerGeneration']>(undefined);
  const chooser = useRef<HTMLInputElement>(null);
  /** The file being read; a later choice replaces it. */
  const reading = useRef(0);

  const load = async () => {
    try {
      const loaded = checkedProfile(await call(prefs, 'getShortcutProfile'), firstGeneration.current);
      firstGeneration.current ??= loaded.ownerGeneration;
      setProfile(loaded);
    } catch (error) {
      setProfile(undefined);
      setFailure(messageOf(error) || t('Shortcut settings are unavailable.'));
    }
  };
  useEffect(() => void load(), [prefs]);

  /** One operation at a time; a failure shows under the row. */
  const run = async (fallback: string, work: () => Promise<void>) => {
    if (isBusy) return setFailure(t('A shortcut operation is already in progress.'));
    setBusy(true);
    setFailure('');
    try {
      await work();
    } catch (error) {
      setFailure(messageOf(error) || fallback);
    }
    setBusy(false);
  };

  const exportProfile = () =>
    isStale() ||
    run(t('Could not export shortcuts.'), async () => {
      const reply = await call<{success?: boolean; error?: string; ownerGeneration?: unknown; revision?: unknown; configuration?: unknown}>(prefs, 'exportShortcutProfile');
      if (reply.success === false) throw new Error(reply.error);
      if (reply.ownerGeneration !== profile!.ownerGeneration || reply.revision !== profile!.revision) throw new Error(t('Shortcuts changed. Reload before exporting.'));
      if (!isShortcutsFile(reply.configuration)) throw new Error('');
      env.saveFile('aux-shortcuts.json', exportedShortcuts(reply.configuration as ShortcutsFile));
    });

  /** With the state forgotten after a refusal, nothing changes until the page has been read again. */
  const isStale = () => (profile ? false : (setFailure(t('Reload shortcut settings before continuing.')), true));

  const chosen = async (file: File) => {
    if (isStale()) return;
    const mine = ++reading.current;
    const text = await file.text();
    if (mine !== reading.current) return;
    setFailure('');
    try {
      setReviewed({heading: t('Review shortcut import'), mappings: importedMappings(text, file.size, profile!.bindings)});
    } catch (error) {
      setReviewed(undefined);
      setFailure(messageOf(error));
    }
  };

  const apply = () =>
    run(t('Shortcuts were not changed.'), async () => {
      const held = {ownerGeneration: profile!.ownerGeneration, revision: profile!.revision};
      const {mappings} = reviewed!;
      setReviewed(undefined);
      try {
        setProfile(checkedProfile(await (mappings === 'reset' ? call(prefs, 'resetShortcutProfile', held) : call(prefs, 'importShortcutProfile', {...held, mappings})), firstGeneration.current));
        onApplied();
      } catch (error) {
        setProfile(undefined);
        throw error;
      }
    });

  const rows = reviewed && profile ? review(profile.bindings, reviewed.mappings) : [];
  const cannotAct = isDisabled || isBusy || !profile;
  return (
    <Group>
      <Row title={t('Browser shortcuts')} description={t('Import, export or reset in-app shortcuts. The global Mini popup shortcut is managed separately.')}>
        <span className="settings-buttons">
          <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={cannotAct} onClick={() => void exportProfile()}>
            {t('Export')}
          </button>
          <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={cannotAct} onClick={() => chooser.current?.click()}>
            {t('Import')}
          </button>
          <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={cannotAct} onClick={() => setReviewed({heading: t('Reset browser shortcuts?'), mappings: 'reset'})}>
            {t('Reset all')}
          </button>
          <input
            ref={chooser}
            type="file"
            accept="application/json,.json"
            hidden
            aria-label={t('Shortcuts file')}
            onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void chosen(file);
            }}
          />
        </span>
      </Row>
      {failure ? (
        <p className="settings-row settings-alert" role="alert">
          {failure}
        </p>
      ) : null}
      {reviewed ? (
        <>
          <Row title={reviewed.heading} description={t('Only these in-app mappings change. Native conflicts are checked together before applying.')} />
          {rows.map(row => (
            <Row key={row.commandId} title={row.title}>
              <span className="settings-shortcut">
                <Keycaps keys={shownKeys(row.now, env.isMac)} isLarge placeholder={t('Not set')} />
                <span aria-label="becomes">→</span>
                <Keycaps keys={shownKeys(row.after, env.isMac)} isLarge placeholder={t('Not set')} />
              </span>
            </Row>
          ))}
          <Row title={reviewSummary(rows)}>
            <span className="settings-buttons">
              <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={isBusy} onClick={() => setReviewed(undefined)}>
                {t('Cancel')}
              </button>
              <button type="button" className="kit-button kit-button--secondary kit-button--sm" disabled={isBusy || rows.length === 0} onClick={() => void apply()}>
                {isBusy ? t('Applying…') : t('Apply')}
              </button>
            </span>
          </Row>
        </>
      ) : null}
    </Group>
  );
}
