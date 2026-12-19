// The badge as a picture to share (Lanyard.tsx's share view): 1080 × 1350, the 4:5 the social apps show whole. It is drawn,
// not captured: the same card as lanyard.css (its glow, traces, hole, number, name, date and foot, in the same proportions of
// the card's width), hung by the strap and clip on Aux's night, so the picture matches what the person just held.
import {MARK_PATHS} from '../content/mark.ts';
import {normalizeLanguageTag, uiDirection} from '../strings/dir.ts';
import {t, uiLanguage} from '../strings/t.ts';
import {badgeDigits, memberSince, type Member} from './badge.ts';

export const ART_SIZE = {width: 1080, height: 1350};
/** The clip's drawing (Lanyard.tsx `Clip`), in its 40 × 64 box: the lobster clasp's ring, then its solid parts. */
export const CLASP_PATH = 'M20 28c-7.4 0-10.6 9.6-10.1 17 .5 7.6 4.6 14.2 10.1 14.2s9.6-6.6 10.1-14.2C30.6 37.6 27.4 28 20 28Zm0 5c-4 0-5.7 6.3-5.4 11.4.3 5 2.6 9.5 5.4 9.5s5.1-4.5 5.4-9.5c.3-5.1-1.4-11.4-5.4-11.4Z';
/** The accent on the card: the whole Aux mark in outline (its arch and the arrow inside it), large and faint, running off
 * the card's edges and fading into its black. In a 280 × 398 box (the card's own proportions): the mark's 80 × 80 drawing
 * scaled about the foot of its arch. */
export const CARD_BOX = {width: 280, height: 398};
export const MARK_FOOT = {x: 40, y: 67.5};
export const MARK_LINES = {at: {x: 140, y: 214}, scale: 4.37, opacity: 0.32};
/** Where the lines have faded out, down the box. */
export const MARK_LINES_FADE = {from: 0.36, to: 0.66};
/** Where the clip's hook meets the card's hole, below the clip's ring, in the clip's own px. */
export const CLIP_DROP = 37;
export const SITE = 'withaux.com';

const SANS = '"Instrument Sans Variable", "Geist", ui-sans-serif, system-ui, sans-serif';
const SYSTEM_SANS = 'ui-sans-serif, system-ui, -apple-system, sans-serif';
const MONO = '"Geist Mono Variable", "JetBrains Mono Variable", ui-monospace, monospace';
const ARABIC_SCRIPT = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;
const sansFor = (lang: string): string => (/^vi\b/i.test(lang) ? SYSTEM_SANS : SANS);

/** The words that go with the picture. */
export const shareText = (member: Member): string => t('I’m member № {1} of Aux, the browser that does the work.', badgeDigits(member.number));
export const shareFileName = (member: Member): string => `aux-member-${badgeDigits(member.number)}.png`;

/** Where each app takes a post. None takes a picture by address, so the picture is copied first and pasted there. */
export function intentUrl(app: 'x' | 'threads' | 'bluesky' | 'linkedin', member: Member): string {
  const text = `${shareText(member)} https://${SITE}`, words = encodeURIComponent(text);
  if (app === 'x') return `https://x.com/intent/tweet?text=${words}`;
  if (app === 'threads') return `https://www.threads.net/intent/post?text=${words}`;
  if (app === 'bluesky') return `https://bsky.app/intent/compose?text=${words}`;
  return `https://www.linkedin.com/feed/?shareActive=true&text=${words}`;
}

/** A breath between drawing steps: the badge keeps its frames while the picture is made, a piece at a time. */
const pause = () => new Promise<void>(resolve => requestIdleCallback(() => resolve(), {timeout: 400}));

const chrome = (context: CanvasRenderingContext2D, x0: number, x1: number) => {
  const gradient = context.createLinearGradient(x0, 0, x1, 0);
  [['#6c7080', 0], ['#f6f7fb', 0.28], ['#a9aebb', 0.52], ['#eef0f5', 0.74], ['#5d6170', 1]].forEach(([color, at]) => gradient.addColorStop(at as number, color as string));
  return gradient;
};

/** The card, front face, at width `w`: drawn on its own canvas so the hole can be punched through it alone. */
async function drawCard(member: Member, w: number, ratio: number): Promise<HTMLCanvasElement> {
  const h = Math.round(w * 1.42), radius = w * 0.062, pad = w * 0.078;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * ratio);
  canvas.height = Math.round(h * ratio);
  const c = canvas.getContext('2d')!;
  c.scale(ratio, ratio);
  c.beginPath();
  c.roundRect(0, 0, w, h, radius);
  c.clip();
  // Aux's light from the top, deepening into the black (lanyard.css .lanyard__glow).
  const glow = c.createLinearGradient(0, 0, 0, h);
  [['#b4bdff', 0], ['#8f9bff', 0.11], ['#6a63ff', 0.22], ['#4d2dff', 0.32], ['#2b1497', 0.42], ['#120a3c', 0.51], ['#08070f', 0.6], ['#07070c', 1]].forEach(([color, at]) => glow.addColorStop(at as number, color as string));
  c.fillStyle = glow;
  c.fillRect(0, 0, w, h);
  const pool = (x: number, y: number, rx: number, ry: number, color: string) => {
    c.save();
    c.translate(x, y);
    c.scale(1, ry / rx);
    const light = c.createRadialGradient(0, 0, 0, 0, 0, rx);
    light.addColorStop(0, color);
    light.addColorStop(1, 'rgb(0 0 0 / 0%)');
    c.fillStyle = light;
    c.fillRect(-rx, -rx, rx * 2, rx * 2);
    c.restore();
  };
  pool(w / 2, -h * 0.06, w * 1.2, h * 0.5, 'rgb(255 255 255 / 28%)');
  c.globalCompositeOperation = 'screen';
  pool(w * 0.18, h * 0.3, w * 0.7, h * 0.34, 'rgb(58 141 255 / 40%)');
  pool(w * 0.88, h * 0.22, w * 0.6, h * 0.3, 'rgb(162 77 255 / 38%)');
  c.globalCompositeOperation = 'source-over';
  await pause();
  // The mark in outline, drawn on its own layer and faded out down the card.
  const lines = document.createElement('canvas');
  lines.width = canvas.width;
  lines.height = canvas.height;
  const l = lines.getContext('2d')!;
  l.scale(ratio * (w / CARD_BOX.width), ratio * (h / CARD_BOX.height));
  l.lineJoin = 'round';
  l.translate(MARK_LINES.at.x, MARK_LINES.at.y);
  l.scale(MARK_LINES.scale, MARK_LINES.scale);
  l.translate(-MARK_FOOT.x, -MARK_FOOT.y);
  // A line as fine as the card's on screen: one unit of the card's box.
  l.lineWidth = 1.1 / MARK_LINES.scale;
  l.strokeStyle = `rgb(255 255 255 / ${MARK_LINES.opacity * 100}%)`;
  for (const d of MARK_PATHS) l.stroke(new Path2D(d));
  l.setTransform(1, 0, 0, 1, 0, 0);
  l.globalCompositeOperation = 'destination-in';
  const fade = l.createLinearGradient(0, 0, 0, lines.height);
  fade.addColorStop(0, '#000');
  fade.addColorStop(MARK_LINES_FADE.from, '#000');
  fade.addColorStop(MARK_LINES_FADE.to, 'rgb(0 0 0 / 0%)');
  l.fillStyle = fade;
  l.fillRect(0, 0, lines.width, lines.height);
  c.save();
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.drawImage(lines, 0, 0);
  c.restore();
  await pause();
  // A gloss across the face, as the sheen rests.
  const gloss = c.createLinearGradient(0, 0, w, h * 0.7);
  gloss.addColorStop(0.25, 'rgb(255 255 255 / 0%)');
  gloss.addColorStop(0.42, 'rgb(150 180 255 / 10%)');
  gloss.addColorStop(0.52, 'rgb(210 150 255 / 11%)');
  gloss.addColorStop(0.7, 'rgb(255 255 255 / 0%)');
  c.fillStyle = gloss;
  c.fillRect(0, 0, w, h);
  // The words, stacked up from above the foot (lanyard.css .lanyard__body).
  const lang = normalizeLanguageTag(uiLanguage()) ?? '';
  const sans = sansFor(lang);
  const isRtl = uiDirection() === 'rtl';
  const isArabic = /^ar\b/i.test(lang);
  const startX = isRtl ? w - pad : pad;
  c.textBaseline = 'alphabetic';
  c.direction = isRtl ? 'rtl' : 'ltr';
  c.textAlign = isRtl ? 'right' : 'left';
  let y = h - w * 0.27;
  const since = memberSince(member.since);
  const line = (text: string, font: string, color: string, size: number, spacing = '0px') => {
    c.font = font;
    c.letterSpacing = isArabic || ARABIC_SCRIPT.test(text) ? '0px' : spacing;
    c.fillStyle = color;
    c.fillText(text, startX, y - size * 0.22);
    y -= size * 1.22 + w * 0.012;
  };
  if (since) line(since, `450 ${w * 0.043}px ${sans}`, 'rgb(255 255 255 / 62%)', w * 0.043);
  if (member.name) line(member.name.length > 28 ? `${member.name.slice(0, 27)}…` : member.name, `600 ${w * 0.054}px ${sans}`, '#ffffff', w * 0.054, `${-w * 0.0005}px`);
  y -= w * 0.03;
  const numberSize = w * 0.235;
  c.font = `600 ${numberSize}px ${sans}`;
  c.letterSpacing = `${-numberSize * 0.045}px`;
  const ink = c.createLinearGradient(0, y - numberSize * 0.8, 0, y);
  ink.addColorStop(0.3, '#ffffff');
  ink.addColorStop(1, '#c7ccff');
  c.save();
  c.direction = 'ltr';
  c.textAlign = isRtl ? 'right' : 'left';
  c.shadowColor = 'rgb(109 93 255 / 60%)';
  c.shadowBlur = w * 0.06;
  c.fillStyle = ink;
  c.fillText(badgeDigits(member.number), isRtl ? w - pad + numberSize * 0.04 : pad - numberSize * 0.04, y - numberSize * 0.08);
  c.restore();
  y -= numberSize * 0.92 + w * 0.012;
  const memberLabel = isArabic ? t('Member No.') : t('Member No.').toLocaleUpperCase(lang || undefined);
  c.font = `500 ${w * 0.034}px ${MONO}`;
  c.letterSpacing = isArabic || ARABIC_SCRIPT.test(memberLabel) ? '0px' : `${w * 0.034 * 0.18}px`;
  c.fillStyle = 'rgb(205 210 255 / 72%)';
  c.fillText(memberLabel, startX, y);
  // The foot: the mark and the name, and the address up the inline-end edge.
  const markWidth = w * 0.098, markHeight = markWidth * (58 / 64), foot = h - pad;
  c.save();
  c.direction = 'ltr';
  c.textAlign = 'left';
  c.font = `600 ${w * 0.1}px ${sans}`;
  c.letterSpacing = `${-w * 0.0035}px`;
  const auxGap = w * 0.026;
  const auxWidth = isRtl ? c.measureText('Aux').width : 0;
  const markX = isRtl ? w - pad - markWidth : pad;
  const auxX = isRtl ? markX - auxGap - auxWidth : pad + markWidth + auxGap;
  c.save();
  c.translate(markX, foot - markHeight - w * 0.005);
  c.scale(markWidth / 64, markHeight / 58);
  c.translate(-8, -10);
  c.fillStyle = '#ffffff';
  for (const d of MARK_PATHS) c.fill(new Path2D(d));
  c.restore();
  c.fillStyle = '#ffffff';
  c.fillText('Aux', auxX, foot - w * 0.008);
  c.save();
  c.translate(isRtl ? pad + w * 0.034 : w - pad, foot);
  c.rotate(-Math.PI / 2);
  c.font = `500 ${w * 0.034}px ${MONO}`;
  c.letterSpacing = `${w * 0.034 * 0.08}px`;
  c.fillStyle = 'rgb(255 255 255 / 50%)';
  c.fillText(SITE, 0, 0);
  c.restore();
  c.restore();
  await pause();
  // Grain, a fine scatter of light.
  for (let n = 0; n < (w * h) / 90; n++) {
    c.fillStyle = `rgb(255 255 255 / ${Math.random() * 6}%)`;
    c.fillRect(Math.random() * w, Math.random() * h, 1, 1);
  }
  await pause();
  // The rim, lit along its top.
  c.strokeStyle = 'rgb(255 255 255 / 10%)';
  c.lineWidth = 2;
  c.beginPath();
  c.roundRect(1, 1, w - 2, h - 2, radius - 1);
  c.stroke();
  // The hole, punched through, with a hair of light around its cut.
  const hole = {x: w / 2, y: w * 0.07, r: w * 0.026};
  c.globalCompositeOperation = 'destination-out';
  c.beginPath();
  c.arc(hole.x, hole.y, hole.r, 0, Math.PI * 2);
  c.fill();
  c.globalCompositeOperation = 'source-over';
  c.strokeStyle = 'rgb(255 255 255 / 28%)';
  c.lineWidth = 1.5;
  c.beginPath();
  c.arc(hole.x, hole.y, hole.r + 0.75, 0, Math.PI * 2);
  c.stroke();
  return canvas;
}

/** The whole picture, as a PNG. */
export async function badgeImage(member: Member): Promise<Blob> {
  const sans = sansFor(normalizeLanguageTag(uiLanguage()) ?? '');
  await Promise.all([`600 100px ${sans}`, `450 40px ${sans}`, `500 30px ${MONO}`].map(font => document.fonts.load(font).catch(() => [])));
  const {width, height} = ART_SIZE;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const c = canvas.getContext('2d')!;
  // Aux's night, with its light pooled where the card hangs.
  c.fillStyle = '#06060b';
  c.fillRect(0, 0, width, height);
  const glow = (x: number, y: number, r: number, color: string) => {
    const light = c.createRadialGradient(x, y, 0, x, y, r);
    light.addColorStop(0, color);
    light.addColorStop(1, 'rgb(0 0 0 / 0%)');
    c.fillStyle = light;
    c.fillRect(0, 0, width, height);
  };
  glow(width / 2, height * 0.6, width * 0.72, 'rgb(77 45 255 / 42%)');
  glow(width * 0.2, height * 0.85, width * 0.5, 'rgb(58 141 255 / 18%)');
  glow(width * 0.85, height * 0.3, width * 0.45, 'rgb(162 77 255 / 16%)');
  glow(width / 2, 0, width * 0.5, 'rgb(58 141 255 / 14%)');
  await pause();
  // The strap from the top edge to the clip, hanging a touch off true, as it would come to rest.
  const cardWidth = 600, scale = 2, strapLength = 236, tilt = -0.045;
  c.save();
  c.translate(width / 2 + 18, -12);
  c.rotate(tilt);
  const strapWidth = cardWidth * 0.082;
  const weave = c.createLinearGradient(-strapWidth / 2, 0, strapWidth / 2, 0);
  [['#07070b', 0], ['#1a1824', 0.3], ['#22202e', 0.5], ['#1a1824', 0.7], ['#07070b', 1]].forEach(([color, at]) => weave.addColorStop(at as number, color as string));
  c.save();
  c.shadowColor = 'rgb(0 0 0 / 50%)';
  c.shadowBlur = 30;
  c.shadowOffsetY = 12;
  c.fillStyle = weave;
  c.beginPath();
  c.roundRect(-strapWidth / 2, 0, strapWidth, strapLength + 22, [0, 0, 6, 6]);
  c.fill();
  c.restore();
  c.save();
  c.translate(0, 18);
  c.rotate(Math.PI / 2);
  c.font = `600 ${16}px ${MONO}`;
  c.letterSpacing = '5px';
  c.fillStyle = 'rgb(167 154 255 / 62%)';
  c.shadowColor = 'rgb(109 93 255 / 55%)';
  c.shadowBlur = 10;
  c.textBaseline = 'middle';
  c.fillText(Array.from({length: 8}, () => 'AUX').join(' · '), 0, 0);
  c.restore();
  // The fold, stitched, with its rivet.
  const fold = strapLength - 30;
  c.fillStyle = '#14121b';
  c.fillRect(-strapWidth / 2, fold, strapWidth, 52);
  c.setLineDash([5, 4]);
  c.strokeStyle = 'rgb(167 154 255 / 34%)';
  c.lineWidth = 1.5;
  c.beginPath();
  c.moveTo(-strapWidth / 2, fold);
  c.lineTo(strapWidth / 2, fold);
  c.stroke();
  c.setLineDash([]);
  const rivet = c.createRadialGradient(-3, fold + 16, 1, 0, fold + 19, 8);
  rivet.addColorStop(0, '#ffffff');
  rivet.addColorStop(0.45, '#b9bdc8');
  rivet.addColorStop(1, '#5d6170');
  c.fillStyle = rivet;
  c.beginPath();
  c.arc(0, fold + 19, 7, 0, Math.PI * 2);
  c.fill();
  // The card hangs from the clip, under it, with its shadow.
  const card = await drawCard(member, cardWidth, 2), top = strapLength + 8 + CLIP_DROP * scale;
  // Its shadow first, cast by a plain card shape (a step of its own: the blur is the costliest thing drawn), then the card.
  c.save();
  c.shadowColor = 'rgb(20 8 90 / 70%)';
  c.shadowBlur = 90;
  c.shadowOffsetY = 40;
  c.fillStyle = '#07070c';
  c.beginPath();
  c.roundRect(-cardWidth / 2, top, cardWidth, cardWidth * 1.42, cardWidth * 0.062);
  c.fill();
  c.restore();
  await pause();
  c.drawImage(card, -cardWidth / 2, top, cardWidth, cardWidth * 1.42);
  await pause();
  // The clip, over the strap's end and through the hole.
  c.save();
  c.translate(-20 * scale, strapLength + 8 - 4 * scale);
  c.scale(scale, scale);
  c.shadowColor = 'rgb(0 0 0 / 40%)';
  c.shadowBlur = 4;
  c.shadowOffsetY = 2;
  c.strokeStyle = chrome(c, 7.5, 32.5);
  c.lineWidth = 3;
  c.beginPath();
  c.roundRect(7.5, 1.5, 25, 10, 4);
  c.stroke();
  c.fillStyle = chrome(c, 17, 23);
  c.beginPath();
  c.roundRect(17, 11, 6, 8, 1.5);
  c.fill();
  c.fillStyle = chrome(c, 13.5, 26.5);
  c.beginPath();
  c.roundRect(13.5, 18, 13, 10, 3);
  c.fill();
  c.fillStyle = chrome(c, 9.9, 30.1);
  c.fill(new Path2D(CLASP_PATH), 'evenodd');
  c.fillStyle = chrome(c, 28.2, 32.4);
  c.beginPath();
  c.roundRect(28.2, 34, 4.2, 9, 1.6);
  c.fill();
  c.restore();
  c.restore();
  return await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error(t('Could not make the picture.')))), 'image/png'));
}
