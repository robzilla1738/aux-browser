import {Editor, Extension, mergeAttributes, Node} from '@tiptap/core';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import {Placeholder} from '@tiptap/extensions';
import type {Node as PmNode} from '@tiptap/pm/model';
import {Plugin, PluginKey, TextSelection} from '@tiptap/pm/state';
import {Decoration, DecorationSet} from '@tiptap/pm/view';
import {REFERENCES_MIME, tokenParts, writtenForm, type Token} from './query.ts';

const Mention = Node.create({
  name: 'mention',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: false,
  // Kept on the node, not written on the element: an `id` there could clash with the page's own.
  addAttributes: () => Object.fromEntries(Object.entries({id: '', type: 'tab', name: '', label: '', description: '', kind: '', source: '', icon: null}).map(([name, value]) => [name, {default: value, rendered: false}])),
  parseHTML: () => [{tag: 'span[data-mention]'}],
  renderHTML: ({node, HTMLAttributes}) => ['span', mergeAttributes(HTMLAttributes, {'data-mention': node.attrs.type, class: 'rich-mention', contenteditable: 'false'}), node.attrs.type === 'placeholder' ? node.attrs.label || node.attrs.name : writtenForm(node.attrs as Token)],
  renderText: ({node}) => writtenForm(node.attrs as Token),
});

/** Draws a token as a pill into its element; `remove` takes the token out. Returns what undoes the drawing. */
export type DrawPill = (element: HTMLElement, token: Token, remove: () => void) => () => void;

/** A token as a pill the host draws: one atom the editor never looks inside, whose buttons are the pill's own. */
const pillView = (draw: DrawPill) => () => ({editor, node, getPos}: {editor: Editor; node: PmNode; getPos: () => number | undefined}) => {
  const dom = document.createElement('span');
  dom.className = 'rich-pill';
  dom.contentEditable = 'false';
  const {id, type, name, label} = node.attrs as Token;
  // With the space after it, as Backspace takes it.
  const remove = () => {
    const at = getPos();
    if (at === undefined) return;
    const end = at + node.nodeSize, spaced = editor.state.doc.textBetween(end, Math.min(end + 1, editor.state.doc.content.size)) === ' ';
    editor.chain().focus().deleteRange({from: at, to: spaced ? end + 1 : end}).run();
  };
  return {dom, destroy: draw(dom, {id, type, name, label}, remove), ignoreMutation: () => true, stopEvent: (event: Event) => event.target instanceof Element && event.target.closest('button') !== null};
};

const LIST_LINE = /^(\s*)([-+*]|\d+[.)])\s/;

/** The Markdown preview's spans in one line of text: bold between `**` (or `__` at word edges), code between backticks; an unclosed span runs to the end of the line. */
export function previewSpans(line: string): {kind: 'bold' | 'code'; from: number; to: number; open: number; close: number}[] {
  const spans: {kind: 'bold' | 'code'; from: number; to: number; open: number; close: number}[] = [];
  const pattern = /(\*\*|(?<![\w])__|`)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(line))) {
    const mark = match[1]!;
    const start = match.index;
    const end = line.indexOf(mark, start + mark.length);
    const close = end < 0 ? line.length : end;
    spans.push({kind: mark === '`' ? 'code' : 'bold', open: start, from: start + mark.length, to: close, close: end < 0 ? line.length : end + mark.length});
    pattern.lastIndex = end < 0 ? line.length : end + mark.length;
  }
  return spans;
}

/** Each text line of a paragraph with its start position: lines are split at hard breaks and new-line characters. */
function linesOf(paragraph: PmNode, start: number): {text: string; at: number[]}[] {
  const lines: {text: string; at: number[]}[] = [{text: '', at: []}];
  paragraph.forEach((child, offset) => {
    if (child.type.name === 'hardBreak') return void lines.push({text: '', at: []});
    if (!child.isText) return void ((lines.at(-1)!.text += '￼'), lines.at(-1)!.at.push(start + offset));
    [...child.text!].forEach((character, index) => {
      if (character === '\n') return void lines.push({text: '', at: []});
      lines.at(-1)!.text += character;
      lines.at(-1)!.at.push(start + offset + index);
    });
  });
  return lines;
}

const preview = new Plugin({
  key: new PluginKey('aux-preview'),
  props: {
    decorations(state) {
      const decorations: Decoration[] = [];
      const caret = state.selection.from;
      state.doc.descendants((node, position) => {
        if (node.type.name !== 'paragraph') return true;
        for (const line of linesOf(node, position + 1)) {
          const sign = LIST_LINE.exec(line.text);
          if (sign && /[-+*]/.test(sign[2]!)) decorations.push(Decoration.inline(line.at[sign[1]!.length]!, line.at[sign[1]!.length]! + 1, {class: 'rich-bullet'}));
          for (const span of previewSpans(line.text)) {
            const at = (index: number) => (index < line.at.length ? line.at[index]! : line.at.at(-1)! + 1);
            const isInside = caret >= at(span.open) && caret <= at(span.close);
            if (span.to > span.from) decorations.push(Decoration.inline(at(span.from), at(span.to), {class: span.kind === 'bold' ? 'rich-bold' : 'rich-code'}));
            decorations.push(Decoration.inline(at(span.open), at(span.from), {class: isInside ? 'rich-delimiter' : 'rich-delimiter rich-delimiter--hidden'}));
            if (span.close > span.to) decorations.push(Decoration.inline(at(span.to), at(span.close), {class: isInside ? 'rich-delimiter' : 'rich-delimiter rich-delimiter--hidden'}));
          }
        }
        return false;
      });
      return DecorationSet.create(state.doc, decorations);
    },
  },
});

export type RichOptions = {
  element: HTMLElement;
  text: string;
  placeholder: string;
  /** The field's accessible name, when it isn't the placeholder. */
  label?: string;
  /** The composer's own keys: Return, the menus, history. True when it handled the key. */
  onKey(event: KeyboardEvent): boolean;
  onChange(text: string, caret: number): void;
  onCaret(caret: number): void;
  /** Files pasted in; and pasted text long enough to become a file (5a). */
  onFiles(files: File[]): void;
  onLongText(text: string): void;
  longTextFrom: number;
  /** True when the paste came from ⌘⇧V (paste inline even when >= 32 KiB). */
  shouldPasteInline?(): boolean;
  /** Tokens to recognise in text set from outside: a Lasso field's placeholders, the composer's skills and mentions. */
  tokens?: readonly Token[];
  /** Draws each token as a pill (the composer's); without it a token shows its written form. */
  drawPill?: DrawPill;
  /** Pills copied or cut: what goes on the clipboard with their text, for `pasted` to read (the composer's references). */
  copied?(tokens: Token[]): string | undefined;
  /** What a paste carried with its text: the tokens it names, the host having taken what they refer to. */
  pasted?(payload: string): readonly Token[];
  /** One line: no breaks at all (the Open URL field). */
  isSingleLine?: boolean;
  /** Return makes a new line here (the Lasso prompt), rather than being the host's. */
  enterBreaksLine?: boolean;
};

/** The text before the caret, as plain text. */
const plainBefore = (editor: Editor, position: number): string => editor.state.doc.textBetween(0, position, '\n', leaf => (leaf.type.name === 'hardBreak' ? '\n' : leaf.type.name === 'mention' ? writtenForm(leaf.attrs as Token) : ''));
export const plainTextOf = (editor: Editor): string => editor.getText({blockSeparator: '\n'});

/** The document for plain text: one paragraph, its new lines as hard breaks, and known tokens written out turned back into tokens. */
const inlineOf = (text: string, tokens: readonly Token[]) => tokenParts(text, tokens).map(part => (typeof part === 'string' ? {type: 'text', text: part} : {type: 'mention', attrs: {id: part.id, type: part.type, name: part.name, label: part.label ?? ''}}));

export function docOf(text: string, tokens: readonly Token[] = []) {
  const inline = (line: string) => inlineOf(line, tokens);
  return {type: 'doc', content: [{type: 'paragraph', content: text.split('\n').flatMap((line, index) => [...(index ? [{type: 'hardBreak'}] : []), ...inline(line)])}]};
}

/** The current line before the caret: from the last hard break or new line. */
function lineBefore(editor: Editor): {text: string; start: number} {
  const {$from} = editor.state.selection;
  let start = $from.start();
  $from.parent.forEach((child, offset) => {
    if ($from.start() + offset >= $from.pos) return;
    if (child.type.name === 'hardBreak') start = $from.start() + offset + child.nodeSize;
    else if (child.isText && child.text!.includes('\n')) {
      const last = child.text!.slice(0, $from.pos - ($from.start() + offset)).lastIndexOf('\n');
      if (last >= 0) start = $from.start() + offset + last + 1;
    }
  });
  return {text: editor.state.doc.textBetween(start, $from.pos, '\n', '￼'), start};
}

/** Shift-Return: a hard break, and on a list line the next line starts with the same sign or the next number. */
function breakLine(editor: Editor): boolean {
  const sign = LIST_LINE.exec(lineBefore(editor).text);
  const next = sign ? `${sign[1]}${/\d/.test(sign[2]!) ? `${parseInt(sign[2]!, 10) + 1}${sign[2]!.slice(-1)}` : sign[2]} ` : '';
  const tr = editor.state.tr.replaceSelectionWith(editor.schema.nodes.hardBreak!.create());
  if (next) tr.insertText(next);
  editor.view.dispatch(tr.scrollIntoView());
  return true;
}

/** Wrap or unwrap the selection in a mark such as `**` or a backtick. */
function toggleWrap(editor: Editor, mark: string): boolean {
  const {from, to} = editor.state.selection;
  if (from === to) return false;
  const doc = editor.state.doc;
  const before = doc.textBetween(Math.max(0, from - mark.length), from);
  const after = doc.textBetween(to, Math.min(doc.content.size, to + mark.length));
  const tr = editor.state.tr;
  if (before === mark && after === mark) tr.delete(to, to + mark.length).delete(from - mark.length, from);
  else tr.insertText(mark, to).insertText(mark, from);
  editor.view.dispatch(tr);
  return true;
}

const Keys = Extension.create({
  name: 'auxKeys',
  addKeyboardShortcuts() {
    return {
      // Return is the composer's; what it leaves alone does nothing in a plain-text field.
      Enter: () => true,
      'Mod-b': ({editor}) => toggleWrap(editor, '**'),
      'Mod-e': ({editor}) => toggleWrap(editor, '`'),
      Tab: ({editor}) => {
        const line = lineBefore(editor);
        if (!LIST_LINE.test(line.text)) return false;
        return editor.chain().insertContentAt(line.start, '    ').run();
      },
      'Shift-Tab': ({editor}) => {
        const line = lineBefore(editor);
        const indent = /^( {1,4}|\t)/.exec(line.text)?.[0];
        if (!LIST_LINE.test(line.text) || !indent) return false;
        return editor.chain().deleteRange({from: line.start, to: line.start + indent.length}).run();
      },
      Backspace: ({editor}) => {
        const {from, to, $from} = editor.state.selection;
        if (from === 0 && to === editor.state.doc.content.size) return editor.commands.clearContent(true);
        if (from !== to) return false;
        // A line holding only its list marker loses the marker.
        const line = lineBefore(editor);
        const sign = LIST_LINE.exec(line.text);
        if (sign && sign[0] === line.text) return editor.chain().deleteRange({from: line.start + sign[1]!.length, to: from}).run();
        // A mention goes whole, and one followed by a space goes with the space.
        const mention = (node: PmNode | null | undefined) => (node?.type.name === 'mention' ? node : undefined);
        const before = mention($from.nodeBefore);
        if (before) return editor.chain().deleteRange({from: from - before.nodeSize, to: from}).run();
        const spaced = from > 1 && editor.state.doc.textBetween(from - 1, from) === ' ' ? mention(editor.state.doc.resolve(from - 1).nodeBefore) : undefined;
        if (spaced) return editor.chain().deleteRange({from: from - 1 - spaced.nodeSize, to: from}).run();
        return false;
      },
    };
  },
});

export function createRichEditor(options: RichOptions) {
  let lastText = options.text, placeholder = options.placeholder, tokens = options.tokens ?? [];
  const mention = options.drawPill ? Mention.extend({addNodeView: pillView(options.drawPill)}) : Mention;
  const editor = new Editor({
    element: options.element,
    content: docOf(options.text, tokens),
    enableInputRules: false,
    enablePasteRules: false,
    extensions: [Document, Paragraph, Text, HardBreak.extend({addKeyboardShortcuts: () => ({})}).configure({keepMarks: false}), mention, Keys, Placeholder.configure({placeholder: () => placeholder}), Extension.create({name: 'auxPreview', addProseMirrorPlugins: () => [preview]})],
    editorProps: {
      attributes: {class: 'composer-field composer-field--rich', spellcheck: 'false', role: 'textbox', 'aria-multiline': 'true', 'aria-label': options.label ?? options.placeholder},
      handleKeyDown: (_view, event) => options.onKey(event) || (event.key === 'Enter' && !options.isSingleLine && (event.shiftKey || options.enterBreaksLine === true) && !event.isComposing && !event.metaKey && !event.altKey ? breakLine(editor) : false),
      handlePaste(view, event) {
        const files = [...(event.clipboardData?.files ?? [])];
        if (files.length) return options.onFiles(files), true;
        const text = event.clipboardData?.getData('text/plain') ?? '';
        const pasteInline = options.shouldPasteInline?.() === true;
        const byteLength = new TextEncoder().encode(text).byteLength;
        if (!pasteInline && byteLength >= options.longTextFrom) return options.onLongText(text), true;
        /* See THIRD_PARTY.md for applicable source credits. */
        const payload = event.clipboardData?.getData(REFERENCES_MIME);
        const inline = docOf(text, [...tokens, ...(payload && options.pasted ? options.pasted(payload) : [])]).content[0]!.content;
        if (inline.some(part => part.type === 'mention')) editor.chain().insertContent(inline).scrollIntoView().run();
        else view.dispatch(view.state.tr.insertText(text).scrollIntoView());
        return true;
      },
    },
    onUpdate: ({editor: changed}) => {
      lastText = plainTextOf(changed);
      options.onChange(lastText, plainBefore(changed, changed.state.selection.from).length);
    },
    onSelectionUpdate: ({editor: changed}) => options.onCaret(plainBefore(changed, changed.state.selection.from).length),
  });
  // The editor writes a copy's text and HTML, clearing the clipboard first: the pills are read before it (a cut takes them
  // out) and written after it.
  let copying: string | undefined;
  const capture = () => {
    const found: Token[] = [], {from, to} = editor.state.selection;
    editor.state.doc.nodesBetween(from, to, node => void (node.type.name === 'mention' && found.push({id: node.attrs.id, type: node.attrs.type, name: node.attrs.name})));
    copying = found.length ? options.copied?.(found) : undefined;
  };
  const write = (event: Event) => {
    if (copying) (event as ClipboardEvent).clipboardData?.setData(REFERENCES_MIME, copying);
    copying = undefined;
  };
  for (const type of ['copy', 'cut']) {
    options.element.addEventListener(type, capture, true);
    options.element.addEventListener(type, write);
  }
  return {
    editor,
    /** Text set from outside (history, a cleared draft, an edit) replaces the content; the editor's own text is left alone. */
    setText(text: string) {
      if (text === lastText) return;
      lastText = text;
      editor.commands.setContent(docOf(text, tokens), {emitUpdate: false});
      editor.commands.focus('end', {scrollIntoView: !!text});
    },
    /** Tokens known from now on; text that names one, a draft restored before its skills loaded, takes it at once.
     * The tokens already in the field stay. */
    setTokens(next: readonly Token[]) {
      tokens = next;
      // Only the plain text is read again: a pill already in the field stays the node it is, wherever it stands.
      const content = {type: 'doc', content: editor.state.doc.content.content.map(block => ({
        ...block.toJSON(),
        content: block.content.content.flatMap(node => (node.isText ? inlineOf(node.text!, next) : [node.toJSON()])),
      }))};
      if (editor.schema.nodeFromJSON(content).eq(editor.state.doc)) return;
      editor.commands.setContent(content, {emitUpdate: false});
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    },
    /** Replaces the typed trigger and query, `count` characters before the caret, with a token and a space. */
    insertToken(token: Token, count: number) {
      const at = editor.state.selection.from;
      editor
        .chain()
        .focus()
        .insertContentAt({from: at - count, to: at}, [{type: 'mention', attrs: {id: token.id, type: token.type, name: token.name, label: token.label ?? ''}}, {type: 'text', text: ' '}])
        .run();
    },
    /** A new placeholder, drawn at once: the decoration is read again on the next transaction. */
    setPlaceholder(text: string) {
      if (text === placeholder) return;
      placeholder = text;
      editor.view.dispatch(editor.state.tr);
    },
    // The view focuses without scrolling. The command defers until the next frame, losing input during a field swap.
    focus: () => editor.view.focus(),
    /** The caret's place in the plain text, as `onCaret` counts it. */
    caret: () => plainBefore(editor, editor.state.selection.from).length,
    collapsedCaret: () => editor.isFocused && editor.state.selection.empty ? plainBefore(editor, editor.state.selection.from).length : undefined,
    /** Puts the caret `offset` characters into the plain text. */
    setCaretAt(offset: number) {
      const end = editor.state.doc.content.size - 1;
      let at = end;
      for (let position = 1; position <= end; position++) {
        if (plainBefore(editor, position).length >= offset) {
          at = position;
          break;
        }
      }
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.near(editor.state.doc.resolve(at))));
    },
    setCaretToEnd: () => editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc))),
    destroy() {
      for (const type of ['copy', 'cut']) {
        options.element.removeEventListener(type, capture, true);
        options.element.removeEventListener(type, write);
      }
      editor.destroy();
    },
  };
}

export type RichEditor = ReturnType<typeof createRichEditor>;
