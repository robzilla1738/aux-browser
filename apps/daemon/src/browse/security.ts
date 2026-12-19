
export interface Probe {title: string; text: string; length: number; scripts: string[]; frames: string[]; present: string[]; visible: string[]}
export type Kind = 'non-interactive' | 'interactive' | 'block';
export interface Finding {vendor: string; kind: Kind; signal: string}

/** The challenge elements the probe looks for. */
export const CHALLENGE_SELECTORS = ['#challenge-form', '#challenge-stage', '#cf-challenge-running', '.cf-turnstile', '#turnstile-wrapper', '#cf-error-details', '#px-captcha', '#px-block',
  '.sec-if-cpt-container', '#sec-cpt-if', '#captcha-container', '#aws-waf-token', '.g-recaptcha', '#recaptcha', '.h-captcha', '#main-iframe', '.ddc-container'];

/** In the isolated world: what the classifier reads of the page. */
export function probePage(_script: unknown, selectors: string[]): Probe {
  const body = document.body, text = (body as HTMLElement | null)?.innerText ?? body?.textContent ?? '';
  const visible = (element: Element) => {
    const style = getComputedStyle(element), box = element.getBoundingClientRect?.();
    return style.display !== 'none' && style.visibility !== 'hidden' && (!box || box.width > 0 || box.height > 0);
  };
  const present = selectors.filter(selector => document.querySelector(selector));
  return {title: document.title, text: text.slice(0, 3000), length: text.length, scripts: [...document.scripts].map(script => script.src).filter(Boolean).slice(0, 50),
    frames: [...document.querySelectorAll('iframe')].map(frame => frame.src).filter(Boolean), present, visible: present.filter(selector => visible(document.querySelector(selector)!))};
}

type Rule = {kind: Kind; signal: string; test(probe: Probe): boolean};
const any = (list: string[], pattern: RegExp) => list.some(item => pattern.test(item));
const SHORT = 2000;
/** Each vendor's signs, most specific first: a block, then a check that needs a person, then an automatic one. */
const VENDORS: {vendor: string; rules: Rule[]}[] = [
  {vendor: 'Cloudflare', rules: [
    {kind: 'block', signal: 'Cloudflare block page', test: p => /Attention Required! \| Cloudflare/i.test(p.title) || (p.length < SHORT && ((/you have been blocked/i.test(p.text) && /cloudflare/i.test(p.text)) || (/error code:?\s*10(0\d|20)\b/i.test(p.text) && /cloudflare/i.test(p.text))))},
    {kind: 'interactive', signal: 'Turnstile widget', test: p => p.visible.includes('.cf-turnstile') || p.visible.includes('#turnstile-wrapper') || any(p.frames, /challenges\.cloudflare\.com\/.*turnstile/i)},
    {kind: 'non-interactive', signal: '"Just a moment" check', test: p => /^just a moment/i.test(p.title) || p.present.includes('#challenge-form') || p.present.includes('#cf-challenge-running')
      || (any(p.scripts, /\/cdn-cgi\/challenge-platform\//) && p.length < SHORT)},
  ]},
  {vendor: 'HUMAN/PerimeterX', rules: [
    {kind: 'block', signal: 'PerimeterX block page', test: p => p.present.includes('#px-block')},
    {kind: 'interactive', signal: '"Press and hold" challenge', test: p => p.present.includes('#px-captcha') || (any(p.scripts, /perimeterx\.net|px-cdn\.net|px-cloud\.net|captcha\.px-/i) && /press (and|&) hold/i.test(p.text))},
  ]},
  {vendor: 'DataDome', rules: [
    {kind: 'block', signal: 'DataDome block', test: p => any(p.frames, /captcha-delivery\.com\/.*[?&]t=bv/i)},
    {kind: 'interactive', signal: 'DataDome challenge', test: p => any(p.frames, /captcha-delivery\.com/i) || p.present.includes('.ddc-container')},
  ]},
  {vendor: 'Akamai', rules: [
    {kind: 'block', signal: 'Akamai "Access Denied" with a reference', test: p => /access denied/i.test(p.title) && /Reference #\s*[\d.a-f]+/i.test(p.text) && p.length < SHORT},
    {kind: 'interactive', signal: 'Akamai challenge', test: p => p.visible.includes('.sec-if-cpt-container') || p.visible.includes('#sec-cpt-if')},
    {kind: 'non-interactive', signal: 'Akamai automatic check', test: p => any(p.scripts, /\/_sec\/cp_challenge\//) || p.present.includes('.sec-if-cpt-container')},
  ]},
  {vendor: 'Imperva', rules: [
    {kind: 'block', signal: 'Imperva incident page', test: p => /Incapsula incident ID|Request unsuccessful\. Incapsula/i.test(p.text)},
    {kind: 'interactive', signal: 'Imperva challenge', test: p => p.present.includes('#main-iframe') && any(p.frames, /_Incapsula_Resource/i)},
    {kind: 'non-interactive', signal: 'Imperva automatic check', test: p => any(p.scripts, /_Incapsula_Resource/i) && p.length < SHORT},
  ]},
  {vendor: 'AWS WAF', rules: [
    {kind: 'block', signal: 'AWS WAF block', test: p => /403 ERROR/i.test(p.title) && /Request blocked/i.test(p.text) && /cloudfront/i.test(p.text)},
    {kind: 'interactive', signal: 'AWS WAF captcha', test: p => p.visible.includes('#captcha-container') && any(p.scripts, /awswaf\.com|captcha\.awswaf/i)},
    {kind: 'non-interactive', signal: 'AWS WAF challenge', test: p => any(p.scripts, /token\.awswaf\.com|\/challenge\.js/i) && p.length < SHORT},
  ]},
  {vendor: 'reCAPTCHA', rules: [
    {kind: 'interactive', signal: 'reCAPTCHA widget', test: p => p.visible.includes('.g-recaptcha') || p.visible.includes('#recaptcha') || any(p.frames, /(google\.com|recaptcha\.net)\/recaptcha\/.*anchor/i)},
  ]},
  {vendor: 'hCaptcha', rules: [
    {kind: 'interactive', signal: 'hCaptcha widget', test: p => p.visible.includes('.h-captcha') || any(p.frames, /hcaptcha\.com\/captcha/i)},
  ]},
  // Generic pages only when they are short, so an article about bots is not one.
  {vendor: 'the site', rules: [
    {kind: 'block', signal: '"access denied" page', test: p => p.length < SHORT && /\b(access denied|403 forbidden|you have been blocked|request blocked)\b/i.test(`${p.title}\n${p.text}`)},
    {kind: 'interactive', signal: '"verify you are human" page', test: p => p.length < SHORT && /verify (that )?you are (a )?human|are you a robot|press (and|&) hold|complete the security check/i.test(`${p.title}\n${p.text}`)},
  ]},
];

export function classify(probe: Probe): Finding | undefined {
  for (const {vendor, rules} of VENDORS) for (const rule of rules) if (rule.test(probe)) return {vendor, kind: rule.kind, signal: rule.signal};
  return undefined;
}

const blocked = (origin: string, found: Finding) =>
  `Blocked: ${origin} refused the visit (${found.vendor}, ${found.signal}). Wait about a minute and try it once more; if it is still blocked, stop or tell the user. Don't reload it again and again: that makes a block worse.`;

export interface CheckedPage {url(): string; inWorld<T>(fn: (...args: never[]) => unknown, arg?: unknown): Promise<T>}
const WATCH_MS = 15_000, WATCH_EVERY_MS = 750;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The report line for the page, if it shows a check or a block; an automatic check is watched up to 15 s, never past a Stop. */
export async function securityLine(page: CheckedPage, {signal, wait = sleep, now = Date.now}: {signal?: AbortSignal | undefined; wait?: (ms: number) => Promise<unknown>; now?: () => number} = {}): Promise<string | undefined> {
  const look = async () => classify(await page.inWorld<Probe>(probePage as never, CHALLENGE_SELECTORS));
  let found = await look();
  if (!found) return undefined;
  const address = (() => {
    try {
      return new URL(page.url());
    } catch {
      return undefined;
    }
  })(), origin = address?.origin ?? page.url(), host = address?.host ?? page.url();
  const possessive = found.vendor === 'the site' ? "the site's" : `${found.vendor}'s`;
  if (found.kind === 'block') return blocked(origin, found);
  const started = now();
  let waited = 0;
  if (found.kind === 'non-interactive') {
    while (now() - started < WATCH_MS && !signal?.aborted) {
      await wait(WATCH_EVERY_MS);
      const again = await look().catch(() => found);
      if (!again) return `Security check: ${possessive} automatic check on ${origin} cleared after ${Math.max(1, Math.round((now() - started) / 1000))} s.`;
      found = again;
      if (found.kind === 'block') return blocked(origin, found);
    }
    waited = Math.round((now() - started) / 1000);
  }
  return `Security check: ${found.vendor} on ${origin} is waiting for an answer (${found.signal}${waited ? `, still there after ${waited} s` : ''}). Call handoff("Complete the security check on ${host}, then click Continue") and verify the page afterwards.`;
}
