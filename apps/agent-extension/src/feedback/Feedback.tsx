import {Check, FileImage, Film, Paperclip, X} from 'lucide-react';
import {useEffect, useRef, useState, type FormEvent} from 'react';
import type {FeedbackReply} from '../platform/service.ts';
import {t} from '../strings/t.ts';
import {DRAFT_KEY, MAX_MESSAGE, type Category, type Draft} from './draft.ts';

const MAX_FILES = 4;
const MEBIBYTE = 1024 * 1024;
const MAX_UPLOAD_BYTES = 24 * MEBIBYTE - 64 * 1024; // Leave room for the multipart fields and boundaries.
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/heic'];
const VIDEO_TYPES = ['video/mp4', 'video/quicktime', 'video/webm'];
const ACCEPT = [...IMAGE_TYPES, ...VIDEO_TYPES, '.heic', '.mov'].join(',');
const categories: readonly {value: Category; label(): string; prompt(): string}[] = [
  {value: 'bug', label: () => t('Bug'), prompt: () => t('What happened, and what did you expect instead?')},
  {value: 'idea', label: () => t('Idea'), prompt: () => t('What would make Aux better for you?')},
  {value: 'question', label: () => t('Question'), prompt: () => t('What would you like to know?')},
  {value: 'other', label: () => t('Other'), prompt: () => t('What’s on your mind?')},
];

type Upload = {file: File; kind: 'image' | 'video'};
export type Diagnostics = {version: string; system: string};
const EMPTY_DRAFT: Draft = {category: 'bug', message: '', contact: ''};

function readDraft(storage: Storage): Draft {
  try {
    const draft = JSON.parse(storage.getItem(DRAFT_KEY) ?? 'null') as Partial<Draft> | null;
    if (draft && typeof draft.message === 'string')
      return {
        category: categories.find(category => category.value === draft.category)?.value ?? 'bug',
        message: draft.message.slice(0, MAX_MESSAGE),
        contact: typeof draft.contact === 'string' ? draft.contact.slice(0, 254) : '',
      };
  } catch {
    // The form still works when local storage is unavailable or the draft cannot be read.
  }
  return EMPTY_DRAFT;
}

function saveDraft(storage: Storage, draft: Draft) {
  try {
    if (draft.message || draft.contact || draft.category !== EMPTY_DRAFT.category) storage.setItem(DRAFT_KEY, JSON.stringify(draft));
    else storage.removeItem(DRAFT_KEY);
  } catch {
    // Storage is best effort, especially in private windows.
  }
}

const REPLY_ADDRESS = /^[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+$/;

function sizeLimit() {
  return t('Keep attachments under 24 MB total. Pictures can be up to 8 MB and recordings up to 20 MB.');
}

function unsupportedFile() {
  return t('Attach pictures (PNG, JPEG, GIF, WebP, HEIC) or recordings (MP4, MOV, WebM).');
}

function serviceError(code?: string): string {
  switch (code) {
    case 'RATE_LIMITED': return t('That’s a lot of feedback at once. Try again in a little while.');
    case 'TOO_LARGE': return sizeLimit();
    case 'UNSUPPORTED_FILE': return unsupportedFile();
    case 'INVALID': return t('Check what you wrote and try again.');
    default: return t('Feedback can’t be sent right now. Your words are kept here; try again later.');
  }
}

function uploadKind(file: File): Upload['kind'] | undefined {
  if (IMAGE_TYPES.includes(file.type) || /\.(png|jpe?g|gif|webp|heic)$/i.test(file.name)) return 'image';
  if (VIDEO_TYPES.includes(file.type) || /\.(mp4|mov|webm)$/i.test(file.name)) return 'video';
}

export function Feedback({storage, readDiagnostics, send, close, troubleshoot}: {
  storage: Storage;
  readDiagnostics(): Promise<Diagnostics>;
  send(form: FormData): Promise<FeedbackReply>;
  close(): Promise<void>;
  troubleshoot?(): void;
}) {
  const [draft, setDraft] = useState(() => readDraft(storage));
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [diagnostics, setDiagnostics] = useState<Diagnostics>({version: '', system: ''});
  const [problem, setProblem] = useState('');
  const [dragging, setDragging] = useState(false);
  const [isSending, setSending] = useState(false);
  const [isSent, setSent] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const message = useRef<HTMLTextAreaElement>(null);
  const sentHeading = useRef<HTMLHeadingElement>(null);
  const sendInProgress = useRef(false);
  const dragDepth = useRef(0);
  const category = categories.find(item => item.value === draft.category)!;

  useEffect(() => {
    let active = true;
    void readDiagnostics().then(value => { if (active) setDiagnostics(value); });
    return () => { active = false; };
  }, [readDiagnostics]);

  // A drag that ends without a drop (Escape, or the window losing it) leaves no drop state behind.
  useEffect(() => {
    const clear = () => (dragDepth.current = 0, setDragging(false));
    window.addEventListener('dragend', clear);
    window.addEventListener('blur', clear);
    return () => (window.removeEventListener('dragend', clear), window.removeEventListener('blur', clear));
  }, []);

  useEffect(() => {
    if (isSent) sentHeading.current?.focus();
    else message.current?.focus({preventScroll: true});
  }, [isSent]);

  function edit(changes: Partial<Draft>) {
    const edited = {...draft, ...changes};
    setDraft(edited);
    saveDraft(storage, edited);
    setProblem('');
  }

  function attach(files: FileList) {
    if (sendInProgress.current || isSent) return;
    const accepted = [...uploads];
    let error = '';
    let totalBytes = accepted.reduce((sum, {file}) => sum + file.size, 0);
    for (const file of files) {
      if (accepted.length >= MAX_FILES) {
        error ||= t('Attach up to 4 files.');
        break;
      }
      const kind = uploadKind(file);
      if (!kind) {
        error ||= unsupportedFile();
        continue;
      }
      const limit = kind === 'image' ? 8 : 20;
      if (file.size > limit * MEBIBYTE) {
        error ||= t('“{1}” wasn’t attached. Its size exceeds {2} MB.', file.name, limit);
        continue;
      }
      if (totalBytes + file.size > MAX_UPLOAD_BYTES) {
        error ||= t('“{1}” wasn’t attached. Keep attachments under 24 MB total.', file.name);
        continue;
      }
      accepted.push({file, kind});
      totalBytes += file.size;
    }
    setUploads(accepted);
    setProblem(error);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft.message.trim() || sendInProgress.current || isSent) return;
    if (draft.contact.trim() && !REPLY_ADDRESS.test(draft.contact.trim())) return setProblem(t('Please enter a valid email address'));
    sendInProgress.current = true;
    setSending(true);
    setProblem('');
    const form = new FormData();
    form.set('category', draft.category);
    form.set('message', draft.message.trim());
    if (draft.contact.trim()) form.set('contact', draft.contact.trim());
    if (diagnostics.version) form.set('version', diagnostics.version);
    if (diagnostics.system) form.set('system', diagnostics.system);
    for (const {file} of uploads) form.append('file', file);
    try {
      const reply = await send(form);
      if (!reply.ok) {
        setProblem(serviceError(reply.code));
        return;
      }
      if (JSON.stringify(readDraft(storage)) === JSON.stringify(draft)) saveDraft(storage, EMPTY_DRAFT);
      setDraft(EMPTY_DRAFT);
      setUploads([]);
      setSent(true);
    } catch {
      setProblem(t('Couldn’t reach Aux. Check your connection and try again.'));
    } finally {
      sendInProgress.current = false;
      setSending(false);
    }
  }

  if (isSent)
    return <main className="feedback-page feedback-page--sent">
      <Check size={24} strokeWidth={1.75} aria-hidden />
      <h1 ref={sentHeading} tabIndex={-1}>{t('Thanks, it’s sent')}</h1>
      <div className="feedback-actions">
        <button className="kit-button kit-button--secondary" type="button" onClick={() => setSent(false)}>{t('Send another')}</button>
        <button className="kit-button kit-button--default" type="button" onClick={() => void close().catch(() => setProblem(t('Could not close the tab.')))}>{t('Done')}</button>
      </div>
      {problem && <p className="feedback-problem" role="alert">{problem}</p>}
    </main>;

  return <main className="feedback-shell"
    onPaste={event => {
      if (!event.clipboardData.files.length || sendInProgress.current) return;
      event.preventDefault();
      attach(event.clipboardData.files);
    }}
    onDragEnter={event => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      dragDepth.current++;
      setDragging(true);
    }}
    onDragLeave={() => {
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDragging(false);
    }}
    onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
    onDrop={event => {
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      attach(event.dataTransfer.files);
    }}>
    <div className="feedback-page">
      <header>
        <h1>{t('Submit feedback')}</h1>
        <p>{t('Something broken, missing or confusing? It goes straight to the people building Aux.')}</p>
        {troubleshoot && <button type="button" className="kit-button kit-button--secondary feedback-troubleshoot" onClick={troubleshoot}>{t('Troubleshoot Aux')}</button>}
      </header>
      <form onSubmit={event => void submit(event)}>
        <fieldset className="feedback-categories" aria-label={t('Kind of feedback')} disabled={isSending}>
          {categories.map(item => <label key={item.value}>
            <input type="radio" name="category" value={item.value} checked={draft.category === item.value} onChange={() => edit({category: item.value})} />
            <span>{item.label()}</span>
          </label>)}
        </fieldset>
        <label className="feedback-field">
          <span>{t('Your feedback')}</span>
          <textarea ref={message} className="kit-input" placeholder={category.prompt()} value={draft.message} maxLength={MAX_MESSAGE} required disabled={isSending} onChange={event => edit({message: event.currentTarget.value})}
            onKeyDown={event => {
              if (event.key === 'Enter' && event.metaKey && !event.nativeEvent.isComposing && draft.message.trim()) event.currentTarget.form?.requestSubmit();
            }} />
        </label>
        <button className="kit-button feedback-drop" type="button" data-dragging={dragging || undefined} disabled={isSending || uploads.length >= MAX_FILES}
          onClick={() => picker.current?.click()}>
          <Paperclip size={17} strokeWidth={1.75} aria-hidden />
          {uploads.length >= MAX_FILES ? t('4 files attached') : dragging ? t('Drop to attach') : t('Drop, paste or choose pictures and recordings')}
        </button>
        <input hidden ref={picker} aria-label={t('Choose pictures and recordings')} type="file" multiple accept={ACCEPT} onChange={event => {
          if (event.currentTarget.files) attach(event.currentTarget.files);
          event.currentTarget.value = '';
        }} />
        {uploads.length > 0 && <ul className="feedback-files">
          {uploads.map(({file, kind}, index) => <li key={`${file.name}:${file.lastModified}:${index}`}>
            {kind === 'image' ? <FileImage size={16} aria-hidden /> : <Film size={16} aria-hidden />}
            <span title={file.name}>{file.name}</span>
            <button aria-label={t('Remove attachment')} title={t('Remove attachment')} className="kit-button kit-button--ghost kit-button--icon-sm" type="button" disabled={isSending} onClick={() => {
              setUploads(current => current.filter((_, at) => at !== index));
              setProblem('');
            }}><X size={14} aria-hidden /></button>
          </li>)}
        </ul>}
        <label className="feedback-field">
          <span>{t('Email, if you’d like a reply (optional)')}</span>
          <input className="kit-input" type="email" autoComplete="email" maxLength={254} value={draft.contact} disabled={isSending} onChange={event => edit({contact: event.currentTarget.value})} />
        </label>
        {problem && <p className="feedback-problem" role="alert">{problem}</p>}
        <footer>
          <p>{t('Sent with what you write and attach, and your Aux and macOS versions. Nothing else from your browser.')}
            {(diagnostics.version || diagnostics.system) && <small>{[diagnostics.version && `Aux ${diagnostics.version}`, diagnostics.system && `macOS ${diagnostics.system}`].filter(Boolean).join(' · ')}</small>}
          </p>
          <button className="kit-button kit-button--default" type="submit" disabled={isSending || !draft.message.trim()} aria-busy={isSending}>
            {isSending && <span className="kit-spinner" aria-hidden />}
            {t('Send')}
          </button>
        </footer>
      </form>
    </div>
  </main>;
}
