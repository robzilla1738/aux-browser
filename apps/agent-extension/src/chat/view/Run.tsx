import {Brain, ChevronRight, CircleAlert, Code2, Eye, FileText, FolderSearch, Globe, LayoutGrid, ListTodo, Pencil, Search, SlidersHorizontal, Terminal, Volume2, Wrench, type LucideIcon, type LucideProps} from 'lucide-react';
import {createContext, lazy, memo, Suspense, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type MouseEvent, type ReactNode} from 'react';
import {copiedText} from '../citations.ts';
import {providerLabel} from '../composer/models.ts';
import {McpAppChat} from '../mcp/mcp-context.ts';
import {useChatQoL} from '../composer/qol-context.ts';
import {errorView, resumeOf} from '../error-kind.ts';
import {runOf} from '../runs.ts';
import {ErrorActionsContext, RowActionsContext} from './row-actions.ts';
import type {Row, RunItem, Step, ToolStep} from '../rows.ts';
import {describe, describeAll, editedLines, isSkillRead, picturesOf, stepLines, stepPath} from '../steps.ts';
import {PathLabel, shownPath} from './PathLabel.tsx';
import {changedFiles, FileActionsContext, TurnInlineImagesContext} from './changed-files.ts';
import {SubagentRow} from './SubagentRows.tsx';
import {CitationSourcesContext} from './citation-context.ts';
import {Markdown} from './Markdown.tsx';
import {Asked} from './Asked.tsx';
import {hasStepDetail, shellExitCode} from './step-presentation.ts';
import {stepMatches} from './turns.ts';
import {MemoryMark} from './MemoryMark.tsx';
import {runTime, shellCommand, STATE_WORDS, thinkingBody, thinkingGist, thinkingTitle, toolTitle} from './words.ts';
import {ProviderLogo} from '../../kit/ProviderLogo.tsx';
import type {AssistantMessage, Message, MoaAttribution} from '../messages.ts';
import type {Chat} from '../session/store.ts';
import type {LiveTelemetry} from '../stream.ts';
import {compactNumber} from '../composer/context-meter.ts';
import {t} from '../../strings/t.ts';
import {CopyButton} from './CopyButton.tsx';
import {MessageControlButtons, MessageControlNote, useMessageControl, type MessageControlState} from './MessageControl.tsx';
import {canDisplayImageCard, displayedImagePathsOfItems, withoutInlineImages} from './image-gen.ts';
import {filterRunForVisibility, VisibilityModeContext} from './VisibilityMode.ts';
import {MESSAGE_DETAILS, type MessageDetail} from '../../../../shared/page-storage-keys.ts';
import {FinalDetailsContext, MessageDetailsContext} from './message-details.ts';
import {useTooltip} from '../../kit/Tooltip.tsx';

const ChangedFiles = lazy(() => import('./ChangedFiles.tsx').then(module => ({default: module.ChangedFiles})));
const McpAppResult = lazy(() => import('../mcp/McpApp.tsx').then(module => ({default: module.McpAppResult})));
const WidgetResults = lazy(() => import('../widgets/WidgetResults.tsx').then(module => ({default: module.WidgetResults})));
const FollowupRoutineCards = lazy(() => import('../followup/FollowupRoutineCard.tsx').then(module => ({default: module.FollowupRoutineCards})));

let loadedStepDetail: typeof import('./StepDetails.tsx').StepDetail | undefined;
let pendingStepDetail: Promise<typeof import('./StepDetails.tsx')> | undefined;
export function preloadStepDetails() {
  return (pendingStepDetail ??= import('./StepDetails.tsx').then(module => ((loadedStepDetail = module.StepDetail), module)));
}
const warmStepDetails = () => void preloadStepDetails();
const LazyStepDetail = lazy(() => preloadStepDetails().then(module => ({default: module.StepDetail})));

let loadedImageGenCard: typeof import('./ImageGenCard.tsx').ImageGenCard | undefined;
let pendingImageGenCard: Promise<typeof import('./ImageGenCard.tsx')> | undefined;
export function preloadImageGenCard() {
  return (pendingImageGenCard ??= import('./ImageGenCard.tsx').then(module => ((loadedImageGenCard = module.ImageGenCard), module)));
}
const LazyImageGenCard = lazy(() => preloadImageGenCard().then(module => ({default: module.ImageGenCard})));

let loadedReadAloudControls: typeof import('./ReadAloudBar.tsx').ReadAloudControls | undefined;
let pendingReadAloudControls: Promise<typeof import('./ReadAloudBar.tsx')> | undefined;
export function preloadReadAloudControls() {
  return (pendingReadAloudControls ??= import('./ReadAloudBar.tsx').then(module => ((loadedReadAloudControls = module.ReadAloudControls), module)));
}
const warmReadAloudControls = () => void preloadReadAloudControls();
const LazyReadAloudControls = lazy(() => preloadReadAloudControls().then(module => ({default: module.ReadAloudControls})));

const COMMAND_TOOLS = new Set(['bash', 'bash_interact', 'bg_start', 'shell', 'command_execution', 'exec', 'terminal', 'run_command']);

function StepDetailView({step, find}: {step: ToolStep; find: string}) {
  const command = step.state === 'running' && COMMAND_TOOLS.has(step.name) ? shellCommand(step.arguments.command) : undefined;
  if (loadedStepDetail) {
    const Loaded = loadedStepDetail;
    return <Loaded step={step} find={find} command={command} />;
  }
  return (
    <Suspense fallback={null}>
      <LazyStepDetail step={step} find={find} command={command} />
    </Suspense>
  );
}

function ImageGenCardView({step}: {step: ToolStep}) {
  if (loadedImageGenCard) {
    const Loaded = loadedImageGenCard;
    return <Loaded step={step} />;
  }
  return (
    <Suspense fallback={null}>
      <LazyImageGenCard step={step} />
    </Suspense>
  );
}

function ReadAloudControlsView({state}: {state: NonNullable<ReturnType<typeof useChatQoL>['readAloudState']>}) {
  if (loadedReadAloudControls) {
    const Loaded = loadedReadAloudControls;
    return <Loaded state={state} variant="inline" />;
  }
  return (
    <Suspense fallback={null}>
      <LazyReadAloudControls state={state} variant="inline" />
    </Suspense>
  );
}

/** What the chat is suspended on, for the step that is waiting: the request the user is asked to approve. */
export type Suspension = {toolCallId: string; kind: string; request?: unknown};
export const SuspensionContext = createContext<Suspension | undefined>(undefined);

const ICONS: Readonly<Record<string, LucideIcon>> = {read_file: FileText, write_file: Pencil, edit_file: Pencil, apply_patch: Pencil, bash: Terminal, bash_interact: Terminal, websearch: Search, webfetch: Globe, memory_search: Search, rg: Search, fd: FolderSearch, write_todos: ListTodo};
/** The tools a step titles by one file's path. */
const FILE_TOOLS = new Set(['read_file', 'write_file', 'edit_file']);
const ToolIcon = (props: LucideProps) => <Wrench {...props} opacity={0.55} />;

export const FindContext = createContext('');
/** The key of the run row that ends its turn, under which the turn's changed files show (9.6). */
export const TurnEndContext = createContext<string | undefined>(undefined);

function StepRow({icon: Icon, title, isActive, isOpenByDefault, isFound = false, pictures, hasBody, onPreload, children}: {icon: ComponentType<LucideProps> | undefined; title: ReactNode; isActive: boolean; isOpenByDefault: boolean; isFound?: boolean; pictures?: ReactNode; hasBody?: boolean; onPreload?(): void; children?: ReactNode | (() => ReactNode)}) {
  // Open while it is the active step of a streaming run, and closed when the run moves on, unless the reader chose.
  const [chosen, setChosen] = useState<boolean>();
  const isOpen = isFound || (chosen ?? isOpenByDefault);
  const expandable = hasBody ?? Boolean(children);
  return (
    <li className="chat-step" data-pictures={pictures ? '' : undefined}>
      <span className="chat-step__icon">{Icon ? <Icon size={16} strokeWidth={1.75} aria-hidden /> : <span className="chat-step__dot" />}</span>
      <div className="chat-step__body">
        {expandable ? (
          <button type="button" className="chat-step__title" data-active={isActive} aria-expanded={isOpen} aria-disabled={isFound || undefined} onPointerEnter={onPreload} onFocus={onPreload} onClick={() => {if (!isFound) setChosen(!isOpen);}}>
            {title}
            <ChevronRight className="chat-step__chevron" size={14} strokeWidth={1.75} aria-hidden />
          </button>
        ) : (
          <span className="chat-step__title" data-active={isActive}>
            {title}
          </span>
        )}
        {expandable && isOpen ? (typeof children === 'function' ? children() : children) : null}
        {pictures}
      </div>
    </li>
  );
}

/** A result's pictures under its step (a Mac app's window from mac_look): fit the available width without cropping. */
function Pictures({pictures}: {pictures: {data: string; mimeType: string}[]}) {
  return (
    <div className="chat-step__pictures">
      {pictures.map((picture, index) => (
        <img key={index} className="chat-step__picture" src={`data:${picture.mimeType};base64,${picture.data}`} alt={t('Screenshot')} />
      ))}
    </div>
  );
}

/** What approving would do: the tool, and what it was asked to do with. The answer is given in the composer. */
function Approval({children, suspension}: {children: ReactNode; suspension: Suspension | undefined}) {
  return (
    <div className="chat-approval" role="group" aria-label={STATE_WORDS.waiting}>
      <div className="chat-card__header" data-find-ignore>
        <span>{STATE_WORDS.waiting}</span>
        <span>{suspension?.kind ?? ''}</span>
      </div>
      {children}
    </div>
  );
}

function ToolStepRow({step, isActive}: {step: ToolStep; isActive: boolean}) {
  const files = useContext(FileActionsContext);
  // An Aux Code run started from the chat stands as its own card: title, prompt and status (6.3).
  if (step.name === 'start_coder' && step.state !== 'error' && step.state !== 'waiting')
    return (
      <li className="chat-step">
        <span className="chat-step__icon">
          <Code2 size={16} strokeWidth={1.75} aria-hidden />
        </span>
        <div className="chat-step__body"><StepDetailView step={step} find="" /></div>
      </li>
    );
  if (canDisplayImageCard(step, Boolean(files)))
    return (
      <li className="chat-step chat-step--flush">
        <div className="chat-step__body">
          <ImageGenCardView step={step} />
        </div>
      </li>
    );
  return <PlainToolStepRow step={step} isActive={isActive} />;
}

function PlainToolStepRow({step, isActive}: {step: ToolStep; isActive: boolean}) {
  const suspension = useContext(SuspensionContext);
  const {action, detail} = toolTitle(step);
  const found = useContext(FindContext);
  const chat = useContext(McpAppChat);
  const commandTool = COMMAND_TOOLS.has(step.name);
  const hasDetail = hasStepDetail(step);
  const watch = step.state === 'running' && !commandTool && !hasDetail ? chat : null;
  const outputPresent = () => Boolean(watch?.commandOutputs.get()[step.id]);
  const updatePresent = () => Boolean(watch?.toolUpdates.get()[step.id]);
  const hasOutput = useSyncExternalStore(watch?.commandOutputs.subscribe ?? UNWATCHED, outputPresent, outputPresent);
  const hasUpdate = useSyncExternalStore(watch?.toolUpdates.subscribe ?? UNWATCHED, updatePresent, updatePresent);
  const hasBody = hasDetail || (step.state === 'running' && (commandTool || hasOutput || hasUpdate));
  const expandable = step.state === 'waiting' || hasBody;
  const edited = ['edit_file', 'write_file', 'apply_patch'].includes(step.name) && step.state === 'done' ? editedLines(step) : undefined;
  const lines = edited && edited.added + edited.removed > 0 ? edited : undefined;
  const pictures = picturesOf(step);
  // A file is named by its path, its folder muted (PathLabel); a command it runs is in the code face.
  const file = FILE_TOOLS.has(step.name) && !isSkillRead(step) ? stepPath(step.arguments) : '';
  const more = Array.isArray(step.arguments.paths) ? step.arguments.paths.length - 1 : 0;
  const exitCode = shellExitCode(step);
  const isToolError = step.state === 'error' && exitCode === undefined;
  // A single failed lookup can be followed immediately by another source. Keep its
  // labelled row and disclosure, without flashing a second inline error while the agent recovers.
  const failedFetch = isToolError && step.name === 'webfetch';
  const isCommand = step.name === 'bash' && !step.arguments.title && !step.arguments.description && !isToolError;
  const title = (
    <>
      {action ? <span className="chat-step__action">{action}</span> : null}
      {file ? (
        <span className="chat-step__detail"><PathLabel path={shownPath(step, file)} full={file} more={more} /></span>
      ) : detail ? (
        <span className={isCommand ? 'chat-step__detail chat-step__detail--code' : 'chat-step__detail'}>{detail}</span>
      ) : null}
      {lines ? (
        <span className="chat-step__counts">
          <span className="chat-step__added">+{lines.added}</span> <span className="chat-step__removed">-{lines.removed}</span>
        </span>
      ) : null}
      {exitCode !== undefined ? (
        <span className="chat-step__exit" data-find-ignore>{t('exit {1}', exitCode)}</span>
      ) : isToolError && !failedFetch ? (
        <span className="chat-step__error">
          <CircleAlert size={14} strokeWidth={1.75} aria-hidden />
          {STATE_WORDS.error}
        </span>
      ) : null}
    </>
  );
  return (
    <StepRow icon={ICONS[step.name] ?? ToolIcon} title={title} pictures={pictures.length ? <Pictures pictures={pictures} /> : undefined} isActive={step.state === 'running'} isOpenByDefault={(isActive && !failedFetch) || step.state === 'waiting'} isFound={stepMatches(step, found)} hasBody={expandable} onPreload={warmStepDetails}>
      {() => {
        const detailView = hasBody ? <StepDetailView step={step} find={found} /> : null;
        return step.state === 'waiting' ? <Approval suspension={suspension?.toolCallId === step.id ? suspension : undefined}>{detailView}</Approval> : detailView;
      }}
    </StepRow>
  );
}

function StepView({step, isActive}: {step: Step; isActive: boolean}) {
  const found = useContext(FindContext);
  if (step.kind === 'tool') return <ToolStepRow step={step} isActive={isActive} />;
  /* See THIRD_PARTY.md for applicable source credits. */
  const heading = thinkingTitle(step.text), hasHeading = heading !== t('Thinking'), gist = hasHeading ? '' : thinkingGist(step.text);
  const title = (
    <>
      <span className="chat-step__action">{isActive ? t('Thinking') : t('Thought')}</span>
      {hasHeading ? <span className="chat-step__detail" key={heading}>{heading}</span> : gist ? <span className="chat-step__detail chat-step__detail--gist">{gist}</span> : null}
    </>
  );
  return (
    <StepRow icon={Brain} title={title} isActive={isActive} isOpenByDefault={false} isFound={stepMatches(step, found)}>
      <div className="chat-thinking">
        <Markdown text={thinkingBody(step.text)} isStreaming={false} />
      </div>
    </StepRow>
  );
}

const StepsGroup = memo(function StepsGroup({item}: {item: RunItem & {kind: 'steps'}}) {
  const found = useContext(FindContext);
  const lines = useMemo(() => stepLines(item.steps), [item.steps]);
  const activeStep = item.status === 'streaming' ? item.steps.at(-1) : undefined;
  return (
    <ol className="chat-steps" aria-label={t('Tool activity')}>
      {lines.map(line =>
        line.kind === 'step' ? (
          <StepView key={line.step.id} step={line.step} isActive={line.step === activeStep} />
        ) : line.kind === 'subagents' ? (
          line.steps.map(step => <SubagentRow key={step.id} step={step} />)
        ) : (
          <StepRow key={line.key} icon={undefined} title={<span className="chat-step__detail" title={describeAll(line.summary)} data-find-ignore>{describe(line.summary)}</span>} isActive={false} isOpenByDefault={false} isFound={line.steps.some(step => stepMatches(step, found))}>
            <ol className="chat-steps chat-steps--nested">
              {line.steps.map(step => (
                <StepView key={step.id} step={step} isActive={false} />
              ))}
            </ol>
          </StepRow>
        ),
      )}
    </ol>
  );
});

export function ErrorBox({message}: {message: string}) {
  return (
    <div className="chat-error" role="alert">
      <CircleAlert size={16} strokeWidth={1.75} aria-hidden />
      <span>{message}</span>
    </div>
  );
}

const NO_LIMIT = () => null;
const NO_MODELS = () => undefined;
const UNWATCHED = () => () => {};

/** A stopped run's error, by its kind (9.5b): the title and description, Details, the Models link, Retry where the transcript
 * is live, and a usage limit's Resume at reset or Cancel where the daemon can continue the chat then (9.5). */
function RunError({item}: {item: RunItem & {kind: 'error'}}) {
  const actions = useContext(ErrorActionsContext);
  const [showsDetails, setShowsDetails] = useState(false);
  const [isResuming, setResuming] = useState(false);
  const available = useSyncExternalStore(actions?.available?.subscribe ?? UNWATCHED, actions?.available?.get ?? NO_MODELS);
  const view = errorView({stopReason: item.stopReason, errorMessage: item.message, provider: item.provider, diagnostics: item.diagnostics, failure: item.failure, isOffline: !navigator.onLine, now: Date.now()},
    provider => providerLabel(available, provider));
  const resume = actions?.resume;
  const limit = useSyncExternalStore(resume?.limit.subscribe ?? UNWATCHED, resume?.limit.get ?? NO_LIMIT);
  const offer = resume && resumeOf(view, limit, Date.now());
  const act = (run: () => Promise<void>) => {
    setResuming(true);
    void run().finally(() => setResuming(false));
  };
  const isAuth = view.kind === 'auth';
  useEffect(() => void (isAuth ? actions?.onAuthShown?.() : undefined), [isAuth]);
  const models = view.link && actions?.models;
  const openModels = (event: MouseEvent<HTMLAnchorElement>) => {
    // A plain left click opens Settings › Models through the page; a modified or middle click is the browser's own.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    models!.open();
  };
  return (
    <div className="chat-error-item">
      <div className="chat-error" data-tone={view.tone} role="alert">
        {view.icon === 'none' ? null : <CircleAlert className="chat-error__icon" data-icon={view.icon} size={16} strokeWidth={1.75} aria-hidden />}
        <span className="chat-error__words">
          <span className="chat-error__title">{view.title}</span>
          <span className="chat-error__description">{offer ? offer.description : view.description}</span>
        </span>
        <span className="chat-error__buttons">
          {view.details ? (
            <button type="button" className="kit-button kit-button--outline kit-button--sm" aria-expanded={showsDetails} onClick={() => setShowsDetails(!showsDetails)}>
              {t('Details')}
            </button>
          ) : null}
          {models ? (
            <a className="kit-button kit-button--outline kit-button--sm" href={models.href ?? '#'} target="_blank" rel="noreferrer" onClick={openModels}>
              {view.link === 'reconnect' ? t('Reconnect') : t('Open Models')}
            </a>
          ) : null}
          {view.retry && actions ? (
            <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={actions.retry}>
              {view.retry === 'retry' ? t('Retry') : t('Try again')}
            </button>
          ) : null}
          {offer ? (
            <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={isResuming} onClick={() => act(offer.action === 'resume' ? resume!.arm : resume!.cancel)}>
              {offer.action === 'resume' ? t('Resume at reset') : t('Cancel')}
            </button>
          ) : null}
        </span>
      </div>
      {showsDetails && view.details ? <p className="chat-error__details">{view.details}</p> : null}
    </div>
  );
}

const Item = memo(function Item({item, isStreaming}: {item: RunItem; isStreaming: boolean}) {
  if (item.kind === 'content') return <Markdown text={item.text} isStreaming={isStreaming} />;
  if (item.kind === 'steps') return <StepsGroup item={item} />;
  if (item.kind === 'question') return <Asked step={item.step} />;
  return <RunError item={item} />;
});

/** Trigger button for Read aloud in a finished run's action bar, using Aux's kit tooltip. */
function ReadAloudTrigger({onPress}: {onPress(): void}) {
  const tip = useTooltip(t('Read aloud'));
  return (
    <>
      <button
        type="button"
        className="kit-button kit-button--ghost kit-button--icon-xs"
        aria-label={t('Read aloud')}
        onClick={onPress}
        {...tip.trigger}
        onPointerEnter={event => {
          warmReadAloudControls();
          tip.trigger.onPointerEnter?.(event);
        }}
        onFocus={event => {
          warmReadAloudControls();
          tip.trigger.onFocus?.(event);
        }}
      >
        <Volume2 size={14} strokeWidth={1.75} aria-hidden />
      </button>
      {tip.tip}
    </>
  );
}

function MakeWidget({text}: {text: string}) {
  const chat = useContext(McpAppChat);
  const label = t('Turn into a widget');
  const tip = useTooltip(label);
  if (!chat) return null;
  function draft(event: MouseEvent<HTMLButtonElement>) {
    if (!chat) return;
    const current = chat.composer.get().input.text;
    // Identify the answer, including on an earlier turn, without sending it or duplicating a whole report in the draft.
    const answer = text.trim().replace(/\s+/g, ' ');
    const excerpt = answer.length > 160 ? answer.slice(0, 160) + '…' : answer;
    const prompt = t('Turn your answer beginning “{1}” into a widget and show me a preview.', excerpt);
    chat.typed(current ? current + '\n\n' + prompt : prompt);
    event.currentTarget.closest('.chat-frame')?.querySelector<HTMLElement>('.composer-field')?.focus({preventScroll: true});
  }
  return <>
    <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={label} onClick={draft} {...tip.trigger}>
      <LayoutGrid size={14} strokeWidth={1.75} aria-hidden />
    </button>
    {tip.tip}
  </>;
}

export type TurnTelemetry = LiveTelemetry & {totalTokens?: number};

const msFormat = (ms: number) => (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`);
/** A turn's cost: none at zero, under a tenth of a cent as such, then to four places under a dollar and two above. */
export const formatCost = (usd: number) => (usd < 0.001 ? '<$0.001' : `$${usd.toFixed(usd < 1 ? 4 : 2)}`);
const finite = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);

/** The quiet line a run's telemetry draws (`TTFT 420ms · 68 tok/s · 420 tok · $0.0042`, missing parts left out) and the
 * fuller breakdown for its tooltip; undefined when there is nothing to say. `~` marks an estimated speed or count. */
export function telemetryText(telemetry: TurnTelemetry | undefined, visible?: ReadonlySet<MessageDetail>): {text: string; title: string} | undefined {
  if (!telemetry) return undefined;
  const {ttftMs, elapsedMs, outputTokens, tokensPerSec, costUsd, inputTokens, totalTokens, estimated} = telemetry;
  const rough = estimated ? '~' : '';
  const parts = [
    ttftMs === undefined || visible && !visible.has('ttft') ? undefined : t('TTFT {1}', msFormat(ttftMs)),
    tokensPerSec === undefined || visible && !visible.has('speed') ? undefined : t('{1} tok/s', rough + Math.round(tokensPerSec)),
    outputTokens === undefined || visible && !visible.has('tokens') ? undefined : t('{1} tok', rough + compactNumber(outputTokens)),
    costUsd && (!visible || visible.has('cost')) ? formatCost(costUsd) : undefined,
  ].filter(Boolean);
  if (!parts.length) return undefined;
  const title = [
    ttftMs === undefined ? undefined : t('Time to first token: {1}', msFormat(ttftMs)),
    elapsedMs === undefined ? undefined : t('Elapsed: {1}', msFormat(elapsedMs)),
    tokensPerSec === undefined ? undefined : t('Output speed: {1} tok/s', rough + tokensPerSec.toFixed(1)),
    inputTokens === undefined ? undefined : t('Input tokens: {1}', inputTokens.toLocaleString()),
    outputTokens === undefined ? undefined : t('Output tokens: {1}', rough + outputTokens.toLocaleString()),
    totalTokens === undefined ? undefined : t('Total tokens: {1}', totalTokens.toLocaleString()),
    costUsd ? t('Cost: {1}', costUsd < 0.001 ? formatCost(costUsd) : `$${costUsd.toFixed(6)}`) : undefined,
    estimated ? t('Estimated') : undefined,
  ].filter(Boolean).join('\n');
  return {text: parts.join(' · '), title};
}

/** A finished assistant message's telemetry: the engine's `auxTelemetry`, filled in from its `usage`. */
export function telemetryOf(message: AssistantMessage | undefined): TurnTelemetry | undefined {
  if (!message || message.auxLocalAction === true) return undefined;
  const aux = (message.auxTelemetry && typeof message.auxTelemetry === 'object' ? message.auxTelemetry : {}) as Record<string, unknown>;
  const usage = (message.usage ?? {}) as {input?: unknown; output?: unknown; totalTokens?: unknown; cost?: {total?: unknown}};
  const entries = Object.entries({
    ttftMs: finite(aux.ttftMs),
    elapsedMs: finite(aux.elapsedMs),
    tokensPerSec: finite(aux.tokensPerSec),
    outputTokens: finite(aux.outputTokens) ?? finite(usage.output),
    inputTokens: finite(aux.inputTokens) ?? finite(usage.input),
    totalTokens: finite(usage.totalTokens),
    costUsd: finite(aux.costUsd) ?? finite(usage.cost?.total),
  }).filter(([, value]) => value !== undefined);
  if (!entries.length) return undefined;
  return {...Object.fromEntries(entries), ...(aux.estimated === true ? {estimated: true} : {})};
}

/** Each transcript's assistant messages by timestamp, built once per messages list so every run's lookup is constant. */
const assistantsByTime = new WeakMap<readonly Message[], Map<number, AssistantMessage>>();
function assistantAt(messages: readonly Message[], timestamp: number): AssistantMessage | undefined {
  let index = assistantsByTime.get(messages);
  if (!index) {
    index = new Map();
    for (const message of messages) if (message.role === 'assistant') index.set(message.timestamp, message);
    assistantsByTime.set(messages, index);
  }
  return index.get(timestamp);
}

const NO_TELEMETRY = () => undefined;

/** The streaming run's live telemetry, on its own so only this line draws again as it changes. */
function LiveTelemetryLine({chat, visible}: {chat: Chat; visible: ReadonlySet<MessageDetail> | undefined}) {
  const live = useSyncExternalStore(chat.telemetry?.subscribe ?? UNWATCHED, chat.telemetry?.get ?? NO_TELEMETRY);
  const shown = live && (live.ttftMs !== undefined || live.tokensPerSec !== undefined || live.outputTokens !== undefined) ? telemetryText(live, visible) : undefined;
  return shown ? <div className="chat-run__telemetry" title={shown.title}>{shown.text}</div> : null;
}

function fallbackText(message: AssistantMessage | undefined): string | undefined {
  if (!message?.auxFallback || !message.model) return undefined;
  const {from, reason} = message.auxFallback;
  const model = message.provider ? message.provider + '/' + message.model : message.model;
  switch (reason) {
    case 'rate_limit': return t('{1} answered because {2} reached its rate limit.', model, from);
    case 'quota': return t('{1} answered because {2} ran out of quota.', model, from);
    case 'server': return t('{1} answered because {2} was unavailable.', model, from);
    case 'cooldown': return t('{1} answered while {2} was cooling down.', model, from);
  }
}

/** A finished run's telemetry beside its time, read from its assistant message. */
function FinishedTelemetry({chat, timestamp, visible}: {chat: Chat; timestamp: number; visible: ReadonlySet<MessageDetail> | undefined}) {
  const message = useSyncExternalStore(chat.transcript.subscribe, () => assistantAt(chat.transcript.get().stream.messages, timestamp));
  const shown = useMemo(() => telemetryText(telemetryOf(message), visible), [message, visible]);
  const backup = (!visible || visible.has('tokens')) && fallbackText(message);
  return <>
    {shown && <span className="chat-run__telemetry chat-run__telemetry--done" title={shown.title}>{shown.text}</span>}
    {backup && <span className="chat-run__telemetry chat-run__telemetry--done">{backup}</span>}
  </>;
}

/** Under a finished run (6.6): Copy (citations as links), Read aloud, the memory update, and the time. */
function RunActions({row, control}: {row: Row & {type: 'assistant-activity'}; control: MessageControlState}) {
  const actions = useContext(RowActionsContext);
  const qol = useChatQoL();
  const visible = useContext(MessageDetailsContext);
  const turn = useContext(FinalDetailsContext);
  const final = useContext(TurnEndContext) === row.key ? turn : undefined;
  const own = useState(false);
  const [expanded, setExpanded] = final?.state ?? own;
  const shown = (key: MessageDetail) => expanded || visible.has(key);
  const showMetrics = shown('ttft') || shown('speed') || shown('tokens') || shown('cost');
  const quick = (key: MessageDetail, button: ReactNode) =>
    visible.has(key) ? button : <span className="chat-run__quick">{button}</span>;
  const details = useRef<HTMLButtonElement>(null);
  const label = t('Message details');
  const work = final?.work || undefined;
  const title = expanded ? t('Hide details') : work ? `${label} · ${work}` : label;
  const text = row.isStreaming ? '' : row.items.flatMap(item => (item.kind === 'content' ? [item.text] : [])).join('\n\n');
  // The run's memory belongs to its last assistant message.
  const messageKey = `assistant:${row.timestamp}`;
  const memory = runOf(actions?.rowIndex, messageKey)?.memoryExtraction;
  const activeReadAloud = qol.readAloudState?.runKey === row.key ? qol.readAloudState : undefined;
  const chat = useContext(McpAppChat);
  return (
    <div className="chat-actions chat-run__actions" data-expanded={expanded || undefined} data-pinned={visible.size > 0 || undefined} data-work={!!work || undefined}
      onKeyDown={event => {
        if (event.key !== 'Escape' || !expanded || event.defaultPrevented || event.currentTarget.querySelector(':popover-open')) return;
        event.stopPropagation();
        setExpanded(false);
        details.current?.focus();
      }}>
      {visible.size < MESSAGE_DETAILS.length && (
        <button type="button" ref={details} className="kit-button kit-button--ghost kit-button--icon-xs chat-run__details"
          aria-label={label} aria-description={work} title={title} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <span className="kit-ellipsis" aria-hidden />
        </button>
      )}
      {text && quick('copy', <CopyButton value={copiedText(text, row.sources)} />)}
      {activeReadAloud ? <ReadAloudControlsView state={activeReadAloud} />
        : text && qol.readAloud && quick('readAloud', <ReadAloudTrigger onPress={() => qol.readAloud!({text, runKey: row.key})} />)}
      {text && quick('widget', <MakeWidget text={text} />)}
      {control && quick('pin', <MessageControlButtons control={control} exclude={false} />)}
      {control && quick('exclude', <MessageControlButtons control={control} pin={false} />)}
      {shown('memory') && memory ? <MemoryMark summary={memory.summary} files={memory.files} onOpen={actions?.openSettings} /> : null}
      {expanded && actions?.openSettings && (
        <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={t('Customize')} title={t('Customize')}
          onClick={() => actions.openSettings?.(`developers?focusField=${encodeURIComponent(label)}`)}>
          <SlidersHorizontal size={14} strokeWidth={1.75} aria-hidden />
        </button>
      )}
      {shown('time') && <time className="chat-run__time" dateTime={new Date(row.timestamp).toISOString()}>
        {runTime(row.timestamp, Date.now())}
      </time>}
      {showMetrics && row.isStreaming && chat?.telemetry &&
        <LiveTelemetryLine chat={chat} visible={expanded ? undefined : visible} />}
      {showMetrics && !row.isStreaming && chat?.transcript &&
        <FinishedTelemetry chat={chat} timestamp={row.timestamp} visible={expanded ? undefined : visible} />}
    </div>
  );
}

function TurnChangedFiles({endKey, inlineImages}: {endKey: string; inlineImages: readonly string[]}) {
  const actions = useContext(FileActionsContext);
  const run = runOf(useContext(RowActionsContext)?.rowIndex, endKey);
  if (!actions || !run?.finishedAt || !withoutInlineImages(changedFiles(run), inlineImages).length) return null;
  return (
    <Suspense fallback={null}>
      <ChangedFiles endKey={endKey} inlineImages={inlineImages} />
    </Suspense>
  );
}

function MoaAttributionBlock({moa}: {moa: MoaAttribution}) {
  const [open, setOpen] = useState(false);
  const okCount = moa.models.filter(item => item.status === 'ok').length;
  const shownCount = okCount || moa.models.length;
  return (
    <div className="chat-moa">
      <button type="button" className="chat-moa__toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight className="chat-moa__chevron" data-open={open || undefined} size={14} strokeWidth={1.75} aria-hidden />
        <span>{shownCount === 1 ? t('Synthesized from 1 model') : t('Synthesized from {1} models', shownCount)}</span>
        <span className="chat-moa__meta" dir="ltr">· {moa.synthesizer.displayName}</span>
      </button>
      {open ? (
        <div className="chat-moa__sources">
          {moa.models.map(item => (
            <details key={`${item.provider}/${item.modelId}`} className="chat-moa__card" data-status={item.status}>
              <summary className="chat-moa__card-head">
                <ProviderLogo provider={item.provider} size={14} />
                <span className="chat-moa__model" dir="ltr">{item.displayName}</span>
                <span className="chat-moa__dur">
                  {item.status === 'ok'
                    ? `${(item.durationMs / 1000).toFixed(1)}s`
                    : t('Failed')}
                </span>
              </summary>
              <div className="chat-moa__body">
                {item.status === 'ok' ? <Markdown text={item.text} isStreaming={false} /> : <p className="chat-moa__err">{item.error || t('Model failed to respond.')}</p>}
              </div>
            </details>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function RunRow({row}: {row: Row & {type: 'assistant-activity'}}) {
  const visibilityMode = useContext(VisibilityModeContext);
  const found = useContext(FindContext);
  const files = useContext(FileActionsContext);
  const turnInlineImages = useContext(TurnInlineImagesContext);
  const qol = useChatQoL();
  const [peekHidden, setPeekHidden] = useState(false);
  const isTurnEnd = useContext(TurnEndContext) === row.key && row.items.at(-1)?.kind === 'content';
  const effectiveMode = peekHidden ? 'show-all' : visibilityMode;
  const filtered = useMemo(
    () => filterRunForVisibility(row.items, {mode: effectiveMode, isStreaming: row.isStreaming, isTurnEnd, found}),
    [row.items, effectiveMode, row.isStreaming, isTurnEnd, found],
  );
  const hasFiles = Boolean(files);
  const inlineImages = useMemo(() => {
    if (turnInlineImages !== undefined && !peekHidden) return turnInlineImages;
    const own = displayedImagePathsOfItems(filtered.items, hasFiles);
    return turnInlineImages?.length ? [...turnInlineImages, ...own] : own;
  }, [filtered.items, hasFiles, peekHidden, turnInlineImages]);
  // Only the last text of a streaming run is still arriving; what is above it is already whole.
  const lastContent = filtered.items.findLast(item => item.kind === 'content');
  const hiddenTotal = filtered.hiddenStepCount + filtered.hiddenProseCount;
  const isSpeaking = qol.readAloudState?.runKey === row.key;
  const chat = useContext(McpAppChat);
  const ownControl = useMessageControl({role: 'assistant', timestamp: row.timestamp});
  const control = row.isStreaming ? undefined : ownControl;
  return (
    <article className="chat-run" data-role="assistant" data-run-key={row.key} data-speaking={isSpeaking || undefined} data-streaming={row.isStreaming} data-visibility={visibilityMode} data-message-control={control?.status}>
      {filtered.zenHolding ? (
        <div className="chat-run__zen-status" role="status">
          <span>{row.isStreaming ? t('Zen mode · Working…') : t('Zen mode · Intermediate steps hidden')}</span>
          <button type="button" className="kit-button kit-button--ghost kit-button--xs kit-button--pill" onClick={() => setPeekHidden(true)}>
            <Eye size={13} strokeWidth={1.75} aria-hidden />
            {t('Show')}
          </button>
        </div>
      ) : null}
      {!filtered.zenHolding && hiddenTotal > 0 ? (
        <button type="button" className="chat-run__hidden-pill" onClick={() => setPeekHidden(true)}>
          <Eye size={13} strokeWidth={1.75} aria-hidden />
          <span>
            {visibilityMode === 'hide-successful'
              ? t('{1} successful step(s) hidden', filtered.hiddenStepCount)
              : t('{1} step(s) hidden', hiddenTotal)}
          </span>
        </button>
      ) : null}
      {peekHidden && visibilityMode !== 'show-all' ? (
        <button type="button" className="chat-run__hidden-pill" onClick={() => setPeekHidden(false)}>
          <span>{t('Re-hide steps')}</span>
        </button>
      ) : null}
      <CitationSourcesContext value={row.sources}>
        {filtered.items.map(item => (
          <Item key={item.key} item={item} isStreaming={row.isStreaming && item === lastContent && item === filtered.items.at(-1)} />
        ))}
      </CitationSourcesContext>
      {row.toolApps?.length ? (
        <Suspense fallback={null}>
          {row.toolApps.map(step => <McpAppResult key={step.id} step={step} />)}
        </Suspense>
      ) : null}
      {!filtered.zenHolding && row.widgets?.length ? (
        <Suspense fallback={null}>
          <WidgetResults results={row.widgets} />
        </Suspense>
      ) : null}
      {!filtered.zenHolding && row.followupSuggestions?.length ? (
        <Suspense fallback={null}>
          <FollowupRoutineCards steps={row.followupSuggestions} />
        </Suspense>
      ) : null}
      {row.moa ? <MoaAttributionBlock moa={row.moa} /> : null}
      {isTurnEnd && !row.isStreaming ? <TurnChangedFiles endKey={`assistant:${row.timestamp}`} inlineImages={inlineImages} /> : null}
      {row.isStreaming ? null : <MessageControlNote control={control} />}
      {!filtered.zenHolding && (!row.isStreaming || chat?.telemetry && lastContent) && <RunActions row={row} control={control} />}
    </article>
  );
}
