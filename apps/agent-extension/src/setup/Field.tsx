// The light field: getaux.co's LED panel (aux-web components/home/matrix.tsx). Every cell of an even grid gets a value
// from 0 to 1 and lights one glyph for it, from a faint plus through a cross and a boxed cross to a lit square and a
// white-hot one, in a colour taken along the field's palette. Two fields: a glow falling off from a point, and the Aux
// arch built from cells (the mark arriving in Welcome's and Done's tile). The cells drift slowly and brighten around the pointer. The glyphs are drawn
// once into an atlas and stamped; the field draws at most 30 frames a second, and with Reduce Motion one finished frame.
// In the light the glyphs are flat ink, as the site draws its fields by day.
import {useEffect, useRef} from 'react';
import {MARK_PATHS} from '../content/mark.ts';


export type FieldShape = {kind: 'glow'; x: number; y: number; reach: number; squash?: number; peak?: number} | {kind: 'arch'; rows: number};

/** The site's palettes, cold to warm, and plain white light for a glow tile. */
export const PALETTES = {
  aurora: ['#7b4dff', '#4a52ff', '#2a7bff', '#1fb3ff', '#3ce4ff'],
  dusk: ['#ff2d6f', '#c03bff', '#5a4dff', '#2a7bff', '#2fd2ff'],
  pink: ['#ff2d87', '#ff4f9e', '#ff7ab8', '#ffb3d6'],
  blue: ['#2c4bff', '#2a6dff', '#2f92ff', '#5cc2ff'],
  amber: ['#ff6a1a', '#ff8f1f', '#ffb12e', '#ffd36b'],
  green: ['#00b84a', '#14d65c', '#4bef7c', '#a6ff9e'],
  violet: ['#5b2bff', '#8a3dff', '#b65cff', '#e19bff'],
  ember: ['#ff2a2a', '#ff5a1f', '#ff8a2e', '#ffc05c'],
  /** Light on a glow tile (Art.tsx). */
  white: ['#ffffff', '#eef4ff'],
} as const;
export type Palette = keyof typeof PALETTES;

const HUES = 10;
const KINDS = 6;
const hash = (x: number, y: number) => {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return s - Math.floor(s);
};
const smooth = (a: number, b: number, v: number) => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const rgb = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
/** The palette spread over HUES steps. */
const ramp = (stops: readonly string[]) =>
  Array.from({length: HUES}, (_, i) => {
    const t = (i / (HUES - 1)) * (stops.length - 1);
    const k = Math.min(stops.length - 2, Math.floor(t));
    const [a, b] = [rgb(stops[k]!), rgb(stops[k + 1]!)];
    return `rgb(${a.map((v, j) => Math.round(v + (b![j]! - v) * (t - k))).join(',')})`;
  });

/** The arch rasterised into the field's grid, centred, as tall as the field. */
function archMask(cols: number, rows: number): Float32Array {
  const canvas = document.createElement('canvas');
  canvas.width = cols;
  canvas.height = rows;
  const g = canvas.getContext('2d')!;
  g.translate(cols / 2, rows / 2);
  const s = Math.min(rows / 58, cols / 64);
  g.scale(s, s);
  g.translate(-40, -39);
  for (const d of MARK_PATHS) g.fill(new Path2D(d));
  const data = g.getImageData(0, 0, cols, rows).data;
  return Float32Array.from({length: cols * rows}, (_, i) => data[i * 4 + 3]! / 255);
}

/** Every glyph in every hue, drawn once: rows are kinds (plus, small cross, cross, boxed cross, lit square, white-hot
 * square), columns are hues, each in a box twice the cell so its glow has room. */
function atlas(cell: number, dpr: number, colors: string[], isInk: boolean) {
  const box = Math.ceil(cell * 2 * dpr);
  const canvas = document.createElement('canvas');
  canvas.width = box * HUES;
  canvas.height = box * KINDS;
  const g = canvas.getContext('2d')!;
  const u = cell * dpr;
  for (let k = 0; k < KINDS; k++)
    for (let h = 0; h < HUES; h++) {
      g.save();
      g.translate(h * box + box / 2, k * box + box / 2);
      g.strokeStyle = g.fillStyle = colors[h]!;
      g.lineCap = 'round';
      if (!isInk && k > 0) {
        g.shadowColor = colors[h]!;
        g.shadowBlur = u * (k >= 4 ? 0.95 : 0.55);
      }
      const cross = (r: number, width: number) => {
        g.lineWidth = width;
        g.beginPath();
        g.moveTo(-r, -r);
        g.lineTo(r, r);
        g.moveTo(r, -r);
        g.lineTo(-r, r);
        g.stroke();
      };
      if (k === 0) {
        g.lineWidth = Math.max(1, u * 0.07);
        g.beginPath();
        g.moveTo(-u * 0.13, 0);
        g.lineTo(u * 0.13, 0);
        g.moveTo(0, -u * 0.13);
        g.lineTo(0, u * 0.13);
        g.stroke();
      } else if (k === 1) cross(u * 0.13, Math.max(1, u * 0.08));
      else if (k === 2) cross(u * 0.2, Math.max(1, u * 0.1));
      else if (k === 3) {
        g.lineWidth = Math.max(1, u * 0.08);
        g.beginPath();
        g.roundRect(-u * 0.32, -u * 0.32, u * 0.64, u * 0.64, u * 0.1);
        g.stroke();
        cross(u * 0.17, Math.max(1, u * 0.08));
      } else {
        if (k === 5 && !isInk) g.fillStyle = '#f2f7ff';
        g.beginPath();
        g.roundRect(-u * 0.36, -u * 0.36, u * 0.72, u * 0.72, u * 0.16);
        g.fill();
      }
      g.restore();
    }
  return {canvas, box};
}

/** Whether the page is drawn light: the field's own computed ink (setup.css gives it light-dark()). */
const isLight = (element: Element) => getComputedStyle(element).color === 'rgb(0, 0, 1)';

/** The field: `shape` decides what lights; `floor` how brightly the empty cells show their plus (0 to 1). An arch builds
 * from its foot up over `buildMs`. */
export function Field({shape, palette = 'aurora', cell = 12, floor = 0, buildMs = 1600, className = ''}: {shape: FieldShape; palette?: Palette; cell?: number; floor?: number; buildMs?: number; className?: string}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const key = JSON.stringify(shape);
  useEffect(() => {
    const canvas = ref.current!;
    // A page that cannot draw on a canvas shows the ground alone.
    const context = canvas.getContext('2d');
    if (!context) return;
    const g = context;
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    const scheme = matchMedia('(prefers-color-scheme: dark)');
    const colors = ramp(PALETTES[palette]);
    let w = 0, h = 0, cols = 0, rows = 0, dpr = 1, cs = cell, frame = 0, last = 0, isAlive = true, isInk = false;
    let mask: Float32Array | undefined, top = 0, bottom = 1, left = 0, right = 1;
    let sprites: ReturnType<typeof atlas> | undefined;
    let pointer = {x: -999, y: -999, a: 0}, pointerTarget = 0;
    let swayA = 0, swayB = 0;
    const born = performance.now();

    const value = (cx: number, cy: number) => {
      const x = (cx + 0.5) / cols, y = (cy + 0.5) / rows, aspect = w / h;
      const n = hash(cx, cy);
      const drift = 0.12 * Math.sin(swayA + cx * 0.27 - cy * 0.17 + Math.sin(cy * 0.09 + swayB) * 1.6);
      if (shape.kind === 'arch') {
        const m = mask?.[cy * cols + cx] ?? 0;
        return m > 0.04 ? 0.42 + 0.5 * m * (0.6 + 0.4 * n) + drift * 1.4 : 0;
      }
      const dx = (x - shape.x) * aspect, dy = (y - shape.y) / (shape.squash ?? 1);
      const v = (1 - smooth(0, 1, Math.sqrt(dx * dx + dy * dy) / shape.reach)) * (0.7 + 0.3 * n) * 1.05 + drift - 0.06;
      return shape.peak ? Math.min(shape.peak, v * shape.peak * 1.6) : v;
    };
    // Colour runs across the field, cold on the left; the arch takes the whole palette across itself.
    const hue = (cx: number, cy: number) => {
      const isArch = shape.kind === 'arch';
      const across = isArch ? (cx - left) / Math.max(1, right - left) : cx / cols;
      const up = isArch ? (bottom - cy) / Math.max(1, bottom - top) : 1 - cy / rows;
      return Math.min(0.999, Math.max(0, across * 0.78 + up * 0.16 + 0.06 * Math.sin(swayB + cx * 0.05 + cy * 0.07)));
    };
    const schedule = () => {
      if (!frame && isAlive) frame = requestAnimationFrame(paint);
    };
    function paint(now: number) {
      frame = 0;
      if (!w || !h || !sprites) return;
      const isStill = motion.matches;
      const build = isStill ? 1 : Math.min(1, (now - born) / buildMs);
      // The drift is slow, so 30 frames a second carry it; the pointer and the build get every frame.
      if (!isStill && pointer.a < 0.01 && pointerTarget === 0 && build === 1 && now - last < 32) return schedule();
      last = now;
      const t = isStill ? 4 : (now - born) / 1000 + 4;
      swayA = t * 0.6;
      swayB = t * 0.35;
      pointer.a += (pointerTarget - pointer.a) * 0.12;
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, canvas.width, canvas.height);
      g.globalCompositeOperation = isInk ? 'source-over' : 'lighter';
      const {canvas: sheet, box} = sprites;
      const half = box / 2, u = cs * dpr, lens = cs * 10;
      for (let cy = 0; cy < rows; cy++) {
        // The arch builds from its foot up, a row at a time.
        const rise = shape.kind === 'arch' ? smooth(0, 0.22, build * 1.22 - Math.min(1, Math.max(0, (bottom - cy) / Math.max(1, bottom - top)))) : 1;
        for (let cx = 0; cx < cols; cx++) {
          let v = value(cx, cy) * rise;
          if (pointer.a > 0.01) {
            const d = Math.hypot(cx * cs + cs / 2 - pointer.x, cy * cs + cs / 2 - pointer.y);
            if (d < lens) v += (1 - d / lens) ** 2 * 0.4 * pointer.a;
          }
          let k: number, alpha: number;
          if (v < 0.08) {
            if (!floor) continue;
            k = 0;
            alpha = floor * (0.55 + 0.45 * hash(cy, cx));
          } else if (v < 0.22) (k = 1), (alpha = 0.35 + v * 2);
          else if (v < 0.38) (k = 2), (alpha = 0.5 + v);
          else if (v < 0.58) (k = 3), (alpha = 0.65 + v * 0.5);
          else if (v < 0.86) (k = 4), (alpha = 0.55 + v * 0.45);
          else (k = 5), (alpha = 1);
          g.globalAlpha = Math.min(1, alpha) * (isInk ? 0.75 : 1);
          g.drawImage(sheet, Math.floor(hue(cx, cy) * HUES) * box, k * box, box, box, (cx + 0.5) * u - half, (cy + 0.5) * u - half, box, box);
        }
      }
      g.globalAlpha = 1;
      g.globalCompositeOperation = 'source-over';
      canvas.dataset.drawn = '';
      if (!isStill || build < 1) schedule();
    }
    const draw = () => {
      if (!w || !h) return;
      isInk = isLight(canvas);
      sprites = atlas(cs, dpr, colors, isInk);
      last = 0;
      schedule();
    };
    const resize = () => {
      const box = canvas.getBoundingClientRect();
      w = box.width;
      h = box.height;
      if (!w || !h) return;
      dpr = Math.min(devicePixelRatio || 1, 2);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      cs = shape.kind === 'arch' ? Math.max(3, h / shape.rows) : cell;
      cols = Math.ceil(w / cs);
      rows = Math.ceil(h / cs);
      if (shape.kind === 'arch') {
        mask = archMask(cols, rows);
        (top = rows), (bottom = 0), (left = cols), (right = 0);
        for (let i = 0; i < mask.length; i++)
          if (mask[i]! > 0.04) {
            const y = Math.floor(i / cols), x = i % cols;
            (top = Math.min(top, y)), (bottom = Math.max(bottom, y)), (left = Math.min(left, x)), (right = Math.max(right, x));
          }
      }
      draw();
    };
    const move = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') return;
      const box = canvas.getBoundingClientRect();
      pointer = {...pointer, x: event.clientX - box.left, y: event.clientY - box.top};
      pointerTarget = 1;
      schedule();
    };
    const leave = () => ((pointerTarget = 0), schedule());
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    // The page's scheme can change under the field: the system's, or the theme's class on the root.
    const themeWatch = new MutationObserver(draw);
    themeWatch.observe(document.documentElement, {attributes: true, attributeFilter: ['class', 'data-aux-scheme', 'style']});
    scheme.addEventListener('change', draw);
    motion.addEventListener('change', schedule);
    document.addEventListener('pointermove', move, {passive: true});
    document.documentElement.addEventListener('pointerleave', leave);
    return () => {
      isAlive = false;
      cancelAnimationFrame(frame);
      observer.disconnect();
      themeWatch.disconnect();
      scheme.removeEventListener('change', draw);
      motion.removeEventListener('change', schedule);
      document.removeEventListener('pointermove', move);
      document.documentElement.removeEventListener('pointerleave', leave);
    };
  }, [key, palette, cell, floor, buildMs]);
  return <canvas ref={ref} className={`setup-field ${className}`.trim()} aria-hidden />;
}
