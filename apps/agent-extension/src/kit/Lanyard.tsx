// The Aux member badge on its lanyard (lanyard.css): a card with the account's member number, hung by a woven strap from
// the top of the window, over the page. It drops in and catches on the strap, swings and turns as one rigid body
// (lanyard-physics.ts), leans toward the pointer under a moving sheen, takes a push where a pointer brushes it, and can be
// held at any point and thrown. A click lifts it away and shows it as a picture to share (badge-art.ts). New Tab drops it
// on the first New Tab after setup and offers it once to accounts from before (newtab/view/MemberBadge.tsx); Settings ›
// Account opens it any time. The motion is written straight to the elements each frame, never through React; Reduce
// Motion hangs it still.
import {Check, ChevronLeft, Copy, Download, Share, X} from 'lucide-react';
import {useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent} from 'react';
import {createPortal} from 'react-dom';
import {siBluesky, siThreads, siX} from 'simple-icons';
import {LINKEDIN_PATH} from './logos/linkedin.ts';
import {MARK_PATHS} from '../content/mark.ts';
import {t} from '../strings/t.ts';
import {badgeImage, CARD_BOX, CLASP_PATH, CLIP_DROP, intentUrl, MARK_FOOT, MARK_LINES, shareFileName, shareText, SITE} from './badge-art.ts';
import {atRest, ringOf, sagOf, spring, step, STEP, toLocal, type Hand, type Rig, type Vec} from './lanyard-physics.ts';
import {badgeDigits, memberSince, type Member} from './badge.ts';
import './lanyard.css';

/** A press that moves less than this, and is let go sooner than CLICK_MS, is a click: the badge is shared. */
const CLICK_PX = 5;
const CLICK_MS = 350;
const LIFT_MS = 560;
const DEG = 180 / Math.PI;
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const isStill = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** The swivel clip: a ring the strap loops through, a swivel, and a lobster clasp whose foot passes through the card's
 * hole. Chrome, lit from above. */
const Clip = ({id}: {id: string}) => (
  <svg className="lanyard__clip" viewBox="0 0 40 64" aria-hidden focusable="false">
    <defs>
      <linearGradient id={`${id}-chrome`} x1="0" x2="1" y1="0" y2="0">
        <stop offset="0" stopColor="#6c7080" />
        <stop offset="0.28" stopColor="#f6f7fb" />
        <stop offset="0.52" stopColor="#a9aebb" />
        <stop offset="0.74" stopColor="#eef0f5" />
        <stop offset="1" stopColor="#5d6170" />
      </linearGradient>
      <linearGradient id={`${id}-light`} x1="0" x2="0" y1="0" y2="1">
        <stop offset="0" stopColor="#ffffff" stopOpacity="0.9" />
        <stop offset="0.5" stopColor="#ffffff" stopOpacity="0" />
        <stop offset="1" stopColor="#1a1c24" stopOpacity="0.35" />
      </linearGradient>
    </defs>
    <rect x="7.5" y="1.5" width="25" height="10" rx="4" fill="none" stroke={`url(#${id}-chrome)`} strokeWidth="3" />
    <rect x="17" y="11" width="6" height="8" rx="1.5" fill={`url(#${id}-chrome)`} />
    <rect x="13.5" y="18" width="13" height="10" rx="3" fill={`url(#${id}-chrome)`} />
    <rect x="13.5" y="18" width="13" height="10" rx="3" fill={`url(#${id}-light)`} />
    <path fillRule="evenodd" fill={`url(#${id}-chrome)`} d={CLASP_PATH} />
    <path fillRule="evenodd" fill={`url(#${id}-light)`} d={CLASP_PATH} />
    <rect x="28.2" y="34" width="4.2" height="9" rx="1.6" fill={`url(#${id}-chrome)`} />
  </svg>
);

const Mark = ({className}: {className: string}) => (
  <svg className={className} viewBox="8 10 64 58" aria-hidden focusable="false">
    {MARK_PATHS.map(d => (
      <path key={d} d={d} fill="currentColor" />
    ))}
  </svg>
);

/** The accent: the whole Aux mark in outline, large and faint (badge-art.ts MARK_LINES), a hairline at any size, faded
 * out down the card (lanyard.css). */
const MarkLines = () => (
  <svg className="lanyard__lines" viewBox={`0 0 ${CARD_BOX.width} ${CARD_BOX.height}`} preserveAspectRatio="xMidYMid slice" aria-hidden focusable="false">
    <g transform={`translate(${MARK_LINES.at.x} ${MARK_LINES.at.y}) scale(${MARK_LINES.scale}) translate(${-MARK_FOOT.x} ${-MARK_FOOT.y})`} opacity={MARK_LINES.opacity}>
      {MARK_PATHS.map(d => (
        <path key={d} d={d} fill="none" stroke="#fff" strokeWidth="1.1" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      ))}
    </g>
  </svg>
);

/** The strap's weave: AUX repeated down its length. */
const WEAVE = Array.from({length: 40}, () => 'AUX').join(' · ');

/** The card's face: Aux's light and the mark's lines, the hole, the number large, the name and date, the mark and the address. */
function Face({member}: {member: Member}) {
  const since = memberSince(member.since);
  return (
    <span className="lanyard__face">
      <span className="lanyard__glow" />
      <MarkLines />
      <span className="lanyard__grain" />
      <span className="lanyard__hole" />
      <span className="lanyard__body">
        <span className="lanyard__label">{t('Member No.')}</span>
        <span className="lanyard__number">{badgeDigits(member.number)}</span>
        {member.name ? <span className="lanyard__name">{member.name}</span> : null}
        {since ? <span className="lanyard__since">{since}</span> : null}
      </span>
      <span className="lanyard__foot">
        <span className="lanyard__brand">
          <Mark className="lanyard__mark" />
          Aux
        </span>
        <span className="lanyard__site">{SITE}</span>
      </span>
      <span className="lanyard__sheen">
        <span className="lanyard__sheen-light" />
        <span className="lanyard__sheen-band" />
      </span>
    </span>
  );
}

/** The badge small and still but for a slow sway, hung from the top of whatever holds it: New Tab's card. Decoration. */
export function BadgeThumb({member}: {member: Member}) {
  const id = useId().replace(/:/g, '');
  return (
    <span className="lanyard-thumb" aria-hidden>
      <span className="lanyard-thumb__sway">
        <span className="lanyard-thumb__strap">
          <span className="lanyard-thumb__weave">{WEAVE}</span>
          <span className="lanyard-thumb__fold" />
        </span>
        <span className="lanyard-thumb__rig">
          <span className="lanyard-thumb__card">
            <Face member={member} />
          </span>
          <Clip id={id} />
        </span>
      </span>
    </span>
  );
}

const APPS = [
  {app: 'x', name: 'X', path: siX.path},
  {app: 'threads', name: 'Threads', path: siThreads.path},
  {app: 'bluesky', name: 'Bluesky', path: siBluesky.path},
  {app: 'linkedin', name: 'LinkedIn', path: LINKEDIN_PATH},
] as const;

/** The badge as a picture, with the ways to share it: the Mac's own share sheet, copy, save, and each app's new post with the
 * words filled in (the picture is copied first, to paste there). */
function ShareView({member, picture, onBack}: {member: Member; picture: {blob: Blob; url: string} | undefined; onBack(): void}) {
  const [said, setSaid] = useState('');
  const file = picture ? new File([picture.blob], shareFileName(member), {type: 'image/png'}) : undefined;
  const canShareFile = !!file && typeof navigator.canShare === 'function' && navigator.canShare({files: [file]});
  const copy = async () => {
    if (!picture) return false;
    try {
      await navigator.clipboard.write([new ClipboardItem({'image/png': picture.blob})]);
      return true;
    } catch {
      return false;
    }
  };
  const save = () => {
    if (!picture) return;
    const link = Object.assign(document.createElement('a'), {href: picture.url, download: shareFileName(member)});
    link.click();
    setSaid(t('Saved to your Downloads.'));
  };
  const post = async (app: (typeof APPS)[number]['app'], name: string) => {
    const isCopied = await copy();
    window.open(intentUrl(app, member), '_blank', 'noopener');
    setSaid(isCopied ? t('The picture is copied. Paste it into your {1} post.', name) : t('Save the picture, then add it to your {1} post.', name));
  };
  const share = async () => {
    try {
      await navigator.share({files: [file!], text: `${shareText(member)} https://${SITE}`});
    } catch {
      // Closing the share sheet is not a failure to report.
    }
  };
  return (
    <div className="lanyard-share" role="group" aria-label={t('Share your badge')}>
      <div className="lanyard-share__frame">{picture ? <img className="lanyard-share__picture" src={picture.url} alt={t('Your Aux member badge, number {1}', badgeDigits(member.number))} /> : <span className="lanyard-share__picture lanyard-share__picture--waiting" />}</div>
      <div className="lanyard-share__bar">
        <button type="button" className="lanyard-share__button" onClick={onBack}>
          <ChevronLeft size={16} strokeWidth={1.75} aria-hidden />
          {t('Badge')}
        </button>
        <span className="lanyard-share__gap" />
        {canShareFile ? (
          <button type="button" className="lanyard-share__button" onClick={() => void share()}>
            <Share size={15} strokeWidth={1.75} aria-hidden />
            {t('Share…')}
          </button>
        ) : null}
        <button type="button" className="lanyard-share__button" disabled={!picture} onClick={() => void copy().then(isCopied => setSaid(isCopied ? t('Picture copied.') : t('Couldn’t copy the picture. Save it instead.')))}>
          {said === t('Picture copied.') ? <Check size={15} strokeWidth={1.75} aria-hidden /> : <Copy size={15} strokeWidth={1.75} aria-hidden />}
          {t('Copy')}
        </button>
        <button type="button" className="lanyard-share__button" disabled={!picture} onClick={save}>
          <Download size={15} strokeWidth={1.75} aria-hidden />
          {t('Save')}
        </button>
        <span className="lanyard-share__rule" />
        {APPS.map(({app, name, path}) => (
          <button key={app} type="button" className="lanyard-share__app" disabled={!picture} aria-label={t('Post on {1}', name)} title={t('Post on {1}', name)} onClick={() => void post(app, name)}>
            <svg viewBox="0 0 24 24" aria-hidden focusable="false">
              <path d={path} fill="currentColor" />
            </svg>
          </button>
        ))}
      </div>
      <p className="lanyard-share__said" aria-live="polite">
        {said}
      </p>
    </div>
  );
}

/** The strap's path from its top to the clip's ring: straight while taut, sagging under its own weight while slack. Also
 * where its end points, for the fold that loops through the ring. */
function strapPath(anchor: Vec, ring: Vec, length: number): {d: string; end: Vec; along: Vec} {
  const chord = {x: ring.x - anchor.x, y: ring.y - anchor.y}, span = Math.hypot(chord.x, chord.y) || 1;
  const sag = sagOf(length, span);
  let normal = {x: -chord.y / span, y: chord.x / span};
  if (normal.y < 0 || (Math.abs(normal.y) < 1e-3 && normal.x < 0)) normal = {x: -normal.x, y: -normal.y};
  const control = {x: (anchor.x + ring.x) / 2 + normal.x * sag * 2, y: (anchor.y + ring.y) / 2 + normal.y * sag * 2};
  const tangent = {x: ring.x - control.x, y: ring.y - control.y}, reach = Math.hypot(tangent.x, tangent.y) || 1;
  const along = {x: tangent.x / reach, y: tangent.y / reach};
  // The strap runs a few px into the ring, under the clip.
  const end = {x: ring.x + along.x * 5, y: ring.y + along.y * 5};
  return {d: `M${anchor.x.toFixed(2)} ${anchor.y.toFixed(2)}Q${control.x.toFixed(2)} ${control.y.toFixed(2)} ${end.x.toFixed(2)} ${end.y.toFixed(2)}`, end, along};
}

export function Lanyard({member, onClose}: {member: Member; onClose(): void}) {
  const stage = useRef<HTMLDivElement>(null);
  const strap = useRef<SVGSVGElement>(null);
  const rig = useRef<HTMLDivElement>(null);
  const shadow = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLButtonElement>(null);
  const [view, setView] = useState<'hang' | 'share'>('hang');
  const [isClosing, setClosing] = useState(false);
  const [picture, setPicture] = useState<{blob: Blob; url: string}>();
  const titleId = useId();
  const id = useId().replace(/:/g, '');
  const digits = badgeDigits(member.number);

  // The picture is made once the badge has dropped and settled, in idle time: drawing 1080 × 1350 pixels while it falls
  // would take frames from the drop and the shade's fade. Sharing before then makes it at once.
  const making = useRef<Promise<void>>(undefined);
  const isMounted = useRef(true);
  const makePicture = () =>
    (making.current ??= badgeImage(member).then(
      blob => void (isMounted.current && setPicture({blob, url: URL.createObjectURL(blob)})),
      () => void (making.current = undefined),
    ));
  useEffect(() => {
    isMounted.current = true;
    let idle = 0;
    const timer = setTimeout(() => (idle = requestIdleCallback(() => void makePicture(), {timeout: 3000})), 1800);
    return () => {
      isMounted.current = false;
      clearTimeout(timer);
      cancelIdleCallback(idle);
    };
  }, []);
  useEffect(() => () => (picture ? URL.revokeObjectURL(picture.url) : undefined), [picture]);

  const sheenParts = useRef<{layer: HTMLElement; light: HTMLElement; band: HTMLElement}>(undefined);
  /** Everything the frame loop reads and writes, kept off React. */
  const world = useRef({
    anchor: {x: 0, y: -6} as Vec,
    rig: {length: 220, reach: CLIP_DROP + 200, width: 280, height: 400} as Rig,
    body: atRest({length: 220, reach: CLIP_DROP + 200, width: 280, height: 400}),
    /** Falling in from above the window: the strap holds nothing until the ring comes down past its top. */
    isFalling: false,
    /** Lifted away (closing, or sharing): drawn up out of the window from where it was, since `liftedAt`. */
    lift: undefined as {at: number; from: Vec} | undefined,
    yaw: {value: 0, speed: 0},
    pitch: {value: 0, speed: 0},
    sheen: {x: 50, y: 30} as Vec,
    pointer: undefined as (Vec & {v: Vec; at: number}) | undefined,
    hand: undefined as (Hand & {downAt: number; start: Vec; moved: number; id: number}) | undefined,
    isStill: false,
    clock: 0,
    debt: 0,
  });

  /** The window sets the strap: the card's foot rests about five sixths of the way down. */
  const measure = () => {
    const box = stage.current?.getBoundingClientRect(), face = card.current;
    if (!box || !face) return;
    const w = world.current, width = face.offsetWidth, height = face.offsetHeight;
    w.anchor = {x: box.width / 2, y: -6};
    w.rig = {width, height, reach: CLIP_DROP + height / 2, length: clamp(box.height * 0.85 - height - CLIP_DROP + 6, 48, 520)};
  };
  /** Above the window, a little off true, about to fall. */
  const dropIn = () => {
    const w = world.current;
    w.body = {c: {x: (Math.random() - 0.5) * 90, y: -w.rig.height / 2 - 40}, v: {x: 0, y: 0}, angle: (Math.random() - 0.5) * 0.36, spin: (Math.random() - 0.5) * 0.6};
    w.isFalling = true;
    w.lift = undefined;
  };

  const draw = () => {
    const w = world.current, {anchor, body} = w;
    const ring = ringOf(body, w.rig), ringAt = {x: anchor.x + ring.x, y: anchor.y + ring.y};
    const path = strapPath(anchor, ringAt, w.isFalling || w.lift ? Math.max(w.rig.length, Math.hypot(ring.x, ring.y)) : w.rig.length);
    const svg = strap.current;
    if (svg) {
      for (const each of svg.querySelectorAll<SVGPathElement>('[data-strap]')) each.setAttribute('d', path.d);
      const fold = {x: path.end.x - path.along.x * 26, y: path.end.y - path.along.y * 26};
      svg.querySelector('[data-fold]')?.setAttribute('d', `M${fold.x} ${fold.y}L${path.end.x} ${path.end.y}`);
      const half = 0.5 * Number(svg.dataset.width ?? 24), across = {x: -path.along.y * half, y: path.along.x * half};
      const seam = {x: fold.x + path.along.x * 2, y: fold.y + path.along.y * 2};
      svg.querySelector('[data-seam]')?.setAttribute('d', `M${seam.x - across.x} ${seam.y - across.y}L${seam.x + across.x} ${seam.y + across.y}`);
      const rivet = svg.querySelector('[data-rivet]');
      rivet?.setAttribute('cx', String(fold.x + path.along.x * 10));
      rivet?.setAttribute('cy', String(fold.y + path.along.y * 10));
    }
    if (rig.current) rig.current.style.transform = `translate(${ringAt.x}px, ${ringAt.y}px) translateX(-50%) rotate(${body.angle * DEG}deg)`;
    const face = card.current;
    if (face) face.style.transform = `rotateX(${w.pitch.value}deg) rotateY(${w.yaw.value}deg)`;
    // The light moves by transform and fades by opacity, so the compositor moves it and nothing on the card repaints.
    const sheen = sheenParts.current;
    if (sheen) {
      const dx = (w.sheen.x / 100 - 0.5) * w.rig.width, dy = (w.sheen.y / 100 - 0.5) * w.rig.height;
      sheen.light.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
      sheen.band.style.transform = `translate3d(${dx * 1.2}px, 0, 0)`;
      sheen.layer.style.opacity = String(clamp(0.22 + (Math.abs(w.pitch.value) + Math.abs(w.yaw.value)) / 26, 0.22, 1));
    }
    if (shadow.current) shadow.current.style.transform = `translate(${-w.yaw.value * 0.9}px, ${16 + w.pitch.value * 0.7}px)`;
  };

  /** One fixed step of the whole badge: the body, then its lean toward the pointer and the sheen. */
  const advance = (h: number) => {
    const w = world.current, {body} = w;
    w.clock += h;
    const ring = ringOf(body, w.rig);
    if (w.isFalling && ring.y > 0) w.isFalling = false;
    const pointer = w.pointer && !w.lift ? {x: w.pointer.x - w.anchor.x, y: w.pointer.y - w.anchor.y} : undefined;
    const local = pointer ? toLocal(body, pointer) : undefined;
    const isOver = !!local && Math.abs(local.x) <= w.rig.width / 2 + 6 && Math.abs(local.y) <= w.rig.height / 2 + 6;
    const isMoving = !!w.pointer && performance.now() - w.pointer.at < 70;
    const lifting = w.lift ? {grip: {x: 0, y: -w.rig.reach}, at: {x: w.lift.from.x * (1 - (w.clock - w.lift.at) * 1.4), y: w.lift.from.y - 3400 * (w.clock - w.lift.at) ** 2}} : undefined;
    step(body, w.rig, {
      hand: lifting ?? (w.hand ? {grip: w.hand.grip, at: {x: w.hand.at.x - w.anchor.x, y: w.hand.at.y - w.anchor.y}} : undefined),
      brush: !w.hand && isOver && isMoving && pointer ? {at: pointer, v: w.pointer!.v} : undefined,
      // A breath of air, too slow to notice as anything but life.
      breeze: w.hand || w.lift ? undefined : {x: 9 * Math.sin(w.clock * 0.41) + 5 * Math.sin(w.clock * 1.07 + 1.7), y: 0},
      isLifted: w.isFalling || !!w.lift,
    }, h);
    // It leans toward the pointer as a held card would turn to be read, and twists a little as it swings through the air.
    const near = local ? Math.exp(-Math.max(Math.abs(local.x) - w.rig.width / 2, Math.abs(local.y) - w.rig.height / 2, 0) / 260) : 0;
    const aim = local ? {x: clamp(local.x / (w.rig.width / 2), -1, 1) * near, y: clamp(local.y / (w.rig.height / 2), -1, 1) * near} : {x: 0, y: 0};
    spring(w.yaw, aim.x * 13 + clamp(body.v.x * 0.005, -7, 7) - body.spin * 2.5, 1.5, 0.5, h);
    spring(w.pitch, -aim.y * 9, 1.9, 0.62, h);
    // The light: under the pointer while it is on the card; else where the turn of the card puts it.
    const sheen = isOver && local ? {x: (local.x / w.rig.width + 0.5) * 100, y: (local.y / w.rig.height + 0.5) * 100} : {x: 50 + w.yaw.value * 2.4 - body.angle * DEG * 1.6, y: 28 - w.pitch.value * 2.4};
    const ease = 1 - Math.exp(-h * 10);
    w.sheen.x += (sheen.x - w.sheen.x) * ease;
    w.sheen.y += (sheen.y - w.sheen.y) * ease;
  };

  useLayoutEffect(() => {
    const w = world.current;
    const layer = card.current?.querySelector<HTMLElement>('.lanyard__sheen'), light = layer?.querySelector<HTMLElement>('.lanyard__sheen-light'), band = layer?.querySelector<HTMLElement>('.lanyard__sheen-band');
    if (layer && light && band) sheenParts.current = {layer, light, band};
    w.isStill = isStill();
    measure();
    if (w.isStill) w.body = atRest(w.rig);
    else dropIn();
    draw();
    const resized = new ResizeObserver(() => {
      measure();
      if (w.isStill) (w.body = atRest(w.rig)), draw();
    });
    if (stage.current) resized.observe(stage.current);
    if (w.isStill) return () => resized.disconnect();
    // Fixed steps, as many as the time since the last frame holds: the same motion at 60 or 120 Hz, or after a stall.
    let frame = 0, last = performance.now();
    const tick = (now: number) => {
      w.debt = Math.min(w.debt + (now - last) / 1000, 0.05);
      last = now;
      while (w.debt >= STEP) {
        advance(STEP);
        w.debt -= STEP;
      }
      draw();
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    const moved = (event: PointerEvent) => {
      const box = stage.current?.getBoundingClientRect();
      if (!box) return;
      const at = {x: event.clientX - box.left, y: event.clientY - box.top}, before = w.pointer, now = performance.now();
      // The pointer's speed, smoothed over about 40 ms: a hand's motion, not the jitter between two events.
      const span = before ? Math.max((now - before.at) / 1000, 1 / 500) : 0, mix = before ? 1 - Math.exp(-span / 0.04) : 0;
      const raw = before && span ? {x: (at.x - before.x) / span, y: (at.y - before.y) / span} : {x: 0, y: 0};
      const v = before && now - before.at < 120 ? {x: before.v.x + (raw.x - before.v.x) * mix, y: before.v.y + (raw.y - before.v.y) * mix} : {x: 0, y: 0};
      w.pointer = {...at, v, at: now};
      if (w.hand && event.pointerId === w.hand.id) {
        w.hand.at = at;
        w.hand.moved = Math.max(w.hand.moved, Math.hypot(event.clientX - w.hand.start.x, event.clientY - w.hand.start.y));
      }
    };
    const left = () => void (w.pointer = undefined);
    window.addEventListener('pointermove', moved, {passive: true});
    document.documentElement.addEventListener('pointerleave', left);
    return () => {
      cancelAnimationFrame(frame);
      resized.disconnect();
      window.removeEventListener('pointermove', moved);
      document.documentElement.removeEventListener('pointerleave', left);
    };
  }, []);

  /** Draws the badge up out of the window from where it hangs. */
  const lift = () => {
    const w = world.current;
    w.hand = undefined;
    w.lift = {at: w.clock, from: ringOf(w.body, w.rig)};
  };
  const close = () => {
    if (isClosing) return;
    lift();
    setClosing(true);
    setTimeout(onClose, world.current.isStill ? 160 : LIFT_MS);
  };
  /** Sharing lifts the badge away and shows its picture; back, it drops in again. */
  const showShare = () => (lift(), void makePicture(), setView('share'));
  const showBadge = () => {
    const w = world.current;
    if (w.isStill) {
      w.lift = undefined;
      w.body = atRest(w.rig);
      draw();
    } else dropIn();
    setView('hang');
  };

  // Focus goes to the dialog (Tab reaches the badge, then its close button) and comes back where it was; Escape steps back
  // from sharing, then puts the badge away.
  const viewNow = useRef(view);
  viewNow.current = view;
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    stage.current?.focus({preventScroll: true});
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      if (viewNow.current === 'share') showBadge();
      else close();
    };
    window.addEventListener('keydown', escape);
    return () => (window.removeEventListener('keydown', escape), before?.focus?.({preventScroll: true}));
  }, []);

  // Taken at the point pressed, and held there: the card hangs from the hand as it would from fingers.
  const press = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const w = world.current;
    if (event.button !== 0 || w.isStill || w.lift) return;
    const box = stage.current!.getBoundingClientRect();
    const at = {x: event.clientX - box.left, y: event.clientY - box.top};
    event.currentTarget.setPointerCapture(event.pointerId);
    w.isFalling = false;
    w.hand = {grip: toLocal(w.body, {x: at.x - w.anchor.x, y: at.y - w.anchor.y}), at, downAt: performance.now(), start: {x: event.clientX, y: event.clientY}, moved: 0, id: event.pointerId};
  };
  const release = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const hand = world.current.hand;
    if (!hand || hand.id !== event.pointerId) return;
    world.current.hand = undefined;
    // A press that travelled was a throw: it lets go with the hand's speed, and is not the click that shares.
    if (hand.moved >= CLICK_PX || performance.now() - hand.downAt > CLICK_MS) event.currentTarget.dataset.thrown = '';
  };
  const click = (event: ReactMouseEvent<HTMLButtonElement>) => {
    const button = event.currentTarget;
    if (button.dataset.thrown !== undefined) return void delete button.dataset.thrown;
    showShare();
  };
  // The arrow keys give it a push, as a flick of the finger.
  const nudge = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    const push = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    if (!push || world.current.isStill) return;
    event.preventDefault();
    world.current.body.v.x += push * 420;
    world.current.body.spin -= push * 0.8;
  };

  const strapWidth = Math.max(18, Math.round((world.current.rig.width || 280) * 0.082));
  const weave = useId().replace(/:/g, '');
  const label = member.name ? t('Aux member badge: number {1}, {2}. Share it.', digits, member.name) : t('Aux member badge: number {1}. Share it.', digits);
  return (
    <div ref={stage} tabIndex={-1} className="lanyard" data-closing={isClosing || undefined} data-view={view} role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <div className="lanyard__scrim" onClick={close} />
      <h2 id={titleId} className="lanyard__title">
        {t('Your Aux badge')}
      </h2>
      <svg ref={strap} className="lanyard__strap" data-width={strapWidth} aria-hidden focusable="false">
        {/* Its shadow: a wider, faint copy a little below, drawn as it is; a blur filter over the whole window would be
            recomputed every frame. */}
        <path data-strap stroke="rgb(0 0 0 / 22%)" strokeWidth={strapWidth + 6} transform="translate(2 9)" />
        <path data-strap stroke="#040407" strokeWidth={strapWidth + 1.5} />
        <path data-strap stroke="#15131d" strokeWidth={strapWidth} />
        <path data-strap stroke="#1f1d29" strokeWidth={strapWidth * 0.62} />
        <path data-strap stroke="rgb(255 255 255 / 3%)" strokeWidth={strapWidth * 0.24} />
        <path id={`${weave}-path`} data-strap stroke="none" />
        <text className="lanyard__weave" dominantBaseline="central">
          <textPath href={`#${weave}-path`} startOffset="10">
            {WEAVE}
          </textPath>
        </text>
        <path data-fold stroke="#0b0a11" strokeWidth={strapWidth + 1.5} />
        <path data-seam stroke="rgb(167 154 255 / 38%)" strokeWidth="1.2" strokeDasharray="3 2.5" />
        <circle data-rivet r="3.6" fill={`url(#${weave}-rivet)`} />
        <defs>
          <radialGradient id={`${weave}-rivet`} cx="0.36" cy="0.3" r="0.8">
            <stop offset="0" stopColor="#ffffff" />
            <stop offset="0.45" stopColor="#b9bdc8" />
            <stop offset="1" stopColor="#5d6170" />
          </radialGradient>
        </defs>
      </svg>
      <div ref={rig} className="lanyard__rig" inert={view === 'share'}>
        <div ref={shadow} className="lanyard__shadow" aria-hidden />
        <div className="lanyard__tilt">
          <button ref={card} type="button" className="lanyard__card" aria-label={label} onPointerDown={press} onPointerUp={release} onPointerCancel={release} onClick={click} onKeyDown={nudge}>
            <Face member={member} />
          </button>
        </div>
        <Clip id={id} />
      </div>
      {view === 'share' ? <ShareView member={member} picture={picture} onBack={showBadge} /> : <p className="lanyard__hint">{t('Drag it, swing it, click to share it.')}</p>}
      <button type="button" className="kit-button kit-button--ghost kit-button--icon kit-button--pill lanyard__close" aria-label={t('Close')} onClick={close}>
        <X size={16} strokeWidth={1.75} aria-hidden />
      </button>
    </div>
  );
}

/** The badge over the whole window, hung from its top edge; Escape, the close button or a click beside it puts it away. */
export const BadgeOverlay = ({member, onClose}: {member: Member; onClose(): void}) => createPortal(<Lanyard member={member} onClose={onClose} />, document.body);
