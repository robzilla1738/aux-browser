import {createRoot} from 'react-dom/client';
import {MenuSurfaceContext, ModelMenu, type MenuSurface} from '../../src/chat/composer/view/Menus.tsx';
import {MenuWindow} from '../../src/minipopup/MenuWindow.tsx';
import '../../src/tokens/tokens.css';
import '../../src/kit/kit.css';
import '../../src/chat/composer/view/composer.css';
import '../../src/minipopup/menu-window.css';

const PROVIDERS = ['aux', 'meta', 'openai-codex', 'claude-code', 'cursor-cli', 'grok-cli', 'p7', 'p8', 'p9', 'p10', 'p11', 'p12', 'p13', 'p14'];
const models = PROVIDERS.map(provider => ({provider, id: `${provider}-1`, name: `${provider} one`}));

const frame = document.body.appendChild(document.createElement('iframe'));
frame.style.cssText = 'position:absolute;left:400px;top:40px;border:0;width:280px;height:200px';
frame.src = '/aux-minipopup-options.html';
await new Promise(resolve => frame.addEventListener('load', resolve, {once: true}));

const windows = {
  open: () => frame.contentWindow,
  setSize: (_menu: Window, width: number, height: number) => Object.assign(frame.style, {width: `${width}px`, height: `${height}px`}),
};
const surface: MenuSurface = menu => <MenuWindow windows={windows} {...menu} />;
createRoot(document.body.appendChild(document.createElement('div'))).render(
  <MenuSurfaceContext value={surface}>
    <ModelMenu available={models} current={{provider: 'aux', modelId: 'aux-1', thinkingLevel: 'off', fastMode: false}} onChoose={() => {}} />
  </MenuSurfaceContext>,
);
// The first render commits on its own schedule; the chip is pressed once it is there.
while (!document.querySelector('.composer-trigger--model')) await new Promise(resolve => setTimeout(resolve, 20));
(document.querySelector('.composer-trigger--model') as HTMLButtonElement).click();

// What the test reads: the provider rows, the list's box and the last row's, in the page's coordinates.
Object.assign(window, {
  menuState: () => {
    const doc = frame.contentDocument!;
    const list = doc.querySelector('.kit-menu__list');
    const rows = [...doc.querySelectorAll<HTMLElement>('.kit-menu__provider')];
    const last = rows.at(-1);
    const offset = frame.getBoundingClientRect();
    const box = (element: Element | null | undefined) => element && (({top, bottom, left, right}) => ({top: top + offset.top, bottom: bottom + offset.top, left: left + offset.left, right: right + offset.left}))(element.getBoundingClientRect());
    return {rows: rows.map(row => row.textContent), list: box(list), last: box(last), focused: doc.activeElement?.textContent ?? null};
  },
  focusFirstRow: () => {
    const doc = frame.contentDocument!;
    doc.querySelector('.kit-menu__list')!.scrollTop = 0;
    doc.querySelector<HTMLElement>('.kit-menu__provider')!.focus();
  },
});
document.title = 'ready';
