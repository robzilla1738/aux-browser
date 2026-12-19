// `GET /help/:file`: Aux's setup guides for Settings › Channels (Aux's help.mjs), from the daemon's own `help/` folder (the
// build copies docs/help/ there), so the guide link and the agent's webfetch work with no hosted site. Any other name is 404.
import {serveHelp} from '../aux-modules.ts';
import type {RouteHandler} from './index.ts';

const FOLDER = new URL('../help/', import.meta.url);

export const help: RouteHandler = c => serveHelp(c.req.param('file'), FOLDER) as Promise<Response>;
