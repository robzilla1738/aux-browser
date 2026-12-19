// A menu window as the mini popup opens one (MenuWindow.tsx), with an iframe of the options page standing in for the
// host's window: the host sizes the window as asked, which holds the page's root to that height, as on the host.
import {useSyncExternalStore} from 'react';
import {createRoot} from 'react-dom/client';
import {MenuWindow} from '../../src/minipopup/MenuWindow.tsx';
// The popup's own styles, so the menu's copy measured here lays out as it will in the window.
import '../../src/tokens/tokens.css';
import '../../src/kit/kit.css';
import '../../src/chat/composer/view/composer.css';
import '../../src/minipopup/menu-window.css';

const ROWS = ['about:blank', 'X. It’s what’s happening / X', 'Translate manual menu paths into the localized menu labels · Pull Request #17475', 'Trains', 'Maps'];

const frame = document.body.appendChild(document.createElement('iframe'));
frame.style.cssText = 'border:0;width:360px;height:240px';
frame.src = '/aux-minipopup-options.html';
await new Promise(resolve => frame.addEventListener('load', resolve, {once: true}));

/** The list as typing changes it: one match first ("@tr"), then all five once the query is deleted ("@"). */
let shown = ROWS.slice(3, 4);
const listeners = new Set<() => void>();
const showAll = () => ((shown = ROWS), listeners.forEach(listener => listener()));

let openedHeight = 0;
let isSized = false;
const windows = {
  open: (query: Record<string, string>) => ((openedHeight = Number(query.height)), frame.contentWindow),
  // The query is deleted once the window fits the one match, the case dev-ui-161 never grew from.
  setSize: (_menu: Window, width: number, height: number) => {
    Object.assign(frame.style, {width: `${width}px`, height: `${height}px`});
    if (!isSized) (isSized = true), showAll();
  },
};
function List() {
  const rows = useSyncExternalStore(listener => (listeners.add(listener), () => void listeners.delete(listener)), () => shown);
  return (
    <div className="composer-suggestions" role="listbox">
      <div role="group">
        <div className="kit-menu__label">Open Tabs</div>
        {rows.map(name => (
          <button key={name} type="button" role="option" className="kit-menu__item kit-menu__item--small">
            <span className="composer-suggestions__name">{name}</span>
            <span className="composer-suggestions__detail">Pinned in every Space · example.com</span>
          </button>
        ))}
      </div>
    </div>
  );
}
createRoot(document.body.appendChild(document.createElement('div'))).render(
  <MenuWindow windows={windows} isOpen trigger={null} width={360} maxHeight={240} takesFocus={false} onClose={() => {}}>
    <List />
  </MenuWindow>,
);

// What the test reads: the window's height and where each row lies in it.
setInterval(() => {
  const rows = [...(frame.contentDocument?.querySelectorAll('[role="option"]') ?? [])].map(row => row.getBoundingClientRect());
  document.title = JSON.stringify({openedHeight, height: frame.offsetHeight, rows: rows.length, rowHeights: rows.map(row => Math.round(row.height)), lastBottom: Math.round(rows.at(-1)?.bottom ?? 0)});
}, 50);
