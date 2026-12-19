// New Tab's page script: it waits for the editor, then mounts over the real browser and daemon.
import '../kit/kit.css';
import '../chat/composer/view/composer.css';
import './newtab.css';
import type {Daemon, RawReader} from '../platform/daemon.ts';
import {READY_EVENT} from './editor.ts';
import {mountNewTab, type NewTabChrome} from './mount.tsx';
import {staysHere} from './page-rules.ts';
import {auxAddress} from '../platform/pages.ts';

declare const chrome: NewTabChrome;

let daemon: Promise<Daemon & RawReader> | undefined;
const mount = () => mountNewTab(chrome, window.__auxNewTabEditor!, () => (daemon ??= import('../platform/daemon.ts').then(({createDaemon}) => createDaemon(chrome as never))));

// Another extension page named in the hash takes this page's place, with the hash unchanged.
const route = () => (staysHere(location.hash) ? undefined : location.replace(auxAddress(location.hash.slice(1))));
window.addEventListener('hashchange', route);
window.addEventListener('popstate', route);
route();

// The editor script says when the field is ready; if it already has, mount at once.
if (window.__auxNewTabEditor && !document.getElementById('nt-card')?.hasAttribute('data-initializing')) mount();
else window.addEventListener(READY_EVENT, mount, {once: true});
