const KIND_LABELS: Readonly<Record<string, string>> = {
  'keyboard.text_input': 'typed', 'selection.changed': 'selected', 'screen.ocr': 'ocr', 'content.snapshot': 'page', 'window.changed': 'screen', 'keyboard.submit': 'submit',
  'keyboard.shortcut': 'shortcut', 'mouse.click': 'click', 'mouse.context_menu': 'menu', 'mouse.drag': 'drag', 'session.started': 'focus', 'session.ended': 'blur',
};
/** 7.3's label for a kind; typed text that was sent is `sent`; any other kind is its own name. */
export const kindLabel = (kind: string, submitted: boolean): string => kind === 'keyboard.text_input' && submitted ? 'sent' : KIND_LABELS[kind] ?? kind;
