import {ArrowUp, Bot, Check, Maximize2, Paperclip, X} from 'lucide-react';
import {useContext, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent} from 'react';
import {providerQuestionsOf, type Chat, type ProviderQuestionCard, type QuestionEvidence, type Session} from '../../session/store.ts';
import {VisualChatContext, VisualHostContext} from '../../visual/context.ts';
import {t} from '../../../strings/t.ts';
import {routineCard} from '../routine-card.ts';
import {trackedOf} from '../../view/subagents.ts';
import {Keycaps} from '../../../kit/Keycaps.tsx';
import {MarkTile, ProviderLogo} from '../../../kit/ProviderLogo.tsx';
import {chordKeys} from '../../../kit/shortcut.ts';
import type {Attachment} from '../../messages.ts';
import {ACCEPTED_FILES, attachedFiles} from '../attachments.ts';
import {SecretRequestCard, type SecretRequestPayload} from './SecretRequestCard.tsx';
import {useChatActions} from '../../chat-actions.ts';

/** The waiting card answers Approve and Decline asked from a shortcut or ⌘K (chat-actions.ts), while it can. */
function useAnswerActions(chat: Chat, isAnswering: boolean, approve: (() => void) | undefined, decline: () => void) {
  const chatId = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.id);
  useChatActions(chatId, isAnswering ? {} : {...(approve ? {approve} : {}), decline});
}

/** `secret`: a CLI's password field or secret question; the answer is typed masked, and the chat keeps it masked too (daemon `keptAnswer`). */
type Question = {question: string; header: string; options?: {label: string; description?: string}[]; multiple?: boolean; secret?: boolean};
type Source = {taskId?: string; title?: string};
type Waiting = NonNullable<Session['suspension']>;
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

function useCardFocus() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const card = ref.current;
    if (card && !card.contains(card.ownerDocument.activeElement)) card.focus({preventScroll: true});
  }, []);
  return ref;
}

type McpElicitation = {server: string; mode: 'form' | 'url'; message?: string; url?: string};

/** 1 to 9 pick that answer; nothing during composition, on a held key, or with ⌘, ⌃ or ⌥. */
const pickedByKey = (event: KeyboardEvent, count: number): number | undefined => {
  if (event.nativeEvent.isComposing || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return undefined;
  const number = Number(event.key);
  return Number.isInteger(number) && number >= 1 && number <= Math.min(9, count) ? number - 1 : undefined;
};

/** Whose request it is: the subagent's mark, its model's tile as in the transcript's rows, and its name. */
function SourceLine({chat, source}: {chat: Chat; source: Source | undefined}) {
  const toolState = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.toolState);
  if (!source?.taskId) return null;
  const model = trackedOf(toolState).find(each => each.sessionId === source.taskId)?.model;
  const name = source.title || t('Subagent');
  return (
    <p className="suspension__source">
      {model ? <ProviderLogo provider={model.provider} size={20} /> : <MarkTile size={20} icon={Bot} />}
      <span className="suspension__source-name" title={name}>
        {name}
      </span>
    </p>
  );
}

type Evidence = {attachment: Attachment; uploaded?: QuestionEvidence; error?: string};
type QuestionDraft = {written: string; picked: number[]; evidence: Evidence[]};
const hasWrittenAnswer = (question: Question, draft: QuestionDraft) => !!(question.secret ? draft.written : draft.written.trim());
const emptyQuestion = (): QuestionDraft => ({written: '', picked: [], evidence: []});
const EVIDENCE_LIMIT = 10;

function QuestionCard({chat, waiting, questions, source, elicitation, isAnswering, onSubmit}: {chat: Chat; waiting: Waiting; questions: Question[]; source: Source | undefined; elicitation?: McpElicitation;
  isAnswering: boolean; onSubmit?(response: unknown): void}) {
  const card = useCardFocus();
  const url = elicitation?.mode === 'url' && elicitation.url ? URL.parse(elicitation.url) : null;
  const [step, setStep] = useState(0);
  const [drafts, setDrafts] = useState(() => questions.map(emptyQuestion));
  const [notice, setNotice] = useState('');
  const reading = useRef(false);
  const [isReading, setReading] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const question = questions[step]!, draft = drafts[step]!;
  const options = question.options ?? [];
  const canAttach = !!(waiting.id ?? waiting.suspensionId);
  const busy = isAnswering || isReading || draft.evidence.some(file => !file.uploaded && !file.error);
  const hasFailedEvidence = draft.evidence.some(file => !!file.error);
  const canSend = !busy && !hasFailedEvidence && (hasWrittenAnswer(question, draft) || draft.picked.length > 0 || draft.evidence.length > 0);
  const update = (at: number, change: (draft: QuestionDraft) => QuestionDraft) =>
    setDrafts(before => before.map((draft, index) => index === at ? change(draft) : draft));
  const next = (immediate?: number) => {
    if (busy || hasFailedEvidence) return;
    if (step + 1 < questions.length) {
      setStep(step + 1);
      setNotice('');
      return;
    }
    const answers = drafts.map((draft, index) => {
      const files = draft.evidence.flatMap(file => file.uploaded ? [file.uploaded] : []);
      const item = questions[index]!;
      const typed = !draft.picked.length && hasWrittenAnswer(item, draft);
      const selectedIndices = typed ? [] : immediate !== undefined && index === step ? [immediate] : draft.picked;
      const answer = typed ? draft.written : selectedIndices.map(i => item.options![i]!.label).join(', ');
      return {header: item.header, answer, ...(item.options?.length ? {selectedIndices} : {}), ...(files.length ? {attachments: files} : {})};
    });
    if (onSubmit) onSubmit({answers});
    else void chat.answer({answers}, waiting);
  };
  const pick = (index: number) => {
    if (busy) return;
    if (!question.multiple && !hasFailedEvidence && !hasWrittenAnswer(question, draft) && !draft.evidence.length) {
      update(step, current => ({...current, picked: [index]}));
      next(index);
      return;
    }
    update(step, current => ({...current, picked: !question.multiple ? [index] :
      current.picked.includes(index) ? current.picked.filter(each => each !== index) : [...current.picked, index]}));
  };

  const updateFile = (at: number, id: string, updateEvidence: (file: Evidence) => Evidence) =>
    update(at, draft => ({...draft, evidence: draft.evidence.map(file => file.attachment.id === id ? updateEvidence(file) : file)}));
  async function upload(at: number, attachment: Attachment) {
    updateFile(at, attachment.id, () => ({attachment}));
    try {
      const uploaded = await chat.uploadQuestionEvidence(waiting, attachment);
      updateFile(at, attachment.id, () => ({attachment, uploaded}));
    } catch (error) {
      updateFile(at, attachment.id, () => ({attachment, error: error instanceof Error ? error.message : t('The file couldn’t be uploaded.')}));
    }
  }
  async function addFiles(files: File[]) {
    if (!files.length || reading.current || isAnswering) return;
    const slots = EVIDENCE_LIMIT - drafts.reduce((count, draft) => count + draft.evidence.length, 0);
    if (!slots) return setNotice(t('You can attach 10 files to this set of answers.'));
    reading.current = true;
    setReading(true);
    try {
      const read = await attachedFiles(files.slice(0, slots));
      setNotice(read.notice || (files.length > slots ? t('You can attach 10 files to this set of answers.') : ''));
      update(step, draft => ({...draft, evidence: [...draft.evidence, ...read.attached.map(attachment => ({attachment}))]}));
      // One upload at a time keeps large screenshot and log buffers from all crossing the bridge together.
      for (const attachment of read.attached) await upload(step, attachment);
    } finally {
      reading.current = false;
      setReading(false);
    }
  }
  return (
    <div
      ref={card}
      tabIndex={-1}
      className="suspension suspension--question"
      role="group"
      aria-label={t('Question')}
      onKeyDown={event => {
        if ((event.target as HTMLElement).matches('textarea, input')) return;
        const index = pickedByKey(event, options.length);
        if (index === undefined) return;
        event.preventDefault();
        pick(index);
      }}
    >
      <SourceLine chat={chat} source={source} />
      {elicitation && <div className="suspension__elicitation">
        <p className="suspension__hint">{t('MCP · {1}', elicitation.server)}</p>
        {elicitation.message && elicitation.message !== question.question && <p>{elicitation.message}</p>}
        {(url?.protocol === 'https:' || url?.protocol === 'http:') && <a href={url.href} target="_blank" rel="noopener noreferrer"
          className="kit-button kit-button--outline kit-button--sm">{t('Open link')}</a>}
      </div>}
      {questions.length > 1 ? <p className="suspension__step">{t('{1} of {2}', step + 1, questions.length)}</p> : null}
      <p className="suspension__question">{question.question}</p>
      {options.length ? (
        <div className="suspension__options" role={question.multiple ? 'group' : 'radiogroup'} aria-label={question.header}>
          {options.map((option, index) => (
            <button key={`${step}:${index}`} type="button" role={question.multiple ? 'checkbox' : 'radio'} aria-checked={draft.picked.includes(index)} className="suspension__option" disabled={busy} onClick={() => pick(index)}>
              <kbd className="suspension__key" aria-hidden>{index + 1}</kbd>
              <span className="suspension__choice">
                <span className="suspension__label-text">{option.label}</span>
                {option.description ? <span className="suspension__hint">{option.description}</span> : null}
              </span>
              {draft.picked.includes(index) ? <Check className="suspension__picked" size={14} strokeWidth={2} aria-hidden /> : null}
            </button>
          ))}
        </div>
      ) : null}
      <div className="suspension__response">
        {draft.picked.length && hasWrittenAnswer(question, draft) ? (
          <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={isAnswering}
            onClick={() => update(step, previous => ({...previous, picked: []}))}>
            {t('Use my written answer')}
          </button>
        ) : question.secret ? <input type="password" className="suspension__field" autoComplete="off" spellCheck={false} placeholder={t('Write your answer')} aria-label={t('Your answer')}
          value={draft.written} disabled={isAnswering} onChange={event => update(step, previous => ({...previous, picked: [], written: event.target.value}))}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && canSend) {
              event.preventDefault();
              next();
            }
          }} /> : <textarea className="suspension__field" rows={1} placeholder={options.length ? t('Or write your own answer') : t('Write your answer')} aria-label={t('Your answer')}
          value={draft.written} disabled={isAnswering} onChange={event => update(step, previous => ({...previous, picked: [], written: event.target.value}))}
          onPaste={event => {
            const files = Array.from(event.clipboardData.files);
            if (canAttach && files.length) {
              event.preventDefault();
              void addFiles(files);
            }
          }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && canSend) {
              event.preventDefault();
              next();
            }
          }} />}
        {canAttach && <div className="suspension__evidence">
          <input ref={picker} type="file" accept={ACCEPTED_FILES} multiple hidden onChange={event => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = '';
            void addFiles(files);
          }} />
          {draft.evidence.length ? <ul aria-label={t('Answer attachments')}>
            {draft.evidence.map(({attachment, uploaded, error}) => <li key={attachment.id}>
              <Paperclip size={14} aria-hidden />
              <span title={attachment.name}>{attachment.name}</span>
              {error ? <button type="button" className="kit-button kit-button--ghost kit-button--sm" title={error} disabled={isAnswering}
                aria-label={t('Retry {1}', attachment.name)} onClick={() => void upload(step, attachment)}>{t('Retry')}</button> : null}
              {!uploaded && !error ? <span role="status">{t('Uploading…')}</span> : null}
              <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" disabled={isAnswering} aria-label={t('Remove {1}', attachment.name)}
                onClick={() => update(step, draft => ({...draft, evidence: draft.evidence.filter(file => file.attachment.id !== attachment.id)}))}><X size={14} aria-hidden /></button>
            </li>)}
          </ul> : null}
          {notice ? <p role="status">{notice}</p> : null}
        </div>}
        <div className="suspension__buttons suspension__buttons--question">
          {canAttach ? <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill" title={t('Attach files')} aria-label={t('Attach files')} disabled={isAnswering || isReading} onClick={() => picker.current?.click()}>
            <Paperclip size={15} strokeWidth={1.75} aria-hidden />
          </button> : null}
          {step > 0 ? (
            <button type="button" className="kit-button kit-button--ghost kit-button--sm kit-button--pill suspension__back" disabled={busy} onClick={() => {
              setStep(step - 1);
              setNotice('');
            }}>{t('Back')}</button>
          ) : null}
          <button type="button" className="kit-button kit-button--default kit-button--sm kit-button--pill suspension__submit" aria-busy={isAnswering} disabled={!canSend}
            onClick={() => next()}>{step + 1 < questions.length ? t('Next') : t('Send')}<ArrowUp size={14} strokeWidth={2} aria-hidden /></button>
        </div>
      </div>
    </div>
  );
}

/** Questions Codex submitted as messages sit beside the normal composer. The blocking card keeps its own controls. */
export function ProviderQuestions({chat}: {chat: Chat}) {
  const questions = useSyncExternalStore(chat.session.subscribe, () => providerQuestionsOf(chat.session.get()?.toolState))
    .filter(card => card.status === 'pending' || card.status === 'sending');
  const [shown, setShown] = useState<string>();
  const card = questions.find(question => question.id === shown) ?? questions[0];
  if (!card) return null;
  return <ProviderQuestionView key={card.id} chat={chat} card={card} open={shown === card.id} setOpen={open => setShown(open ? card.id : undefined)}
    count={questions.length} />;
}

function ProviderQuestionView({chat, card, open, setOpen, count}: {chat: Chat; card: ProviderQuestionCard; open: boolean; setOpen(open: boolean): void; count: number}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const waiting: Waiting = {id: card.id, toolCallId: card.id, kind: 'ask-user-question'};
  async function respond(response?: unknown) {
    setBusy(true);
    setError('');
    try {
      await chat.respondToProviderQuestion(card.id, response);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('The answer couldn’t be sent.'));
    } finally {
      setBusy(false);
    }
  }
  return <section className="provider-question" aria-label={t('Codex question')}>
    <div className="provider-question__summary">
      <div className="provider-question__label">
        <span>{count > 1 ? t('{1} questions from Codex', count) : t('Question from Codex')}</span>
        {!open ? <strong>{card.questions[0]?.question}</strong> : null}
      </div>
      {card.status === 'sending' ? <button type="button" className="kit-button kit-button--secondary kit-button--sm kit-button--pill" disabled={busy}
        onClick={() => void respond({resume: true})}>{busy ? t('Sending…') : t('Retry sending')}</button> :
        <>
          <button type="button" className="kit-button kit-button--ghost kit-button--sm kit-button--pill" aria-expanded={open} disabled={busy}
            onClick={() => setOpen(!open)}>{open ? t('Collapse') : t('Answer')}</button>
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill" disabled={busy} aria-label={t('Dismiss question')} title={t('Dismiss question')}
            onClick={() => void respond()}><X size={14} aria-hidden /></button>
        </>}
    </div>
    {card.status === 'pending' ? <div hidden={!open}><QuestionCard chat={chat} waiting={waiting} questions={card.questions} source={undefined} isAnswering={busy}
      onSubmit={response => void respond(response)} /></div> : null}
    {error ? <p role="alert" className="provider-question__error">{error}</p> : null}
  </section>;
}

const SCREENSHOT_LIMITS = {previewMaxWidth: '960', previewMaxHeight: '640', previewMaxBytes: String(2 * 1024 * 1024)};

function ScreenshotPreview({chat, path, alt, caption}: {chat: Chat; path: string; alt: string; caption?: string}) {
  const contextChatId = useContext(VisualChatContext);
  const sessionChatId = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.id);
  const chatId = contextChatId ?? sessionChatId;
  const {readFile} = useContext(VisualHostContext);
  const [loaded, setLoaded] = useState<{chatId: string; path: string; url: string}>();
  const [failed, setFailed] = useState<string>();
  const isInline = path.startsWith('data:image/');
  useEffect(() => {
    if (isInline || !chatId || !readFile) return;
    const request = new AbortController();
    let url: string | undefined;
    void readFile(chatId, path, SCREENSHOT_LIMITS, request.signal).then(async response => {
      if (!response.ok) return;
      const blob = await response.blob();
      if (request.signal.aborted) return;
      if (blob.type !== 'application/octet-stream' && !blob.type.startsWith('image/')) return;
      url = URL.createObjectURL(blob.type.startsWith('image/') ? blob : blob.slice(0, blob.size, 'image/png'));
      setLoaded({chatId, path, url});
    }).catch(() => {});
    return () => {
      request.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [chatId, isInline, path, readFile]);
  const src = isInline ? path : loaded && loaded.chatId === chatId && loaded.path === path ? loaded.url : undefined;
  if (!src || src === failed) {
    return caption || alt ? (
      <dl className="suspension__preview">
        <dd>{caption || alt}</dd>
      </dl>
    ) : null;
  }
  return (
    <figure className="suspension__screenshot">
      <img src={src} alt={alt} onError={() => setFailed(src)} />
      {caption ? <figcaption>{caption}</figcaption> : null}
    </figure>
  );
}

/** A draft's fields as they came (to, subject, body and the rest), or a screenshot preview. */
function Preview({chat, artifact}: {chat: Chat; artifact: {type?: string; path?: string; data?: Record<string, unknown>; alt?: string; caption?: string} | undefined}) {
  if (!artifact) return null;
  if (artifact.type === 'screenshot' && typeof artifact.path === 'string' && artifact.path) {
    return <ScreenshotPreview chat={chat} path={artifact.path} alt={artifact.alt ?? artifact.caption ?? ''} {...(artifact.caption ? {caption: artifact.caption} : {})} />;
  }
  const fields = Object.entries(artifact.data ?? {}).filter(([, value]) => typeof value === 'string' && value);
  if (!fields.length && !artifact.caption && !artifact.alt) return null;
  return (
    <dl className="suspension__preview">
      {fields.map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{value as string}</dd>
        </div>
      ))}
      {!fields.length ? <dd>{artifact.caption || artifact.alt}</dd> : null}
    </dl>
  );
}

function ConfirmationCard({chat, request, isAnswering}: {chat: Chat; request: {title?: string; message?: string; recovery?: boolean; offerAlways?: boolean; site?: string; artifact?: Parameters<typeof Preview>[0]['artifact']}; isAnswering: boolean}) {
  const card = useCardFocus();
  const [isWriting, setWriting] = useState(false);
  const [instruction, setInstruction] = useState('');
  // A card that may be answered once for the chat offers "Do not ask again".
  const [always, setAlways] = useState(false);
  const confirm = () => void chat.answer({verdict: 'confirm', ...(always ? {always: true} : {})});
  const deny = () => void chat.answer({verdict: 'deny'});
  const sendInstruction = () => void chat.answer({verdict: 'deny', instruction: instruction.trim()});
  const cancelWriting = () => {
    setWriting(false);
    setInstruction('');
    card.current?.focus({preventScroll: true});
  };
  useAnswerActions(chat, isAnswering, confirm, deny);
  return (
    <div ref={card} tabIndex={-1} className="suspension" role="group" aria-label={t('Confirm action')}
      onKeyDown={event => {
        if (isAnswering || event.repeat || event.nativeEvent.isComposing) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          if (isWriting) cancelWriting();
          else deny();
          return;
        }
        if (event.key !== 'Enter' || event.shiftKey) return;
        const target = event.target as HTMLElement;
        if (target.closest('button, input, a') || (!isWriting && target.closest('textarea'))) return;
        event.preventDefault();
        event.stopPropagation();
        if (!isWriting) confirm();
        else if (instruction.trim()) sendInstruction();
      }}>
      <div className="suspension__content">
        <p className="suspension__title">{text(request.title) || t('Confirm this action?')}</p>
        {request.message ? <p className="suspension__message">{request.message}</p> : null}
        <Preview chat={chat} artifact={request.artifact} />
      </div>
      {request.offerAlways && !isWriting ? (
        <label className="suspension__always">
          <input type="checkbox" checked={always} disabled={isAnswering} onChange={event => setAlways(event.target.checked)} />
          {text(request.site) ? t('Do not ask again on {1}', text(request.site)) : t('Do not ask again for this action')}
        </label>
      ) : null}
      {isWriting ? (
        <div className="suspension__reply">
          <button type="button" className="kit-button kit-button--secondary kit-button--icon-sm kit-button--pill" aria-label={t('Close')} onClick={cancelWriting}>
            <X size={16} strokeWidth={1.75} aria-hidden />
          </button>
          <textarea className="suspension__field" rows={1} autoFocus placeholder={t('Tell Aux what to do instead')} aria-label={t('Custom answer')} value={instruction} onChange={event => setInstruction(event.target.value)} />
          <button type="button" className="kit-button kit-button--default kit-button--sm kit-button--pill" disabled={isAnswering || !instruction.trim()} onClick={sendInstruction}>
            {t('Send')}
          </button>
        </div>
      ) : (
        <div className="suspension__footer">
          <div className="suspension__answers">
            <button type="button" className="kit-button kit-button--secondary kit-button--sm kit-button--pill" disabled={isAnswering} onClick={deny}>
              {request.recovery ? t('Continue') : t('Cancel')}
            </button>
            <button type="button" className="kit-button kit-button--default kit-button--sm kit-button--pill" aria-busy={isAnswering} disabled={isAnswering} onClick={confirm}>
              {request.recovery ? t('Retry') : t('Confirm')}
            </button>
          </div>
          <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={isAnswering} onClick={() => setWriting(true)}>
            {t('Custom answer')}
          </button>
        </div>
      )}
    </div>
  );
}

type Scope = {type?: string; mode?: string; path?: string; tool?: string; args?: Record<string, unknown>};
/** Only CAPTCHA/hand-off (`needs-you`) cards omit "Do not ask again" by default. */
const ALWAYS_ASK = ['needs-you'];
/** A tool as a person says the step, as the chat's step words do (chat/view/words.ts): a shell is "Run command", any other
 * tool its name in words with a capital first letter. The terminal client words it the same (remote-cli/terminal/waiting.mjs). */
const toolSubject = (tool: string): string => (tool === 'bash' ? t('Run command') : `${tool.charAt(0).toUpperCase()}${tool.slice(1).replaceAll('_', ' ')}`);

/** What the approval is for, and its detail: exactly the fields the request carries. `prose` is said in words (why it
 * asks, the step's title and action) and wraps as text; `lines` are the command, folder, paths and patterns, as typed. */
function approvalDetail(request: {scope?: Scope; reason?: string; patterns?: unknown}): {subject: string; prose: string[]; lines: string[]} {
  const {scope = {}} = request;
  if (scope.type === 'file' && typeof scope.path === 'string') return {subject: scope.mode === 'read' ? t('Read file') : t('Write file'), prose: [], lines: [scope.path]};
  const args = scope.args ?? {};
  const subject = scope.type === 'network' ? t('Access network') : scope.tool ? toolSubject(scope.tool) : scope.type ?? t('An action');
  // A dev server runs with no sandbox profile, as the person's own terminal would (tools/dev-server.ts): the card says so.
  const prose = [text(request.reason) || text(args.why), text(args.title), text(args.action), scope.tool === 'dev_server' ? t('It runs outside the sandbox.') : ''].filter(Boolean);
  const lines = [text(args.command), text(args.working_dir ?? args.cwd), text(args.path ?? args.file_path), ...(Array.isArray(request.patterns) ? request.patterns.map(text) : [])].filter(Boolean);
  return {subject, prose, lines};
}

/** Where a text names its one value: the words before and after it, in the reader's language. */
const around = (worded: (value: string) => string): [string, string] => {
  const [before = '', after = ''] = worded('\u{E000}').split('\u{E000}');
  return [before, after];
};

/** The exact command a shell command's card may keep, and the Project it holds in (`null`: this chat). */
type ExactCommandOffer = {command: string; project: string | null};

/** "Do not ask again for <command> in <Project>": the exact command, as one line that keeps the Project in
 * view however long the command is; the card's detail shows the command whole. */
function ExactCommandLabel({offer}: {offer: ExactCommandOffer}) {
  const worded = (value: string) => offer.project ? t('Do not ask again for {1} in {2}', value, offer.project) : t('Do not ask again for {1} in this chat', value);
  const [before, after] = around(worded);
  return (
    <span className="suspension__exact" title={worded(offer.command)}>
      <span className="suspension__exact-words">{before}</span>
      <code className="suspension__exact-command">{offer.command}</code>
      <span className="suspension__exact-words">{after}</span>
    </span>
  );
}

function ApprovalDetailDialog({subject, detail, onClose}: {subject: string; detail: string; onClose(): void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => void dialog.current?.showModal(), []);
  return (
    <dialog className="suspension-detail-dialog" ref={dialog} aria-label={subject} onClose={onClose}
      onKeyDown={event => event.stopPropagation()}>
      <header>{subject}
        <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Close')} onClick={() => dialog.current?.close()}>
          <X size={16} aria-hidden />
        </button>
      </header>
      <pre tabIndex={0} className="suspension__detail">{detail}</pre>
    </dialog>
  );
}

function ApprovalCard({chat, request, isAnswering}: {chat: Chat; request: {scope?: Scope; reason?: string; patterns?: unknown; sourceTaskId?: string; source?: Source; once?: boolean; canGrant?: boolean; refusal?: string | null; exactCommand?: ExactCommandOffer}; isAnswering: boolean}) {
  const focus = useCardFocus();
  const [always, setAlways] = useState(false);
  // The exact command alone, beside "this action": one or the other is kept.
  const [exact, setExact] = useState(false);
  const [wholeFolder, setWholeFolder] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const {subject, prose, lines} = approvalDetail(request);
  const chatMode = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.permissionMode ?? 'guard');
  // A request put in words (the step as `action`, why it asks, no command) reads as plain text; the risks that ask
  // every time offer no grant.
  const args = request.scope?.args ?? {};
  const repoHooks = request.scope?.tool === 'user_hooks';
  const commands = repoHooks && Array.isArray(args.commands) ? args.commands.filter((cmd): cmd is string => typeof cmd === 'string') : [];
  const isWorded = typeof args.action === 'string' && args.command === undefined && args.auxApproval === undefined && request.sourceTaskId === undefined;
  const canGrant = typeof request.canGrant === 'boolean' ? request.canGrant : !request.once && !request.source && !ALWAYS_ASK.includes(text(args.risk));
  // A routine is shown with the access it will run with; the daemon names wider access than this chat has, which the person may allow.
  const card = request.scope?.tool === 'routine_update' ? routineCard(text(request.reason), args, chatMode) : undefined;
  const routine = card && request.refusal !== undefined ? {...card, refusal: request.refusal ?? undefined} : card;
  const choices = [
    {label: t('Allow'), verdict: 'allow', isOff: routine?.refusal !== undefined},
    {label: t('Deny'), verdict: 'deny', isOff: false},
  ];
  const isFile = request.scope?.type === 'file' && !!request.scope.path;
  const detail = routine?.detail ?? lines.join('\n');
  const offer = canGrant && typeof request.exactCommand?.command === 'string' ? request.exactCommand : undefined;
  const choose = (verdict: string) => void chat.answer({verdict, always: canGrant && always,
    ...(canGrant && always && isFile && wholeFolder ? {grant: 'folder'} : offer && exact && verdict === 'allow' ? {grant: 'command'} : {})});
  useAnswerActions(chat, isAnswering, choices[0]!.isOff ? undefined : () => choose('allow'), () => choose('deny'));
  return (
    <div
      className="suspension"
      role="group"
      ref={focus}
      tabIndex={-1}
      aria-label={t('Approval')}
      onKeyDown={event => {
        if (isAnswering) return;
        if (event.key === 'Escape') return event.preventDefault(), event.stopPropagation(), choose('deny');
        const index = pickedByKey(event, choices.length);
        if (index !== undefined && !choices[index]!.isOff) (event.preventDefault(), choose(choices[index]!.verdict));
      }}
    >
      <div className="suspension__top" role="region" aria-label={subject} tabIndex={0} data-detail={!isWorded && detail ? '' : undefined}>
        <SourceLine chat={chat} source={request.source} />
        <p className="suspension__title suspension__title--large">{repoHooks ? t('Trust hooks in this repository?') : t('Allow Aux to do this action?')}</p>
        {repoHooks ? (
          <div className="suspension__hooks">
            {text(args.action) && <p>{text(args.action)}</p>}
            {text(args.workspaceRoot) && <p>{t('Repository')}<code>{text(args.workspaceRoot)}</code></p>}
            {text(args.hooksFile) && <p>{t('Hooks file')}<code>{text(args.hooksFile)}</code></p>}
            {commands.length > 0 && <ul aria-label={t('Hook commands')}>{commands.map((command, index) => <li key={index}><code>{command}</code></li>)}</ul>}
          </div>
        ) : isWorded ? (
          <div>
            <p className="suspension__action">{text(args.action)}</p>
            {args.why ? <p className="suspension__why">{text(args.why)}</p> : null}
          </div>
        ) : (
          <>
            <div className="suspension__scope">{subject}
              {detail && <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" aria-haspopup="dialog"
                aria-label={t('Details')} title={t('Details')} onClick={() => setExpanded(true)}>
                <Maximize2 size={13} aria-hidden />
              </button>}
            </div>
            {detail && <pre className="suspension__detail" title={detail} dir="auto">{detail}</pre>}
            {expanded && <ApprovalDetailDialog subject={subject} detail={detail} onClose={() => setExpanded(false)} />}
            {!routine && prose.length ? <p className="suspension__reason">{prose.join('\n')}</p> : null}
            {routine?.refusal ? <p className="suspension__why" role="note">{routine.refusal}</p> : null}
          </>
        )}
      </div>
      <div className="suspension__choices">
        {choices.map((choice, index) => (
          <button key={choice.verdict} type="button" className="suspension__option" aria-busy={isAnswering || undefined} disabled={isAnswering || choice.isOff} onClick={() => choose(choice.verdict)}>
            <span className="suspension__number">{index + 1}</span>
            {choice.label}
          </button>
        ))}
      </div>
      {canGrant ? (
        <label className="suspension__always">
          <input type="checkbox" checked={always} disabled={isAnswering} onChange={event => (setAlways(event.target.checked), event.target.checked && setExact(false))} />
          {repoHooks ? t('Always trust hooks in this repository') : request.scope?.type === 'file' && request.scope.path
            ? (request.scope.mode === 'read' ? t('Always allow reading this file') : t('Always allow reading and writing this file'))
            : text(args.site) ? t('Do not ask again on {1}', text(args.site)) : t('Do not ask again for this action')}
        </label>
      ) : null}
      {offer ? (
        <label className="suspension__always">
          <input type="checkbox" checked={exact} disabled={isAnswering} onChange={event => (setExact(event.target.checked), event.target.checked && setAlways(false))} />
          <ExactCommandLabel offer={offer} />
        </label>
      ) : null}
      {canGrant && isFile && always ? (
        <label className="suspension__always">
          <input type="checkbox" checked={wholeFolder} disabled={isAnswering} onChange={event => setWholeFolder(event.target.checked)} />
          {t('For every file in its folder')}
        </label>
      ) : null}
    </div>
  );
}

/** The daemon's reason, as a sentence: "it needs you to sign in" → "It needs you to sign in." */
const sentence = (why: string): string => (why ? `${why[0]!.toUpperCase()}${why.slice(1)}${/[.!?]$/.test(why) ? '' : '.'}` : '');

/** The needs-you card's answers, as the daemon's handoff reads them. */
const DONE = {verdict: 'allow', always: false, decision: 'once'};
const SKIP = {verdict: 'deny', always: false, decision: 'decline'};

function NeedsYouCard({chat, args, isAnswering}: {chat: Chat; args: Record<string, unknown>; isAnswering: boolean}) {
  const [chosen, setChosen] = useState(0);
  const [reply, setReply] = useState('');
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const choices = [
    {label: t('Done, continue'), keys: chordKeys('Command+Enter'), answer: DONE},
    {label: t('Skip this step'), keys: chordKeys('Escape'), answer: SKIP},
  ];
  const sendReply = () => void chat.answer({verdict: 'deny', always: false, decision: 'reply', message: reply.trim()});
  useAnswerActions(chat, isAnswering, () => void chat.answer(DONE), () => void chat.answer(SKIP));
  return (
    <div
      className="suspension"
      role="group"
      aria-label={t('Aux needs you')}
      onKeyDown={event => {
        if (isAnswering || (event.target as HTMLElement).tagName === 'INPUT') return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const next = event.key === 'ArrowDown' ? 1 : 0;
          setChosen(next);
          buttons.current[next]?.focus();
          return;
        }
        if (event.key === 'Enter' && event.metaKey) return event.preventDefault(), void chat.answer(DONE);
        if (event.key === 'Escape') return event.preventDefault(), event.stopPropagation(), void chat.answer(SKIP);
      }}
    >
      <div className="suspension__top suspension__top--needs-you">
        <p className="suspension__title suspension__title--large">{t('Aux needs you')}</p>
        <p className="suspension__action">{text(args.action)}</p>
        <p className="suspension__why">{[sentence(text(args.why)), t('Take over in its tab or the app, then choose Done.')].filter(Boolean).join(' ')}</p>
      </div>
      <div className="suspension__choices">
        {choices.map((choice, index) => (
          <button key={choice.label} ref={node => { buttons.current[index] = node; }} type="button" className="suspension__option suspension__option--choice" data-chosen={index === chosen || undefined} autoFocus={index === 0} disabled={isAnswering} onFocus={() => setChosen(index)} onClick={() => void chat.answer(choice.answer)}>
            <span className="suspension__number">{index + 1}.</span>
            <span className="suspension__label">{choice.label}</span>
            <Keycaps keys={choice.keys} />
          </button>
        ))}
      </div>
      <div className="suspension__reply suspension__reply--needs-you">
        <input
          className="kit-input suspension__reply-field"
          placeholder={t('Tell the agent what to do instead')}
          aria-label={t('Reply to the agent')}
          value={reply}
          disabled={isAnswering}
          onChange={event => setReply(event.target.value)}
          onKeyDown={event => (!isAnswering && event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && reply.trim() ? (event.preventDefault(), sendReply()) : undefined)}
        />
        <button type="button" className="kit-button kit-button--default kit-button--sm kit-button--pill" disabled={isAnswering || !reply.trim()} onClick={sendReply}>
          {t('Send')}
        </button>
      </div>
    </div>
  );
}

/** The card for what the chat waits on; nothing for a kind it does not know. */
export function SuspensionCard({chat, waiting, isAnswering}: {chat: Chat; waiting: Waiting; isAnswering: boolean}) {
  const key = waiting.suspensionId ?? waiting.id ?? waiting.toolCallId;
  if (waiting.kind === 'secret-request') {
    return <SecretRequestCard key={key} chat={chat} waiting={waiting} request={(waiting.request ?? {}) as SecretRequestPayload} isAnswering={isAnswering} />;
  }
  const request = (waiting.request ?? {}) as {questions?: Question[]; source?: Source; mcpElicitation?: McpElicitation} & Parameters<typeof ConfirmationCard>[0]['request'] & Parameters<typeof ApprovalCard>[0]['request'];
  if (waiting.kind === 'ask-user-question' && Array.isArray(request.questions) && request.questions.length) return <QuestionCard key={key} chat={chat} waiting={waiting} questions={request.questions} source={request.source} elicitation={request.mcpElicitation} isAnswering={isAnswering} />;
  if (waiting.kind === 'action-confirmation') return <ConfirmationCard key={key} chat={chat} request={request} isAnswering={isAnswering} />;
  if (waiting.kind === 'approval' && request.scope?.args?.risk === 'needs-you') return <NeedsYouCard key={key} chat={chat} args={request.scope.args} isAnswering={isAnswering} />;
  if (waiting.kind === 'approval') return <ApprovalCard key={key} chat={chat} request={request} isAnswering={isAnswering} />;
  return null;
}
