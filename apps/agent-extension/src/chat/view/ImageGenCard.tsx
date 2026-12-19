// Generated and attached images share the same loading frame, reveal and file controls.
import './image-gen.css';
import {Download, Image as ImageIcon} from 'lucide-react';
import {useContext, useEffect, useRef, useState, type CSSProperties, type SyntheticEvent} from 'react';
import type {ToolStep} from '../rows.ts';
import {plainMessage} from '../../settings/toasts.ts';
import {t} from '../../strings/t.ts';
import {captureToneSampler, type Tone} from '../live-view/capture-tones.ts';
import {FileActionsContext, type FileActions} from './changed-files.ts';
import {CopyButton} from './CopyButton.tsx';
import {FileMenu} from './FileMenu.tsx';
import {isAttachmentTool} from '../attached-images.ts';
import {imageGenMeta, imageLoadingLabel, inlineDownloadName, type GeneratedImageRef, type ImageShape} from './image-gen.ts';

async function dataUrlToBlob(src: string): Promise<Blob> {
  const response = await fetch(src);
  return response.blob();
}

async function toPngBlob(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob;
  if (typeof createImageBitmap === 'function' && typeof OffscreenCanvas !== 'undefined') {
    const bitmap = await createImageBitmap(blob);
    try {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
      return await canvas.convertToBlob({type: 'image/png'});
    } finally {
      bitmap.close();
    }
  }
  return blob;
}

function InlineDownloadButton({src, mimeType, onError}: {src: string; mimeType?: string; onError?(error: unknown): void}) {
  const download = () => {
    void dataUrlToBlob(src).then(blob => {
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = inlineDownloadName(mimeType || blob.type);
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
    }, error => onError?.(error));
  };
  return (
    <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={t('Download')} title={t('Download')} onClick={download}>
      <Download size={14} strokeWidth={1.75} aria-hidden />
    </button>
  );
}

function ImageGenFrame({
  shape,
  image,
  label,
  prompt,
  actions,
  index,
  showCaption,
  attachment,
}: {
  shape: ImageShape;
  image: GeneratedImageRef | undefined;
  label: string;
  prompt: string;
  actions: FileActions | undefined;
  index: number;
  showCaption: boolean;
  attachment: boolean;
}) {
  const [blobUrl, setBlobUrl] = useState<string>();
  const [readFailed, setReadFailed] = useState(false);
  const [decoded, setDecoded] = useState<{src: string; ratio: string}>();
  const [tone, setTone] = useState<Tone>();
  const sampler = useRef<ReturnType<typeof captureToneSampler>>(undefined);
  const filePath = image?.kind === 'file' ? image.path : undefined;

  useEffect(() => {
    setReadFailed(false);
    setBlobUrl(undefined);
    if (!filePath || !actions) return;
    setTone(undefined);
    const reading = new AbortController();
    let created: string | undefined;
    void actions.read(filePath, reading.signal).then(
      blob => {
        if (reading.signal.aborted) return;
        created = URL.createObjectURL(blob);
        setBlobUrl(created);
      },
      () => {
        if (!reading.signal.aborted) setReadFailed(true);
      },
    );
    return () => {
      reading.abort();
      if (created) URL.revokeObjectURL(created);
    };
  }, [actions, filePath]);

  const src = image?.kind === 'inline' ? image.src : blobUrl;
  const ready = decoded && decoded.src === src ? decoded : undefined;
  const state = ready ? 'ready' : readFailed ? 'failed' : 'loading';
  const delayStyle = index > 0 ? ({'--aux-image-gen-delay': `${index * -1.4}s`} as CSSProperties) : undefined;
  const alt = attachment ? t('Image attachment') : prompt || t('Generated image');
  const openLabel = attachment ? t('Open file') : t('Open generated image');

  const onImageLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    if (!src) return;
    const img = event.currentTarget;
    setDecoded({src, ratio: `${img.naturalWidth} / ${img.naturalHeight}`});
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      sampler.current ??= captureToneSampler();
      const sampled = sampler.current(
        img,
        {width: img.naturalWidth, height: img.naturalHeight},
        {width: img.clientWidth || img.naturalWidth, height: img.clientHeight || img.naturalHeight},
      );
      setTone(sampled.top);
    }
  };

  const copyInlineImage = async () => {
    if (image?.kind !== 'inline') return;
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
      throw new Error(t('There was an error copying the file.'));
    }
    const png = await toPngBlob(await dataUrlToBlob(image.src));
    await navigator.clipboard.write([new ClipboardItem({[png.type || 'image/png']: png})]);
  };

  const reportCopyError = actions
    ? (error: unknown) => actions.toast('error', plainMessage(error, t('There was an error copying the file.')))
    : undefined;
  const reportDownloadError = actions
    ? (error: unknown) => actions.toast('error', plainMessage(error, t('Something went wrong')))
    : undefined;

  const hasFileControls = Boolean(filePath && actions);
  const inlineImage = image?.kind === 'inline' ? image : undefined;

  return (
    <div
      className="chat-image-gen__frame"
      data-shape={shape}
      data-state={state}
      style={ready ? {...delayStyle, aspectRatio: ready.ratio} : delayStyle}
      role={state === 'loading' ? 'status' : undefined}
      aria-live={state === 'loading' ? 'polite' : undefined}
      aria-label={state === 'loading' ? label : undefined}
    >
      <div className="chat-image-gen__canvas" aria-hidden>
        <div className="chat-image-gen__orb chat-image-gen__orb--a" />
        <div className="chat-image-gen__orb chat-image-gen__orb--b" />
        <div className="chat-image-gen__sweep" />
        <div className="chat-image-gen__grain" />
        {showCaption && state === 'loading' ? (
          <div className="chat-image-gen__status">
            <span className="chat-image-gen__status-row">
              <ImageIcon className="chat-image-gen__icon" size={14} strokeWidth={1.75} aria-hidden />
              <span className="chat-image-gen__label">{label}</span>
            </span>
            {prompt ? <span className="chat-image-gen__prompt">{prompt}</span> : null}
          </div>
        ) : null}
      </div>

      {src ? (
        filePath && actions ? (
          <button
            type="button"
            className="chat-image-gen__trigger"
            aria-label={openLabel}
            onClick={() => actions.open(filePath)}
          >
            <img
              className="chat-image-gen__img"
              src={src}
              alt={alt}
              onLoad={onImageLoad}
              onError={() => setReadFailed(true)}
            />
          </button>
        ) : (
          <img
            className="chat-image-gen__img"
            src={src}
            alt={alt}
            onLoad={onImageLoad}
            onError={() => setReadFailed(true)}
          />
        )
      ) : null}

      {ready && (hasFileControls || inlineImage) ? (
        <div className="chat-image-gen__chrome" data-tone={tone}>
          {hasFileControls ? (
            <>
              <CopyButton onCopy={() => actions!.copyFile(filePath!)} onError={reportCopyError} />
              <FileMenu actions={actions!} path={filePath!} />
            </>
          ) : inlineImage ? (
            <>
              <CopyButton onCopy={copyInlineImage} onError={reportCopyError} />
              <InlineDownloadButton src={inlineImage.src} mimeType={inlineImage.mimeType} onError={reportDownloadError} />
            </>
          ) : null}
        </div>
      ) : null}

      {readFailed && filePath && actions ? (
        <div className="chat-image-gen__fallback">
          <button type="button" className="kit-button kit-button--outline kit-button--xs" onClick={() => actions.open(filePath)}>
            {openLabel}
          </button>
          <FileMenu actions={actions} path={filePath} triggerClassName="kit-button kit-button--outline kit-button--icon-xs chat-file__menu" />
        </div>
      ) : null}
    </div>
  );
}

export function ImageGenCard({step}: {step: ToolStep}) {
  const actions = useContext(FileActionsContext);
  const meta = imageGenMeta(step);
  const attachment = isAttachmentTool(step.name);
  const label = attachment ? t('Loading…') : imageLoadingLabel(meta);
  const isRunning = step.state === 'running';
  const slots: (GeneratedImageRef | undefined)[] = isRunning
    ? Array.from({length: meta.placeholderCount}, () => undefined)
    : meta.images.filter(image => image.kind === 'inline' || Boolean(actions));
  const isGrid = slots.length > 1;

  return (
    <div className={isGrid ? 'chat-image-gen chat-image-gen--grid' : 'chat-image-gen'} data-shape={meta.shape}>
      {slots.map((image, index) => (
        <ImageGenFrame
          key={`${step.id}:${index}`}
          shape={meta.shape}
          image={image}
          label={label}
          attachment={attachment}
          prompt={attachment ? '' : meta.prompt}
          actions={actions}
          index={index}
          showCaption={!isGrid || index === 0}
        />
      ))}
    </div>
  );
}
