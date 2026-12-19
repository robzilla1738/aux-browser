import {createRoot} from 'react-dom/client';
import type {AuxChrome} from '../platform/chrome.ts';
import {createDaemon} from '../platform/daemon.ts';
import {applyDocumentDirection} from '../strings/dir.ts';
import {t} from '../strings/t.ts';
import {WidgetSidebar} from './WidgetSidebar.tsx';
import '../tokens/tokens.css';
import '../kit/kit.css';
import './sidebar.css';

declare const chrome: AuxChrome;

applyDocumentDirection();
document.title = t('Widgets');

// The native pager opens a fresh document per Space. A tab opened from a
// widget belongs to that window, even if another has since become active.
const params = new URLSearchParams(location.search);
const windowId = Number(params.get('windowId'));
const daemon = createDaemon(chrome);
const host = {
  loadDaemon: async () => daemon,
  space: async () => params.get('spaceId') ?? undefined,
  open: (url: string) => chrome.tabs.create({url, windowId, active: true}),
};
createRoot(document.getElementById('root')!).render(<WidgetSidebar host={host} close={() => window.close()} />);
