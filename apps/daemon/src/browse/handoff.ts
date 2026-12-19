import {randomUUID} from 'node:crypto';

export interface HandoffPage {
  targetId: string;
  closed?: boolean;
  url(): string;
  bringToFront(): Promise<unknown>;
  inWorld<T>(fn: (...args: never[]) => unknown, arg?: unknown): Promise<T>;
}
export interface Labels {title: string; continue: string; stop: string}

/** The card's words by language (25). */
export const HANDOFF_LABELS: Readonly<Record<string, Labels>> = {
  en: {title: 'Aux needs you', continue: 'Continue', stop: 'Stop'},
  es: {title: 'Aux te necesita', continue: 'Continuar', stop: 'Detener'},
  fr: {title: 'Aux a besoin de vous', continue: 'Continuer', stop: 'Arrêter'},
  de: {title: 'Aux braucht dich', continue: 'Weiter', stop: 'Stoppen'},
  'pt-BR': {title: 'O Aux precisa de você', continue: 'Continuar', stop: 'Parar'},
  it: {title: 'Aux ha bisogno di te', continue: 'Continua', stop: 'Interrompi'},
  ja: {title: 'Aux が対応を求めています', continue: '続行', stop: '停止'},
  ko: {title: 'Aux에서 확인이 필요합니다', continue: '계속', stop: '중지'},
  'zh-CN': {title: 'Aux 需要你处理', continue: '继续', stop: '停止'},
  'zh-TW': {title: 'Aux 需要你處理', continue: '繼續', stop: '停止'},
  ru: {title: 'Aux нужна ваша помощь', continue: 'Продолжить', stop: 'Остановить'},
  tr: {title: 'Aux size ihtiyaç duyuyor', continue: 'Devam et', stop: 'Durdur'},
  pl: {title: 'Aux potrzebuje Twojej pomocy', continue: 'Kontynuuj', stop: 'Zatrzymaj'},
  nl: {title: 'Aux heeft je nodig', continue: 'Doorgaan', stop: 'Stoppen'},
  vi: {title: 'Aux cần bạn', continue: 'Tiếp tục', stop: 'Dừng'},
  id: {title: 'Aux membutuhkan Anda', continue: 'Lanjutkan', stop: 'Hentikan'},
  uk: {title: 'Aux потрібна ваша допомога', continue: 'Продовжити', stop: 'Зупинити'},
  sv: {title: 'Aux behöver dig', continue: 'Fortsätt', stop: 'Stoppa'},
  da: {title: 'Aux har brug for dig', continue: 'Fortsæt', stop: 'Stop'},
  nb: {title: 'Aux trenger deg', continue: 'Fortsett', stop: 'Stopp'},
  fi: {title: 'Aux tarvitsee sinua', continue: 'Jatka', stop: 'Lopeta'},
  th: {title: 'Aux ต้องการให้คุณช่วย', continue: 'ดำเนินการต่อ', stop: 'หยุด'},
  cs: {title: 'Aux vás potřebuje', continue: 'Pokračovat', stop: 'Zastavit'},
  ar: {title: 'يحتاج Aux إلى مساعدتك', continue: 'متابعة', stop: 'إيقاف'},
  he: {title: 'Aux צריך אותך', continue: 'המשך', stop: 'עצור'},
};
const LOCALE_ALIASES: Readonly<Record<string, string>> = {iw: 'he', in: 'id', no: 'nb', nn: 'nb'};
const RTL_BASES = new Set(['ar', 'he']);

function parseLanguageTag(language: string | undefined): {base: string; rest: string[]; normalized: string} {
  const [rawBase = 'en', ...rest] = String(language ?? 'en').replaceAll('_', '-').toLowerCase().split('-');
  const base = LOCALE_ALIASES[rawBase] ?? rawBase;
  return {base, rest, normalized: [base, ...rest].filter(Boolean).join('-')};
}

/** Whether a BCP 47 UI language tag is rendered right-to-left (Arabic, Hebrew, legacy `iw`). */
export function isRtlLanguage(language: string | undefined): boolean {
  return RTL_BASES.has(parseLanguageTag(language).base);
}

/** Exact language+region first (normalizing legacy `iw`→`he`, `in`→`id`, `no`/`nn`→`nb`), then Traditional Chinese
 *  (`zh-TW`) / Simplified Chinese (`zh-CN`), Portuguese (`pt-BR`), base language, then English. */
export function labelsFor(language: string | undefined, table: Readonly<Record<string, Labels>> = HANDOFF_LABELS): Labels {
  const {base, rest, normalized} = parseLanguageTag(language);
  const exact = Object.keys(table).find(key => key.toLowerCase() === normalized);
  if (exact) return table[exact]!;
  if (base === 'zh') return table[rest.some(part => ['hant', 'tw', 'hk', 'mo'].includes(part)) ? 'zh-TW' : 'zh-CN'] ?? table.en!;
  if (base === 'pt') return table['pt-BR'] ?? table.en!;
  return table[base] ?? table.en!;
}

export const DEFAULT_MESSAGE = 'Finish this step, then click Continue.';
export const STOP_ANSWER = 'The user chose Stop on the handoff. Stop this task and say what was left.';
const POLL_MS = 400, FAILED_READS = 10, DEFAULT_TIMEOUT_MS = 600_000, MIN_TIMEOUT_MS = 5000;

type CardState = {token: string; host: HTMLElement; answer: string | null; baseline: string};
/** In the isolated world: draws the card (again after a navigation), or answers that it is already there. */
export function drawCard(_script: unknown, {token, message, labels, dir}: {token: string; message: string; labels: Labels; dir?: 'ltr' | 'rtl'}): string {
  const holder = globalThis as unknown as {__auxHandoff?: CardState};
  const current = holder.__auxHandoff;
  if (current?.token === token && document.documentElement.contains(current.host)) return 'shown';
  current?.host.remove();
  const direction = dir === 'rtl' ? 'rtl' : 'ltr';
  const host = document.createElement('aux-handoff');
  // Position styles as important, so the page's CSS can't move the card under the next click.
  for (const [name, value] of [['position', 'fixed'], ['left', '50%'], ['bottom', '24px'], ['transform', 'translateX(-50%)'], ['z-index', '2147483647'], ['display', 'block'],
    ['opacity', '1'], ['visibility', 'visible'], ['pointer-events', 'auto'], ['margin', '0'], ['inset', 'auto auto 24px 50%']]) host.style.setProperty(name!, value!, 'important');
  const root = host.attachShadow({mode: 'closed'});
  const css = [
    `.card{font:14px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1d1d1f;background:#fff;border:1px solid rgba(0,0,0,.12);border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.18);padding:14px 16px;width:min(420px,calc(100vw - 32px));box-sizing:border-box;direction:${direction};unicode-bidi:isolate}`,
    'strong{display:block;font-size:15px;margin-bottom:4px}p{margin:0 0 12px;white-space:pre-wrap;unicode-bidi:plaintext}',
    '.row{display:flex;gap:8px;justify-content:flex-end}',
    'button{font:inherit;border-radius:8px;padding:6px 14px;cursor:pointer;border:1px solid rgba(0,0,0,.15);background:#f5f5f7;color:inherit}',
    'button.go{background:#1d1d1f;color:#fff;border-color:#1d1d1f}',
    '@media (prefers-color-scheme:dark){.card{background:#1d1d1f;color:#f5f5f7;border-color:rgba(255,255,255,.15)}button{background:#2c2c2e;border-color:rgba(255,255,255,.15)}button.go{background:#f5f5f7;color:#1d1d1f}}',
  ].join('\n');
  let styled = false;
  try {
    if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in root) {
      const sheet = new CSSStyleSheet();
      if (typeof sheet.replaceSync === 'function') {
        sheet.replaceSync(css);
        root.adoptedStyleSheets = [sheet];
        styled = true;
      }
    }
  } catch {}
  if (!styled) {
    const style = document.createElement('style');
    style.textContent = css;
    root.append(style);
  }
  const card = document.createElement('div');
  card.className = 'card';
  card.setAttribute('role', 'dialog');
  card.setAttribute('dir', direction);
  card.setAttribute('aria-label', labels.title);
  const heading = document.createElement('strong');
  heading.textContent = labels.title;
  const body = document.createElement('p');
  body.textContent = message;
  const row = document.createElement('div');
  row.className = 'row';
  const stopBtn = document.createElement('button');
  stopBtn.type = 'button';
  stopBtn.setAttribute('data-answer', 'stop');
  stopBtn.textContent = labels.stop;
  const continueBtn = document.createElement('button');
  continueBtn.type = 'button';
  continueBtn.className = 'go';
  continueBtn.setAttribute('data-answer', 'continue');
  continueBtn.textContent = labels.continue;
  row.append(stopBtn, continueBtn);
  card.append(heading, body, row);
  root.append(card);
  document.documentElement.appendChild(host);
  const looks = () => {
    const out: string[] = [];
    for (let at: Element | null = host; at; at = at.parentElement) {
      const style = getComputedStyle(at);
      out.push(`${style.opacity}|${style.transform}|${style.visibility}`);
    }
    return out.join('\n');
  };
  const shownAt = (x: number, y: number) => {
    let opacity = 1;
    for (let at: Element | null = host; at; at = at.parentElement) opacity *= Number(getComputedStyle(at).opacity) || 0;
    const box = host.getBoundingClientRect(), card = root.querySelector('.card') as HTMLElement;
    return opacity >= 0.9 && getComputedStyle(host).visibility === 'visible' && document.elementFromPoint(x, y) === host
      && box.width >= card.offsetWidth * 0.9 && box.height >= card.offsetHeight * 0.9;
  };
  const state: CardState = {token, host, answer: null, baseline: looks()};
  root.addEventListener('click', event => {
    const button = (event.target as Element | null)?.closest?.('button');
    if (!event.isTrusted || !button || (looks() !== state.baseline && !shownAt((event as MouseEvent).clientX, (event as MouseEvent).clientY))) return;
    state.answer = button.getAttribute('data-answer');
  }, true);
  holder.__auxHandoff = state;
  return 'drawn';
}
/** In the isolated world: the card's answer, or that it is gone (a navigation made a new world). */
export function readCard(_script: unknown, {token}: {token: string}): {missing?: boolean; answer?: string | null} {
  const state = (globalThis as unknown as {__auxHandoff?: CardState}).__auxHandoff;
  if (!state || state.token !== token || !document.documentElement.contains(state.host)) return {missing: true};
  return {answer: state.answer};
}
export function removeCard(_script: unknown, {token}: {token: string}): boolean {
  const holder = globalThis as unknown as {__auxHandoff?: CardState};
  if (holder.__auxHandoff?.token !== token) return false;
  holder.__auxHandoff.host.remove();
  delete holder.__auxHandoff;
  return true;
}
const languageOf = (_script: unknown) => (globalThis as unknown as {navigator?: {language?: string}}).navigator?.language ?? 'en';

export interface HandoffHost {
  currentPage(): HandoffPage | null;
  /** The step's clock stopped while the person answers. */
  hold<T>(work: () => Promise<T>): Promise<T>;
  /** The running step's signal. */
  signal(): AbortSignal | undefined;
  /** A notification requiring interaction, when Aux can show one. */
  notify?(title: string, message: string): Promise<unknown>;
  sleep?(ms: number): Promise<void>;
}

/** The REPL's `handoff`. */
export function createHandoff(host: HandoffHost) {
  const sleep = host.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  return async (message?: unknown, options: {page?: HandoffPage; timeoutMs?: number} = {}): Promise<{continued: true; url: string}> => {
    const page = options.page ?? host.currentPage();
    if (!page) throw new Error('No page is attached. Use attachBrowserTab(targetId) or openTab(url).');
    const text = typeof message === 'string' && message.trim() ? message : DEFAULT_MESSAGE;
    const timeoutMs = Math.max(MIN_TIMEOUT_MS, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS), token = randomUUID(), signal = host.signal();
    const language = await page.inWorld<string>(languageOf).catch(() => 'en');
    const labels = labelsFor(language), dir = isRtlLanguage(language) ? 'rtl' : 'ltr';
    const draw = () => page.inWorld<string>(drawCard as never, {token, message: text, labels, dir});
    return host.hold(async () => {
      try {
        await page.bringToFront().catch(() => undefined);
        await draw();
        void host.notify?.(labels.title, text)?.catch(() => undefined);
        const ends = Date.now() + timeoutMs;
        for (let failures = 0; ;) {
          if (signal?.aborted) throw new Error(typeof signal.reason === 'string' ? signal.reason : 'The handoff was stopped.');
          if (page.closed) throw new Error('The tab closed during the handoff.');
          if (Date.now() >= ends) throw new Error(`No one answered the handoff within ${Math.round(timeoutMs / 1000)} s.`);
          await sleep(POLL_MS);
          let read: {missing?: boolean; answer?: string | null};
          try {
            read = await page.inWorld(readCard as never, {token});
            failures = 0;
          } catch {
            if (page.closed) throw new Error('The tab closed during the handoff.');
            if (++failures >= FAILED_READS) throw new Error('The tab stopped answering during the handoff.');
            continue;
          }
          // A navigation (a login redirect) took the card with it: drawn again.
          if (read.missing) await draw().catch(() => undefined);
          else if (read.answer === 'continue') return {continued: true as const, url: page.url()};
          else if (read.answer === 'stop') throw new Error(STOP_ANSWER);
        }
      } finally {
        if (!page.closed) await page.inWorld(removeCard as never, {token}).catch(() => undefined);
      }
    });
  };
}
