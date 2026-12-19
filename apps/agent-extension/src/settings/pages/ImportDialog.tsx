import {Check} from 'lucide-react';
import {useEffect, useId, useRef, useState} from 'react';
import {BOOKMARKS_FILE, bringable, browsers, defaultImportDestination, detectedOf, fileNote, hasEncryptedBookmarks, FILE_IMPORTS, firstChoice, followImports, isDoneIn, isUnderWay, jobLine, jobsOf, jobStayedBehind, keychainExplainer, kindsOf, overallProgress, overLimitLine, pendingProfile, progressLine, skippedKinds, startingChoice, targets, waitsForFile, type Browser, type CompletedImport, type Detected, type DetectedBrowser, type ImportFile, type Job, type JobResult, type KindId, type Pending, type Progress, type Source, type Target} from '../../setup/import.ts';
import {call, has, type Env} from '../env.ts';
import {Confirm, Dialog, moveBetweenRadios, Select, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {ImportFileField} from '../../setup/ImportFileField.tsx';
import {t} from '../../strings/t.ts';

export type ImportKind = 'bookmarks' | 'browser';
const TEXTS = {
  bookmarks: {title: t('Import bookmarks'), description: t('Choose a browser profile to import bookmarks from.'), preparing: t('Preparing your bookmarks...'), progress: (name: string | undefined) => (name ? t('Importing bookmarks from {1}', name) : t('Importing bookmarks')), done: t('Bookmarks imported.')},
  browser: {title: t('Import from another browser'), description: t('Bring your bookmarks, history, and other supported browser data into Aux.'), preparing: t('Preparing your browser data...'), progress: (name: string | undefined) => (name ? t('Importing from {1}', name) : t('Importing browser data')), done: t('Browser data imported.')},
} as const;

/** What a full import asks for: the browser's kinds without tabs, plus the two extras only when switched on. */
export const kindsFor = (kind: ImportKind, source: Source | undefined, extras: {searchEngine: boolean; tabs: boolean}): KindId[] =>
  kind === 'bookmarks' ? ['bookmarks'] : kindsOf(source).map(each => each.id).filter(id => (id === 'tabs' ? extras.tabs : id === 'searchEngine' ? extras.searchEngine : true));
/** The target chosen at first: for a full import the first not yet imported; for bookmarks the first detected. */
export const startingTarget = (kind: ImportKind, all: readonly Target[]): Target | undefined => (kind === 'browser' ? firstChoice(all) : (all.find(target => target.detected) ?? all[0]));
/** The profiles ticked at first in a browser: for a full import every one with data left; for bookmarks one, the
 * starting target where it is this browser's, else its detected one, else its first. */
export function startingProfiles(kind: ImportKind, browser: Browser | undefined, start?: Target): string[] {
  if (kind === 'browser') return startingChoice(browser).map(each => each.id);
  const one = browser?.targets.find(each => each.id === start?.id) ?? browser?.targets.find(each => each.detected) ?? browser?.targets[0];
  return one ? [one.id] : [];
}

export function ImportDialog({env, kind, onClose}: {env: Env; kind: ImportKind; onClose(): void}) {
  const importer = env.importer!;
  const texts = TEXTS[kind];
  const [found, setFound] = useState<{sources: Source[]; all: Browser[]}>();
  const [browserId, setBrowserId] = useState<string>();
  const [chosenIds, setChosenIds] = useState<string[]>([]);
  const [destination, setDestination] = useState<'merge' | 'group'>('merge');
  const [destinationTouched, setDestinationTouched] = useState(false);
  const [extras, setExtras] = useState({searchEngine: false, tabs: false});
  const [file, setFile] = useState<ImportFile>();
  const [explaining, setExplaining] = useState<{title: string; text: string}>();
  const [progress, setProgress] = useState<Progress | 'preparing'>();
  const [at, setAt] = useState(0);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [results, setResults] = useState<JobResult[]>([]);
  const isCurrent = useRef(true);
  const destinationLabelId = useId();
  useEffect(() => {
    void Promise.all([call<Source[]>(importer, 'getImportSources'), env.daemon.query('onboarding.detectBrowsers', {}).then(found => detectedOf(found as DetectedBrowser[]), () => [] as Detected[]), has(importer, 'getCompletedImports') ? call<(CompletedImport | string)[]>(importer, 'getCompletedImports') : Promise.resolve([])]).then(
      ([sources, detected, completed]) => {
        const every = targets(sources, detected, completed);
        const all = browsers(every);
        const start = startingTarget(kind, every);
        const browser = all.find(each => each.sourceId === start?.sourceId);
        const initialIds = startingProfiles(kind, browser, start);
        const initialChosen = browser?.targets.filter(each => initialIds.includes(each.id)) ?? [];
        setFound({sources, all});
        setBrowserId(browser?.sourceId);
        setChosenIds(initialIds);
        setDestination(kind === 'browser' ? defaultImportDestination(initialChosen, true) : 'merge');
        setDestinationTouched(false);
      },
      () => setFound({sources: [], all: []}),
    );
    return () => void (isCurrent.current = false);
  }, []);
  const browser = found?.all.find(each => each.sourceId === browserId);
  const chosen = browser?.targets.filter(each => chosenIds.includes(each.id)) ?? [];
  const first = chosen[0];
  const source = found?.sources.find(each => each.id === browserId);
  // A full import leaves out what every ticked profile brought over already; each profile's own job leaves out its own.
  const wanted = kindsFor(kind, source, extras).filter(id => kind === 'bookmarks' || !isDoneIn(id, chosen));
  // A bookmarks file, or Safari read where it keeps its bookmarks, brings bookmarks alone.
  const kinds = bringable(wanted, source, file);
  const fileImport = first?.kind === 'file' ? FILE_IMPORTS[first.sourceId.toLowerCase()] : undefined;
  // Safari's bookmarks come over without a file when Aux can read them; then the dialog keeps its own title.
  const asksForFile = fileImport !== undefined && !source?.readsBookmarks;
  const offers = (id: KindId) => !isDoneIn(id, chosen) && kindsOf(source).some(each => each.id === id);
  const profiles = browser?.targets.filter(each => each.kind === 'profile') ?? [];
  const importable = chosen.filter(each => kind === 'bookmarks' || !each.alreadyImported);
  const hasSeveral = importable.filter(each => each.kind === 'profile').length > 1;

  const pickDestination = (value: 'merge' | 'group') => {
    setDestination(value);
    setDestinationTouched(true);
  };

  const run = async (queue?: Job[]) => {
    setProgress('preparing');
    // Bookmarks can come over again; a full import passes what each profile has, so its job leaves that out.
    const pending: Pending = {sourceId: first!.sourceId, sourceName: first!.label, dataKinds: kinds, destination: kind === 'browser' && first?.kind === 'profile' ? destination : 'merge', ...(importable.some(each => each.kind === 'profile') ? {sourceProfiles: importable.map(each => (kind === 'bookmarks' ? {id: each.profileId!, name: each.description ?? each.label} : pendingProfile(each)))} : {})};
    const toRun = queue ?? jobsOf(pending);
    setJobs(toRun);
    setAt(0);
    if (!queue) setResults([]);
    let hasStarted = false;
    const ran = await followImports((method, parameter) => call(importer, method, parameter), pending, toRun, file, (reading, index) => ((hasStarted = true), setAt(index), setProgress(reading)), () => isCurrent.current, error => messageOf(error) || (hasStarted ? t('Browser import failed.') : t('Browser import could not be prepared.')));
    if (!isCurrent.current) return;
    const last = ran.at(-1)?.progress ?? {state: 'succeeded'};
    setAt(Math.max(0, ran.length - 1));
    setResults(before => [...before, ...ran]);
    setProgress(last);
    // A failure is said in the dialog's own pane, with Try again.
    if (last.state === 'succeeded') env.toaster.show({kind: 'success', title: texts.done});
  };
  const start = () => {
    if (!canImport) return;
    const explainer = keychainExplainer(first!.sourceId, first!.label, kinds, !env.isMac && navigator.platform.startsWith('Win'), hasEncryptedBookmarks(source, importable));
    return explainer ? setExplaining(explainer) : void run();
  };
  const isWorking = progress === 'preparing' || (typeof progress === 'object' && isUnderWay(progress));
  const result = typeof progress === 'object' && !isUnderWay(progress) ? progress : undefined;
  const leftBehind = results.filter(each => skippedKinds(each.progress).length);
  const messages = [...new Set(leftBehind.flatMap(each => (each.progress.skippedMessage ? [each.progress.skippedMessage] : [])))];
  const overLimit = result ? overLimitLine(results.reduce((sum, each) => sum + (each.progress.leftOutBookmarkCount ?? 0), 0)) : undefined;
  const canImport = importable.length > 0 && !waitsForFile(source, file) && kinds.length > 0;
  const share = typeof progress === 'object' ? overallProgress(progress, at, jobs.length) : undefined;
  const line = (text: string) => jobLine(text, jobs[at], at, jobs.length, hasSeveral);
  return (
    <>
      <Dialog
        title={asksForFile && !progress ? fileImport.title : texts.title}
        description={fileImport && !progress ? (source?.readsBookmarks && fileImport.direct ? fileImport.direct : fileImport.text) : texts.description}
        isOpen
        width={480}
        canDismiss={!isWorking}
        closesOnEscape={!isWorking}
        onClose={onClose}
        footer={
          result?.state === 'succeeded' ? (
            <button type="button" className="kit-button kit-button--default" onClick={onClose}>
              {t('Done')}
            </button>
          ) : result ? (
            <>
              <button type="button" className="kit-button kit-button--secondary" onClick={onClose}>
                {t('Close')}
              </button>
              {/* Try again resumes at the profile that stopped; those before it came over already. */}
              <button type="button" className="kit-button kit-button--default" onClick={() => void run(jobs.slice(at))}>
                {t('Try again')}
              </button>
            </>
          ) : (
            <>
              <button type="button" className="kit-button kit-button--secondary" disabled={isWorking} onClick={onClose}>
                {t('Cancel')}
              </button>
              <button type="button" className="kit-button kit-button--default" disabled={!canImport || isWorking} onClick={start}>
                {t('Import')}
              </button>
            </>
          )
        }
      >
        {progress ? (
          <div className="settings-import" role="status">
            <strong>{progress === 'preparing' ? texts.preparing : texts.progress(browser?.name)}</strong>
            {isWorking ? <progress className="settings-progress" aria-label={t('Importing')} {...(share !== undefined ? {value: share, max: 1} : {})} /> : null}
            {result?.state === 'succeeded' && leftBehind.length ? (
              [...leftBehind.flatMap(each => jobStayedBehind(each, hasSeveral) ?? []), ...messages].map(text => <span key={text}>{text}</span>)
            ) : (
              <span>{progress === 'preparing' ? '' : isUnderWay(progress) ? line(progressLine(progress)) : progress.state === 'cancelled' ? line(t('Import cancelled.')) : progress.state === 'failed' ? line(progress.errorMessage || t('Browser import failed.')) : t('Import complete.')}</span>
            )}
            {overLimit ? <span>{overLimit}</span> : null}
          </div>
        ) : (
          <div className="settings-form">
            <label className="settings-field">
              <span>{t('Import from')}</span>
              <Select
                label={t('Import from')}
                value={browserId}
                placeholder={found ? t('No browsers found') : t('Looking for browsers…')}
                isDisabled={!found?.all.length}
                options={(found?.all ?? []).map(each => ({value: each.sourceId, label: [each.name, each.targets.length === 1 && each.targets[0]!.kind === 'profile' ? each.targets[0]!.description : undefined, each.isImported ? t('Already imported') : each.targets[0]?.kind === 'file' && each.sourceId !== BOOKMARKS_FILE && !found?.sources.find(one => one.id === each.sourceId)?.readsBookmarks ? t('needs an export file') : undefined].filter(Boolean).join(' · '), isDisabled: kind === 'browser' && each.isImported}))}
                onChange={id => {
                  const next = found?.all.find(each => each.sourceId === id);
                  const nextIds = startingProfiles(kind, next);
                  const nextChosen = next?.targets.filter(each => nextIds.includes(each.id)) ?? [];
                  setBrowserId(id);
                  setChosenIds(nextIds);
                  setDestination(kind === 'browser' ? defaultImportDestination(nextChosen, true) : 'merge');
                  setDestinationTouched(false);
                  setFile(undefined);
                }}
              />
            </label>
            {/* Several profiles can come over in one import, each as its own job. */}
            {profiles.length > 1
              ? profiles.map(each => (
                  <label key={each.id} className="settings-row__line">
                    <span>{[each.description ?? each.label, kind === 'browser' && each.alreadyImported ? t('Already imported') : undefined].filter(Boolean).join(' · ')}</span>
                    <Switch
                      label={t('Import {1}', each.description ?? each.label)}
                      isOn={chosenIds.includes(each.id) && (kind === 'bookmarks' || !each.alreadyImported)}
                      isDisabled={kind === 'browser' && each.alreadyImported}
                      onChange={isOn => {
                        const nextIds = isOn ? profiles.filter(one => one.id === each.id || chosenIds.includes(one.id)).map(one => one.id) : chosenIds.filter(id => id !== each.id);
                        const nextChosen = browser?.targets.filter(one => nextIds.includes(one.id)) ?? [];
                        setChosenIds(nextIds);
                        if (kind === 'browser' && !destinationTouched && nextChosen.length) setDestination(defaultImportDestination(nextChosen, true));
                      }}
                    />
                  </label>
                ))
              : null}
            {fileImport ? <ImportFileField className="settings-field" label={fileImport.label} accepts={fileImport.accepts} file={file} note={fileNote(wanted, source, file)} onChange={setFile} /> : null}
            {kind === 'browser' && profiles.length > 0 ? (
              <div className="settings-field">
                <span id={destinationLabelId}>{t('Where its Spaces go')}</span>
                <div className="settings-options" role="radiogroup" aria-labelledby={destinationLabelId} onKeyDown={event => moveBetweenRadios(event, ['group', 'merge'] as const, destination, pickDestination)}>
                  {([
                    ['group', hasSeveral ? t('Keep each as its own Space group') : t('Keep as its own Space group'), t('Its sign-ins and extensions stay separate.')],
                    ['merge', t('Merge into your Spaces'), hasSeveral ? t('All imported profiles share the same sign-ins and cookies.') : t('Sign-ins join the ones you already have.')],
                  ] as const).map(([value, label, detail]) => (
                    <button key={value} type="button" role="radio" aria-checked={destination === value} tabIndex={destination === value ? 0 : -1} className="settings-option settings-option--choice" onClick={() => pickDestination(value)}>
                      <span>
                        <strong>{label}</strong>
                        <small>{detail}</small>
                      </span>
                      {destination === value ? <Check size={16} strokeWidth={1.75} aria-hidden /> : null}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            {kind === 'browser' && offers('searchEngine') ? (
              <label className="settings-row__line">
                <span>{t('Also use its default search engine')}</span>
                <Switch label={t('Also use its default search engine')} isOn={extras.searchEngine} onChange={searchEngine => setExtras({...extras, searchEngine})} />
              </label>
            ) : null}
            {kind === 'browser' && offers('tabs') ? (
              <label className="settings-row__line">
                <span>{t('Also open its tabs')}</span>
                <Switch label={t('Also open its tabs')} isOn={extras.tabs} onChange={tabs => setExtras({...extras, tabs})} />
              </label>
            ) : null}
          </div>
        )}
      </Dialog>
      <Confirm
        question={explaining && {title: explaining.title, description: explaining.text, action: t('I understand')}}
        isDestructive={false}
        onAnswer={isConfirmed => {
          setExplaining(undefined);
          if (isConfirmed) void run();
        }}
      />
    </>
  );
}
