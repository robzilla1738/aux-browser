// A Lasso answer as Markdown, with the chat's renderer. Its own chunk: no frame pays for it until an answer shows.
import '../chat/view/markdown.css';
import {createRoot, type Root} from 'react-dom/client';
import {Markdown} from '../chat/view/Markdown.tsx';

const roots = new WeakMap<HTMLElement, Root>();
export function renderAnswer(element: HTMLElement, markdown: string, isStreaming = false) {
  const root = roots.get(element) ?? createRoot(element);
  roots.set(element, root);
  root.render(<Markdown text={markdown} isStreaming={isStreaming} />);
}
export function unmountAnswer(element: HTMLElement) {
  const root = roots.get(element);
  if (!root) return;
  roots.delete(element);
  root.unmount();
}
