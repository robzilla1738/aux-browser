// The worker's strings and its content scripts', in the catalog's form: name → [catalog key, English]. Like each page's table, this one
// is read by the language pipeline, which writes these keys into every `_locales/<language>/messages.json`
// (dots as `@`), and by build/catalog-additions.mjs. Without a table the keys never reach `_locales`, and
// chrome.i18n.getMessage finds nothing in any language (conformance, worker 1).
export const STRINGS = {
  cloneToAux: ['own.f533533a8d', 'Clone into Aux'],
  workInAux: ['own.d7bf83dce3', 'Work in Aux'],
  capture: ['contextmenu.capture', 'Capture'],
  recordClip: ['own.7c5947e272', 'Record clip'],
  translatePage: ['contextmenu.translate_page', 'Translate this page'],
  translateThis: ['own.a92549ccb8', 'Translate this in {1}'],
  handleWithAux: ['own.9a0a4c2fa5', 'Handle with Aux'],
  // Smart Paste (`⌘⇧V` / context menu) and floating Undo pill.
  smartPaste: ['own.8ba61cc29b', 'Smart Paste'],
  smartPasteFilledOne: ['own.b366342d67', 'Filled 1 field'],
  smartPasteFilledMany: ['own.102ab62e04', 'Filled {1} fields'],
  smartPasteUndo: ['own.a8283ade31', 'Undo'],
  smartPasteDismiss: ['own.48845bff33', 'Dismiss'],
  smartPasteReverted: ['own.0f0be2b02d', 'Reverted'],
  // On-device Neural Web Filter collapsed post pill.
  neuralMutedFormat: ['own.5def0f6a6f', 'Muted · {1}'],
  neuralMuted: ['own.2346f214ad', 'Muted'],
  neuralShow: ['own.0df6f1cad3', 'Show'],
  neuralHide: ['own.ac20a57bfd', 'Hide'],
  neuralPeekHint: ['own.520d581b91', 'Hover to peek, click to reveal'],
} as const satisfies Record<string, readonly [key: string, english: string]>;

export type StringName = keyof typeof STRINGS;

/** A string in the browser's language, `{1}` filled; the English when `_locales` has none. `message` is chrome.i18n.getMessage. */
export function translator(message: (name: string) => string) {
  return (name: StringName, ...values: string[]) => {
    const [key, english] = STRINGS[name];
    // Chromium allows only letters, digits, _ and @ in a message name, so _locales carries each key with @ for its dots.
    const template = message(key.replaceAll('.', '@')) || english;
    return template.replace(/\{(\d)\}/g, (_, index: string) => values[Number(index) - 1] ?? '');
  };
}
