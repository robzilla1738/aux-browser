// Lazy-loaded chat runtime for aux-minipopup.html: keeps createChat, pageStream, mentions, visualHost, and launcherQuestion
// out of the Launcher's initial paint until the user enters chat mode, submits Ask, or confirms a screen selection.
export {pageMentions} from '../chat/composer/mentions.ts';
export {pageStream} from '../chat/session/page-stream.ts';
export {createChat} from '../chat/session/store.ts';
export {browserVisualHost} from '../chat/visual/host.ts';
export {launcherQuestion} from './question.ts';
