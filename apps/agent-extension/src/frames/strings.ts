// Every string the in-page frames show: its key in Aux's catalog and its English. A key is 'own.' plus the
// first ten hex digits of the English text's sha256, as the catalog names its own strings (strings.test.ts).
export const STRINGS = {
  openSelectionTools: ['own.f9ee189845', 'Open selection tools'],
  close: ['own.7d9eb7acb1', 'Close'],
  auto: ['own.0286249762', 'Auto'],
  sourceLanguage: ['own.088b23e332', 'Source language'],
  translationLanguage: ['own.ff5451dc4c', 'Translation language'],
  closeTranslationStatus: ['own.eb4c366c36', 'Close translation status'],
  lassoSettings: ['own.878f88c7b3', 'Lasso settings'],
  instruction: ['own.112f3ccb1b', 'Instruction'],
  apply: ['own.31e392d1c0', 'Apply'],
  send: ['own.f6f4688ff2', 'Send'],
  askFollowUp: ['own.281428aba1', 'Ask a follow-up'],
  whatToDo: ['own.fb0d95c2d7', 'What would you like to do?'],
  loading: ['own.dc380888c4', 'Loading'],
  lassoFailed: ['own.cb998d9933', 'Failed to generate a response.'],
  lassoDisconnected: ['own.6160a2a871', 'Lasso transform disconnected.'],
  copyTextFailed: ['own.fc474b5452', 'Failed to copy.'],
  copied: ['own.8d525e5f15', 'Copied'],
  actionFailed: ['own.8816661d68', 'That did not work.'],
  codeCutForLink: ['own.b9e212bac3', 'Cut here to fit the link: the selection goes on.'],
} as const;

type Catalog = {getMessage(name: string): string};
let catalog: Catalog | undefined;
/** The catalog is chrome.i18n in the extension; without one (a test, the preview) the English is shown. */
export const useCatalog = (given: Catalog | undefined) => void (catalog = given);
/** A string by its name here: the catalog's translation of its key, else its English. Catalog names use @ for the key's dot. */
export const text = (name: keyof typeof STRINGS): string => catalog?.getMessage(STRINGS[name][0].replace('.', '@')) || STRINGS[name][1];
