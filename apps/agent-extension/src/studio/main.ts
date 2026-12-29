import {adjustment, scales} from './adjustments.ts';
import {fonts, initial, type Style} from './model.ts';
import {browser, sameStyle, studio} from './storage.ts';
import {cancelPick} from './pick.ts';
import {moveRows} from '../kit/list-motion.ts';
import {t} from '../strings/t.ts';
import {writePage} from './text.ts';

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => el<HTMLInputElement>(id);
const button = (id: string) => el<HTMLButtonElement>(id);
const code = (id: string) => el<HTMLTextAreaElement>(id);
const [tabNumber, expectedOrigin] = location.hash.slice(1).split('@');
const target = {tabId: Number(tabNumber)};
const say = (text: string, error = false) => {
  el('status').textContent = text;
  el('status').dataset.error = String(error);
};
const warn = (e: unknown) => say(e instanceof Error ? e.message : String(e), true);
function action(label: string, run: () => void, glyph?: string) {
  const item = document.createElement('button');
  if (glyph) {
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.append(document.createElementNS(icon.namespaceURI, 'path'));
    icon.firstElementChild!.setAttribute('d', glyph);
    item.append(icon);
    item.title = label;
  } else item.textContent = label;
  item.onclick = run;
  return item;
}
// Lucide's eye, eye-off and x.
const glyphs = {
  shown: 'M2.1 12.3a1 1 0 0 1 0-.7 10.8 10.8 0 0 1 19.8 0 1 1 0 0 1 0 .7 10.8 10.8 0 0 1-19.8 0M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6',
  hidden: 'M10.7 5.1A10.7 10.7 0 0 1 21.9 11.7a1 1 0 0 1 0 .7 10.7 10.7 0 0 1-1.4 2.5M14.1 14.2a3 3 0 0 1-4.2-4.2M17.5 17.5a10.8 10.8 0 0 1-15.4-5.1 1 1 0 0 1 0-.7 10.8 10.8 0 0 1 4.4-5.2M2 2l20 20',
  remove: 'M18 6 6 18M6 6l12 12',
};

async function scriptsAllowed() {
  try {
    if (!browser.userScripts) return false;
    await browser.userScripts.getScripts({ids: ['aux-studio-probe']});
    return true;
  } catch { return false; }
}

async function open() {
  const tab = await browser.tabs.get(target.tabId).catch(() => undefined);
  const url = URL.parse(tab?.url ?? '');
  if (!url || !['https:', 'http:'].includes(url.protocol)) throw new Error(t('Open Site Studio from a website.'));
  if (expectedOrigin && url.origin !== decodeURIComponent(expectedOrigin)) throw new Error(t('This tab changed sites. Reopen Site Studio.'));
  const store = studio(url, target.tabId);
  el('site').title = el('site').textContent = url.host;
  // The site's own icon, once it is there to draw.
  const icon = new Image();
  icon.alt = '';
  icon.onload = () => el('mark').replaceChildren(icon);
  icon.src = browser.runtime.getURL('_favicon/?size=32&pageUrl=' + encodeURIComponent(url.href));
  let state = await store.read();
  document.body.inert = false;
  let saved = state;
  const undo: Style[] = [];
  // The steps that lead to `saved`, for a save that fails.
  let savedUndo: Style[] = [];
  let revision = 0;
  let queue = Promise.resolve();
  const paint: (() => void)[] = [];
  let preview: ReturnType<typeof store.beginPreview> | undefined;
  let start: Style | undefined;
  function endPreview() {
    start = undefined;
    preview?.close();
    preview = undefined;
  }
  let picking: AbortController | undefined;
  let dirty = false;
  let detached = false;
  let conflict: Style | undefined;
  let saving = false;
  const pending = () => dirty || saving || !sameStyle(state, saved);
  const originalAppearance = () => ({
    ...initial, hidden: state.hidden, enabled: state.enabled, css: state.css, javascript: state.javascript,
  });
  const controls = () => {
    const blocked = detached || !!conflict;
    el('detached').hidden = !detached;
    el('conflict').hidden = !conflict;
    el('design').inert = el('hide').inert = blocked;
    input('enabled').disabled = blocked;
    for (const id of ['apply', 'reload', 'permission']) button(id).disabled = blocked;
    button('undo').disabled = blocked || !undo.length;
    button('reset').disabled = blocked || sameStyle(state, initial);
    button('resetStyle').disabled = sameStyle(state, originalAppearance());
    button('mine').disabled = detached;
    for (const id of ['css', 'javascript']) code(id).readOnly = blocked;
  };
  const refresh = () => {
    input('enabled').checked = state.enabled;
    controls();
    button('pick').disabled = !state.enabled;
    el('intro').hidden = !!state.hidden.length;
    const rows = el('hiddenList');
    const focused = [...rows.querySelectorAll('button')].indexOf(document.activeElement as HTMLButtonElement);
    moveRows(rows, () => rows.replaceChildren(...state.hidden.map((rule, i) => {
      const item = document.createElement('div');
      item.className = 'rule';
      item.dataset.key = JSON.stringify([rule.frame, rule.hosts, rule.selector, rule.path, rule.page]);
      const summary = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = rule.label;
      const detail = document.createElement('p');
      const scope = rule.count > 1 ? t('Similar items ({1})', rule.count) : t('One element');
      const frame = rule.frame ? new URL(rule.frame).host + (rule.path ?? '') : undefined;
      detail.textContent = [scope, rule.page ?? rule.path ?? t('Entire site'), frame].filter(Boolean).join(' · ');
      detail.title = detail.textContent;
      summary.append(name, detail);
      summary.title = [...(rule.hosts ?? []), rule.selector].join(' → ');
      const toggle = action(rule.paused ? t('Hide') : t('Show'), () =>
        change({hidden: state.hidden.with(i, {...rule, paused: !rule.paused})}), rule.paused ? glyphs.shown : glyphs.hidden);
      const remove = action(t('Remove'), () => change({hidden: state.hidden.filter((_, index) => index !== i)}), glyphs.remove);
      item.dataset.paused = String(!!rule.paused);
      toggle.setAttribute('aria-label', rule.paused ? t('Hide {1}', rule.label) : t('Show {1}', rule.label));
      remove.setAttribute('aria-label', t('Remove rule for {1}', rule.label));
      item.append(summary, toggle, remove);
      return item;
    })));
    // Two buttons a row: the same one again, or the row that took its place.
    if (focused >= 0) {
      const buttons = rows.querySelectorAll<HTMLButtonElement>('.rule:not([inert]) button');
      (buttons[Math.min(focused, buttons.length - 2 + focused % 2)] ?? button('pick')).focus();
    }
    if (!dirty) {
      code('css').value = state.css;
      code('javascript').value = state.javascript;
    }
    for (const update of paint) update();
  };
  function reconcile(latest: Style) {
    if (sameStyle(latest, saved)) {
      conflict = undefined;
      controls();
      return;
    }
    cancelDrag();
    // Do not let undo or an unsubmitted draft replace another editor's work.
    if (dirty || !sameStyle(state, saved)) {
      conflict = latest;
      stop();
      controls();
      say(t('Changes in another window'));
      return;
    }
    undo.length = 0;
    savedUndo = [];
    saved = state = latest;
    refresh();
    say(t('Updated from another window'));
  }
  function persist() {
    const drag = preview;
    preview = undefined;
    if (detached || conflict) return drag?.close();
    const version = ++revision;
    const snapshot = state;
    const steps = [...undo];
    say(t('Saving…'));
    saving = true;
    queue = queue.then(async () => {
      if (version !== revision || conflict) return;
      const reload = snapshot.javascript !== saved.javascript || (snapshot.enabled !== saved.enabled && !!snapshot.javascript);
      const latest = await store.save(snapshot, saved);
      if (latest) return reconcile(latest);
      saved = snapshot;
      savedUndo = steps;
      if (version !== revision) return;
      if (dirty) say(t('Unsaved code'));
      else if (reload) say(t('Reload to update scripts'));
      else if (sameStyle(snapshot, initial)) say(t('Site restored'));
      else say(snapshot.enabled ? t('Saved on this Mac') : t('Paused'));
    }).catch(error => {
      if (version !== revision) return;
      dirty ||= snapshot.css !== saved.css || snapshot.javascript !== saved.javascript;
      if (state === snapshot && !detached) {
        state = saved;
        undo.splice(0, undo.length, ...savedUndo);
        refresh();
      }
      warn(error);
    }).finally(() => {
      drag?.close();
      if (version === revision) saving = false;
    });
  }
  function change(patch: Partial<Style>) {
    const next = {...state, ...patch};
    if (sameStyle(next, state)) {
      say(t('No changes'));
      return;
    }
    undo.push(state);
    state = next;
    refresh();
    persist();
  }
  button('latest').onclick = () => {
    if (!conflict) return;
    dirty = false;
    saved = state = conflict;
    conflict = undefined;
    undo.length = 0;
    savedUndo = [];
    refresh();
    say(t('Using saved settings'));
  };
  button('mine').onclick = () => {
    if (!conflict || detached) return;
    saved = conflict;
    conflict = undefined;
    if (dirty) state = {...state, css: code('css').value, javascript: code('javascript').value};
    dirty = false;
    undo.splice(0, undo.length, saved);
    savedUndo = [];
    refresh();
    persist();
  };
  // Storage also notifies the writer. Compare only after our own write settles.
  function sync() {
    void queue.then(async () => {
      if (saving) return;
      const latest = await store.read();
      if (!saving) reconcile(latest);
    }).catch(warn);
  }
  store.watch(sync);
  input('enabled').onchange = () => change({enabled: input('enabled').checked});
  button('undo').onclick = () => {
    const previous = undo.pop();
    if (!previous) return;
    state = previous;
    refresh();
    persist();
  };
  const dialog = document.querySelector('dialog')!;
  button('reset').onclick = () => {
    dialog.returnValue = '';
    el('resetDetail').textContent = t('Show hidden elements and clear styles and saved code for {1}? You can undo this in Site Studio.', url.host) +
      (dirty ? ' ' + t('Your code draft will stay open.') : '');
    dialog.showModal();
  };
  dialog.onclose = () => {
    if (dialog.returnValue === 'reset' && !button('reset').disabled) change(initial);
  };
  const tabs = [...document.querySelectorAll<HTMLButtonElement>('nav button')];
  tabs.forEach((item, at) => {
    item.onclick = () => {
      const from = tabs.findIndex(node => node.ariaPressed === 'true');
      if (from === at) return;
      const main = document.querySelector('main')!;
      const forward = document.documentElement.dir === 'rtl' ? -1 : 1;
      main.dataset.from = tabs[from]!.dataset.page;
      main.style.setProperty('--aux-from', String(Math.sign(at - from) * forward));
      main.scrollTop = 0;
      main.querySelectorAll('section').forEach(section => {section.hidden = section.id !== item.dataset.page;});
      for (const node of tabs) node.ariaPressed = String(node === item);
    };
  });

  function finishDrag(cancel: boolean) {
    if (!start) return;
    const before = start;
    start = undefined;
    if (cancel || sameStyle(before, state)) {
      endPreview();
      state = before;
      for (const update of paint) update();
      return;
    }
    undo.push(before);
    controls();
    persist();
  }
  const drags: (() => void)[] = [];
  function cancelDrag() {
    for (const cancel of drags) cancel();
    finishDrag(true);
  }
  for (const scale of scales) {
    const {key} = scale;
    const {row, paint: update, cancel} = adjustment(scale, {
      preview(value) {
        if (detached || conflict || value === state[key]) return;
        start ??= state;
        preview ??= store.beginPreview();
        state = {...state, [key]: value};
        preview.update(state);
      },
      finish: finishDrag,
      reset: () => change({[key]: initial[key]}),
    });
    drags.push(cancel);
    paint.push(() => update(state[key]));
    el(key === 'size' || key === 'spacing' ? 'type' : 'filters').append(row);
  }
  const font = el<HTMLSelectElement>('font');
  font.onchange = () => change({font: font.value as keyof typeof fonts});
  paint.push(() => {font.value = state.font;});
  for (const [key, name, fallback] of [['background', t('Paper'), '#ffffff'], ['text', t('Ink'), '#18191c'], ['accent', t('Links'), '#265dd9']] as const) {
    const row = document.createElement('div');
    row.className = 'swatch card';
    const label = document.createElement('label');
    label.htmlFor = key;
    label.textContent = name;
    const color = document.createElement('input');
    color.type = 'color';
    color.id = key;
    color.onchange = () => change({[key]: color.value});
    const reset = action(t('Reset'), () => change({[key]: ''}));
    reset.setAttribute('aria-label', t('Reset {1} color', name));
    color.setAttribute('aria-label', t('{1} color', name));
    paint.push(() => {
      color.value = state[key] || fallback;
      reset.disabled = !state[key];
      reset.textContent = state[key] ? t('Reset') : t('Auto');
      color.title = state[key] || t('Use site color');
    });
    row.append(color, label, reset);
    el('colors').append(row);
  }
  button('resetStyle').onclick = () => change(originalAppearance());
  function stop() {
    cancelDrag();
    endPreview();
    if (!picking) return;
    picking.abort();
    void browser.scripting.executeScript({target, func: cancelPick, injectImmediately: true}).catch(() => {});
  }
  window.addEventListener('pagehide', stop);
  function attach(active: boolean) {
    const wasDetached = detached;
    detached = !active;
    controls();
    if (detached) stop();
    else if (wasDetached && !sameStyle(state, saved)) persist();
  }
  browser.tabs.onRemoved.addListener(id => {
    if (id !== target.tabId) return;
    if (!pending()) return window.close();
    attach(false);
    el('detached').textContent = t('The original tab closed. Copy any unsaved code before closing Site Studio.');
  });
  browser.tabs.onUpdated.addListener((id, info) => {
    if (id === target.tabId && info.url) attach(new URL(info.url).origin === url.origin);
  });
  button('pick').onclick = async () => {
    if (picking) return stop();
    const caption = button('pick').querySelector('span')!;
    picking = new AbortController();
    const {signal} = picking;
    caption.textContent = t('Cancel selection');
    try {
      const editor = await browser.windows.getCurrent();
      const current = await store.page();
      if (signal.aborted) return;
      await browser.tabs.update(target.tabId, {active: true});
      if (signal.aborted) return;
      await browser.windows.update(current.windowId, {focused: true});
      if (signal.aborted) return;
      say(t('Pick on the page · Esc to cancel'));
      await browser.scripting.executeScript({target, files: ['aux-content/picker.js'], injectImmediately: true});
      if (signal.aborted) return;
      const [choice] = await browser.scripting.executeScript({
        target, args: [url.origin], injectImmediately: true,
        func: (origin: string) => (globalThis as typeof globalThis & {
          auxStudioPick: typeof import('./pick.ts').pickElement;
        }).auxStudioPick(origin),
      });
      await browser.windows.update(editor.id, {focused: true});
      if (signal.aborted || !choice?.result) return say(t('Selection cancelled'));
      await store.page();
      if (signal.aborted || conflict || detached) return;
      const {pathname, ...picked} = choice.result;
      const path = document.querySelector<HTMLInputElement>('input[name=scope]:checked')!.value === 'path' ? pathname : undefined;
      const rule = {...picked, path};
      const rest = state.hidden.filter(r => r.frame || r.hosts || r.selector !== rule.selector || r.path !== path);
      change({hidden: [rule, ...rest]});
    } catch (error) {warn(error);}
    finally {
      if (signal.aborted && !conflict) say(t('Selection cancelled'));
      picking = undefined;
      caption.textContent = t('Pick an element');
    }
  };
  for (const id of ['css', 'javascript']) code(id).oninput = () => {
    dirty = code('css').value !== state.css || code('javascript').value !== state.javascript;
    say(dirty ? t('Unsaved code') : t('No changes'));
  };
  button('apply').onclick = () => {
    dirty = false;
    change({css: code('css').value, javascript: code('javascript').value});
  };
  button('reload').onclick = async () => {
    try {
      await queue;
      await store.page();
      await browser.tabs.reload(target.tabId);
      say(t('Reloaded'));
    } catch (error) {warn(error);}
  };
  button('permission').onclick = async () => {
    try {
      const {enabled} = await browser.auxBrowserPreferences.commitCommand({kind: 'studioScripts', enabled: true});
      if (!enabled) throw new Error(t('User scripts are unavailable.'));
      button('permission').hidden = true;
      say(t('User scripts allowed. Save code to apply.'));
    } catch (error) {warn(error);}
  };
  window.addEventListener('beforeunload', e => {if (pending()) e.preventDefault();});
  document.addEventListener('keydown', e => {
    // Escape in the open list of typefaces closes that list.
    if (dialog.open || font.matches(':open') || e.defaultPrevented || e.isComposing) return;
    if (e.metaKey && !e.shiftKey && e.key === 'z' && !(e.target instanceof HTMLTextAreaElement)) {
      e.preventDefault();
      if (!start) button('undo').click();
    }
    if (e.key === 'Escape') picking ? stop() : window.close();
    if (e.metaKey && e.key === 's' && !el('code').hidden) {
      e.preventDefault();
      button('apply').click();
    }
  });
  refresh();
  say(state.enabled ? t('Changes save locally') : t('Paused'));
  sync();
  await store.page().catch(() => attach(false));
  button('permission').hidden = await scriptsAllowed();
}
writePage();
document.body.inert = true;
open().catch(error => {
  // Nothing works without a site. Leave only the reason readable.
  document.body.inert = false;
  for (const node of document.querySelectorAll<HTMLElement>('header, nav, main, footer button')) node.inert = true;
  warn(error);
});
