// Real-time annotated bug-repro compositor: draws subtle Aux-accent click rings and a crisp
// monochrome single-key-per-cap keypress HUD onto the recorded video stream + step timeline.
import {chordKeys, type Key} from '../../kit/shortcut.ts';

export type ReproInputEvent =
  | {kind: 'click'; at: number; x: number; y: number; button: number; target: string}
  | {kind: 'key'; at: number; key: string; code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; redacted?: boolean}
  | {kind: 'navigate'; at: number; url: string; title: string};

export type ReproStep = {
  id: string;
  offsetMs: number;
  kind: 'click' | 'key' | 'type' | 'navigate';
  label: string;
  keys?: readonly Key[];
  text?: string;
  target?: string;
  url?: string;
};

export type ClickRing = {x: number; y: number; at: number; button: number};
export type KeyHudEntry = {keys: readonly Key[]; at: number};

export type CompletedReproClip = {
  file: File;
  summaryFile: File;
  filename: string;
  mimeType: string;
  durationMs: number;
  width: number;
  height: number;
  thumbnailDataUrl: string;
  steps: readonly ReproStep[];
  summaryMarkdown: string;
  pageTitle: string;
  pageUrl: string;
};

export const CLICK_RING_MS = 550;
export const KEY_HUD_MS = 1600;
const KEY_HUD_FADE_MS = 300;
const MAX_HUD_CAPS = 6;
const TYPE_COALESCE_MS = 900;

const SPECIAL_KEY_NAME: Record<string, string> = {
  ' ': 'Space',
  Enter: 'Enter',
  Tab: 'Tab',
  Escape: 'Escape',
  Backspace: 'Backspace',
  Delete: 'Delete',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Home: 'Home',
  End: 'End',
  Insert: 'Insert',
};

/** Map a DOM keydown event into single-keycap descriptors matching Aux's Keycaps (one key per cap). */
export function keysFromInputEvent(event: Extract<ReproInputEvent, {kind: 'key'}>, isMac = true): Key[] {
  if (event.redacted) return [{glyph: '•••', name: 'Redacted'}];
  const parts: string[] = [];
  if (event.ctrlKey) parts.push('Ctrl');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) {
    // Only show Shift as its own cap for chords or non-printable keys, not for uppercase letters like "A" or "?".
    const isPlainPrintable = event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey && event.key !== ' ';
    if (!isPlainPrintable) parts.push('Shift');
  }
  if (event.metaKey) parts.push('Meta');

  const named = SPECIAL_KEY_NAME[event.key];
  if (named) {
    parts.push(named);
    return chordKeys(parts.join('+'), isMac);
  }
  if (event.key.length === 1) {
    // Keep exact single key cap (uppercased for shortcut chords, crisp character for plain keys).
    const keyChar = parts.length > 0 ? event.key.toUpperCase() : event.key;
    if (parts.length > 0) {
      return [...chordKeys(parts.join('+'), isMac), {glyph: keyChar, name: keyChar}];
    }
    return [{glyph: keyChar, name: keyChar}];
  }
  parts.push(event.key);
  return chordKeys(parts.join('+'), isMac);
}

export function formatStepTime(ms: number): string {
  const clamped = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(clamped / 60);
  const seconds = clamped % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** Append an event to the structured repro step timeline, coalescing consecutive plain typing cleanly. */
export function appendReproStep(
  steps: readonly ReproStep[],
  event: ReproInputEvent,
  startedAt: number,
  nextId: () => string = () => crypto.randomUUID(),
): ReproStep[] {
  const offsetMs = Math.max(0, event.at - startedAt);
  if (event.kind === 'click') {
    const verb = event.button === 2 ? 'Right-click' : 'Click';
    const label = event.target ? `${verb} ${event.target}` : `${verb} at (${Math.round(event.x * 100)}%, ${Math.round(event.y * 100)}%)`;
    return [...steps, {id: nextId(), offsetMs, kind: 'click', label, target: event.target}];
  }
  if (event.kind === 'navigate') {
    const last = steps.at(-1);
    if (last?.kind === 'navigate' && last.url === event.url) return [...steps];
    return [...steps, {id: nextId(), offsetMs, kind: 'navigate', label: `Navigate to ${event.url || '/'}`, url: event.url}];
  }

  // Key event
  const keys = keysFromInputEvent(event);
  if (event.redacted) {
    const last = steps.at(-1);
    if (last?.kind === 'type' && last.text === '•••' && offsetMs - last.offsetMs <= TYPE_COALESCE_MS) {
      return [...steps];
    }
    return [...steps, {id: nextId(), offsetMs, kind: 'type', label: 'Type in secure field', text: '•••', keys}];
  }
  const isPlainChar = event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey;
  if (isPlainChar) {
    const last = steps.at(-1);
    if (last?.kind === 'type' && last.text && last.text !== '•••' && offsetMs - last.offsetMs <= TYPE_COALESCE_MS && last.text.length < 64) {
      const combined = last.text + event.key;
      return [...steps.slice(0, -1), {...last, offsetMs, text: combined, label: `Type "${combined}"`}];
    }
    return [...steps, {id: nextId(), offsetMs, kind: 'type', label: `Type "${event.key}"`, text: event.key}];
  }
  const display = keys.map(item => item.glyph).join(' ');
  return [...steps, {id: nextId(), offsetMs, kind: 'key', label: `Press ${display}`, keys}];
}

export function formatReproStepsMarkdown(
  meta: {pageTitle: string; pageUrl: string; durationMs: number; width: number; height: number; filename: string},
  steps: readonly ReproStep[],
): string {
  const lines = [
    '## Bug Repro Clip',
    `- File: \`${meta.filename}\``,
    ...(meta.pageTitle || meta.pageUrl ? [`- Page: ${meta.pageTitle ? `${meta.pageTitle} (${meta.pageUrl})` : meta.pageUrl}`] : []),
    `- Duration: ${formatStepTime(meta.durationMs)}${meta.width && meta.height ? ` · ${meta.width} × ${meta.height}` : ''}`,
    '',
  ];
  if (!steps.length) {
    lines.push('No pointer or keyboard steps recorded.');
  } else {
    lines.push('### Steps');
    steps.forEach((step, index) => {
      lines.push(`${index + 1}. \`${formatStepTime(step.offsetMs)}\` ${step.label}`);
    });
  }
  return `${lines.join('\n')}\n`;
}

const PREFERRED_MIME_TYPES = [
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4',
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
];

export function pickRecordingMimeType(isSupported?: (mime: string) => boolean): {mimeType: string; extension: 'mp4' | 'webm'} {
  const check = isSupported ?? (mime => typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(mime));
  for (const candidate of PREFERRED_MIME_TYPES) {
    if (check(candidate)) {
      return {mimeType: candidate, extension: candidate.startsWith('video/mp4') ? 'mp4' : 'webm'};
    }
  }
  return {mimeType: 'video/webm', extension: 'webm'};
}

function drawRoundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export type CompositorOverlayOptions = {
  width: number;
  height: number;
  now: number;
  clicks: readonly ClickRing[];
  keyHud: readonly KeyHudEntry[];
  accentColor?: string;
  scheme?: 'light' | 'dark';
  reducedMotion?: boolean;
};

/** Render subtle Aux-accent click rings and a crisp monochrome single-key-per-cap keypress HUD onto a 2D canvas. */
export function renderCompositorOverlays(ctx: CanvasRenderingContext2D, options: CompositorOverlayOptions) {
  const {width, height, now, clicks, keyHud, accentColor = '#0071e8', scheme = 'dark', reducedMotion = false} = options;
  const scale = Math.max(0.85, Math.min(1.6, width / 1280));

  // 1. Subtle Aux-accent click rings
  for (const ring of clicks) {
    const age = now - ring.at;
    if (age < 0 || age > CLICK_RING_MS) continue;
    const progress = age / CLICK_RING_MS;
    const eased = 1 - Math.pow(1 - progress, 3);
    const alpha = Math.max(0, 1 - progress);
    const cx = ring.x * width;
    const cy = ring.y * height;
    const radius = reducedMotion ? 16 * scale : (9 + 19 * eased) * scale;

    ctx.save();
    // Subtle translucent inner wash
    ctx.globalAlpha = alpha * 0.16;
    ctx.fillStyle = accentColor;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fill();

    // Crisp contrast halo so the ring stays legible over light, dark, and saturated brand buttons
    ctx.globalAlpha = alpha * 0.78;
    ctx.strokeStyle = scheme === 'dark' ? 'rgba(0, 0, 0, 0.72)' : 'rgba(255, 255, 255, 0.92)';
    ctx.lineWidth = 4.5 * scale;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.stroke();

    // Crisp Aux-accent ring
    ctx.globalAlpha = alpha * 0.95;
    ctx.strokeStyle = accentColor;
    ctx.lineWidth = 2.4 * scale;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.stroke();

    // Small crisp center anchor dot during first half of click
    if (progress < 0.55) {
      ctx.globalAlpha = (1 - progress / 0.55) * 0.85;
      ctx.fillStyle = accentColor;
      ctx.beginPath();
      ctx.arc(cx, cy, 3.25 * scale, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // 2. Crisp monochrome keypress HUD (single key per cap, matching Aux's shortcut caps)
  const visibleEntries = keyHud.filter(entry => now - entry.at >= 0 && now - entry.at <= KEY_HUD_MS);
  if (!visibleEntries.length) return;
  const newest = visibleEntries.at(-1)!;
  const remaining = KEY_HUD_MS - (now - newest.at);
  const hudAlpha = reducedMotion ? 1 : remaining < KEY_HUD_FADE_MS ? Math.max(0, remaining / KEY_HUD_FADE_MS) : 1;

  // Flatten recent caps, keeping the newest MAX_HUD_CAPS individual keycaps.
  const caps: Key[] = [];
  for (const entry of visibleEntries.slice(-4)) {
    for (const key of entry.keys) caps.push(key);
  }
  const shownCaps = caps.slice(-MAX_HUD_CAPS);
  if (!shownCaps.length) return;

  ctx.save();
  ctx.globalAlpha = hudAlpha;
  ctx.direction = 'ltr';
  const fontSize = Math.round(13 * scale);
  ctx.font = `500 ${fontSize}px system-ui, -apple-system, BlinkMacSystemFont, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const capHeight = Math.round(28 * scale);
  const capMinWidth = Math.round(28 * scale);
  const capPadX = Math.round(9 * scale);
  const capGap = Math.round(6 * scale);
  const trayPadX = Math.round(8 * scale);
  const trayPadY = Math.round(6 * scale);

  const widths = shownCaps.map(key => Math.max(capMinWidth, Math.ceil(ctx.measureText(key.glyph).width) + capPadX * 2));
  const contentWidth = widths.reduce((sum, w) => sum + w, 0) + capGap * (shownCaps.length - 1);
  const trayWidth = contentWidth + trayPadX * 2;
  const trayHeight = capHeight + trayPadY * 2;
  const trayX = Math.round((width - trayWidth) / 2);
  const trayY = Math.round(height - trayHeight - 24 * scale);

  const isDark = scheme === 'dark';
  ctx.shadowColor = isDark ? 'rgba(0, 0, 0, 0.38)' : 'rgba(0, 0, 0, 0.14)';
  ctx.shadowBlur = 14 * scale;
  ctx.shadowOffsetY = 4 * scale;
  drawRoundedRect(ctx, trayX, trayY, trayWidth, trayHeight, 10 * scale);
  ctx.fillStyle = isDark ? 'rgba(24, 24, 27, 0.88)' : 'rgba(250, 250, 250, 0.94)';
  ctx.fill();

  ctx.shadowColor = 'transparent';
  ctx.strokeStyle = isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(24, 24, 27, 0.14)';
  ctx.lineWidth = Math.max(1, scale);
  ctx.stroke();

  let cursorX = trayX + trayPadX;
  const capY = trayY + trayPadY;
  shownCaps.forEach((key, index) => {
    const capW = widths[index]!;
    drawRoundedRect(ctx, cursorX, capY, capW, capHeight, 6 * scale);
    ctx.fillStyle = isDark ? 'rgba(255, 255, 255, 0.11)' : 'rgba(24, 24, 27, 0.06)';
    ctx.fill();
    ctx.strokeStyle = isDark ? 'rgba(255, 255, 255, 0.18)' : 'rgba(24, 24, 27, 0.16)';
    ctx.lineWidth = Math.max(1, scale * 0.9);
    ctx.stroke();

    ctx.fillStyle = isDark ? '#f4f4f5' : '#18181b';
    ctx.fillText(key.glyph, cursorX + capW / 2, capY + capHeight / 2 + 0.5 * scale);
    cursorX += capW + capGap;
  });
  ctx.restore();
}

export type ReproSession = {
  pushEvent(event: ReproInputEvent): void;
  stop(): Promise<CompletedReproClip>;
  cancel(): void;
};

/** Resolve Aux's active accent color from CSS custom properties for the click ring overlay. */
export function resolveAuxAccent(): {accentColor: string; scheme: 'light' | 'dark'} {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return {accentColor: '#0071e8', scheme: 'dark'};
  }
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const scheme: 'light' | 'dark' = root.classList.contains('dark')
    || root.getAttribute('data-aux-scheme') === 'dark'
    || (root.getAttribute('data-aux-scheme') !== 'light' && window.matchMedia?.('(prefers-color-scheme: dark)').matches)
    ? 'dark'
    : 'light';
  const spaceBrand = style.getPropertyValue('--brand').trim();
  return {accentColor: spaceBrand || '#0071e8', scheme};
}

export async function createReproCompositorSession(options: {
  stream: MediaStream;
  pageTitle: string;
  pageUrl: string;
  onStep?(steps: readonly ReproStep[], lastKeys?: readonly Key[]): void;
  onEnded?(): void;
}): Promise<ReproSession> {
  const {stream, pageTitle, pageUrl, onStep, onEnded} = options;
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  await video.play();

  // Wait for first video dimensions if not immediately ready.
  if (!video.videoWidth || !video.videoHeight) {
    await new Promise<void>(resolve => {
      const done = () => { video.removeEventListener('loadedmetadata', done); resolve(); };
      video.addEventListener('loadedmetadata', done, {once: true});
      setTimeout(done, 1500);
    });
  }

  const rawW = video.videoWidth || 1280;
  const rawH = video.videoHeight || 720;
  const downscale = rawW > 1920 ? 1920 / rawW : 1;
  const width = Math.max(2, Math.round((rawW * downscale) / 2) * 2);
  const height = Math.max(2, Math.round((rawH * downscale) / 2) * 2);

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  const {accentColor, scheme} = resolveAuxAccent();
  const reducedMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  const startedAt = Date.now();
  let steps: ReproStep[] = [];
  const clicks: ClickRing[] = [];
  const keyHud: KeyHudEntry[] = [];
  let thumbnailDataUrl = '';
  let running = true;
  let rafId = 0;

  const {mimeType, extension} = pickRecordingMimeType();
  const compositeStream = canvas.captureStream(30);
  const chunks: Blob[] = [];
  const recorder = new MediaRecorder(compositeStream, {mimeType, videoBitsPerSecond: 3_000_000});
  recorder.ondataavailable = event => { if (event.data?.size) chunks.push(event.data); };

  function draw() {
    if (!running) return;
    const now = Date.now();
    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      ctx.drawImage(video, 0, 0, width, height);
    }
    // Prune expired overlay entries
    while (clicks.length && now - clicks[0]!.at > CLICK_RING_MS) clicks.shift();
    while (keyHud.length && now - keyHud[0]!.at > KEY_HUD_MS) keyHud.shift();
    renderCompositorOverlays(ctx, {width, height, now, clicks, keyHud, accentColor, scheme, reducedMotion});
    if (!thumbnailDataUrl && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      try { thumbnailDataUrl = canvas.toDataURL('image/png'); } catch {}
    }
    rafId = requestAnimationFrame(draw);
  }

  // Paint initial frame before starting MediaRecorder so frame 0 is never black.
  if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
    ctx.drawImage(video, 0, 0, width, height);
    try { thumbnailDataUrl = canvas.toDataURL('image/png'); } catch {}
  }
  recorder.start(250);
  rafId = requestAnimationFrame(draw);

  const [videoTrack] = stream.getVideoTracks();
  const handleTrackEnd = () => { if (running) onEnded?.(); };
  videoTrack?.addEventListener('ended', handleTrackEnd, {once: true});

  function cleanup() {
    running = false;
    cancelAnimationFrame(rafId);
    videoTrack?.removeEventListener('ended', handleTrackEnd);
    compositeStream.getTracks().forEach(track => track.stop());
    stream.getTracks().forEach(track => track.stop());
    video.srcObject = null;
  }

  return {
    pushEvent(event) {
      if (!running) return;
      const now = Date.now();
      const stamped = {...event, at: now};
      let lastKeys: Key[] | undefined;
      if (stamped.kind === 'click') {
        clicks.push({x: stamped.x, y: stamped.y, at: now, button: stamped.button});
      } else if (stamped.kind === 'key') {
        lastKeys = keysFromInputEvent(stamped);
        keyHud.push({keys: lastKeys, at: now});
      }
      steps = appendReproStep(steps, stamped, startedAt);
      onStep?.(steps, lastKeys);
    },
    async stop() {
      const durationMs = Math.max(100, Date.now() - startedAt);
      if (!thumbnailDataUrl) {
        try { thumbnailDataUrl = canvas.toDataURL('image/png'); } catch {}
      }
      await new Promise<void>(resolve => {
        if (recorder.state === 'inactive') return resolve();
        recorder.addEventListener('stop', () => resolve(), {once: true});
        recorder.stop();
      });
      cleanup();
      const baseMime = extension === 'mp4' ? 'video/mp4' : 'video/webm';
      const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const filename = `repro-clip-${stamp}.${extension}`;
      const blob = new Blob(chunks, {type: baseMime});
      const file = new File([blob], filename, {type: baseMime});
      const summaryMarkdown = formatReproStepsMarkdown({pageTitle, pageUrl, durationMs, width, height, filename}, steps);
      const summaryFile = new File([summaryMarkdown], 'repro-steps.md', {type: 'text/markdown'});
      return {
        file,
        summaryFile,
        filename,
        mimeType: baseMime,
        durationMs,
        width,
        height,
        thumbnailDataUrl,
        steps,
        summaryMarkdown,
        pageTitle,
        pageUrl,
      };
    },
    cancel() {
      if (recorder.state !== 'inactive') {
        try { recorder.stop(); } catch {}
      }
      cleanup();
    },
  };
}
