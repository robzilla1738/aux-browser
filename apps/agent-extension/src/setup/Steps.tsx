import '../settings/settings.css';
import {providerName, type AvailableModel} from '../chat/composer/models.ts';
import {Bell, Check, ChevronRight, CircleCheck, KeyRound, LockKeyhole, Monitor, Palette, PersonStanding, SquareTerminal, Telescope, UsersRound} from 'lucide-react';
import {useEffect, useLayoutEffect, useRef, useState, type ReactNode} from 'react';
import {call, has} from '../settings/env.ts';
import {Confirm, Dialog, moveBetweenRadios, Skeleton, Why} from '../settings/kit/Kit.tsx';
import {applyTheme, asTheme, TAB_STYLES, TRANSPARENCIES, type TabStyle, type Transparency} from '../settings/pages/appearance.ts';
import {ConnectDialogs, GatewayPicker, type Current} from '../settings/pages/Connect.tsx';
import {KEY_PROVIDERS, LOCAL_SERVERS} from '../settings/pages/connect.ts';
import {cliRank} from '../settings/pages/models-page.ts';
import {miniPopupKeys} from '../settings/pages/MiniPopup.tsx';
import {KeysField} from '../settings/pages/KeysField.tsx';
import {shownKeys} from '../settings/pages/shortcuts.ts';
import {failureText, whenReachable} from '../chat/session/reach.ts';
import type {SetupEnv} from './env.ts';
import {BrowserMark} from './BrowserMark.tsx';
import {ImportFileField} from './ImportFileField.tsx';
import {StepPage} from './Frame.tsx';
import {SetupDialog} from './SetupDialog.tsx';
import {MarkTile, ProviderLogo} from '../kit/ProviderLogo.tsx';
import {CliSetupRow} from './CliSetup.tsx';
import {cliView, isConnected, type CliRow} from './clis.ts';
import {bringable, broughtSpaces, browsers, defaultImportDestination, fileKinds, fileNote, hasEncryptedBookmarks, canGoOn, detectedOf, dialogSteps, FILE_IMPORTS, followImports, isDoneIn, isUnderWay, jobLine, jobsOf, jobStayedBehind, keychainExplainer, kindsOf, overallProgress, overLimitLine, pendingProfile, progressLine, skippedKinds, spaceMark, startingChoice, startingKinds, targets, tiles, waitsForFile, type Browser, type CompletedImport, type Detected, type DetectedBrowser, type ImportFile, type JobResult, type KindId, type Pending, type Progress, type Source, type SpaceRow, type Target} from './import.ts';
import {canContinueRestore, canLeaveSync, forget, isRestoreOver, isRestoreSettled, RESTORE_ADVANCE_MS, RESTORE_POLL_MS, RECOVERY_STEP_KEY, RESTORED_KEY, restoreBar, restoreError, restoreHeading, restoreLines, restoreOf, SIGN_IN_KEY, whileRetrying, type DoneOptions, type FirstRestore, type Restore as RestoreState, type RestoreAccount} from './steps.ts';
import {t} from '../strings/t.ts';
import {WELCOME_KEY} from '../newtab/page-rules.ts';
import {syncFlagPatch} from '../settings/pages/account.ts';
import {accountSession} from '../platform/account-session.ts';
import {supportCheckout, supporterRef} from '../platform/service.ts';

export type StepProps = {env: SetupEnv; onNext(): void; onBack: (() => void) | undefined};
const account = async (env: SetupEnv) => ({accountId: (await env.daemon.binding()).accountId});
const PENDING_IMPORT_KEY = 'aux.setup.pending-import.v1';
const IMPORTED_SPACES_KEY = 'aux.setup.imported-spaces.v1';
/** The export file chosen for a file import (Safari's ZIP, Orion's HTML) waits here for the progress page: the two pages
 * are one document, and its bytes are not for the session's store. */
let pendingFile: ImportFile | undefined;

export function Welcome({env}: StepProps) {
  // The page is its words and its two ways on; the tile beside it brings the Aux mark in (Art.tsx).
  return (
    <StepPage hasMark={false} isCentred title={t('Meet Aux')} subtitle={t('The browser that does the work. Ask from any tab, and Aux handles it in its own tabs while you keep browsing.')} others={[{label: t('Sign in to sync'), onPress: () => (forget(env.storage), env.session.removeItem?.(RECOVERY_STEP_KEY), env.session.setItem(SIGN_IN_KEY, '1'), env.go('/auth/sign-in'))}]} wayOn={{label: t('Continue without an account'), onPress: () => (forget(env.storage), env.session.removeItem?.(SIGN_IN_KEY), env.session.removeItem?.(RECOVERY_STEP_KEY), env.go('/onboarding/import-browser'))}} />
  );
}

export function Restore({env, onNext, onBack}: StepProps) {
  const [restore, setRestore] = useState<RestoreState>();
  const [round, setRound] = useState(0);
  const [isRetrying, setRetrying] = useState(false);
  const [isTurningSyncOff, setTurningSyncOff] = useState(false);
  // A read that failed says nothing about the account or its restore: the step keeps what it showed and says why.
  const [readFailure, setReadFailure] = useState<string>();
  const firstUser = useRef<string | number | null>(null);
  const hasRead = useRef(false);
  // Only a restore seen under way on this visit moves on by itself when it ends: coming Back to a finished one stays.
  const wasUnderWay = useRef(false);
  const hasLeft = useRef(false);
  useEffect(() => {
    let isCurrent = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      let who: RestoreAccount | undefined, first: FirstRestore | undefined;
      try {
        const input = await account(env);
        who = (await env.daemon.query('accounts.get', input)) as RestoreAccount | undefined;
        if (who?.mode === 'cloud') first = ((await env.daemon.query('sync.overview', input)) as {firstRestore?: FirstRestore} | undefined)?.firstRestore;
      } catch (failure) {
        if (!isCurrent) return;
        setReadFailure(failureText(failure));
        return void (timer = setTimeout(() => void read(), RESTORE_POLL_MS));
      }
      if (!isCurrent) return;
      setReadFailure(undefined);
      const next = restoreOf(who, firstUser.current, first);
      if (who?.mode === 'cloud' && who.userId != null) firstUser.current ??= who.userId;
      const wasRead = next.error !== 'account-changed' && next.error !== 'could-not-start';
      hasRead.current ||= wasRead;
      wasUnderWay.current ||= wasRead && !isRestoreSettled(next);
      setRestore(next);
      if (!isRestoreSettled(next)) timer = setTimeout(() => void read(), RESTORE_POLL_MS);
    };
    void read();
    return () => ((isCurrent = false), clearTimeout(timer));
  }, [round]);
  // Retry: asks sync to run again when a restore was read (its pass can take as long as the restore), and reads again; an
  // account error stays until that read answers.
  const askAgain = () => {
    if (hasRead.current) {
      setRetrying(true);
      void account(env)
        .then(input => env.daemon.mutate('sync.trigger', input))
        .catch(() => {})
        .finally(() => (setRetrying(false), setRound(value => value + 1)));
    }
    setRound(value => value + 1);
  };
  const shown = restore && isRetrying ? whileRetrying(restore) : restore;
  const error = readFailure ?? restoreError(shown);
  const [title, subtitle] = restoreHeading(shown);
  const bar = restoreBar(shown);
  const lines = restoreLines(shown);
  const goOn = () => {
    if (hasLeft.current) return;
    hasLeft.current = true;
    env.storage.setItem(RESTORED_KEY, restore?.hasData ? '1' : '0');
    onNext();
  };
  const isOver = isRestoreOver(restore);
  useEffect(() => {
    if (!isOver || !wasUnderWay.current || isTurningSyncOff) return;
    const timer = setTimeout(goOn, RESTORE_ADVANCE_MS);
    return () => clearTimeout(timer);
  }, [isOver, isTurningSyncOff]);
  const withoutSync = async () => {
    // As Account's switch does: sync off, and only that field of `experimental` written. What was restored stays on this Mac.
    // Sync still on is no way on: the step stays, and says so. It is the step's one way on while it is on its way.
    if (hasLeft.current) return;
    hasLeft.current = true;
    setTurningSyncOff(true);
    try {
      await env.daemon.mutate('settings.patch', {...await account(env), key: 'experimental', patch: syncFlagPatch('sync', false)});
    } catch (error) {
      hasLeft.current = false;
      setTurningSyncOff(false);
      return env.toaster.show({kind: 'error', title: failureText(error, t('Could not turn sync off.'))});
    }
    env.storage.setItem(RESTORED_KEY, '0');
    onNext();
  };
  const leaving = canLeaveSync(shown);
  const leaveSync = {label: t('Continue without sync'), isSecondary: true, isDisabled: leaving.isDisabled || isTurningSyncOff, onPress: () => void withoutSync()};
  const canContinue = canContinueRestore(shown);
  return (
    <StepPage hasMark={false} title={title} subtitle={subtitle} onBack={onBack && (() => (forget(env.storage), onBack()))} others={canContinue && leaving.isOffered ? [leaveSync] : []} wayOn={canContinue ? {label: t('Continue'), onPress: goOn} : leaveSync}>
      <div className="setup-column setup-column--narrow">
        {bar ? <progress className="settings-progress" aria-label={t('Restoring your data')} {...bar} /> : null}
        {lines.length ? (
          <div className="setup-restore-lines">
            {lines.map(line => (
              <p key={line} className="setup-muted">
                {line}
              </p>
            ))}
          </div>
        ) : null}
        {error ? (
          <div className="setup-restore-error" role="alert">
            <p>{error}</p>
            <button type="button" className="kit-button kit-button--outline setup-button" disabled={isRetrying} onClick={askAgain}>
              {t('Retry')}
            </button>
          </div>
        ) : null}
      </div>
    </StepPage>
  );
}


function ImportDialog({env, all, sources, start, fromOthers, onClose, onStart}: {env: SetupEnv; all: Browser[]; sources: Source[]; start: Browser | undefined; fromOthers: boolean; onClose(): void; onStart(pending: Pending, file: ImportFile | undefined): void}) {
  const [browser, setBrowser] = useState(start);
  const steps = dialogSteps(fromOthers, browser);
  const [at, setAt] = useState(0);
  const step = steps[Math.min(at, steps.length - 1)]!;
  // Every profile with data left starts ticked: several can come over in one import, one job each.
  const [chosenIds, setChosenIds] = useState<string[]>(() => startingChoice(start).map(each => each.id));
  const chosen = browser?.targets.filter(each => chosenIds.includes(each.id)) ?? [];
  const first = chosen[0];
  const source = sources.find(each => each.id === browser?.sourceId);
  const [kinds, setKinds] = useState<KindId[]>(() => startingKinds(source, chosen));
  const [destination, setDestination] = useState<'merge' | 'group'>(() => defaultImportDestination(startingChoice(start), false));
  const [destinationTouched, setDestinationTouched] = useState(false);
  const [explaining, setExplaining] = useState<{title: string; text: string}>();
  const [file, setFile] = useState<ImportFile>();
  const chooseBrowser = (nextBrowser: Browser) => {
    const next = startingChoice(nextBrowser);
    setBrowser(nextBrowser);
    setChosenIds(next.map(one => one.id));
    setKinds(startingKinds(sources.find(each => each.id === nextBrowser.sourceId), next));
    setDestination(defaultImportDestination(next, false));
    setDestinationTouched(false);
    setFile(undefined);
  };
  const toggle = (target: Target) => {
    const nextIds = chosenIds.includes(target.id) ? chosenIds.filter(id => id !== target.id) : browser!.targets.filter(each => each.id === target.id || chosenIds.includes(each.id)).map(each => each.id);
    const next = browser?.targets.filter(each => nextIds.includes(each.id)) ?? [];
    setChosenIds(nextIds);
    setKinds(startingKinds(source, next));
    if (!destinationTouched && next.length) setDestination(defaultImportDestination(next, false));
    setFile(undefined);
  };
  const pickDestination = (value: 'merge' | 'group') => {
    setDestination(value);
    setDestinationTouched(true);
  };
  const fileImport = first?.kind === 'file' ? FILE_IMPORTS[first.sourceId.toLowerCase()] : undefined;
  // Safari's bookmarks come over without a file when Aux can read them; then the dialog keeps its own title.
  const asksForFile = fileImport !== undefined && !source?.readsBookmarks;
  // A bookmarks file, or Safari read where it keeps its bookmarks, brings bookmarks alone.
  const limit = fileKinds(source, file);
  const toBring = bringable(kinds, source, file);
  const profiles = chosen.filter(each => each.kind === 'profile' && !each.alreadyImported);
  const pending = (): Pending => ({sourceId: first!.sourceId, sourceName: first!.label, dataKinds: toBring, destination, ...(profiles.length ? {sourceProfiles: profiles.map(pendingProfile)} : {}), ...(file ? {fileName: file.fileName} : {})});
  const next = () => {
    if (step !== 'data') return setAt(at + 1);
    // One explainer for the whole import: macOS asks about the browser's storage once, whichever profiles come over.
    const explainer = keychainExplainer(first!.sourceId, first!.label, toBring, env.isWindows, hasEncryptedBookmarks(source, chosen));
    if (explainer) return setExplaining(explainer);
    onStart(pending(), file);
  };
  const row = (key: string, label: string, detail: string | undefined, isChosen: boolean, isDisabled: boolean, onPress: () => void, icon?: ReactNode, role?: 'checkbox') => (
    <button key={key} type="button" className="setup-choice" {...(role ? {role, 'aria-checked': isChosen} : {'aria-pressed': isChosen})} disabled={isDisabled} onClick={onPress}>
      {icon}
      <span>
        {label}
        {detail ? <small>{detail}</small> : null}
      </span>
      {isChosen ? <Check size={16} strokeWidth={1.75} aria-hidden /> : null}
    </button>
  );
  return (
    <Dialog
      title={asksForFile ? fileImport.title : step === 'browser' ? t('Import from your browser') : step === 'profile' ? t('Which profiles to import?') : t('What to bring over')}
      {...(fileImport ? {description: source?.readsBookmarks && fileImport.direct ? fileImport.direct : fileImport.text} : {})}
      isOpen
      onClose={onClose}
      width={480}
      footer={
        <>
          {at > 0 ? (
            <button type="button" className="kit-button kit-button--outline setup-button settings-form__left" onClick={() => setAt(at - 1)}>
              {t('Back')}
            </button>
          ) : null}
          <button type="button" className="kit-button kit-button--secondary setup-button" onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default setup-button" disabled={!canGoOn(step, chosen, toBring) || (step === 'data' && waitsForFile(source, file))} onClick={next}>
            {step === 'data' ? t('Import') : t('Next')}
          </button>
        </>
      }
    >
      <div className="setup-choices">
        {step === 'browser' ? all.map(each => row(each.sourceId, each.name, each.isImported ? t('Already imported') : undefined, each.sourceId === browser?.sourceId, each.isImported, () => chooseBrowser(each), <BrowserMark id={each.sourceId} name={each.name} icon={each.icon} size={32} />)) : null}
        {step === 'profile' ? <span className="setup-choices__mark"><BrowserMark id={browser!.sourceId} name={browser!.name} icon={browser!.icon} size={48} /></span> : null}
        {step === 'profile' ? browser!.targets.map(each => row(each.id, each.description ?? each.label, each.alreadyImported ? t('Already imported') : undefined, chosenIds.includes(each.id) && !each.alreadyImported, each.alreadyImported, () => toggle(each), undefined, 'checkbox')) : null}
        {step === 'data' && fileImport ? <ImportFileField className="setup-file" label={fileImport.label} accepts={fileImport.accepts} file={file} note={fileNote(kinds, source, file)} onChange={setFile} /> : null}
        {step === 'data'
          ? kindsOf(source).map(kind => (
              <label key={kind.id} className="setup-check">
                <input type="checkbox" checked={toBring.includes(kind.id)} disabled={isDoneIn(kind.id, chosen) || (limit !== undefined && !limit.includes(kind.id))} onChange={event => setKinds(event.target.checked ? [...kinds, kind.id] : kinds.filter(id => id !== kind.id))} />
                {kind.label}
                {isDoneIn(kind.id, chosen) ? <small>{t('Already imported')}</small> : null}
              </label>
            ))
          : null}
        {step === 'data' && first?.kind === 'profile' ? (
          <div className="setup-radios" role="radiogroup" aria-label={t('Where its Spaces go')} onKeyDown={event => moveBetweenRadios(event, ['merge', 'group'] as const, destination, pickDestination)}>
            {([
              ['merge', t('Merge into your Spaces'), profiles.length > 1 ? t('All imported profiles share the same sign-ins and cookies.') : t('Sign-ins join the ones you already have.')],
              ['group', profiles.length > 1 ? t('Keep each as its own Space group') : t('Keep as its own Space group'), t('Its sign-ins and extensions stay separate.')],
            ] as const).map(([value, label, detail]) => (
              <button key={value} type="button" role="radio" aria-checked={destination === value} tabIndex={destination === value ? 0 : -1} className="setup-choice" onClick={() => pickDestination(value)}>
                <span>
                  {label}
                  <small>{detail}</small>
                </span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <Confirm
        question={explaining ? {title: explaining.title, description: explaining.text, action: t('I understand')} : undefined}
        isDestructive={false}
        onAnswer={isConfirmed => {
          setExplaining(undefined);
          if (isConfirmed) onStart(pending(), file);
        }}
      />
    </Dialog>
  );
}

export function ImportBrowser({env, onNext, onBack}: StepProps) {
  const [found, setFound] = useState<{sources: Source[]; all: Browser[]}>();
  const [choosing, setChoosing] = useState<{browser: Browser | undefined; fromOthers: boolean}>();
  useEffect(() => {
    const importer = env.importer;
    if (!has(importer, 'getImportSources')) return setFound({sources: [], all: []});
    // The sources, the daemon's detected browsers and the completed imports, read together.
    void Promise.all([call<Source[]>(importer, 'getImportSources'), env.daemon.query('onboarding.detectBrowsers', {}).then(found => detectedOf(found as DetectedBrowser[]), () => [] as Detected[]), has(importer, 'getCompletedImports') ? call<(CompletedImport | string)[]>(importer, 'getCompletedImports') : []]).then(([sources, detected, completed]) => setFound({sources, all: browsers(targets(sources, detected, completed))}), () => setFound({sources: [], all: []}));
  }, [env]);
  const {shown, others} = tiles(found?.all ?? []);
  const [chosen, setChosen] = useState<string>();
  const current = found?.all.find(browser => browser.sourceId === chosen && !browser.isImported) ?? found?.all.find(browser => !browser.isImported);
  const start = (pending: Pending, file: ImportFile | undefined) => ((pendingFile = file), env.session.setItem(PENDING_IMPORT_KEY, JSON.stringify(pending)), env.go('/onboarding/import-browser/progress'));
  return (
    <StepPage hasMark={false} title={t('Bring your browser with you')} subtitle={t('Your bookmarks, history, tabs and sign-ins come over, so Aux feels like home from the first tab.')} onBack={onBack} others={[{label: t('Skip'), onPress: onNext}]} wayOn={{label: t('Next'), isDisabled: !current, onPress: () => setChoosing({browser: current, fromOthers: false})}}>
      {!found ? (
        <div className="setup-tiles" aria-busy>
          {[0, 1, 2, 3].map(tile => (
            <Skeleton key={tile} width="100%" height={72} radius="calc(20px * var(--aux-corner-extent))" />
          ))}
        </div>
      ) : !found.all.length ? (
        <p className="setup-muted">{t('No other browsers found on this Mac. Skip this step; you can import later in Settings › General.')}</p>
      ) : (
        <div className="setup-tiles">
          {shown.map(browser => (
            <button key={browser.sourceId} type="button" role="radio" aria-checked={current?.sourceId === browser.sourceId} className="setup-tile" disabled={browser.isImported} onClick={() => setChosen(browser.sourceId)}>
              {current?.sourceId === browser.sourceId ? <CircleCheck className="setup-tile__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
              <BrowserMark id={browser.sourceId} name={browser.name} icon={browser.icon} size={40} />
              {browser.name}
              {browser.isImported ? <small>{t('Already imported')}</small> : null}
            </button>
          ))}
          {others.length ? (
            <button type="button" className="setup-tile" onClick={() => setChoosing({browser: others.find(browser => !browser.isImported), fromOthers: true})}>
              <span className="setup-tile__letter" aria-hidden>
                +{others.length}
              </span>
              {t('Others')}
            </button>
          ) : null}
        </div>
      )}
      {choosing ? <ImportDialog env={env} all={choosing.fromOthers ? others : found!.all} sources={found!.sources} start={choosing.browser} fromOthers={choosing.fromOthers} onClose={() => setChoosing(undefined)} onStart={start} /> : null}
    </StepPage>
  );
}

export function ImportProgress({env, onNext}: StepProps) {
  const pending = JSON.parse(env.session.getItem(PENDING_IMPORT_KEY) ?? 'null') as Pending | null;
  const hasSeveral = (pending?.sourceProfiles?.length ?? 0) > 1;
  // The jobs still to run: all of them at first; after a failure, the failed one and those after it; after a partial
  // import, only what each profile left behind.
  const [queue, setQueue] = useState(() => (pending ? jobsOf(pending) : []));
  const [at, setAt] = useState(0);
  const [progress, setProgress] = useState<Progress>({state: 'queued'});
  const [isOver, setOver] = useState(false);
  const [leftBehind, setLeftBehind] = useState<JobResult[]>([]);
  const [leftOut, setLeftOut] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const backToTiles = () => ((pendingFile = undefined), env.go('/onboarding/import-browser', undefined, 'replace'));
  const importer = env.importer;
  useEffect(() => {
    // Without the importer, with nothing pending, or with a file import whose file went with a reload, the page returns to the tiles.
    if (!pending || !has(importer, 'startImport', 'getImportProgress') || (pending.fileName && !pendingFile)) return backToTiles();
    let isCurrent = true;
    setOver(false);
    setAt(0);
    setProgress({state: 'queued'});
    void followImports((method, parameter) => call(importer, method, parameter), pending, queue, pendingFile, (reading, index) => (setAt(index), setProgress(reading)), () => isCurrent, error => failureText(error, '')).then(results => {
      if (!isCurrent) return;
      // Every chosen profile had already brought over what was ticked: nothing ran, and nothing is missing.
      if (!results.length) return (setProgress({state: 'succeeded'}), setOver(true));
      const last = results.at(-1)!;
      setAt(results.length - 1);
      setProgress(last.progress);
      setLeftBehind(before => [...before, ...results.filter(result => skippedKinds(result.progress).length)]);
      setLeftOut(before => before + results.reduce((sum, result) => sum + (result.progress.leftOutBookmarkCount ?? 0), 0));
      if (broughtSpaces(results)) env.session.setItem(IMPORTED_SPACES_KEY, '1');
      setOver(true);
    });
    return () => void (isCurrent = false);
  }, [attempt]);
  const isStopped = isOver && progress.state !== 'succeeded';
  const isPartial = isOver && !isStopped && leftBehind.length > 0;
  const hasLeftOut = isOver && !isStopped && leftOut > 0;
  const goOn = () => ((pendingFile = undefined), env.session.removeItem(PENDING_IMPORT_KEY), onNext());
  // Success with nothing left behind or past the bookmark limit moves on by itself.
  useEffect(() => void (isOver && !isStopped && !leftBehind.length && leftOut === 0 ? goOn() : undefined), [isOver, isStopped, leftBehind.length, leftOut]);
  // Try again resumes at the job that stopped; the profiles before it came over already.
  const tryAgain = () => (setQueue(queue.slice(at)), setAttempt(attempt + 1));
  const retrySkipped = () => (setQueue(leftBehind.map(result => ({...result.job, kinds: skippedKinds(result.progress)}))), setLeftBehind([]), setLeftOut(0), setAttempt(attempt + 1));
  const cancel = () => void call(importer!, 'cancelImport', progress.jobId).catch(error => setProgress({state: 'failed', errorMessage: failureText(error, '')}));
  const isWorking = !isOver;
  const share = overallProgress(progress, at, queue.length);
  const messages = [...new Set(leftBehind.flatMap(result => (result.progress.skippedMessage ? [result.progress.skippedMessage] : [])))];
  const lines = isWorking ? [jobLine(progressLine(progress), queue[at], at, queue.length, hasSeveral)] : isPartial ? [...leftBehind.flatMap(result => jobStayedBehind(result, hasSeveral) ?? []), ...messages] : progress.state === 'cancelled' ? [jobLine(t('Import cancelled.'), queue[at], at, queue.length, hasSeveral)] : progress.state === 'failed' ? [] : [t('Import complete.')];
  const overLimit = isOver ? overLimitLine(leftOut) : undefined;
  return (
    <StepPage
      hasMark={false}
     
      title={t('Importing from {1}', pending?.sourceName ?? 'your browser')}
      onBack={isStopped ? backToTiles : undefined}
      others={isPartial ? [{label: t('Retry what was skipped'), onPress: retrySkipped}] : isWorking && isUnderWay(progress) && progress.jobId && has(importer, 'cancelImport') ? [{label: t('Cancel'), onPress: cancel}] : []}
      wayOn={isPartial || hasLeftOut ? {label: t('Next'), onPress: goOn} : isStopped ? {label: t('Try again'), onPress: tryAgain} : undefined}
    >
      <div className="setup-column setup-column--narrow" role="status" data-over={(isOver && (isPartial || hasLeftOut || isStopped)) || undefined}>
        {isWorking ? <progress className="settings-progress" aria-label={t('Importing')} {...(share !== undefined ? {value: share, max: 1} : {})} /> : null}
        {lines.length ? lines.map(line => <p key={line} className="setup-muted">{line}</p>) : <p className="setup-muted" />}
        {overLimit ? <p className="setup-muted">{overLimit}</p> : null}
        {progress.state === 'failed' && isStopped ? (
          <p className="setup-error" role="alert">
            {jobLine(progress.errorMessage || t('Browser import failed.'), queue[at], at, queue.length, hasSeveral)}
          </p>
        ) : null}
      </div>
    </StepPage>
  );
}

export {Passwords} from './Passwords.tsx';

/** A control's box in the page, as the browser opens a popover under it. */
const controlBox = (control: Element) => {
  const {x, y, width, height} = control.getBoundingClientRect();
  return {x, y, width, height};
};

/** The Spaces as chips in at most two rows; those past them fold into one "+N" chip, so the step never scrolls. */
function SpaceChips({spaces}: {spaces: readonly SpaceRow[]}) {
  const list = useRef<HTMLUListElement>(null);
  const [shown, setShown] = useState(spaces.length);
  // A wider or narrower window starts from all of them again.
  useEffect(() => {
    const again = () => setShown(spaces.length);
    window.addEventListener('resize', again);
    return () => window.removeEventListener('resize', again);
  }, [spaces]);
  // Measured before paint: what reaches a third row folds into the "+N" chip, one more each time that chip wraps.
  useLayoutEffect(() => {
    const items = [...(list.current?.children ?? [])] as HTMLElement[];
    const rows = [...new Set(items.map(item => item.offsetTop))].sort((a, b) => a - b);
    if (rows.length <= 2 || shown === 0) return;
    const third = items.findIndex(item => item.offsetTop > rows[1]!);
    setShown(Math.max(0, Math.min(shown, third) - 1));
  });
  const rest = spaces.slice(shown);
  return (
    <ul ref={list} aria-labelledby="setup-your-spaces">
      {spaces.slice(0, shown).map(space => {
        const mark = spaceMark(space);
        return (
          <li key={space.id}>
            {'emoji' in mark ? <span className="setup-agent__emoji" aria-hidden>{mark.emoji}</span> : <span className="setup-agent__dot" style={mark.color ? {background: mark.color} : undefined} aria-hidden />}
            <span>{space.name}</span>
          </li>
        );
      })}
      {rest.length ? <li title={rest.map(space => space.name).join(', ')}>+{rest.length}</li> : null}
    </ul>
  );
}

/** Make it yours: one card with the theme's row, whose button opens the browser's theme picker under itself. The colour
 * scheme, the tab style and the app icon are Done's Customize appearance. The agent is Aux, with no name to set. */
export function MakeItYours({env, onNext, onBack}: StepProps) {
  const {prefs, toaster} = env;
  // After an import that brought Spaces over, they show as chips under the theme's row, each in its own color.
  const [spaces, setSpaces] = useState<SpaceRow[]>([]);
  useEffect(() => {
    if (env.session.getItem(IMPORTED_SPACES_KEY) !== '1' || !has(prefs, 'getOrganizationSettings')) return;
    let isCurrent = true;
    void call<{spaces?: SpaceRow[]}>(prefs, 'getOrganizationSettings').then(reply => (isCurrent ? setSpaces([...(reply?.spaces ?? [])].sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity))) : undefined), () => {});
    return () => void (isCurrent = false);
  }, [prefs]);
  return (
    <StepPage hasMark={false} title={t('Make it yours')} subtitle={spaces.length ? t('Choose how Aux looks. Your imported Spaces keep their own colors.') : t('Choose how Aux looks.')} onBack={onBack} wayOn={{label: t('Next'), onPress: onNext}}>
      <div className="setup-agent">
        <div className="setup-agent__row setup-agent__theme">
          <span>
            {t('Theme')}
            <small>{t('Colors, window style and material')}</small>
          </span>
          <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={!has(prefs, 'openThemePicker')} onClick={event => void call(prefs!, 'openThemePicker', undefined, controlBox(event.currentTarget)).catch(() => toaster.show({kind: 'error', title: t('Couldn’t open the theme picker.')}))}>
            {t('Choose…')}
          </button>
        </div>
        {spaces.length ? (
          <div className="setup-agent__row setup-agent__spaces">
            <span id="setup-your-spaces">{t('Your Spaces')}</span>
            <SpaceChips spaces={spaces} />
          </div>
        ) : null}
      </div>
    </StepPage>
  );
}

type MacAccess = {available?: boolean; accessibility?: boolean; screenRecording?: boolean; added?: string[]; names?: {accessibility: string; screenRecording: string}};
const PERMISSIONS_POLL_MS = 1_200;

/** Aux's own rows, one per macOS permission, each with its own Allow. Nothing here is required. */
export function Permissions({env, onNext, onBack}: StepProps) {
  const {prefs, daemon} = env;
  const [access, setAccess] = useState<MacAccess>();
  const [notifications, setNotifications] = useState<string>();
  const [isBusy, setBusy] = useState(false);
  useEffect(() => {
    let isCurrent = true;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      clearTimeout(timer);
      if (has(prefs, 'getSystemNotificationStatus')) void call<string>(prefs, 'getSystemNotificationStatus').then(status => (isCurrent ? setNotifications(status) : undefined), () => {});
      const next = (await account(env).then(input => daemon.query('chats.macAccess', {...input, setup: true})).catch(() => undefined)) as MacAccess | undefined;
      if (!isCurrent) return;
      if (next) setAccess(next);
      if (!document.hidden) timer = setTimeout(load, PERMISSIONS_POLL_MS);
    };
    void load();
    // Coming back from System Settings is the moment an answer changes.
    const again = () => (document.hidden ? undefined : void load());
    document.addEventListener('visibilitychange', again);
    window.addEventListener('focus', again);
    return () => {
      isCurrent = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', again);
      window.removeEventListener('focus', again);
    };
  }, []);
  const allow = async (permission: 'accessibility' | 'screenRecording') => {
    setBusy(true);
    await account(env)
      .then(input => daemon.mutate('chats.macAllow', {...input, permission, setup: true}))
      .then(next => (next ? setAccess(next as MacAccess) : undefined), () => {});
    setBusy(false);
  };
  const mac = access?.available ? access : undefined;
  const ICON = {accessibility: PersonStanding, screenRecording: Monitor, notifications: Bell} as const;
  const row = (key: keyof typeof ICON, title: string, detail: string, isAllowed: boolean, isAdded: boolean, onAllow: () => void) => (
    <li key={key}>
      {(() => {
        const Icon = ICON[key];
        return <Icon className="setup-permissions__icon" size={20} strokeWidth={1.75} aria-hidden />;
      })()}
      <span>
        {title}
        <small>{isAdded && !isAllowed ? t('In the list. macOS turns it on the next time your agent works on your Mac.') : detail}</small>
      </span>
      {isAllowed || isAdded ? (
        <span className="setup-muted setup-muted--small">{isAllowed ? t('Allowed') : t('Added')}</span>
      ) : (
        <button type="button" className="kit-button kit-button--default kit-button--sm" aria-label={t('Allow {1}', title)} disabled={isBusy} onClick={onAllow}>
          {t('Allow')}
        </button>
      )}
    </li>
  );
  const rows = [
    ...(mac
      ? [
          row('accessibility', mac.names?.accessibility ?? t('Accessibility'), t('Lets your agent read and control Mac apps'), mac.accessibility === true, mac.added?.includes('accessibility') === true, () => void allow('accessibility')),
          row('screenRecording', mac.names?.screenRecording ?? t('Screen Recording'), t('Lets your agent see the window it works in'), mac.screenRecording === true, mac.added?.includes('screenRecording') === true, () => void allow('screenRecording')),
        ]
      : []),
    ...(notifications ? [row('notifications', t('Notifications'), t('Tells you when a chat finishes or needs you'), notifications === 'granted', false, () => void call<string>(prefs!, 'requestSystemNotifications').then(setNotifications, () => {}))] : []),
  ];
  return (
    <StepPage hasMark={false} title={t('Let Aux work on your Mac')} subtitle={t('Allow what you’d like your agent to use. You can change any of it later in System Settings.')} onBack={onBack} wayOn={{label: t('Next'), onPress: onNext}}>
      <div className="setup-column">
        {rows.length ? (
          <ul className="setup-permissions" aria-label={t('macOS permissions')}>
            {rows}
          </ul>
        ) : (
          <p className="setup-muted setup-muted--small" role="status">
            {t('Getting your agent ready…')}
          </p>
        )}
      </div>
    </StepPage>
  );
}

type Agent = CliRow & {id: string; name: string};
const FEATURED = [{id: 'openai-codex', name: 'ChatGPT'}, {id: 'claude-code', name: 'Claude'}] as const;
const KEY = 'api-key';
/* See THIRD_PARTY.md for applicable source credits. */
const agentName = (row: CliRow): string => (row.providerId === 'droid-cli' ? 'Droid' : providerName(row.providerId) !== row.providerId ? providerName(row.providerId) : row.label ?? row.name ?? row.providerId);
/** The agents in the catalogue's order, which Settings › Models also keeps: Claude, ChatGPT, Cursor, Grok Build, OpenCode CLI,
 * Muse Code, Droid, fx, Pi, then the rest, Custom agents last (the host capture). */
const agentsOf = (status: {rows?: Record<string, CliRow>} | undefined): Agent[] =>
  Object.values(status?.rows ?? {}).filter(row => row.providerId !== 'aux').sort((a, b) => cliRank(a.providerId) - cliRank(b.providerId) || Number(a.providerId === 'local-agent-cli') - Number(b.providerId === 'local-agent-cli')).map(row => ({
    ...row, id: row.providerId, name: agentName(row),
  }));
export function modelRows(agents: readonly Agent[]): {list: string[]; more: string[]} {
  const ranked = [...agents].sort((a, b) => cliRank(a.id) - cliRank(b.id));
  const ready = ranked.filter(isConnected).map(agent => agent.id);
  const featured = FEATURED.map(each => each.id).filter(id => !ready.includes(id));
  const installed = ranked.filter(agent => !isConnected(agent) && (agent.state === 'signed-out' || agent.state === 'ready') && !featured.includes(agent.id as never)).map(agent => agent.id);
  const list = [...ready, KEY, ...featured, ...installed];
  return {list, more: [...agents.map(agent => agent.id).filter(id => !list.includes(id)), KEY]};
}
async function setDefault(env: SetupEnv, providerId: string, acceptUnverified: boolean) {
  const input = await account(env);
  const inventory = (await env.daemon.query('models.listSettingsInventory', input)) as {availableModels?: (AvailableModel & {defaultThinkingLevel?: string})[]; visibleModelIdsByProvider?: Record<string, string[]>; connectedProviders?: {providerId: string; verification?: string}[]};
  const verification = inventory.connectedProviders?.find(row => row.providerId === providerId)?.verification;
  if (verification === 'unconfirmed' && !acceptUnverified) return 'unconfirmed';
  const models = (inventory.availableModels ?? []).filter(model => model.provider === providerId);
  const order = inventory.visibleModelIdsByProvider?.[providerId];
  const best = (order ? order.map(id => models.find(model => model.id === id)).find(Boolean) : undefined) ?? models[0];
  if (!best) return 'empty';
  const levels = best.availableThinkingLevels ?? [];
  const thinkingLevel = best.defaultThinkingLevel ?? (levels.includes('medium') || !levels.length ? 'medium' : levels[0]!);
  await env.daemon.mutate('settings.set', {...input, key: 'defaultModel', value: {provider: providerId, modelId: best.id, thinkingLevel, fastMode: false}});
  return 'saved';
}

export function Models({env, onNext, onBack}: StepProps) {
  const [agents, setAgents] = useState<Agent[]>();
  const [accountId, setAccountId] = useState<number>();
  /** The rows in the order they first showed, and agents added from More options after them: a row that connects stays put. */
  const [order, setOrder] = useState<string[]>([]);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set([KEY]));
  const hasPicked = useRef(false);
  const [dialog, setDialog] = useState<'more' | 'keys'>();
  const [connecting, setConnecting] = useState<Current>();
  const [gateway, setGateway] = useState<string>();
  const [pending, setPending] = useState<{providerId: string; reason: 'unconfirmed' | 'empty' | 'failed'}>();
  /** What the open dialog's own action last said went wrong; gone with the dialog. */
  const [failure, setFailure] = useState<string>();
  useEffect(() => void setFailure(undefined), [dialog, pending]);
  const [isBusy, setBusy] = useState(false);
  // The list waits, as rows of their size, until the daemon answers: asked again every 2 s while it is not up yet. An
  // answer that is a failure shows the list without local agents.
  useEffect(() => {
    let isCurrent = true;
    void whenReachable(async () => {
      const input = await account(env);
      return {input, status: await env.daemon.query('models.providerCliStatus', input)};
    }, (run, ms) => void (isCurrent && setTimeout(run, ms)))
      .then(
        ({input, status}) => {
          if (!isCurrent) return;
          const found = agentsOf(status as {rows?: Record<string, CliRow>});
          setAccountId(input.accountId);
          setAgents(found);
          setOrder(modelRows(found).list);
          // The first ready agent is ticked in place of the API key, unless the person already ticked a row.
          const ready = found.find(isConnected);
          if (ready && !hasPicked.current) setChosen(new Set([ready.id]));
        },
        () => void (isCurrent && (setAgents([]), setOrder(modelRows([]).list))),
      );
    return () => void (isCurrent = false);
  }, [env]);
  const toggle = (id: string) => {
    hasPicked.current = true;
    setChosen(previous => {
      const next = new Set(previous);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  };
  const add = (id: string) => ((hasPicked.current = true), setChosen(previous => new Set(previous).add(id)));
  /** An agent's row checked again by its terminal: the list follows, and one that has just connected is ticked, as the
   * person set it up to use it. */
  const updated = (row: CliRow) => {
    const [agent] = agentsOf({rows: {[row.providerId]: row}});
    if (!agent) return;
    const wasConnected = agents?.some(each => each.id === agent.id && isConnected(each));
    setAgents(previous => (previous ?? []).map(each => (each.id === agent.id ? agent : each)).concat(previous?.some(each => each.id === agent.id) ? [] : [agent]));
    if (isConnected(agent) && !wasConnected) add(agent.id);
  };
  const finish = async (providerId: string, acceptUnverified = false) => {
    try {
      const result = await setDefault(env, providerId, acceptUnverified);
      if (result === 'saved') return onNext();
      if (result === 'empty' && (providerId === 'vercel-ai-gateway' || providerId === 'cloudflare-ai-gateway')) {
        setPending(undefined);
        return setGateway(providerId);
      }
      setPending({providerId, reason: result});
    } catch {
      setPending({providerId, reason: 'failed'});
    }
  };
  const retrySaved = async () => {
    if (!pending) return;
    setBusy(true);
    setFailure(undefined);
    try {
      if (pending.reason !== 'failed') await env.daemon.mutate('models.refreshProvider', {...await account(env), providerId: pending.providerId});
      await finish(pending.providerId);
    } catch (error) {
      setFailure(failureText(error, t('Could not refresh models')));
    } finally {
      setBusy(false);
    }
  };
  /** The ticked agents in the list's order: the first is the default's. */
  const tickedAgents = (agents ?? []).filter(agent => isConnected(agent) && chosen.has(agent.id)).sort((a, b) => cliRank(a.id) - cliRank(b.id));
  /** Exactly the ticked agents on, the other ready ones off (`providerCliTurnOff`: Aux stops using them, and their sign-in
   * and any saved key stay). Run only once nothing else is to be connected, so a dialog cancelled on the way changes nothing. */
  const applyAgents = async (): Promise<boolean> => {
    try {
      const input = await account(env);
      for (const agent of agents ?? [])
        if (isConnected(agent)) await env.daemon.mutate(chosen.has(agent.id) ? 'models.providerCliTurnOn' : 'models.providerCliTurnOff', {...input, providerId: agent.id});
      return true;
    } catch {
      env.toaster.show({kind: 'error', title: t('Couldn’t change every agent you chose. You can finish in Settings › Models.')});
      return false;
    }
  };
  // With the API key ticked, its providers open first, and the agents change only once a key is saved.
  // Busy until the step has moved on: a second press would write the default again and go on twice.
  const connect = async () => {
    if (chosen.has(KEY)) return setDialog('keys');
    setBusy(true);
    try {
      if ((await applyAgents()) && tickedAgents[0]) await finish(tickedAgents[0].id);
    } finally {
      setBusy(false);
    }
  };
  /** A provider connected through a dialog (a key, or Ollama or LM Studio from More options): the agents change then, and
   * the default is the first agent the person ticked themselves, else the provider just connected. */
  const providerSaved = async (providerId: string) => {
    setBusy(true);
    try {
      if (await applyAgents()) await finish((hasPicked.current ? tickedAgents[0]?.id : undefined) ?? providerId);
    } finally {
      setBusy(false);
    }
  };
  const agentOf = (id: string): Agent => agents?.find(agent => agent.id === id) ?? {id, providerId: id, name: FEATURED.find(each => each.id === id)?.name ?? id};
  const isChoice = (id: string) => id === KEY || isConnected(agentOf(id));
  /** Another agent chosen in More options: a connected one is ticked; one not connected yet joins the list to set up. */
  const pick = (id: string) => {
    setDialog(undefined);
    if (isChoice(id)) add(id);
    setOrder(previous => (previous.includes(id) ? previous : [...previous, id]));
  };
  const keyMark = (size: number) => <MarkTile size={size} icon={KeyRound} />;
  const row = (id: string) => {
    const agent = id === KEY ? undefined : agentOf(id);
    if (agent && !isConnected(agent))
      return accountId === undefined ? null : <CliSetupRow key={id} env={env} accountId={accountId} row={agent} name={agent.name} onRow={updated} />;
    return (
      <button key={id} type="button" role="checkbox" aria-checked={chosen.has(id)} className="setup-model" onClick={() => toggle(id)}>
        {agent ? <ProviderLogo provider={id} size={28} /> : keyMark(28)}
        <span className="setup-model__text">
          {agent ? agent.name : t('Use your own API key')}
          <small>{agent ? cliView(agent, undefined).status : t('API keys from Google, OpenRouter, Vercel, and more')}</small>
        </span>
        <span className="setup-model__check" aria-hidden>
          {chosen.has(id) ? <Check size={12} strokeWidth={3} /> : null}
        </span>
      </button>
    );
  };
  const more = [...(agents ?? []).map(agent => agent.id).filter(id => !order.includes(id)), KEY];
  const option = (id: string, icon: ReactNode, name: string, onChoose: () => void) => (
    <button key={id} type="button" className="setup-option" onClick={onChoose}>
      <span className="setup-option__icon">{icon}</span>
      {name}
    </button>
  );
  const cancel = (
    <button type="button" className="kit-button kit-button--secondary setup-button" onClick={() => setDialog(undefined)}>
      {t('Cancel')}
    </button>
  );
  return (
    <StepPage hasMark={false} title={t('Connect your models')} subtitle={t('Choose what Aux thinks with: agents you’re signed in to on this Mac, your own API key, or both.')} onBack={onBack} others={[{label: t('Skip'), onPress: onNext}]} wayOn={{label: t('Connect'), isDisabled: isBusy || !agents || !chosen.size, onPress: () => void connect()}}>
      <div className="setup-models">
        {!agents ? (
          <div className="setup-models__list" aria-busy>
            {[0, 1, 2].map(index => (
              <Skeleton key={index} width="100%" height={60} radius="calc(14px * var(--aux-corner-extent))" />
            ))}
          </div>
        ) : (
          <div className="setup-models__list" role="group" aria-label={t('Connect your models')} onKeyDown={event => (event.key === 'Enter' && (event.target as HTMLElement).getAttribute('role') === 'checkbox' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !isBusy && chosen.size ? (event.preventDefault(), void connect()) : undefined)}>
            {order.map(row)}
          </div>
        )}
        <Why reason={agents && !isBusy && !chosen.size ? t('Choose at least one to connect, or skip for now.') : undefined} />
        {agents ? (
          <button type="button" className="kit-button kit-button--ghost kit-button--sm setup-models__more" onClick={() => setDialog('more')}>
            {t('Show more options')}
          </button>
        ) : null}
      </div>
      <Dialog title={pending ? providerName(pending.providerId) : ''} description={pending?.reason === 'unconfirmed' ? t('API key saved · connection unverified') : pending?.reason === 'empty' ? t('No models found') : t('Failed to set the default model for this provider.')} isOpen={!!pending} width={448} onClose={() => setPending(undefined)} canDismiss={!isBusy} error={failure} footer={
        <>
          <button type="button" className="kit-button kit-button--secondary setup-button" disabled={isBusy} onClick={() => setPending(undefined)}>{t('Cancel')}</button>
          {pending?.reason === 'unconfirmed' ? <button type="button" className="kit-button kit-button--outline setup-button" disabled={isBusy} onClick={() => void finish(pending.providerId, true)}>{t('Continue')}</button> : null}
          <button type="button" className="kit-button kit-button--default setup-button" disabled={isBusy} onClick={() => void retrySaved()}>{t('Try again')}</button>
        </>
      } />
      <Dialog title={t('More options')} description={t('Use another local agent or your own API key.')} isOpen={dialog === 'more'} width={448} onClose={() => setDialog(undefined)} footer={cancel}>
          <div className="setup-options">
            {LOCAL_SERVERS.map(server => option(server.preset, <ProviderLogo provider={server.preset} size={20} />, server.name, () => { setDialog(undefined); setConnecting({providerId: server.preset, isEdit: false}); }))}
            {more.map(id => option(id, id === KEY ? keyMark(20) : <ProviderLogo provider={id} size={20} />, id === KEY ? t('Use your own API key') : agentOf(id).name, () => pick(id)))}
          </div>
      </Dialog>
      <Dialog title={t('Use your own API key')} description={t('Choose an API provider to connect.')} isOpen={dialog === 'keys'} width={448} onClose={() => setDialog(undefined)} footer={cancel}>
          <div className="setup-options">
            {KEY_PROVIDERS.filter(provider => provider.id !== 'custom-json').map(provider => option(provider.id, <ProviderLogo provider={provider.id} size={20} />, provider.name, () => (setDialog(undefined), setConnecting({providerId: provider.id, isEdit: false}))))}
          </div>
      </Dialog>
      <ConnectDialogs env={env} current={connecting} onClose={() => setConnecting(undefined)} onSaved={id => void providerSaved(id)} />
      {gateway ? <GatewayPicker env={env} providerId={gateway} onClose={() => setGateway(undefined)} onSaved={() => void finish(gateway)} /> : null}
    </StepPage>
  );
}

export function Support({env, onBack, onNext}: StepProps) {
  const options = [
    {term: 'once', label: t('Give once'), price: t('$5 suggested'), detail: t('Choose any amount from $2.')},
    {term: 'monthly', label: t('Give monthly'), price: t('$5 per month'), detail: t('Cancel anytime.')},
  ] as const;
  // The signed-in account's checkout reference, asked for as the step opens so a press opens checkout at once. Until it is
  // known, or with none (signed out, the service away), checkout goes without it and is claimed by its email.
  const [ref, setRef] = useState<string>();
  useEffect(() => {
    let isCurrent = true;
    void accountSession(async () => env.daemon).then(supporterRef).then(value => void (isCurrent && setRef(value)));
    return () => void (isCurrent = false);
  }, [env.daemon]);
  return (
    <StepPage
      hasMark={false}
      title={t('Support Aux')}
      subtitle={t('Aux is free. If it’s useful to you, an optional contribution helps cover hosting, encrypted sync, and remote access.')}
      onBack={onBack}
      wayOn={{label: t('Skip for now'), onPress: onNext}}
    >
      <div className="setup-support">
        <div className="setup-rows setup-support__options">
          {options.map(({term, label, price, detail}) => (
            <button key={term} type="button" className="setup-row setup-support__option" onClick={() => env.open(supportCheckout(term, ref))}>
              <span>
                {label}
                <small>{detail}</small>
              </span>
              <strong>{price}</strong>
              <ChevronRight size={15} strokeWidth={1.75} aria-hidden />
            </button>
          ))}
        </div>
        <p className="setup-support__checkout"><LockKeyhole size={13} strokeWidth={1.75} aria-hidden />{t('Secure checkout by Stripe')}</p>
        <div className="setup-support__benefits">
          <h2>{t('For supporters')}</h2>
          <ul>
            <li><UsersRound size={17} strokeWidth={1.75} aria-hidden />{t('Private Discord channel')}</li>
            <li><Telescope size={17} strokeWidth={1.75} aria-hidden />{t('Early invitations to Mac previews')}</li>
          </ul>
        </div>
      </div>
    </StepPage>
  );
}

const CLEANUP = [{hours: 0, label: t('Never')}, {hours: 12, label: t('12 hours')}, {hours: 24, label: t('24 hours')}, {hours: 168, label: t('7 days')}] as const;

export function Done({env}: StepProps) {
  const {prefs, toaster} = env;
  const canReport = has(prefs, 'setCrashReports');
  const [options, setOptions] = useState<DoneOptions>({defaultBrowser: true, dock: false, crashReports: false});
  const [cleanupHours, setCleanupHours] = useState(0);
  const [isCliInstalled, setCliInstalled] = useState(false);
  const [isInstallingCli, setInstallingCli] = useState(false);
  const [isCustomizing, setCustomizing] = useState(false);
  const [isFinishing, setFinishing] = useState(false);
  // With no model connected (Connect a model was skipped with no key and no agent), the subtitle says where one is added.
  const [hasNoModel, setNoModel] = useState(false);
  useEffect(() => void account(env).then(input => env.daemon.query('models.listAvailable', input)).then(models => setNoModel(Array.isArray(models) && !models.length), () => undefined), []);
  const installCli = () => {
    setInstallingCli(true);
    void env.daemon.mutate('developers.installCli', {}).then(
      () => (setCliInstalled(true), toaster.show({kind: 'success', title: t('Aux CLI installed.')})),
      () => toaster.show({kind: 'error', title: t('Could not install Aux CLI.')}),
    ).finally(() => setInstallingCli(false));
  };
  const applyCleanup = async () => {
    if (!cleanupHours || !has(prefs, 'getOrganizationSettings', 'setOrganizationCleanupPolicy')) return;
    const state = (await call<{ownerGeneration: unknown; revision: unknown; cleanup?: {spaceIds?: string[] | null}}>(prefs, 'getOrganizationSettings').catch(() => undefined));
    if (!state) return;
    // native-apis.md names the period in hours, Settings' cleanup in days: both are sent (days only when whole).
    await call(prefs, 'setOrganizationCleanupPolicy', {ownerGeneration: state.ownerGeneration, expectedRevision: state.revision, enabled: true, inactivityHours: cleanupHours, spaceIds: state.cleanup?.spaceIds ?? null}).catch(() => {});
  };
  const finish = async () => {
    setFinishing(true);
    // Only the ticked options are applied; setup is then marked complete, once, and the remembered step cleared.
    if (options.defaultBrowser && has(prefs, 'setAsDefaultBrowser')) await call(prefs, 'setAsDefaultBrowser').catch(() => {});
    if (options.dock && has(prefs, 'addToDock')) await call(prefs, 'addToDock').catch(() => {});
    if (options.crashReports && canReport) await call(prefs!, 'setCrashReports', true).catch(() => {});
    await applyCleanup();
    await account(env).then(input => env.daemon.mutate('accounts.auth.completeOnboarding', input)).catch(() => {});
    env.storage.setItem('aux.onboarding.completed.v1', '1');
    if (has(prefs, 'setOnboardingCompleted')) await call(prefs, 'setOnboardingCompleted', true).catch(() => {});
    forget(env.storage);
    env.session.removeItem?.(SIGN_IN_KEY);
    // The first New Tab shows Aux 101 once (newtab/view/Welcome.tsx).
    await env.extensionStorage?.set(WELCOME_KEY, true).catch(() => {});
    env.leave();
  };
  const option = (key: keyof DoneOptions, label: string, detail: string) => (
    <label className="setup-done__option">
      <input type="checkbox" checked={options[key]} onChange={event => setOptions({...options, [key]: event.target.checked})} />
      <span>
        {label}
        <small>{detail}</small>
      </span>
    </label>
  );
  return (
    <StepPage
      hasMark={false}
      title={t('You’re all set')}
      subtitle={hasNoModel ? t('Connect a model anytime in Settings › Models.') : t('Ask Aux from the sidebar or a new tab, whenever you need a hand.')}
      isCentred
      wayOn={{label: t('Get started'), isDisabled: isFinishing, onPress: () => void finish()}}
    >
      <div className="setup-column setup-column--list setup-done">
        <div className="setup-rows">
          <button type="button" className="setup-row" onClick={() => setCustomizing(true)}>
            <Palette size={20} strokeWidth={1.75} aria-hidden />
            <span>
              {t('Customize appearance')}
              <small>{t('Theme, tab style and the mini popup')}</small>
            </span>
            <ChevronRight size={16} strokeWidth={1.75} aria-hidden />
          </button>
          <button type="button" className="setup-row" disabled={isCliInstalled || isInstallingCli} aria-busy={isInstallingCli} onClick={installCli}>
            <SquareTerminal size={20} strokeWidth={1.75} aria-hidden />
            <span>
              {t('Set up Aux CLI')}
              <small>{t('Let agents you run in Terminal browse with Aux.')}</small>
            </span>
            {isCliInstalled ? <Check size={16} strokeWidth={1.75} aria-label={t('Installed')} /> : <ChevronRight size={16} strokeWidth={1.75} aria-hidden />}
          </button>
        </div>
        <div className="setup-done__options">
          {option('defaultBrowser', t('Set Aux as your default browser'), t('You can switch back anytime'))}
          {option('dock', t('Add Aux to Dock'), t('Open Aux and start a task in one click'))}
          {canReport ? option('crashReports', t('Send crash reports'), t('When Aux quits unexpectedly, send a technical report. Never your pages, passwords or files.')) : null}
          {has(prefs, 'getOrganizationSettings', 'setOrganizationCleanupPolicy') ? (
            <div className="setup-done__cleanup">
              <span>
                {t('Tab cleanup')}
                <small>{t('Close tabs you haven’t used for a while')}</small>
              </span>
              <select className="setup-native-select" aria-label={t('Tab cleanup')} value={cleanupHours} onChange={event => setCleanupHours(Number(event.target.value))}>
                {CLEANUP.map(each => (
                  <option key={each.hours} value={each.hours}>
                    {each.label}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
        </div>
      </div>
      {isCustomizing ? <CustomizeDialog env={env} onClose={() => setCustomizing(false)} /> : null}
    </StepPage>
  );
}

type Draft = {scheme?: string; tabStyle?: TabStyle; transparency?: Transparency; newTabPosition?: string; recentFirst?: boolean; miniPopup?: boolean; shortcut?: string};
function CustomizeDialog({env, onClose}: {env: SetupEnv; onClose(): void}) {
  const {prefs, popup} = env;
  const fields = [
    ['scheme', 'getBrowserColorScheme', 'setBrowserColorScheme', prefs],
    ['tabStyle', 'getTabStyle', 'setTabStyle', prefs],
    ['transparency', 'getWindowBackgroundVibrancyEnabled', 'setWindowBackgroundVibrancyEnabled', env.isMac ? prefs : undefined],
    ['newTabPosition', 'getVerticalTabInsertionPosition', 'setVerticalTabInsertionPosition', prefs],
    ['recentFirst', 'getTabSwitcherSortByRecentlyUsed', 'setTabSwitcherSortByRecentlyUsed', prefs],
    ['miniPopup', 'getEnabled', 'setEnabled', popup],
  ] as const;
  const offered = fields.filter(([, get, set, api]) => has(api, get, set));
  // The Mini popup's keys, as Settings › Mini popup reads and writes them.
  const [keys] = useState(() => (has(popup, 'getEnabled', 'setEnabled') ? miniPopupKeys(prefs, popup, env.toaster) : undefined));
  const [saved, setSaved] = useState<Draft>();
  const [draft, setDraft] = useState<Draft>({});
  const [note, setNote] = useState(t('Loading settings…'));
  const [isSaving, setSaving] = useState(false);
  useEffect(() => {
    void (async () => {
      const read: Draft = {};
      let failed = false;
      for (const [key, get, , api] of offered) {
        try {
          (read as Record<string, unknown>)[key] = await call(api!, get);
        } catch {
          failed = true;
        }
      }
      if (keys) {
        try {
          const written = (await keys.read())?.written;
          if (written !== undefined) read.shortcut = written;
        } catch {
          failed = true;
        }
      }
      setSaved(read);
      setDraft(read);
      setNote(failed ? t('Some settings didn’t load. Reopen this dialog to try again.') : offered.length < fields.length || (offered.some(([key]) => key === 'miniPopup') && !keys) ? t('Some settings are unavailable in this browser version.') : '');
    })();
  }, []);
  const change = (next: Draft) => setDraft({...draft, ...next});
  const apply = async () => {
    setSaving(true);
    let failed = false;
    for (const [key, , set, api] of offered) {
      const value = draft[key as keyof Draft];
      if (value === undefined || value === saved?.[key as keyof Draft]) continue;
      const isSet = await call(api!, set, value).then(() => true, () => false);
      if (!isSet) failed = true;
      // As Appearance does: the theme is also kept where New Tab's first frame and the other pages read it.
      else if (key === 'scheme') applyTheme({localStorage: env.storage, profile: env.extensionStorage}, asTheme(value));
    }
    if (keys && draft.shortcut !== undefined && draft.shortcut !== saved?.shortcut) {
      const shortcut = draft.shortcut, othersFailed = failed;
      let isSet = false;
      // Also called later, when Replace in the conflict toast saves the keys: they count as saved then, and the note that
      // said they weren't goes unless something else didn't save.
      await keys.write(shortcut, () => {
        isSet = true;
        setSaved(previous => ({...previous, shortcut}));
        if (!othersFailed) setNote('');
      });
      if (!isSet) failed = true;
    }
    setSaving(false);
    if (failed) setNote(t('Some changes didn’t save. Your choices are still here. Select Apply to retry.'));
    else onClose();
  };
  const isOffered = (key: keyof Draft) => offered.some(([each]) => each === key) && draft[key] !== undefined;
  const row = (label: string, control: ReactNode) => (
    <div className="setup-customize__row">
      <span>{label}</span>
      {control}
    </div>
  );
  const select = (key: keyof Draft, label: string, choices: readonly {value: unknown; label: string}[]) =>
    row(label, (
      <select className="kit-select" aria-label={label} value={choices.findIndex(choice => choice.value === draft[key])} disabled={!saved || isSaving} onChange={event => change({[key]: choices[Number(event.target.value)]!.value} as Draft)}>
        {choices.map((choice, index) => (
          <option key={index} value={index}>
            {choice.label}
          </option>
        ))}
      </select>
    ));
  return (
    <SetupDialog
      title={t('Customize appearance')}
      onClose={onClose}
      canDismiss={!isSaving}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary setup-button" disabled={isSaving} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default setup-button" disabled={!saved || isSaving} onClick={() => void apply()}>
            {t('Apply')}
          </button>
        </>
      }
    >
      <div className="setup-customize">
        <h3>{t('Appearance')}</h3>
        <div className="setup-customize__group">
          {isOffered('scheme') ? select('scheme', t('Theme'), [{value: 'system', label: t('System')}, {value: 'light', label: t('Light')}, {value: 'dark', label: t('Dark')}]) : null}
          {isOffered('tabStyle') ? select('tabStyle', t('Tab style'), TAB_STYLES) : null}
          {isOffered('transparency') ? select('transparency', t('Transparency'), TRANSPARENCIES) : null}
          {isOffered('newTabPosition') && draft.tabStyle !== 'horizontal' ? select('newTabPosition', t('New tab position'), [{value: 'top', label: t('At top')}, {value: 'bottom', label: t('At bottom')}]) : null}
          {isOffered('recentFirst') ? select('recentFirst', t('Tab switcher order'), [{value: true, label: t('Recently used')}, {value: false, label: t('Tab order')}]) : null}
        </div>
        {isOffered('miniPopup') ? (
          <>
            <h3>{t('Mini popup')}</h3>
            <div className="setup-customize__group">
              {row(t('Enable Mini popup'), (
                <input type="checkbox" role="switch" className="kit-switch" aria-label={t('Enable Mini popup')} checked={draft.miniPopup === true} disabled={isSaving} onChange={event => change({miniPopup: event.target.checked})} />
              ))}
              {draft.miniPopup && draft.shortcut !== undefined ? row(t('Keyboard shortcut'), <KeysField env={env} label={t('Mini popup shortcut')} keys={shownKeys(draft.shortcut, env.isMac)} isDisabled={isSaving} onChord={shortcut => change({shortcut})} />) : null}
            </div>
            <p className="setup-muted setup-muted--small">{t('Open Mini popup from anywhere with your shortcut')}</p>
          </>
        ) : null}
        {note ? <p className="setup-muted setup-muted--small">{note}</p> : null}
      </div>
    </SetupDialog>
  );
}
