// The rich input in a page: a host gives the composer a loader for `editor.ts`, so the editor's code is fetched
// only when a composer mounts. Until it arrives, and where a host gives none (tests), the plain field is used.
import './rich.css';
import {useEffect, useImperativeHandle, useLayoutEffect, useRef, type ReactNode, type Ref} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import type * as Rich from './editor.ts';
import {writtenForm, type Token} from './query.ts';
import {loadRichEditor, RichEditorContext, type RichModule} from './context.ts';

export {loadRichEditor, RichEditorContext, type RichModule};

export type RichHandle = {insertToken(token: Token, count: number): void; focus(): void; caret(): number; collapsedCaret(): number | undefined; setCaret(offset: number): void; setText(text: string): void};

/** `placeholder` may change (the composer's suggested next prompt); `label`, the field's name, stays (the placeholder at first).
 * `pill` draws each token as a pill (the composer's), refreshed when its token or attachment changes. */
export function RichField({module, text, placeholder, label, onKey, onChange, onCaret, onFiles, onLongText, shouldPasteInline, longTextFrom, handle, tokens, pill, copied, pasted, isSingleLine, enterBreaksLine}: {module: RichModule; text: string; placeholder: string; label?: string; onKey(event: KeyboardEvent): boolean; onChange(text: string, caret: number): void; onCaret(caret: number): void; onFiles(files: File[]): void; onLongText(text: string): void; shouldPasteInline?(): boolean; longTextFrom: number; handle: Ref<RichHandle>; tokens?: readonly Token[]; pill?(token: Token, remove: () => void): ReactNode; copied?(tokens: Token[]): string | undefined; pasted?(payload: string): readonly Token[]; isSingleLine?: boolean; enterBreaksLine?: boolean}) {
  const element = useRef<HTMLDivElement>(null);
  const editor = useRef<Rich.RichEditor>(undefined);
  // The editor is made once; it reads the latest callbacks through this.
  const latest = useRef({onKey, onChange, onCaret, onFiles, onLongText, shouldPasteInline, pill, copied, pasted});
  latest.current = {onKey, onChange, onCaret, onFiles, onLongText, shouldPasteInline, pill, copied, pasted};
  // Each pill is a small root of its own in the editor's atom.
  const pills = useRef(new Map<HTMLElement, {root: Root; token: Token; remove(): void}>());
  // Replace the textarea and apply external drafts (including a cleared send) before the browser paints.
  useLayoutEffect(() => {
    editor.current = module.createRichEditor({
      element: element.current!,
      text,
      placeholder,
      ...(label ? {label} : {}),
      longTextFrom,
      ...(tokens ? {tokens} : {}),
      ...(isSingleLine ? {isSingleLine} : {}),
      ...(enterBreaksLine ? {enterBreaksLine} : {}),
      ...(pill
        ? {
            drawPill: (at: HTMLElement, token: Token, remove: () => void) => {
              const root = createRoot(at);
              pills.current.set(at, {root, token, remove});
              root.render(latest.current.pill!(token, remove));
              // The editor lets a pill go inside its own update, which may be inside React's: unmounted after it.
              return () => (pills.current.delete(at), queueMicrotask(() => root.unmount()));
            },
          }
        : {}),
      onKey: event => latest.current.onKey(event),
      onChange: (next, caret) => latest.current.onChange(next, caret),
      onCaret: caret => latest.current.onCaret(caret),
      onFiles: files => latest.current.onFiles(files),
      onLongText: pasted => latest.current.onLongText(pasted),
      shouldPasteInline: () => latest.current.shouldPasteInline?.() === true,
      copied: found => latest.current.copied?.(found),
      pasted: payload => latest.current.pasted?.(payload) ?? [],
    });
    return () => editor.current?.destroy();
  }, [module]);
  useLayoutEffect(() => void editor.current?.setText(text), [text]);
  useEffect(() => void editor.current?.setPlaceholder(placeholder), [placeholder]);
  const tokenForms = tokens?.map(writtenForm).join('\n');
  useEffect(() => void (tokens && editor.current?.setTokens(tokens)), [tokenForms]);
  useEffect(() => {
    if (pill) for (const drawn of pills.current.values()) drawn.root.render(pill(drawn.token, drawn.remove));
  }, [pill, tokenForms]);
  useImperativeHandle(handle, () => ({insertToken: (token, count) => editor.current?.insertToken(token, count), focus: () => editor.current?.focus(), caret: () => editor.current?.caret() ?? 0, collapsedCaret: () => editor.current?.collapsedCaret(), setText: next => editor.current?.setText(next), setCaret: offset => editor.current?.setCaretAt(offset)}), []);
  return <div ref={element} className="composer-rich" />;
}
