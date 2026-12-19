import {lazy, memo, Suspense, useState} from 'react';
import {withoutMarkers} from './without-markers.ts';

// The Markdown renderer is the largest thing the chat loads, so it stays out of initial paint and out of
// empty surfaces (an empty Side panel or Mini popup Launcher). Callers warm it as soon as a chat opens
// with history or the person submits a message (`preloadMarkdown`), so a new chat's first reply still
// streams as Markdown from its first words. Once loaded it is drawn directly so newly mounted replies
// never suspend for an event-loop turn.
type Renderer = (typeof import('./MarkdownRenderer.tsx'))['default'];
let loaded: Renderer | undefined;
let loading: Promise<{default: Renderer}> | undefined;
const load = () => (loading ??= import('./MarkdownRenderer.tsx').then(module => ((loaded = module.default), module)));
const LazyRenderer = lazy(load);

/** Warms the Markdown renderer ahead of the first streamed words or opened history. */
export const preloadMarkdown = (): Promise<unknown> => load().catch(() => {});

export const Markdown = memo(function Markdown({text, isStreaming, isDocument = false}: {text: string; isStreaming: boolean; isDocument?: boolean}) {
  // Chosen once per reply, so a reply mounted before the renderer arrived keeps its tree when it does.
  const [Renderer] = useState(() => loaded ?? LazyRenderer);
  return (
    <Suspense fallback={<p className="chat-markdown chat-markdown--plain">{isStreaming ? withoutMarkers(text) : text}</p>}>
      <Renderer text={text} isStreaming={isStreaming} isDocument={isDocument} />
    </Suspense>
  );
});
