// A stand-in for Ghostty in the terminal's tests: it records what is written and lets a test type.
export class Terminal {
  static last: Terminal | undefined;
  cols = 80;
  lines: string[] = [''];
  buffer = {active: {type: 'normal', length: 1, getLine: (row: number) => ({translateToString: () => this.lines[row]})}};
  history = 0;
  viewport = 0;
  getViewportY() { return this.viewport; }
  getScrollbackLength() { return this.history; }
  scrollToBottom() { this.viewport = 0; }
  scrollToLine(back: number) { this.viewport = Math.max(0, Math.min(back, this.history)); }
  rows = 24;
  options: Record<string, unknown> = {};
  written: string[] = [];
  keyHandler: ((event: {ctrlKey: boolean; code: string}) => boolean) | undefined;
  private dataListener: ((data: string) => void) | undefined;
  private selectionListener: (() => void) | undefined;
  private selection: {text: string; start: {y: number}; end: {y: number}} | undefined;
  constructor(options: Record<string, unknown>) {
    this.options = options;
    Terminal.last = this;
  }
  loadAddon() {}
  attachCustomKeyEventHandler(handler: Terminal['keyHandler']) {
    this.keyHandler = handler;
  }
  open() {}
  onData(listener: (data: string) => void) {
    this.dataListener = listener;
  }
  onResize() {}
  onSelectionChange(listener: () => void) {
    this.selectionListener = listener;
  }
  getSelectionPosition() {
    return this.selection;
  }
  getSelection() {
    return this.selection?.text ?? '';
  }
  selectText(text: string, start: number, end: number) {
    this.selection = {text, start: {y: start}, end: {y: end}};
    this.selectionListener?.();
  }
  write(data: string) {
    this.written.push(data);
    this.lines = (this.lines.join('\n') + data).split('\n');
    this.buffer.active.length = this.lines.length;
    this.history = Math.max(0, this.lines.length - this.rows);
    this.scrollToBottom();
  }
  reset() {
    this.history = 0;
    this.lines = [''];
    this.buffer.active.length = 1;
    this.written.push('<reset>');
  }
  focus() {}
  dispose() {}
  /** What the person types. */
  type(data: string) {
    this.dataListener?.(data);
  }
}

export {FitAddon} from './addon-fit.ts';

export class Ghostty {
  static async load() {
    return new Ghostty();
  }
}
