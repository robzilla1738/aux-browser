
const SCHEMES = /^(https?|chrome|aux):/i;
const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;
const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const DOTTED_NAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i;

/** The text as the browser is asked about it: one line, trimmed, with Aux's scheme as the browser knows it. */
export const queryText = (text: string): string => text.replace(/[\r\n]+/g, ' ').trim().replace(/^aux:\/\//i, 'chrome://');

export const isInternal = (text: string): boolean => /^(aux|chrome):\/\//i.test(text.trim());

/** An internal address as Aux shows it. */
export const shownAddress = (url: string): string => url.replace(/^chrome:\/\//i, 'aux://');

/**
 * Where Enter goes for text that is itself an address, or nothing when it is not one. A bare host gets
 * https://, except localhost and the loopback addresses, which get http://.
 */
export function directAddress(text: string): string | undefined {
  const typed = text.trim();
  if (!typed || /\s/.test(typed)) return undefined;
  if (SCHEMES.test(typed)) return URL.canParse(queryText(typed)) ? typed : undefined;
  const [, host = '', port, rest = ''] = /^(\[[^\]]*\]|[^/?#:]+)(?::(\d{1,5}))?([/?#].*)?$/.exec(typed) ?? [];
  if (!LOOPBACK.test(host) && !IPV4.test(host) && !DOTTED_NAME.test(host)) return undefined;
  const address = `${LOOPBACK.test(host) ? 'http' : 'https'}://${host}${port ? `:${port}` : ''}${rest}`;
  // A port past 65535 is no address: the text is searched for.
  return URL.canParse(address) ? address : undefined;
}

/** Whether a match's address is one the tab can simply be sent to. */
export const opensDirectly = (url: string | undefined): url is string => url !== undefined && SCHEMES.test(url);
