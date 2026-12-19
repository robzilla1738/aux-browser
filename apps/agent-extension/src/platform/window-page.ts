// Marks a page that fills the window (the app's pages and Settings), as against the same pages in the side panel, which
// is served from its own document. Over an Aura theme the browser leaves the ground clear under exactly these pages
// (aux_ntp_transition_state.cc, LeavesGroundClear), and their sheets then leave their own ground clear so the light shows
// through (tokens.css, settings.css, app.css).
export const WINDOW_PAGES = ['/aux-app.html', '/aux-settings.html'] as const;

export const isWindowPage = (pathname: string): boolean => (WINDOW_PAGES as readonly string[]).includes(pathname);

export function markWindowPage(root: HTMLElement = document.documentElement, pathname: string = location.pathname): void {
  root.toggleAttribute('data-aux-window-page', isWindowPage(pathname));
}
