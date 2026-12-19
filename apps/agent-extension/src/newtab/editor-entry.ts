// The one module aux-newtab.html names: it makes the editor, then asks for the page script.
import {startEditor, type EditorChrome} from './start.ts';
import {applyDocumentDirection} from '../strings/dir.ts';

declare const chrome: EditorChrome | undefined;

applyDocumentDirection();
startEditor(typeof chrome === 'undefined' ? undefined : chrome);

// The page script, with React and everything that is not the field, is fetched only now: the editor above
// never waits for it, and its stylesheets arrive with it, after the first frame.
void import('./page.tsx');
