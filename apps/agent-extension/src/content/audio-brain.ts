// On-demand content script for Silent Audio Brain media timing & seeking.
// Loaded ONLY when Audio Brain is active on a tab or jumping to a timestamp — zero idle-page cost.
// Strictly zero DOM mutation / zero injected page toasts (feedback renders in Aux's side panel).
import {defineFeature} from './registry.ts';

export interface MediaPlaybackState {
  hasMedia: boolean;
  currentTime: number | null;
  duration: number | null;
  paused: boolean;
  isLive: boolean;
  title: string;
}

export interface MediaSeekReply {
  ok: boolean;
  currentTime?: number;
  duration?: number | null;
  paused?: boolean;
  error?: string;
}

/** Recursively collects `<video>` and `<audio>` elements across the document and open Shadow DOMs. */
export function collectMediaElements(root: Document | ShadowRoot): HTMLMediaElement[] {
  const found: HTMLMediaElement[] = [];
  const stack: Array<Document | ShadowRoot | Element> = [root];
  const visited = new Set<Node>();
  let budget = 2500;

  while (stack.length && budget-- > 0) {
    const node = stack.pop()!;
    if (visited.has(node)) continue;
    visited.add(node);

    if ('querySelectorAll' in node) {
      const direct = node.querySelectorAll('video, audio');
      for (const el of direct) {
        if (!visited.has(el)) {
          found.push(el as HTMLMediaElement);
        }
      }
      const all = node.querySelectorAll('*');
      for (const el of all) {
        if (el.shadowRoot && !visited.has(el.shadowRoot)) {
          stack.push(el.shadowRoot);
        }
        if (budget-- <= 0) break;
      }
    }
  }
  return found;
}

/** Picks the primary media element on the page: playing & audible first, then largest visible video, then any ready media. */
export function pickPrimaryMedia(elements: readonly HTMLMediaElement[]): HTMLMediaElement | null {
  if (!elements.length) return null;
  let best: HTMLMediaElement | null = null;
  let bestScore = -Infinity;

  for (const el of elements) {
    const isVideo = el.tagName === 'VIDEO';
    const playing = !el.paused && !el.ended;
    const audible = !el.muted && el.volume > 0;
    const ready = el.readyState >= 1;
    const hasDuration = Number.isFinite(el.duration) && el.duration > 0;
    const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : {width: 0, height: 0};
    const area = Math.max(0, rect.width) * Math.max(0, rect.height);

    let score = 0;
    if (playing) score += 1000;
    if (audible) score += 300;
    if (ready) score += 200;
    if (hasDuration) score += 120;
    if (isVideo) score += 80;
    score += Math.min(200, Math.round(Math.sqrt(area) / 4));

    if (score > bestScore) {
      bestScore = score;
      best = el;
    }
  }
  return best;
}

export function createAudioBrainMediaController(doc: Document = document) {
  function readState(): MediaPlaybackState {
    const media = pickPrimaryMedia(collectMediaElements(doc));
    const title = (doc.title || '').trim();
    if (!media) {
      return {hasMedia: false, currentTime: null, duration: null, paused: true, isLive: false, title};
    }
    const rawDuration = media.duration;
    const isLive = rawDuration === Infinity;
    const duration = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null;
    const currentTime = Number.isFinite(media.currentTime) && media.currentTime >= 0 ? media.currentTime : null;
    return {
      hasMedia: true,
      currentTime,
      duration,
      paused: media.paused,
      isLive,
      title,
    };
  }

  function seek(seconds: number, play = true): MediaSeekReply {
    const media = pickPrimaryMedia(collectMediaElements(doc));
    if (!media) return {ok: false, error: 'No seekable video or audio player found on this tab.'};
    if (!Number.isFinite(seconds) || seconds < 0) return {ok: false, error: 'Invalid timestamp.'};
    if (media.duration === Infinity) {
      return {ok: false, error: 'This live stream cannot be scrubbed to an earlier timestamp.'};
    }

    const maxDuration = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : null;
    const clamped = maxDuration !== null ? Math.min(seconds, Math.max(0, maxDuration - 0.1)) : seconds;
    try {
      media.currentTime = clamped;
      if (play && media.paused && typeof media.play === 'function') {
        void Promise.resolve(media.play()).catch(() => undefined);
      }
      return {
        ok: true,
        currentTime: Number.isFinite(media.currentTime) ? media.currentTime : clamped,
        duration: maxDuration,
        paused: media.paused,
      };
    } catch (error) {
      return {ok: false, error: error instanceof Error ? error.message : String(error)};
    }
  }

  return {
    message(raw: unknown): unknown {
      const msg = (raw ?? {}) as {type?: string; seconds?: number; play?: boolean};
      if (msg.type === 'audio-brain:media-state') return readState();
      if (msg.type === 'audio-brain:seek') {
        return seek(Number(msg.seconds), msg.play !== false);
      }
      return {ok: false};
    },
    dispose() {},
  };
}

defineFeature('audio-brain', () => createAudioBrainMediaController());
