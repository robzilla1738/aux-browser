import 'katex/dist/katex.min.css';
import './markdown.css';
import {Check, Copy, Download} from 'lucide-react';
import {createContext, lazy, memo, Suspense, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type MouseEvent as ReactMouseEvent} from 'react';
import {Streamdown, type Components, type CustomRendererProps, type PluginConfig} from 'streamdown';
import {Citation} from './Citation.tsx';
import {WebLink} from './WebLink.tsx';
import {DRAFT_FENCES} from '../drafts/draft.ts';
import {useCodeWrap} from '../code/code-wrap.ts';
import {codeHighlighter, codeLanguage, highlightLinesAsync, type HighlightLinesResult, type HighlightToken} from './code-highlighter.ts';
import {CITATION_TAGS, footnoteRefNodes, imagePresentation, isHeldImage, markdownPlugins, REHYPE, VISUAL_FENCE} from './markdown-presentation.ts';
import {FileActionsContext, type FileActions} from './changed-files.ts';
import {fileOf, linkedFile} from './inline-code-kind.ts';
import {plainMessage} from '../../settings/toasts.ts';
import {t} from '../../strings/t.ts';
import {copyText} from './CopyButton.tsx';
import {collectReferencedDefinitions, keepUnchanged, PatchmarkStream, sameRecord, type PatchmarkBlock, type PatchmarkFootnote, type PatchmarkProjection} from './patchmark-stream.ts';
import {cachedStaticBlockHtml, classifyBlockIsland, renderMathHtml} from './markdown-islands.ts';
import {getCachedHighlight, isSuperseded, projectMarkdownInWorker, releaseCodeCheckpoint, releaseMarkdownStream, type ProjectedReply} from './markdown-worker-client.ts';

type VisualBlockType = (typeof import('../visual/VisualBlock.tsx'))['VisualBlock'];
let loadedVisual: VisualBlockType | undefined;
let loadingVisual: Promise<{default: VisualBlockType}> | undefined;
const loadVisual = () => (loadingVisual ??= import('../visual/VisualBlock.tsx').then(module => ({default: (loadedVisual = module.VisualBlock)})));
const LazyVisualBlock = lazy(loadVisual);

function DeferredVisualBlock(props: CustomRendererProps) {
  const [Component] = useState(() => loadedVisual ?? LazyVisualBlock);
  return (
    <Suspense fallback={<div className="chat-visual-placeholder" role="status"><span className="chat-visual-placeholder__words">{t('Building visual')}</span></div>}>
      <Component {...props} />
    </Suspense>
  );
}

type DraftBlockType = (typeof import('../drafts/DraftCard.tsx'))['DraftBlock'];
let loadedDraft: DraftBlockType | undefined;
let loadingDraft: Promise<{default: DraftBlockType}> | undefined;
const loadDraft = () => (loadingDraft ??= import('../drafts/DraftCard.tsx').then(module => ({default: (loadedDraft = module.DraftBlock)})));
const LazyDraftBlock = lazy(loadDraft);

function DeferredDraftBlock(props: CustomRendererProps) {
  const [Component] = useState(() => loadedDraft ?? LazyDraftBlock);
  return (
    <Suspense fallback={<div className="chat-draft__skeleton" />}>
      <Component {...props} />
    </Suspense>
  );
}

type MermaidBlockType = (typeof import('./MarkdownMermaid.tsx'))['MarkdownMermaid'];
let loadedMermaid: MermaidBlockType | undefined;
let loadingMermaid: Promise<{default: MermaidBlockType}> | undefined;
const loadMermaid = () => (loadingMermaid ??= import('./MarkdownMermaid.tsx').then(module => ({default: (loadedMermaid = module.MarkdownMermaid)})));
const LazyMermaidBlock = lazy(loadMermaid);

function DeferredMermaidBlock({source, isStreaming}: {source: string; isStreaming: boolean}) {
  const [Component] = useState(() => loadedMermaid ?? LazyMermaidBlock);
  return (
    <Suspense fallback={<div className="chat-mermaid"><div className="chat-mermaid__loading" role="status">{t('Loading…')}</div></div>}>
      <Component source={source} isStreaming={isStreaming} />
    </Suspense>
  );
}

const PLUGINS: PluginConfig = {renderers: [{language: VISUAL_FENCE, component: DeferredVisualBlock}, {language: [...DRAFT_FENCES], component: DeferredDraftBlock}], code: codeHighlighter};
/** The attributes Streamdown gives a link, which the chat's link styles are keyed on. */
const LINK = {className: 'wrap-anywhere font-medium text-primary underline', 'data-streamdown': 'link'} as const;

/** A file the reply names opens on this Mac as a terminal's ⌘-click does: a file in its default app, a folder in the Finder. */
const openFile = (files: FileActions, path: string) => void files.openOnMac(path).catch(error => files.toast('error', plainMessage(error, t('There was an error opening the file.'))));

/** Whether ⌘ is held, on the page's root (`data-command-held`), so a path ⌘-click opens shows it under the pointer. */
let isWatchingCommand = false;
function watchCommandKey() {
  if (isWatchingCommand) return;
  isWatchingCommand = true;
  const root = document.documentElement;
  const note = (event: KeyboardEvent | MouseEvent) => root.toggleAttribute('data-command-held', event.metaKey);
  for (const type of ['keydown', 'keyup', 'mousemove'] as const) addEventListener(type, note, {capture: true, passive: true});
  addEventListener('blur', () => root.removeAttribute('data-command-held'));
}

/** Inline code as Streamdown draws it. A path in it opens with ⌘-click where the chat has its files; a plain click still
 * selects its text. */
const INLINE_CODE = 'rounded bg-muted px-1.5 py-0.5 font-mono text-sm';
function InlineCode({className, node: _node, ...rest}: ComponentProps<'code'> & {node?: unknown}) {
  const files = useContext(FileActionsContext);
  const opens = !!files && (rest as Record<string, unknown>)['data-inline-code-kind'] === 'path';
  useEffect(() => void (opens && watchCommandKey()), [opens]);
  return (
    <code {...rest} className={className ? `${INLINE_CODE} ${className}` : INLINE_CODE} data-streamdown="inline-code" data-opens={opens || undefined}
      onClick={opens ? event => {
        if (!event.metaKey) return;
        event.preventDefault();
        openFile(files, fileOf(event.currentTarget.textContent ?? ''));
      } : undefined} />
  );
}

// Each reply owns its footnotes. Footnote references link directly to `#${prefix}fn-${id}` without collapsing the reply into one block.
const FootnotePrefix = createContext('');

function followFootnote(event: ReactMouseEvent<HTMLAnchorElement>, id: string) {
  if (event.button > 1) return;
  event.preventDefault(); // The page hash is the chat route.
  const target = event.currentTarget.ownerDocument.getElementById(id);
  if (!target) return;
  if (target.tagName === 'LI') target.tabIndex = -1;
  target.focus({preventScroll: true});
  target.scrollIntoView({block: 'nearest'});
}

const INCOMPLETE = 'streamdown:incomplete-link';

/** A link in the reply, as Streamdown draws one; a web address opens as every link in a chat does (6.2a), while the text
 * streams too. A link to a file on this Mac opens it there, as a path in the reply does. */
function MarkdownLink({href, className, children, node: _node, ...rest}: ComponentProps<'a'> & {node?: unknown}) {
  const files = useContext(FileActionsContext);
  const prefix = useContext(FootnotePrefix);
  const linkClass = className ? `${LINK.className} ${className}` : LINK.className;
  if (prefix && href?.startsWith('#') && ('data-footnote-ref' in rest || 'data-footnote-backref' in rest)) {
    const rawId = href.slice(1);
    const id = rawId.startsWith(prefix) ? rawId : prefix + rawId;
    const follow = (event: ReactMouseEvent<HTMLAnchorElement>) => followFootnote(event, id);
    return (
      <a {...LINK} {...rest} className={linkClass} href={`#${encodeURIComponent(id)}`} target="_self" onClick={follow} onAuxClick={follow}>
        {children}
      </a>
    );
  }
  const file = files && linkedFile(href);
  if (file) return (
    <a {...LINK} {...rest} className={linkClass} data-file href={href} title={file} onClick={event => (event.preventDefault(), openFile(files, file))}>
      {children}
    </a>
  );
  return (
    <WebLink {...LINK} {...rest} className={linkClass} {...(href === INCOMPLETE ? {'data-incomplete': true} : {href})}>
      {children}
    </WebLink>
  );
}

/** An image in the reply: drawn when its bytes are held, else a link to its address, looking like the reply's other links
 * (nothing is fetched until it is pressed); an address that is neither is only its words. */
function MarkdownImage({src, alt}: {src?: unknown; alt?: unknown; node?: unknown}) {
  const {words, address} = imagePresentation(src, alt);
  if (isHeldImage(src)) return <img src={src} alt={words} />;
  return address ? <WebLink {...LINK} href={address} rel="noopener noreferrer">{words || address}</WebLink> : <>{words}</>;
}

/** KaTeX math element emitted by katexMathNodes rehype step for interactive/streaming blocks. */
function InlineMath({tex, display}: {tex?: string; display?: string; node?: unknown; children?: unknown}) {
  const isDisplay = display === 'true';
  const html = useMemo(() => renderMathHtml(tex ?? '', isDisplay), [tex, isDisplay]);
  return (
    <span
      className={isDisplay ? 'chat-math chat-math--display' : 'chat-math chat-math--inline'}
      data-math={isDisplay ? 'display' : 'inline'}
      dangerouslySetInnerHTML={{__html: html}}
    />
  );
}

/** `<source>` (a `<picture>`'s other addresses) is not drawn at all: its `srcset` would be fetched like an image's. */
const COMPONENTS: Components = {
  a: MarkdownLink,
  inlineCode: InlineCode,
  citation: Citation as Components[string],
  img: MarkdownImage,
  source: () => null,
  'aux-math': InlineMath as Components[string],
};
const LINKS = {enabled: false} as const;
const UNCAPPED = {codeBlockMaxHeight: 0, tableMaxHeight: 0} as const;
const ARRIVING = {animation: 'fadeIn', duration: 140, easing: 'ease-out', sep: 'word', stagger: 0} as const;
const DOCUMENT_CONTROLS = {table: false} as const;
const PROSE_FENCES = new Set(['', 'text', 'txt', 'plain', 'plaintext', 'prose', 'markdown', 'md']);
const EXTENSIONS: Record<string, string> = {
  typescript: 'ts', tsx: 'tsx', javascript: 'js', jsx: 'jsx', python: 'py', rust: 'rs', go: 'go',
  swift: 'swift', shellscript: 'sh', bash: 'sh', sh: 'sh', zsh: 'zsh', json: 'json', yaml: 'yml',
  html: 'html', css: 'css', sql: 'sql', markdown: 'md', diff: 'diff', c: 'c', cpp: 'cpp',
};

/** Settled static prose or display-math block rendered as a cached HTML island (zero React subtree per paragraph). */
const StaticHtmlIsland = memo(function StaticHtmlIsland({html}: {html: string}) {
  return <div className="chat-markdown__island" dangerouslySetInnerHTML={{__html: html}} />;
});

const tokenStyleCache = new Map<string, CSSProperties>();
function tokenCss(token: HighlightToken): CSSProperties | undefined {
  if (!token.light && !token.dark) return undefined;
  const key = `${token.light ?? ''}\u0000${token.dark ?? ''}`;
  let style = tokenStyleCache.get(key);
  if (!style) {
    style = {'--sdm-c': token.light ?? 'currentColor', ...(token.dark ? {'--shiki-dark': token.dark} : {})} as CSSProperties;
    if (tokenStyleCache.size < 256) tokenStyleCache.set(key, style);
  }
  return style;
}

/** Memoized highlighted code line: unchanged settled lines keep reference identity across streaming deltas and skip reconciliation. */
const CodeLine = memo(function CodeLine({line, tokens, numbered}: {line: string; tokens: readonly HighlightToken[] | undefined; numbered: boolean}) {
  return (
    <span className={numbered ? 'chat-code-line chat-code-line--numbered chat-code-line--counter-increment' : 'chat-code-line'}>
      {tokens && tokens.length > 0
        ? tokens.map((tok, tokIdx) => (
          <span key={tokIdx} style={tokenCss(tok)}>{tok.content}</span>
        ))
        : <span>{line || ' '}</span>}
    </span>
  );
});

/** Off-main-thread Shiki code block island matching Aux's exact `[data-streamdown="code-block"]` styles and actions. */
const WorkerCodeBlock = memo(function WorkerCodeBlock({
  blockKey,
  code,
  language,
  isIncomplete,
  isDocument,
}: {
  blockKey: string;
  code: string;
  language: string;
  isIncomplete: boolean;
  isDocument: boolean;
}) {
  const normalizedLang = codeLanguage(language);
  const displayCode = useMemo(() => code.replace(/\n$/, ''), [code]);
  const [highlighted, setHighlighted] = useState<HighlightLinesResult | undefined>(() =>
    !isIncomplete && normalizedLang !== 'text' ? getCachedHighlight(displayCode, normalizedLang) : undefined,
  );
  const [copied, setCopied] = useState(false);

  useEffect(() => () => releaseCodeCheckpoint(blockKey), [blockKey]);

  useEffect(() => {
    if (normalizedLang === 'text') {
      setHighlighted(undefined);
      return;
    }
    if (!isIncomplete) {
      const cached = getCachedHighlight(displayCode, normalizedLang);
      if (cached) {
        setHighlighted(cached);
        return;
      }
    }
    let active = true;
    void highlightLinesAsync(displayCode, normalizedLang, {isIncomplete, blockKey}).then(
      result => {
        if (active && result) setHighlighted(result);
      },
      error => {
        if (!isSuperseded(error) && active) setHighlighted(undefined);
      },
    );
    return () => {
      active = false;
    };
  }, [displayCode, normalizedLang, isIncomplete, blockKey]);

  const rawLines = useMemo(() => displayCode.split('\n'), [displayCode]);
  const showLineNumbers = !PROSE_FENCES.has(language.trim().toLowerCase()) && rawLines.length > 1;
  const tokens = highlighted && highlighted.tokens.length === rawLines.length ? highlighted.tokens : undefined;

  const copy = () => {
    void copyText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1_500);
    }, () => {});
  };

  const download = () => {
    const ext = EXTENSIONS[normalizedLang] ?? (language.trim().toLowerCase() || 'txt');
    const blob = new Blob([code], {type: 'text/plain;charset=utf-8'});
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `snippet.${ext}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  };

  return (
    <div data-streamdown="code-block" data-language={language || 'text'}>
      <div data-streamdown="code-block-header">{language || 'text'}</div>
      <div className="chat-code-actions-wrap">
        <div data-streamdown="code-block-actions">
          <button type="button" data-streamdown="code-block-download-button" aria-label={t('Download')} title={t('Download')} onClick={download}>
            <Download size={14} strokeWidth={1.75} aria-hidden />
          </button>
          <button type="button" data-streamdown="code-block-copy-button" aria-label={copied ? t('Copied') : t('Copy')} title={copied ? t('Copied') : t('Copy')} onClick={copy}>
            {copied ? <Check size={14} strokeWidth={1.75} aria-hidden /> : <Copy size={14} strokeWidth={1.75} aria-hidden />}
          </button>
        </div>
      </div>
      <div data-streamdown="code-block-body">
        <pre>
          <code className={showLineNumbers ? 'chat-code--numbered' : undefined} data-document={isDocument || undefined}>
            {rawLines.map((line, index) => (
              <CodeLine key={index} line={line} tokens={tokens?.[index]} numbered={showLineNumbers} />
            ))}
          </code>
        </pre>
      </div>
    </div>
  );
});

const FOOTNOTE_REF_GLOBAL = /\[\^([^\]\s]+)\](?!:)/g;
const SINGLE_BLOCK = (markdown: string) => [markdown];
const EMPTY_FN_COUNTS: Readonly<Record<string, number>> = Object.freeze({});

type FootnoteRefPlan = {priorByBlock: Readonly<Record<string, number>>[]; totals: Readonly<Record<string, number>>};

/** Counts footnote reference occurrences per block (so repeated `[^id]` refs get deterministic unique ids and backrefs).
 * Counts equal to `previous`'s keep its objects, so a streamed delta leaves the settled blocks' props as they were. */
function computeFootnoteRefPlan(
  blocks: readonly PatchmarkBlock[],
  footnoteNumbers: Readonly<Record<string, number>>,
  previous: FootnoteRefPlan | undefined,
): FootnoteRefPlan {
  const totals: Record<string, number> = {};
  const priorByBlock: Readonly<Record<string, number>>[] = new Array(blocks.length);
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    if (!block.hasFootnoteRefs) {
      priorByBlock[i] = EMPTY_FN_COUNTS;
      continue;
    }
    const was = previous?.priorByBlock[i];
    priorByBlock[i] = was && sameRecord(was, totals) ? was : {...totals};
    FOOTNOTE_REF_GLOBAL.lastIndex = 0;
    for (let match = FOOTNOTE_REF_GLOBAL.exec(block.raw); match; match = FOOTNOTE_REF_GLOBAL.exec(block.raw)) {
      const id = match[1]!;
      if (footnoteNumbers[id] !== undefined) totals[id] = (totals[id] ?? 0) + 1;
    }
  }
  return {priorByBlock, totals: previous && sameRecord(previous.totals, totals) ? previous.totals : totals};
}

// Streamdown redraws for new text, never for new plugins: a block drawn before its footnotes were numbered (or before the
// reply's first footnote gave its ids a prefix) is drawn anew under the plugins that number them.
const pluginSerials = new WeakMap<object, number>();
let pluginSerial = 0;
const serialOf = (plugins: object) => pluginSerials.get(plugins) ?? (pluginSerials.set(plugins, ++pluginSerial), pluginSerial);

/** Memoized interactive Streamdown island for a single block (citations, links, images, tables, or active streaming tail). */
const StreamdownIsland = memo(function StreamdownIsland({
  raw,
  isStreaming,
  isDocument,
  hasCitations,
  hasFootnoteRefs,
  prefix,
  footnoteNumbers,
  priorFootnoteCounts,
  rehypePlugins,
}: {
  raw: string;
  isStreaming: boolean;
  isDocument: boolean;
  hasCitations: boolean;
  hasFootnoteRefs: boolean;
  prefix: string;
  footnoteNumbers: Readonly<Record<string, number>>;
  priorFootnoteCounts: Readonly<Record<string, number>>;
  rehypePlugins: NonNullable<ReturnType<typeof markdownPlugins>>;
}) {
  // Latch Streamdown mode on mount so links and open context menus stay the exact same DOM elements
  // when subsequent paragraphs arrive or when the reply finishes streaming.
  const [mode] = useState<'streaming' | 'static'>(() => (isStreaming ? 'streaming' : 'static'));
  const blockPlugins = useMemo(
    () => (hasFootnoteRefs && prefix ? [...rehypePlugins, footnoteRefNodes(prefix, footnoteNumbers, priorFootnoteCounts)] : rehypePlugins),
    [hasFootnoteRefs, prefix, rehypePlugins, footnoteNumbers, priorFootnoteCounts],
  );
  const allowedTags = hasCitations ? CITATION_TAGS : undefined;
  return (
    <Streamdown
      key={serialOf(blockPlugins)}
      {...(isDocument ? {controls: DOCUMENT_CONTROLS} : {})}
      mode={mode}
      parseMarkdownIntoBlocksFn={SINGLE_BLOCK}
      parseIncompleteMarkdown={isStreaming}
      isAnimating={isStreaming}
      animated={isStreaming ? ARRIVING : false}
      plugins={PLUGINS}
      rehypePlugins={blockPlugins}
      allowedTags={allowedTags}
      components={COMPONENTS}
      linkSafety={LINKS}
      {...UNCAPPED}
    >
      {raw}
    </Streamdown>
  );
});

/** Reply-scoped footnotes rendered once at the bottom so adding or updating footnotes never invalidates settled prose blocks. */
const FootnoteList = memo(function FootnoteList({
  footnotes,
  refTotals,
  prefix,
  rehypePlugins,
  referenceDefinitions,
}: {
  footnotes: readonly PatchmarkFootnote[];
  refTotals: Readonly<Record<string, number>>;
  prefix: string;
  rehypePlugins: NonNullable<ReturnType<typeof markdownPlugins>>;
  referenceDefinitions: Readonly<Record<string, string>>;
}) {
  if (!footnotes.length) return null;
  const headingId = `${prefix}footnote-label`;
  return (
    <section className="chat-footnotes" data-footnotes="true" aria-labelledby={headingId}>
      <h2 id={headingId} className="sr-only">{t('Footnotes')}</h2>
      <ol className="chat-footnotes__list">
        {footnotes.map(fn => {
          const id = `${prefix}fn-${fn.id}`;
          const count = Math.max(1, refTotals[fn.id] ?? 1);
          const backrefs = Array.from({length: count}, (_, idx) => (idx === 0 ? `${prefix}fnref-${fn.id}` : `${prefix}fnref-${fn.id}-${idx + 1}`));
          const matchedDefs = collectReferencedDefinitions(fn.body, referenceDefinitions);
          const bodyMarkdown = matchedDefs ? `${fn.body}\n\n${matchedDefs}` : fn.body;
          return (
            <li key={fn.id} id={id} className="chat-footnotes__item">
              <div className="chat-footnotes__body">
                <Streamdown
                  mode="static"
                  parseMarkdownIntoBlocksFn={SINGLE_BLOCK}
                  parseIncompleteMarkdown={false}
                  isAnimating={false}
                  animated={false}
                  plugins={PLUGINS}
                  rehypePlugins={rehypePlugins}
                  components={COMPONENTS}
                  linkSafety={LINKS}
                  {...UNCAPPED}
                >
                  {bodyMarkdown}
                </Streamdown>
              </div>
              {backrefs.map((backref, idx) => (
                <a
                  key={backref}
                  {...LINK}
                  href={`#${encodeURIComponent(backref)}`}
                  target="_self"
                  data-footnote-backref="true"
                  aria-label={t('Back to reference {1}', count > 1 ? `${fn.number} (${idx + 1})` : String(fn.number))}
                  className="chat-footnotes__backref"
                  onClick={event => followFootnote(event, backref)}
                  onAuxClick={event => followFootnote(event, backref)}
                >
                  ↩
                </a>
              ))}
            </li>
          );
        })}
      </ol>
    </section>
  );
});

const BlockView = memo(function BlockView({
  replyId,
  block,
  staticHtml,
  referencedDefs,
  isStreamingTail,
  isDocument,
  prefix,
  footnoteNumbers,
  priorFootnoteCounts,
  rehypePlugins,
}: {
  replyId: string;
  block: PatchmarkBlock;
  staticHtml: string | undefined;
  referencedDefs: string | undefined;
  isStreamingTail: boolean;
  isDocument: boolean;
  prefix: string;
  footnoteNumbers: Readonly<Record<string, number>>;
  priorFootnoteCounts: Readonly<Record<string, number>>;
  rehypePlugins: NonNullable<ReturnType<typeof markdownPlugins>>;
}) {
  const route = referencedDefs && block.kind === 'prose' ? 'streamdown' : classifyBlockIsland(block, isStreamingTail);
  if (route === 'static-html' || route === 'math') {
    return <StaticHtmlIsland html={staticHtml ?? cachedStaticBlockHtml(block)} />;
  }
  if (route === 'mermaid') {
    return <DeferredMermaidBlock source={block.code ?? ''} isStreaming={!block.settled} />;
  }
  if (route === 'visual') {
    return <DeferredVisualBlock code={block.code ?? ''} language={VISUAL_FENCE} isIncomplete={!block.settled} />;
  }
  if (route === 'draft') {
    return <DeferredDraftBlock code={block.code ?? ''} language={block.language ?? ''} isIncomplete={!block.settled} />;
  }
  if (route === 'code') {
    return (
      <WorkerCodeBlock
        blockKey={replyId + ':' + block.id}
        code={block.code ?? ''}
        language={block.language ?? ''}
        isIncomplete={!block.settled}
        isDocument={isDocument}
      />
    );
  }
  return (
    <StreamdownIsland
      raw={referencedDefs ? `${block.raw}\n\n${referencedDefs}` : block.raw}
      isStreaming={isStreamingTail}
      isDocument={isDocument}
      hasCitations={block.hasCitations}
      hasFootnoteRefs={block.hasFootnoteRefs}
      prefix={prefix}
      footnoteNumbers={footnoteNumbers}
      priorFootnoteCounts={priorFootnoteCounts}
      rehypePlugins={rehypePlugins}
    />
  );
});

/** Replies split incrementally via PatchmarkStream (and off-thread markdown.worker.ts for long replies):
 * settled static prose/math blocks render as 200-entry LRU cached HTML islands, code blocks highlight off-thread
 * up to 25k lines, Mermaid fences render zoomable Pele SVGs, and interactive islands mount per block without
 * breaking memoization on footnotes or rescanning citations across the whole reply. */
const MarkdownRenderer = memo(function MarkdownRenderer({text, isStreaming, isDocument = false}: {text: string; isStreaming: boolean; isDocument?: boolean}) {
  const wrap = useCodeWrap();
  const replyId = useId();
  const streamRef = useRef<PatchmarkStream>(undefined);
  streamRef.current ??= new PatchmarkStream();

  // Synchronous incremental projection keeps SSR, tests, static >24 KB replies, and first-frame paint immediate;
  // for large streaming replies (>24 KB) in browser contexts with Workers, offload streaming projection + final flush to markdown.worker.ts.
  const hasStreamedInWorker = useRef(false);
  if (typeof Worker === 'function' && text.length > 24_000 && isStreaming) hasStreamedInWorker.current = true;
  else if (text.length <= 24_000) hasStreamedInWorker.current = false;
  const shouldOffload = typeof Worker === 'function' && text.length > 24_000 && (isStreaming || hasStreamedInWorker.current);
  const syncProjection = useMemo(
    () => (shouldOffload ? undefined : streamRef.current!.project(text, isStreaming)),
    [text, isStreaming, shouldOffload],
  );
  const lastProjection = useRef<PatchmarkProjection | undefined>(undefined);

  const [completed, setCompleted] = useState<{text: string; reply: ProjectedReply; streaming: boolean}>();
  useEffect(() => {
    if (!shouldOffload) return;
    void projectMarkdownInWorker(replyId, text, isStreaming).then(result => {
      const reply = result ?? {projection: streamRef.current!.project(text, isStreaming), htmlByBlockId: {}};
      setCompleted(previous => ({text, streaming: isStreaming, reply: {
        ...reply, projection: keepUnchanged(previous?.reply.projection ?? lastProjection.current, reply.projection),
      }}));
    }).catch(error => {
      if (!isSuperseded(error)) throw error;
    });
  }, [replyId, text, isStreaming, shouldOffload]);

  useEffect(() => {
    if (shouldOffload) return () => releaseMarkdownStream(replyId);
  }, [replyId, shouldOffload]);

  // Only append-only streams can reuse an intermediate frame. Rewrites, switches and
  // the final flush must never display stale blocks (including cached block HTML).
  const compatible = shouldOffload && completed && (isStreaming && completed.streaming
    ? text.startsWith(completed.text)
    : text === completed.text && completed.streaming === isStreaming) ? completed : undefined;
  // While the first worker request is in flight, synchronous paint can run ahead of it.
  // Keep that committed frame until the worker catches up, only on the same append-only reply.
  const painted = useRef<{text: string; reply: ProjectedReply}>(undefined);
  const previous = painted.current;
  const visible = compatible && isStreaming && previous && previous.text.length > compatible.text.length &&
    text.startsWith(previous.text) ? previous : compatible;
  const fallbackProjection = syncProjection ?? visible?.reply.projection ?? keepUnchanged(completed?.reply.projection ?? lastProjection.current, streamRef.current.project(text, isStreaming));
  const projection = fallbackProjection;
  // Preserve already-settled blocks' cached worker HTML across the streaming -> final flush transition frame (never the previous tail).
  const htmlByBlockId = useMemo(() => {
    if (visible) return visible.reply.htmlByBlockId;
    if (!shouldOffload || isStreaming || !completed?.streaming || !text.startsWith(completed.text)) return undefined;
    const priorBlocks = completed.reply.projection.blocks;
    const priorHtml = completed.reply.htmlByBlockId;
    const preserved: Record<string, string> = {};
    for (let i = 0; i < priorBlocks.length - 1 && i < projection.blocks.length; i++) {
      if (priorBlocks[i] === projection.blocks[i]) {
        const id = priorBlocks[i]!.id;
        if (priorHtml[id] !== undefined) preserved[id] = priorHtml[id]!;
      }
    }
    return preserved;
  }, [visible, shouldOffload, isStreaming, completed, text, projection]);
  useLayoutEffect(() => {
    lastProjection.current = projection;
    painted.current = shouldOffload && isStreaming ? visible ?? {text, reply: {projection, htmlByBlockId: {}}} : undefined;
  }, [shouldOffload, isStreaming, visible, text, projection]);

  const prefix = projection.footnotes.length > 0 ? `user-content-${replyId}-` : '';
  const rehypePlugins = useMemo(() => (prefix ? markdownPlugins(prefix) : REHYPE), [prefix]);
  const previousPlan = useRef<FootnoteRefPlan>(undefined);
  const footnotePlan = useMemo(
    () => (previousPlan.current = prefix ? computeFootnoteRefPlan(projection.blocks, projection.footnoteNumbers, previousPlan.current) : undefined),
    [prefix, projection.blocks, projection.footnoteNumbers],
  );
  const lastIndex = projection.blocks.length - 1;

  return (
    <FootnotePrefix value={prefix}>
      <div className={['chat-markdown', isDocument && 'chat-markdown--document', wrap && 'chat-markdown--wrap'].filter(Boolean).join(' ')}>
        {projection.blocks.map((block, index) => (
          <BlockView
            key={block.id}
            replyId={replyId}
            block={block}
            staticHtml={htmlByBlockId?.[block.id]}
            referencedDefs={collectReferencedDefinitions(block.raw, projection.referenceDefinitions)}
            isStreamingTail={isStreaming && index === lastIndex}
            isDocument={isDocument}
            prefix={prefix}
            footnoteNumbers={block.hasFootnoteRefs ? projection.footnoteNumbers : EMPTY_FN_COUNTS}
            priorFootnoteCounts={footnotePlan?.priorByBlock[index] ?? EMPTY_FN_COUNTS}
            rehypePlugins={rehypePlugins}
          />
        ))}
        <FootnoteList
          footnotes={projection.footnotes}
          refTotals={footnotePlan?.totals ?? EMPTY_FN_COUNTS}
          prefix={prefix}
          rehypePlugins={rehypePlugins}
          referenceDefinitions={projection.referenceDefinitions}
        />
      </div>
    </FootnotePrefix>
  );
});

export default MarkdownRenderer;
