import {noticeInputs} from './build/notices.mjs';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import {defineConfig, type Plugin} from 'vite';
import {highlighting} from './build/highlighting.mjs';
import {ghostty} from './build/ghostty/build.mjs';
import {cloudOrigins} from '../../scripts/lib/cloud-profile.mjs';
import {daemonOrigin} from '../../scripts/lib/aux-ports.mjs';

// Every Aux-built file lands under aux/ with a content hash, and every page is aux-<name>.html at the
// root, so nothing here can take the name of a file the existing extension ships. build/check-dist.mjs
// enforces that after each build.
const PAGES = ['aux-tab-search.html', 'aux-notification.html', 'aux-chat.html', 'aux-settings.html', 'aux-newtab.html', 'aux-setup.html', 'aux-minipopup.html', 'aux-frame.html', 'aux-minipopup-options.html', 'aux-app.html', 'aux-feedback.html', 'aux-widgets.html', 'aux-desk.html', 'aux-studio.html'];

/** The route table platform/pages.ts imports, shipped as aux/routes.json for main.html. */
const routes = (): Plugin => ({
  name: 'aux-routes',
  generateBundle() {
    this.emitFile({type: 'asset', fileName: 'aux/routes.json', source: readFileSync(new URL('./src/platform/routes.json', import.meta.url))});
  },
});

/** Aux targets Chromium 158, which supports WOFF2 universally; drop KaTeX's legacy .woff and .ttf fallbacks. */
const katexWoff2Only = (): Plugin => ({
  name: 'aux-katex-woff2-only',
  enforce: 'pre',
  transform(code, id) {
    if (!/[/\\]katex[/\\]dist[/\\]katex\.min\.css(?:\?.*)?$/.test(id)) return null;
    return {
      code: code.replace(/@font-face\{[^}]+\}/g, rule => rule.replace(/,url\([^)]+\.(?:woff|ttf)\)\s*format\([^)]+\)/g, '')),
      map: null,
    };
  },
});

/** Only a new chat handoff loads the chat route before capture. Keep it out of the Library's initial module graph. */
function handedChat(): Plugin {
  const source = '/src/app/handed-chat.ts';
  const entry = fileURLToPath(new URL(`.${source}`, import.meta.url));
  return {
    name: 'aux-handed-chat',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, {path, bundle}) {
        if (path !== '/aux-app.html' || !bundle) return html;
        const opening = Object.values(bundle).find(file => file.type === 'chunk' && file.facadeModuleId === entry);
        if (opening?.type !== 'chunk') throw new Error('Missing New Tab chat entry');
        const sheets = new Set<string>();
        const preloads = new Set<string>();
        const visited = new Set<string>();
        const visit = (file: string) => {
          if (visited.has(file)) return;
          visited.add(file);
          const chunk = bundle[file];
          if (chunk?.type !== 'chunk') return;
          chunk.imports.forEach(visit);
          if (file !== opening.fileName && !html.includes(`href="./${file}"`) && !html.includes(`src="./${file}"`)) preloads.add(`./${file}`);
          for (const css of chunk.viteMetadata?.importedCss ?? [])
            if (!html.includes(`href="./${css}"`)) sheets.add(`./${css}`);
        };
        visit(opening.fileName);
        return html.replace(`data-chat-entry="${source}"`,
          `data-chat-entry="./${opening.fileName}" data-chat-styles="${[...sheets].join(' ')}" data-chat-preloads="${[...preloads].join(' ')}"`);
      },
    },
  };
}

type StaticGroupModuleInfo = {
  importedIds: readonly string[];
  dynamicallyImportedIds: readonly string[];
  isEntry: boolean;
};

/**
 * Groups statically-imported ($initial) modules by (staticPageMask, crossPageDyn1Mask):
 * - staticPageMask: exact bit mask of HTML entry pages reaching the module via static imports alone.
 * - crossPageDyn1Mask: exact bit mask of HTML entry pages OUTSIDE staticPageMask that reach the module
 *   via a single dynamic import hop from their static graph (HTML --static*--> u --dynamic--> d --static*--> m).
 *
 * Same-page dynamic imports never fragment initial preloads, depth-2+ lazy routes (e.g. New Tab -> page.tsx ->
 * ChatPage.tsx or Setup -> Steps.tsx -> Terminal.tsx) do not taint depth-1 dynamic chunks, and cross-page depth-1
 * dynamic imports (New Tab's page.tsx, Setup's Steps.tsx, Mini's PopupComposer.tsx) never pull unrelated page
 * bundles or stylesheets. Lexicographic monotonicity in (staticPageMask ⊆, crossPageDyn1Mask ⊆) guarantees an
 * acyclic static chunk graph.
 */
function staticPageGroup() {
  const entries = PAGES.map((page, index) => ({
    id: fileURLToPath(new URL(`./${page}`, import.meta.url)),
    bit: 1 << index,
  }));
  let groupKeys = new Map<string, string>();
  let roots = new Set<string>();
  let lastCtx: unknown;
  return (moduleId: string, ctx: {getModuleInfo(id: string): StaticGroupModuleInfo | null}) => {
    if (ctx !== lastCtx) {
      lastCtx = ctx;
      groupKeys = new Map();
      roots = new Set();
      const staticMasks = new Map<string, number>();
      const dyn1Masks = new Map<string, number>();
      for (const {id, bit} of entries) {
        roots.add(id);
        for (const root of ctx.getModuleInfo(id)?.importedIds ?? []) roots.add(root);
        // 1. Static reachability from each HTML entry page + collect depth-1 dynamic import targets.
        const staticStack = [id];
        const staticSeen = new Set(staticStack);
        const dyn1Targets = new Set<string>();
        while (staticStack.length) {
          const current = staticStack.pop()!;
          staticMasks.set(current, (staticMasks.get(current) ?? 0) | bit);
          const info = ctx.getModuleInfo(current);
          if (!info) continue;
          for (const next of info.importedIds) {
            if (!staticSeen.has(next)) {
              staticSeen.add(next);
              staticStack.push(next);
            }
          }
          for (const next of info.dynamicallyImportedIds) dyn1Targets.add(next);
        }
        // 2. Static reachability from this page's depth-1 dynamic targets (without crossing depth-2 dynamic edges).
        const dynStack = [...dyn1Targets];
        const dynSeen = new Set(dynStack);
        while (dynStack.length) {
          const current = dynStack.pop()!;
          dyn1Masks.set(current, (dyn1Masks.get(current) ?? 0) | bit);
          for (const next of ctx.getModuleInfo(current)?.importedIds ?? []) {
            if (!dynSeen.has(next)) {
              dynSeen.add(next);
              dynStack.push(next);
            }
          }
        }
      }
      for (const [id, mask] of staticMasks) {
        const crossDyn = (dyn1Masks.get(id) ?? 0) & ~mask;
        groupKeys.set(id, crossDyn ? `shared-${mask.toString(36)}-${crossDyn.toString(36)}` : `shared-${mask.toString(36)}`);
      }
    }
    if (moduleId.startsWith('\0') || roots.has(moduleId)) return null;
    const info = ctx.getModuleInfo(moduleId);
    if (!info || info.isEntry) return null;
    return groupKeys.get(moduleId) ?? null;
  };
}

export default defineConfig({
  base: './',
  define: {AUX_SERVICE_API: JSON.stringify(cloudOrigins().api), AUX_DAEMON_ORIGIN: JSON.stringify(daemonOrigin())},
  // Only the chat's stylesheet asks for Tailwind, for the classes its Markdown renderer puts on its output; the diff
  // renderer's highlighter carries only the languages and themes Aux uses (build/highlighting.mjs).
  plugins: [noticeInputs('pages'), tailwindcss(), highlighting(), katexWoff2Only(), ghostty(), routes(), handedChat()],
  worker: {
    format: 'es',
    plugins: () => [noticeInputs('worker'), highlighting({worker: true})],
    rollupOptions: {
      output: {
        entryFileNames: 'aux/[name]-[hash].js',
        chunkFileNames: 'aux/[name]-[hash].js',
        assetFileNames: 'aux/[name]-[hash][extname]',
      },
    },
  },
  build: {
    target: 'chrome158',
    assetsDir: 'aux',
    assetsInlineLimit: 0,
    modulePreload: {polyfill: false},
    sourcemap: false,
    rollupOptions: {
      input: PAGES,
      // lucide-react marks its modules "use client", which means nothing outside a server renderer.
      onwarn: (warning, warn) => (warning.code === 'MODULE_LEVEL_DIRECTIVE' ? undefined : warn(warning)),
      output: {
        // React and initial Lucide icons stay in their dedicated groups (lucide-react's barrel is tree-shaken per icon
        // by Rolldown's entriesAware matcher); remaining $initial modules group by the exact set of HTML pages that
        // statically import them so dynamic splits never fragment first-paint preloads into dozens of sub-2 KB chunks.
        codeSplitting: {
          groups: [
            {name: 'react', test: /node_modules\/\.pnpm\/(react|react-dom|scheduler)@/, priority: 10},
            {name: 'lucide-core', test: /node_modules\/\.pnpm\/lucide-react@.*\/dist\/esm\/(?!icons\/)/, includeDependenciesRecursively: false, priority: 3},
            {name: 'lucide', test: /node_modules\/\.pnpm\/lucide-react@.*\/dist\/esm\/icons\//, tags: ['$initial'], entriesAware: true, entriesAwareMergeThreshold: 2_000, includeDependenciesRecursively: false, priority: 2},
            {name: staticPageGroup(), debugName: 'static-page-shared', tags: ['$initial'], includeDependenciesRecursively: false, priority: 1},
          ],
        },
        entryFileNames: 'aux/[name]-[hash].js',
        chunkFileNames: chunk => (chunk.name.startsWith('lucide~') ? 'aux/lucide-[hash].js' : 'aux/[name]-[hash].js'),
        assetFileNames: 'aux/[name]-[hash][extname]',
      },
    },
  },
});
