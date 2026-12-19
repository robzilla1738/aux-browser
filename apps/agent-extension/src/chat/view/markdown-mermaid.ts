// Lazy Mermaid SVG rendering via `pele/lazy` (MIT), themed purely with Aux CSS custom properties
// so diagrams automatically match Light, Dark, Glass, and Space-tinted surfaces with zero flash.
import type {RenderResult} from 'pele/lazy';

export type MermaidRenderOutcome =
  | {ok: true; svg: string; width: number; height: number; type: string}
  | {ok: false; error: string};

const MERMAID_CACHE_MAX = 64;
const renderedCache = new Map<string, Extract<MermaidRenderOutcome, {ok: true}>>();

/** Namespaces every SVG `id`, `url(#id)`, and `href="#id"` reference with `idPrefix` so duplicate or multi-diagram instances never collide. */
function scopeSvgIds(svg: string, idPrefix: string): string {
  const safePrefix = idPrefix.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safePrefix) return svg;
  const ids = new Set<string>();
  svg.replace(/\bid="([^"]+)"/g, (_, id: string) => {
    ids.add(id);
    return '';
  });
  if (!ids.size) return svg;
  return svg
    .replace(/\bid="([^"]+)"/g, (_, id: string) => `id="${safePrefix}${id}"`)
    .replace(/\burl\(#([^)]+)\)/g, (match, id: string) => (ids.has(id) ? `url(#${safePrefix}${id})` : match))
    .replace(/\b((?:xlink:)?href)="#([^"]+)"/g, (match, attr: string, id: string) => (ids.has(id) ? `${attr}="#${safePrefix}${id}"` : match));
}

/** Aux token bindings applied to every Mermaid SVG container so Pele diagrams inherit Aux's palette and Geist typography. */
export const AUX_MERMAID_THEME_VARS: Readonly<Record<string, string>> = Object.freeze({
  '--pele-bg': 'var(--aux-ground)',
  '--pele-fg': 'var(--aux-text)',
  '--pele-muted': 'var(--aux-muted-text)',
  '--pele-line': 'var(--aux-border-strong)',
  '--pele-surface': 'var(--aux-surface-1)',
  '--pele-surface-alt': 'var(--aux-secondary)',
  '--pele-border': 'var(--aux-border-strong)',
  '--pele-accent': 'var(--aux-brand)',
  '--pele-radius': '6px',
  '--pele-font': 'var(--aux-font)',
  '--pele-font-mono': 'var(--aux-font-mono)',
});

let peleModule: Promise<typeof import('pele/lazy')> | undefined;

export function loadPele(): Promise<typeof import('pele/lazy')> {
  return (peleModule ??= import('pele/lazy'));
}

/** Renders Mermaid diagram source to themeable SVG via `pele/lazy`, caching settled diagrams in a 64-entry LRU
 * while scoping all SVG `id`/`url(#...)`/`href="#..."` references per caller `idPrefix` so duplicate diagrams never collide on unmount. */
export async function renderMermaidSvg(source: string, idPrefix = 'aux-mmd-'): Promise<MermaidRenderOutcome> {
  const trimmed = source.trim();
  if (!trimmed) return {ok: false, error: 'Empty diagram'};
  const cached = renderedCache.get(trimmed);
  if (cached) {
    renderedCache.delete(trimmed);
    renderedCache.set(trimmed, cached);
    return {
      ...cached,
      svg: scopeSvgIds(cached.svg, idPrefix),
    };
  }
  try {
    const {renderAsync} = await loadPele();
    const result: RenderResult = await renderAsync(trimmed, {
      responsive: true,
      fontFamily: 'Geist, system-ui, sans-serif',
      fontFamilyMono: 'JetBrains Mono Variable, ui-monospace, monospace',
      links: false,
      images: false,
    });
    const template: Extract<MermaidRenderOutcome, {ok: true}> = {
      ok: true,
      svg: result.svg,
      width: result.width,
      height: result.height,
      type: result.type,
    };
    renderedCache.set(trimmed, template);
    if (renderedCache.size > MERMAID_CACHE_MAX) {
      const oldest = renderedCache.keys().next().value;
      if (oldest !== undefined) renderedCache.delete(oldest);
    }
    return {
      ...template,
      svg: scopeSvgIds(template.svg, idPrefix),
    };
  } catch (error) {
    return {ok: false, error: error instanceof Error ? error.message : String(error)};
  }
}

export function clearMermaidCache(): void {
  renderedCache.clear();
}
