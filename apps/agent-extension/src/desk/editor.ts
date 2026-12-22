import {baseKeymap, chainCommands, setBlockType, splitBlockAs, toggleMark} from '@tiptap/pm/commands';
import {history, redo, undo} from '@tiptap/pm/history';
import {inputRules, textblockTypeInputRule, wrappingInputRule, undoInputRule} from '@tiptap/pm/inputrules';
import {keymap} from '@tiptap/pm/keymap';
import type {Node as Doc} from '@tiptap/pm/model';
import {liftListItem, sinkListItem, splitListItem, wrapInList} from '@tiptap/pm/schema-list';
import {EditorState, TextSelection, type Command} from '@tiptap/pm/state';
import {addColumnAfter, addRowAfter, deleteColumn, deleteRow, deleteTable, goToNextCell, isInTable, tableEditing} from '@tiptap/pm/tables';
import {EditorView} from '@tiptap/pm/view';
import {safeLink, type Block} from './document.ts';
import type {Icon} from './icons.ts';
import {imageImporter, insertBlocks} from './note-images.ts';
import {blockMenu, noteButton} from './note-menu.ts';
import {asDocument, schema} from './note-schema.ts';
export {asDocument, schema} from './note-schema.ts';

const strong = toggleMark(schema.marks.strong!);
const italic = toggleMark(schema.marks.em!);
const item = schema.nodes.list_item!;
const insertTable: Command = (state, dispatch) => {
  if (isInTable(state)) return false;
  if (!dispatch) return true;
  const row = (type: string) => schema.node('table_row', null, Array.from({length: 3}, () => schema.node(type, null, [schema.node('paragraph')])));
  const table = schema.node('table', null, [row('table_header'), row('table_cell'), row('table_cell')]);
  const tr = state.tr.replaceSelectionWith(table);
  const end = tr.selection.from;
  let start = 0;
  tr.doc.descendants((node, pos) => {
    if (node.type.name === 'table' && pos < end) start = pos;
    return false;
  });
  dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve(start + 1))).scrollIntoView());
  return true;
};

function within(state: EditorState, type: string) {
  const pos = state.selection.$from;
  for (let depth = pos.depth; depth > 0; depth--) if (pos.node(depth).type.name === type) return true;
  return false;
}

function list(type: 'bullet_list' | 'ordered_list'): Command {
  return (state, dispatch) => {
    if (within(state, type)) return liftListItem(item)(state, dispatch);
    const pos = state.selection.$from;
    for (let depth = pos.depth; depth > 0; depth--) {
      if (!['ordered_list', 'bullet_list'].includes(pos.node(depth).type.name)) continue;
      dispatch?.(state.tr.setNodeMarkup(pos.before(depth), schema.nodes[type]));
      return true;
    }
    return wrapInList(schema.nodes[type]!)(state, dispatch);
  };
}

function toggleBlock(type: string): Command {
  return (state, dispatch) => setBlockType(within(state, type) ? schema.nodes.paragraph! : schema.nodes[type]!)(state, dispatch);
}

const nextTask = splitBlockAs(() => ({type: schema.nodes.task!}));
const taskEnter: Command = (state, dispatch) => {
  const {parent} = state.selection.$from;
  if (parent.type !== schema.nodes.task) return false;
  return parent.content.size ? nextTask(state, dispatch) : setBlockType(schema.nodes.paragraph!)(state, dispatch);
};
const toggleTask: Command = (state, dispatch) => {
  const {$from} = state.selection;
  if ($from.parent.type !== schema.nodes.task) return false;
  dispatch?.(state.tr.setNodeAttribute($from.before(), 'checked', !$from.parent.attrs.checked));
  return true;
};
const divider: Command = (state, dispatch) => {
  const {from, to} = state.selection;
  dispatch?.(insertBlocks(state.tr, from, to, [schema.node('divider')]));
  return true;
};
const heading = toggleBlock('heading');
const bullets = list('bullet_list'), numbers = list('ordered_list');

const commands = {
  'Mod-b': strong,
  'Mod-i': italic,
  'Mod-z': undo,
  'Mod-Shift-z': redo,
  'Mod-y': redo,
  'Mod-Shift-7': numbers,
  'Mod-Shift-8': bullets,
  'Mod-Alt-2': heading,
  Backspace: undoInputRule,
  Enter: chainCommands(taskEnter, splitListItem(item)),
  'Mod-Enter': toggleTask,
  'Shift-Enter': ((state, dispatch) => {
    if (state.selection.$from.parent.type.spec.code) {
      dispatch?.(state.tr.insertText('\n'));
      return true;
    }
    dispatch?.(state.tr.replaceSelectionWith(schema.node('hard_break')).scrollIntoView());
    return true;
  }) as Command,
  Tab: chainCommands(goToNextCell(1), sinkListItem(item)),
  'Shift-Tab': chainCommands(goToNextCell(-1), liftListItem(item)),
};

export function noteState(body: Block[]) {
  const doc = asDocument(body);
  return EditorState.create({
    schema,
    doc,
    // Opening an image-first note should not preselect the image for deletion.
    selection: TextSelection.findFrom(doc.resolve(0), 1, true) ?? undefined,
    plugins: [
      inputRules({rules: [
        wrappingInputRule(/^\s*[-*+]\s$/, schema.nodes.bullet_list!),
        wrappingInputRule(/^\s*1[.)]\s$/, schema.nodes.ordered_list!),
        textblockTypeInputRule(/^\[([ xX]?)\]\s$/, schema.nodes.task!, match => ({checked: match[1]?.toLowerCase() === 'x'})),
        textblockTypeInputRule(/^>\s$/, schema.nodes.quote!),
        textblockTypeInputRule(/^```\s$/, schema.nodes.code_block!),
        textblockTypeInputRule(/^#{1,3}\s$/, schema.nodes.heading!),
      ]}),
      history(),
      keymap(commands),
      keymap(baseKeymap),
      tableEditing(),
    ],
  });
}

// Apply the smallest changed range so a working selection and undo history
// remain attached to the person's text while the agent writes lower down.
export function remoteChange(state: EditorState, next: Doc) {
  const before = state.doc.content;
  const start = before.findDiffStart(next.content);
  const end = before.findDiffEnd(next.content);
  if (start === null || !end) return undefined;
  const overlap = Math.max(0, start - Math.min(end.a, end.b));
  const change = state.tr.replace(start, end.a + overlap, next.slice(start, end.b + overlap));
  if (state.storedMarks) change.setStoredMarks(state.storedMarks);
  return change.setMeta('addToHistory', false);
}

// The toolbar's two ends, text on one and blocks on the other, leave the middle
// for the pill a split pane is moved by. What works on a table's cells comes
// under the toolbar while the caret is in one.
type Part = 'text' | 'blocks' | 'cells';
type Control = {name: string; icon: Icon; action: Command; part: Part; mark?: string; block?: string};
const controls: Control[] = [
  {name: 'Heading', part: 'text', block: 'heading', action: heading, icon: 'heading'},
  {name: 'Bold (⌘B)', part: 'text', mark: 'strong', action: strong, icon: 'bold'},
  {name: 'Italic (⌘I)', part: 'text', mark: 'em', action: italic, icon: 'italic'},
  {name: 'Bulleted list', part: 'blocks', block: 'bullet_list', action: bullets, icon: 'bullets'},
  {name: 'Numbered list', part: 'blocks', block: 'ordered_list', action: numbers, icon: 'numbers'},
  {name: 'Insert table', part: 'blocks', action: insertTable, icon: 'table'},
  {name: 'Add row', part: 'cells', action: addRowAfter, icon: 'addRow'},
  {name: 'Add column', part: 'cells', action: addColumnAfter, icon: 'addColumn'},
  {name: 'Remove row', part: 'cells', action: deleteRow, icon: 'removeRow'},
  {name: 'Remove column', part: 'cells', action: deleteColumn, icon: 'removeColumn'},
  {name: 'Remove table', part: 'cells', action: deleteTable, icon: 'removeTable'},
];

function toolbar(group: HTMLElement, view: EditorView) {
  const part = (name: Part) => {
    const node = document.createElement('div');
    node.className = 'desk-note-' + name;
    group.append(node);
    return node;
  };
  const parts = {text: part('text'), blocks: part('blocks'), cells: part('cells')};
  const buttons = controls.map(control => {
    const button = noteButton(control.name, control.icon);
    if (control.block || control.action === insertTable) button.className = 'desk-block-shortcut';
    button.onmousedown = event => event.preventDefault();
    button.onclick = () => {
      control.action(view.state, view.dispatch);
      view.focus();
    };
    parts[control.part].append(button);
    return button;
  });

  const reflect = () => {
    const state = view.state, {from, to, empty, $from} = state.selection;
    const inTable = isInTable(state);
    parts.cells.hidden = !inTable;
    controls.forEach(({part, block, mark, action}, index) => {
      if (part === 'cells' && !inTable) return;
      const button = buttons[index]!;
      button.disabled = !action(state);
      const type = mark ? schema.marks[mark] : undefined;
      if (type) button.setAttribute('aria-pressed', String(empty ? !!type.isInSet(state.storedMarks ?? $from.marks()) : state.doc.rangeHasMark(from, to, type)));
      if (block) button.setAttribute('aria-pressed', String(within(state, block)));
    });
  };
  return {reflect, blocks: parts.blocks};
}

export function noteEditor(host: HTMLElement, group: HTMLElement, body: Block[], onChange: () => void) {
  const view = new EditorView(host, {
    state: noteState(body),
    attributes: {class: 'desk-note-body', role: 'textbox', 'aria-label': 'Note body', 'aria-multiline': 'true'},
    dispatchTransaction(tr) {
      images.map(tr);
      view.updateState(view.state.apply(tr));
      reflect();
      menu.update(tr.docChanged && !tr.getMeta('paste'));
      if (tr.docChanged) onChange();
    },
    handleKeyDown: (_, event) => menu.navigate(event),
    handleDOMEvents: {
      change(_, event) {
        const box = event.target;
        const task = box instanceof HTMLInputElement && box.closest('[data-task]');
        if (!task) return false;
        const pos = view.posAtDOM(task, 0) - 1;
        view.dispatch(view.state.tr.setNodeAttribute(pos, 'checked', box.checked));
        return true;
      },
    },
    handleClick(_view, _pos, event) {
      const link = event.target instanceof Element && event.target.closest('a');
      if (!link) return false;
      event.preventDefault();
      if ((event.metaKey || event.ctrlKey) && safeLink(link.href)) window.open(link.href, '_blank', 'noopener');
      return true;
    },
  });
  const {reflect, blocks} = toolbar(group, view);
  const images = imageImporter(view, host);
  const menu = blockMenu(view, blocks, [
    {name: 'Task', icon: 'task', aliases: 'checklist todo to-do checkbox', action: toggleBlock('task')},
    {name: 'Image', icon: 'image', aliases: 'photo picture', action: (_, dispatch) => {
      if (dispatch) images.choose();
      return true;
    }},
    {name: 'Heading', icon: 'heading', action: heading},
    {name: 'Bulleted list', icon: 'bullets', action: bullets},
    {name: 'Numbered list', icon: 'numbers', action: numbers},
    {name: 'Table', icon: 'table', action: insertTable},
    {name: 'Quote', icon: 'quote', action: toggleBlock('quote')},
    {name: 'Code block', icon: 'code', action: toggleBlock('code_block')},
    {name: 'Divider', icon: 'divider', aliases: 'line rule', action: divider},
  ]);
  reflect();
  return {
    view,
    content: () => view.state.doc.toJSON().content as Block[],
    refresh(body: Block[]) {
      const change = remoteChange(view.state, asDocument(body));
      if (change) {
        images.map(change);
        view.updateState(view.state.apply(change));
        menu.update(false);
        reflect();
      }
    },
  };
}
