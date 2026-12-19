import '../tokens/tokens.css';
import './tab-search.css';
import {createRoot, type Root} from 'react-dom/client';
import type {AuxChrome} from '../platform/chrome.ts';
import type {Daemon} from '../platform/daemon.ts';
import {createBar} from './bar.ts';
import {applyColorScheme} from './scheme.ts';
import {focusField} from './focus.ts';
import {TabSearch} from './TabSearch.tsx';
import {applyDocumentDirection} from '../strings/dir.ts';

declare const chrome: AuxChrome;
declare global {
  interface Window {
    auxTabSearchRoot?: Root;
  }
}

applyDocumentDirection();

const container = document.getElementById('root');
if (!container) throw new Error('aux-tab-search.html has no #root');

let daemon: Promise<Daemon> | undefined;

const bar = createBar({
  chrome,
  loadDaemon: () => (daemon ??= import('../platform/daemon.ts').then(({createDaemon}) => createDaemon(chrome))),
  isHidden: () => document.hidden,
  nextFrame: run => void requestAnimationFrame(run),
  focusField,
  applyScheme: (incognito?: boolean) => void applyColorScheme(chrome, document.documentElement, incognito),
  close: () => window.close(),
  copy: text => navigator.clipboard.writeText(text),
  newId: () => crypto.randomUUID(),
  now: Date.now,
});

// The host may evaluate the page's script again in the same document; the root is made once.
window.auxTabSearchRoot ??= createRoot(container);
window.auxTabSearchRoot.render(<TabSearch bar={bar} />);
