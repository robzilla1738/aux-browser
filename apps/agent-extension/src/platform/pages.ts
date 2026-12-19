// Which of Aux's pages serves a hash route, from routes.json, which the build also ships as aux/routes.json for main.html.
// Aux's own links name that page, so the address loads once; main.html, which routes by the same table, is for callers
// outside Aux.
import table from './routes.json' with {type: 'json'};

const {notOffered: _, ...declared} = table;

/** Every Aux page that serves main.html's routes. */
export const AUX_PAGES = Object.keys(declared);

/** `$name` is one segment, a last `$` the rest; a trailing slash is optional. */
function patternOf(route: string): RegExp {
  const parts = route.split('/').filter(Boolean);
  const body = parts.map((part, index) => (part === '$' && index === parts.length - 1 ? '/.*' : part.startsWith('$') ? '/[^/?]+' : `/${part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)).join('');
  return new RegExp(body ? `^${body}/?$` : '^/?$');
}

const depthOf = (route: string) => route.split('/').filter(Boolean).length;

// Most specific first, as main.html orders them.
const ROUTES = Object.entries(declared)
  .flatMap(([page, routes]) => routes.map(route => ({page, route, pattern: patternOf(route)})))
  .sort((a, b) => a.route.split('$').length - b.route.split('$').length || depthOf(b.route) - depthOf(a.route) || (a.route < b.route ? -1 : 1));
const HOME = ROUTES.find(({pattern}) => pattern.test('/'))!.page;

/** `/u/4/settings/model` as the page that serves it: `aux-settings.html#/u/4/settings/model`. A route no page serves
 * opens the home page, as main.html does. */
export function auxAddress(path: string): string {
  const route = path.split('?')[0]!;
  return `${ROUTES.find(({pattern}) => pattern.test(route))?.page ?? HOME}#${path}`;
}
