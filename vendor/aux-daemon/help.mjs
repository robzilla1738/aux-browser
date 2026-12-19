/** Aux's setup guides for Settings › Channels, served by the daemon at /help/<file> on its own port,
 * so the guide link and the agent's webfetch work with no hosted site. The guides are docs/help/ in
 * the repository; transforms.mjs copies them to the daemon's static/help/. They hold no secrets, so
 * these paths are public (integration.mjs): still loopback only, and GET only. */
import {readFile} from 'node:fs/promises';

export const HELP_FILES = Object.freeze(['channels-slack.md', 'channels-telegram.md', 'channels-discord.md', 'channels-grok-bot.md', 'channels-dots.md', 'channels-muse.md', 'channels-duet.md']);
export const HELP_PATHS = Object.freeze(HELP_FILES.map(file => `/help/${file}`));
const FOLDER = new URL('../../static/help/', import.meta.url);

/** The guide as plain text, which browsers show inline and webfetch reads as is. */
export async function serveHelp(file, folder = FOLDER) {
  if (!HELP_FILES.includes(file)) return new Response('Not found', {status: 404});
  return new Response(await readFile(new URL(file, folder)), {
    headers: {'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-cache'}});
}
