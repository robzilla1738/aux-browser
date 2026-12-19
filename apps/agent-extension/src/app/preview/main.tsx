// The app's preview: the Chats page, the Projects page and a Project's page over a made-up daemon.
// `?hash=<address>&state=<name>` starts on one page in one state. For looking, not for shipping.
import '../../tokens/tokens.css';
import '../../kit/kit.css';
import '../../chat/view/chat.css';
import '../../chat/composer/view/composer.css';
import '../../settings/settings.css';
import '../../chat/frame/frame.css';
import '../app.css';
import '../compact-chat.css';
import {useEffect, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Toasts} from '../../settings/kit/Kit.tsx';
import {App} from '../App.tsx';
import type {AppEnv} from '../env.ts';
import {standInApp} from '../stand-in.ts';
import {APP_PAGES, APP_STATES} from './states.ts';
import {applyPreviewDirection} from '../../strings/dir.ts';

applyPreviewDirection();
const asked = new URLSearchParams(location.search);

function Preview() {
  const [hash, setHash] = useState(asked.get('hash') ?? APP_PAGES[0]!.hash);
  const [state, setState] = useState(asked.get('state') ?? 'as usual');
  const [env, setEnv] = useState<AppEnv>();
  useEffect(() => {
    let isCurrent = true;
    void standInApp(APP_STATES[state]).then(made => {
      if (!isCurrent) return;
      // Addresses stay inside the preview; a chat is only named.
      setEnv({...made.env, navigate: path => setHash(`#${path}`), openChat: chatId => setHash(`#/u/4/tasks/${chatId}`)});
    });
    return () => void (isCurrent = false);
  }, [state]);
  const set = (name: 'auxScheme' | 'auxStyle', value: string) => (value ? (document.documentElement.dataset[name] = value) : delete document.documentElement.dataset[name]);
  return (
    <>
      <header style={{display: 'flex', gap: 8, padding: '8px 12px', flexWrap: 'wrap'}}>
        <select aria-label="Page" value={hash} onChange={event => setHash(event.target.value)}>
          {APP_PAGES.map(page => (
            <option key={page.title} value={page.hash}>
              {page.title}
            </option>
          ))}
        </select>
        <select aria-label="State" value={state} onChange={event => setState(event.target.value)}>
          {Object.keys(APP_STATES).map(name => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <select aria-label="Scheme" onChange={event => set('auxScheme', event.target.value)}>
          <option value="">System</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
        <select aria-label="Style" onChange={event => set('auxStyle', event.target.value)}>
          <option value="">Standard</option>
          <option value="glass">Glass</option>
          <option value="standard-capsule">Standard + Capsule</option>
          <option value="glass-capsule">Glass + Capsule</option>
        </select>
        <code>{hash}</code>
      </header>
      {env ? <App key={state} env={env} hash={hash} /> : null}
      {env ? <Toasts toaster={env.toaster} /> : null}
    </>
  );
}

// A link inside the page changes the preview's address, not the window's.
createRoot(document.getElementById('root')!).render(<Preview />);
