import './chips.css';
import {Box, ChevronDown, File, FileText, Folder, Globe, Image, MessageSquare, PenLine, TextSelect, X} from 'lucide-react';
import {lazy, Suspense, useContext, useEffect, useRef, useState} from 'react';
import {canRemove, chipDetail, chipName, chipOf, type Chip} from '../composer/attachments.ts';
import type {Attachment} from '../messages.ts';
import {VisualChatContext, VisualHostContext} from '../visual/context.ts';
import {screenEvidence} from '../../platform/screen-selection.ts';
import {tabIconOf} from '../../platform/favicon.ts';
import {isWebAddress} from '../../platform/link-open.ts';
import {FileActionsContext} from './changed-files.ts';
import {useLinkOpen} from './WebLink.tsx';
import {hasLogo, ProviderLogo} from '../../kit/ProviderLogo.tsx';
import {t} from '../../strings/t.ts';
import {useTooltip} from '../../kit/Tooltip.tsx';

const MarkupEditor = lazy(() => import('./markup/MarkupEditor.tsx').then(module => ({default: module.MarkupEditor})));

/** A file chip's picture: its bytes while it is held here, else the copy the chat stores, read for as long as it is shown. */
function usePicture(chip: Chip, path: unknown): string | undefined {
  const chatId = useContext(VisualChatContext);
  const {readFile} = useContext(VisualHostContext);
  const [stored, setStored] = useState<{chatId: string; path: string; url: string}>();
  const mimeType = chip.kind === 'file' && !chip.image && chip.mimeType.startsWith('image/') ? chip.mimeType : undefined;
  useEffect(() => {
    if (!mimeType || !chatId || !readFile || typeof path !== 'string' || !/^(?:\.\/)?attachments\/(?!\.{1,2}$)[^/\\\0]+$/.test(path)) return;
    const request = new AbortController();
    let url: string | undefined;
    void readFile(chatId, path, {}, request.signal).then(async response => {
      if (!response.ok) return;
      const blob = await response.blob();
      if (request.signal.aborted) return;
      if (blob.type !== 'application/octet-stream' && !blob.type.startsWith('image/')) return;
      url = URL.createObjectURL(blob.type.startsWith('image/') ? blob : blob.slice(0, blob.size, mimeType));
      setStored({chatId, path, url});
    }).catch(() => {});
    return () => {
      request.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [chatId, mimeType, path, readFile]);
  const storedUrl = stored && stored.chatId === chatId && stored.path === path ? stored.url : undefined;
  return chip.kind === 'file' ? chip.image ?? storedUrl : undefined;
}

function Thumbnail({chip, file}: {chip: Chip; file: string | undefined}) {
  // A picture that fails to load falls back to the kind's icon.
  const [failed, setFailed] = useState<string>();
  const picture = chip.kind === 'tab' ? tabIconOf(chip) : file;
  if (chip.kind === 'reading' || chip.kind === 'uploading') return <span className="chip__thumbnail"><span className="kit-spinner" /></span>;
  if (chip.kind === 'model' && hasLogo(chip.provider)) return <ProviderLogo provider={chip.provider} size={32} />;
  if (picture && picture !== failed)
    return (
      <span className="chip__thumbnail" data-picture={chip.kind}>
        <img src={picture} alt="" onError={() => setFailed(picture)} />
      </span>
    );
  const Icon = chip.kind === 'tab' ? Globe : chip.kind === 'selection' ? TextSelect : chip.kind === 'folder' ? Folder : chip.kind === 'chat' ? MessageSquare : chip.kind === 'model' ? Box : chip.mimeType.startsWith('image/') ? Image : chip.mimeType.startsWith('text/') ? FileText : File;
  return (
    <span className="chip__thumbnail">
      <Icon size={18} strokeWidth={1.75} aria-hidden />
    </span>
  );
}

/** A chip's face: its picture or icon, name and detail line. `onMarkUp`: the picture is a button that opens it to mark up. */
function Face({chip, picture, onMarkUp}: {chip: Chip; picture: string | undefined; onMarkUp?: (() => void) | undefined}) {
  const tooltip = useTooltip(t('Mark up'));
  return (
    <>
      {onMarkUp ? (
        <button type="button" className="chip__markup" aria-label={t('Mark up {1}', chipName(chip))} onClick={onMarkUp} {...tooltip.trigger}>
          <Thumbnail chip={chip} file={picture} />
          <PenLine className="chip__markup-glyph" size={14} strokeWidth={1.75} aria-hidden />
          {tooltip.tip}
        </button>
      ) : (
        <Thumbnail chip={chip} file={picture} />
      )}
      <span className="chip__text">
        <span className="chip__name">{chipName(chip)}</span>
        <span className="chip__detail" role={chip.kind === 'reading' || chip.kind === 'uploading' ? 'status' : undefined}>{chipDetail(chip)}</span>
      </span>
    </>
  );
}

export function ReadingFileChip({name}: {name: string}) {
  return <span className="chip" title={name}><Face chip={{kind: 'reading', name}} picture={undefined} /></span>;
}

/* See THIRD_PARTY.md for applicable source credits. */
export function AttachmentChip({attachment, isUploading = false, failure, onRetry, retryWillSend, onRemove, onReplace, opens = false}: {
  attachment: Attachment;
  isUploading?: boolean;
  failure?: string | undefined;
  onRetry?: () => void;
  retryWillSend?: boolean;
  onRemove?: (() => void) | undefined;
  onReplace?: ((attachment: Attachment) => void) | undefined;
  opens?: boolean;
}) {
  const chip = chipOf(attachment, isUploading);
  const picture = usePicture(chip, attachment.path);
  const [isMarkingUp, setMarkingUp] = useState(false);
  const canMarkUp = onReplace !== undefined && picture !== undefined && chip.kind === 'file' && !chip.pasted;
  const name = chipName(chip);
  const failed = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (failure !== undefined) failed.current?.scrollIntoView({block: 'nearest', inline: 'nearest'});
  }, [failure]);
  const files = useContext(FileActionsContext);
  const link = useLinkOpen(opens && chip.kind === 'tab' ? chip.url : undefined);
  const path = opens && chip.kind === 'file' && typeof attachment.path === 'string' ? attachment.path : undefined;
  if (opens && chip.kind === 'tab' && isWebAddress(chip.url))
    return (
      <>
        <a className="chip" href={chip.url} target="_blank" rel="noreferrer" title={name} {...link.on}>
          <Face chip={chip} picture={picture} />
        </a>
        {link.menu}
      </>
    );
  if (path && files)
    return (
      <button type="button" className="chip" title={name} onClick={() => files.open(path)}>
        <Face chip={chip} picture={picture} />
      </button>
    );
  return (
    <span ref={failed} className={failure === undefined ? 'chip' : 'chip chip--failed'} title={failure === undefined ? name : `${name}\n${failure}`}>
      {failure === undefined ? (
        <Face chip={chip} picture={picture} onMarkUp={canMarkUp ? () => setMarkingUp(true) : undefined} />
      ) : (
        <>
          <span className="chip__text">
            <span className="chip__name">{name}</span>
            <span className="chip__detail" role="alert" aria-label={failure}>{t('Upload failed')}</span>
          </span>
          <button type="button" className="kit-button kit-button--secondary kit-button--xs" onClick={onRetry}>
            {retryWillSend ? t('Retry and send') : t('Retry')}
          </button>
        </>
      )}
      {canMarkUp && isMarkingUp ? (
        <Suspense fallback={null}>
          <MarkupEditor
            picture={picture!}
            name={name}
            onCancel={() => setMarkingUp(false)}
            onDone={marked => (setMarkingUp(false), marked ? onReplace!({id: attachment.id, type: 'file', name: marked.name, mimeType: 'image/png', data: marked.data}) : undefined)}
          />
        </Suspense>
      ) : null}
      {onRemove && canRemove(chip) ? (
        <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs chip__remove" aria-label={t('Remove {1}', name)} onClick={onRemove}>
          <X size={12} strokeWidth={1.75} aria-hidden />
        </button>
      ) : null}
    </span>
  );
}

/** Several attachments on a sent message: a single flat chip with a subtle "+N" count indicator, which a press
 * expands into every chip, each one opening as it does alone; Show less gathers them again. */
export function AttachmentStack({attachments}: {attachments: readonly Attachment[]}) {
  const evidence = screenEvidence(attachments);
  const first = attachments.find(item => !evidence.includes(item))!;
  const chip = chipOf(first, false);
  // One attachment is its own chip, which reads its picture itself.
  const picture = usePicture(chip, attachments.length > 1 ? first.path : undefined);
  const [isFanned, setFanned] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const moved = useRef(false);
  // The keyboard follows the control that changed it: to Show less when fanned, back to the summary chip when gathered.
  useEffect(() => {
    if (moved.current) toggle.current?.focus();
  }, [isFanned]);
  const change = (fanned: boolean) => ((moved.current = true), setFanned(fanned));
  if (attachments.length === 1) return <AttachmentChip attachment={attachments[0]!} opens />;
  if (isFanned)
    return (
      <div className="chip-fan" role="group" aria-label={t('{1} attachments', attachments.length)}>
        {attachments.map(attachment => <AttachmentChip key={attachment.id} attachment={attachment} opens />)}
        <button ref={toggle} type="button" className="kit-button kit-button--ghost kit-button--xs kit-button--pill" aria-expanded onClick={() => change(false)}>
          {t('Show less')}
        </button>
      </div>
    );
  const more = attachments.length - evidence.length - 1;
  const summary = more ? t('{1} attachments', more + 1) : t('Screen selection with text');
  return (
    <button
      ref={toggle}
      type="button"
      className="chip chip-summary"
      aria-expanded={false}
      aria-label={summary}
      title={summary}
      onClick={() => change(true)}
    >
      <Face chip={!more && chip.kind === 'file' ? {...chip, name: t('Screen selection')} : chip} picture={picture} />
      <span className="chip-summary__more" aria-hidden>
        {more > 0 && <span className="chip-summary__count">+{more}</span>}
        <ChevronDown className="chip-summary__chevron" size={12} strokeWidth={1.75} />
      </span>
    </button>
  );
}
