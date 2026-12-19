import {finishMcpOAuthFlow} from '../namespaces/mcp.ts';
import type {RouteHandler} from './index.ts';

const page = (title: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
const CANCELLED = page('Aux MCP connection cancelled', '<p>Authorization was cancelled. You can close this tab.</p>');
const FAILED = page('Aux MCP connection failed', '<p>Authorization failed. Return to Aux and try again.</p>');
// Connected: the window closes itself; if it cannot, the line shows after 500 ms.
const CONNECTED = page('Aux MCP connected', '<p id="done" hidden>You can close this tab and return to Aux.</p><script>window.close();setTimeout(()=>{document.getElementById("done").hidden=false},500)</script>');

export const callback: RouteHandler = async c => {
  const state = c.req.query('state');
  // The recorded answer for a request without one.
  if (!state) return c.text('Missing OAuth state.', 400);
  const outcome = await finishMcpOAuthFlow(state, c.req.query('code'), c.req.query('error')).catch(() => 'failed' as const);
  if (outcome === 'connected') return c.html(CONNECTED, 200);
  if (outcome === 'cancelled') return c.html(CANCELLED, 200);
  return c.html(FAILED, 400);
};
