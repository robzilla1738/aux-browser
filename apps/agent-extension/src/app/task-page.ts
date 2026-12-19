// A new chat, a live conversation and a message's comparison across models sit on the Space's Aura (app.css): the page
// marks itself while its address is one of them, and the browser keeps the window's ground clear under it
// (aux_ntp_transition_state.cc, IsAgentChat).
import {routeOf} from './chat-row.ts';

export function followTaskPage(): void {
  const mark = () => {
    const page = routeOf(location.hash)?.page;
    // A message sent to several models lands on its comparison, which keeps the same ground.
    document.documentElement.toggleAttribute('data-aux-task-page', page === 'new' || page === 'chat' || page === 'compare');
  };
  mark();
  addEventListener('hashchange', mark);
}
