// Room for what a narrow chat page and Settings show, with real layout (happy-dom has none): Aux's previews over stand-ins
// in a headless Chrome for Testing. A live view never lies over the transcript beside a page narrowed by the side panel;
// the composer keeps the model's name while its row has room for it; the web search key leaves its label room.
// It needs Chrome for Testing: AUX_TEST_CHROME, or Playwright's newest.
import assert from 'node:assert/strict';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {findChrome, launchChrome} from './headless-chrome.mjs';

const APP = path.resolve(import.meta.dirname, '..');
const chrome = findChrome();

/** Text of the transcript that lies under a live view, in view: none. */
const COVERED = `(async () => {
  const list = document.querySelector('.chat-frame__transcript .chat-list');
  list.scrollTop = list.scrollHeight / 2;
  await new Promise(resolve => setTimeout(resolve, 300));
  const cards = [...document.querySelectorAll('.live-view')].map(card => card.getBoundingClientRect()).filter(rect => rect.width && rect.height);
  const view = document.querySelector('.chat-frame__transcript > .chat-conversation').getBoundingClientRect();
  const texts = [...document.querySelectorAll('.chat-frame__transcript .chat-turn *')].filter(node => !node.children.length && node.textContent.trim()).map(node => node.getBoundingClientRect());
  // What of each text the conversation shows: the part inside its scrolling view.
  const shown = texts.map(text => ({left: text.left, right: text.right, top: Math.max(text.top, view.top), bottom: Math.min(text.bottom, view.bottom)})).filter(text => text.right > text.left && text.bottom > text.top);
  return {cards: cards.length, covered: shown.filter(text => cards.some(card => text.right > card.left && text.left < card.right && text.bottom > card.top && text.top < card.bottom)).length};
})()`;
/** The model chip's name: how wide it shows, how wide it is, and the chip's tooltip. */
const MODEL_NAME = `(() => {
  const chip = document.querySelector('.composer-trigger--model');
  const name = chip.querySelector('.composer-trigger__label');
  return {shown: Math.round(name.getBoundingClientRect().width), full: name.scrollWidth, title: chip.title, row: Math.round(chip.closest('.composer-below').getBoundingClientRect().height)};
})()`;
const SEARCH_KEY = `(() => {
  const row = [...document.querySelectorAll('.settings-row')].find(each => each.querySelector('.settings-row__title')?.textContent === 'Web search key');
  return {row: row.getBoundingClientRect().width, label: row.querySelector('.settings-row__label').getBoundingClientRect().width};
})()`;

// The step can disappear between two tools. Its line must stay put even when
// the capture, transcript and approval card are sharing a short window.
const CAPTURE_LAYOUT = `(() => {
  const caption = document.querySelector('.mac-view__step');
  const original = caption.textContent;
  const bounds = selector => {
    const {x, y, width, height} = document.querySelector(selector).getBoundingClientRect();
    return [x, y, width, height];
  };
  const steps = ['', 'Reading the page', 'Reading the page\\n' + 'a long window title '.repeat(10), ''];
  const layouts = steps.map(step => {
    caption.textContent = step;
    return {
      line: caption.clientHeight,
      clipped: caption.scrollWidth > caption.clientWidth,
      rects: ['.chat-frame__transcript', '.mac-view .live-view__media', '.mac-view__stop', '.chat-frame__composer'].map(bounds),
    };
  });
  caption.textContent = original;
  return layouts;
})()`;

test('narrow pages keep the reply in view, the model named and the search key’s label wide', {skip: chrome ? false : 'no Chrome for Testing (set AUX_TEST_CHROME)', timeout: 180_000}, async t => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), 'aux-chat-room-vite-'));
  let vite, browser, server;
  try {
    const [{createServer: createVite}, {default: tailwindcss}] = await Promise.all([import('vite'), import('@tailwindcss/vite')]);
    vite = await createVite({configFile: false, root: APP, appType: 'mpa', logLevel: 'error', cacheDir, plugins: [tailwindcss()], server: {fs: {allow: [APP, realpathSync(path.join(APP, 'node_modules'))]}, middlewareMode: true, hmr: false, ws: false}});
    server = createServer(vite.middlewares);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await launchChrome(chrome, ['--window-size=1200,820'], 'aux-chat-room-');
    const {targetId} = await browser.send('Target.createTarget', {url: 'about:blank'});
    const {sessionId} = await browser.send('Target.attachToTarget', {targetId, flatten: true});
    const send = (method, params) => browser.send(method, params, sessionId);
    const read = async expression => (await send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true})).result.value;
    const waitForLayout = async ready => {
      // Drawn: what is measured is there and the layout has stopped changing.
      let last;
      for (let quiet = 0; quiet < 3; ) {
        t.signal.throwIfAborted();
        await new Promise(resolve => setTimeout(resolve, 200));
        const now = await read(`document.querySelector(${JSON.stringify(ready)}) ? document.body.scrollHeight + ':' + document.querySelectorAll('*').length : ''`);
        quiet = now && now === last ? quiet + 1 : 0;
        last = now;
      }
    };

    const open = async (page, width, ready) => {
      await send('Emulation.setDeviceMetricsOverride', {width, height: 820, deviceScaleFactor: 1, mobile: false});
      await send('Page.navigate', {url: `${origin}/${page}`});
      await waitForLayout(ready);
    };

    const checkCapture = async () => {
      const layouts = await read(CAPTURE_LAYOUT);
      if (layouts[2].line) assert.equal(layouts[2].clipped, true);
      for (const layout of layouts) {
        assert.equal(layout.line, layouts[0].line);
        assert.deepEqual(layout.rects, layouts[0].rects);
      }
    };

    // Both sources are live. Only the Mac capture appears, even minimized. Closing it hands back to the tab.
    await open('aux-chat-preview.html?frame=page&chat=10&composer=36', 660, '.mac-view__picture');
    await checkCapture();
    assert.deepEqual(await read(COVERED), {cards: 1, covered: 0});
    assert.equal(await read(`document.querySelectorAll('.tab-view').length`), 0);
    await read(`document.querySelector('.mac-view [aria-label="Minimize the live view"]').click()`);
    assert.deepEqual(await read(COVERED), {cards: 1, covered: 0});
    assert.equal(await read(`document.querySelectorAll('.mac-view[data-minimized]').length`), 1);
    await read(`document.querySelector('.mac-view [aria-label="Close the live view"]').click()`);
    assert.deepEqual(await read(COVERED), {cards: 1, covered: 0});
    assert.equal(await read(`document.querySelectorAll('.tab-view').length`), 1);

    // The approval and the Mac capture share the same short frame. At twice the
    // zoom the decision itself scrolls, independently of Stop and the transcript.
    const approval = await read(`[...document.querySelector('[aria-label="Composer state"]').options].find(option => option.textContent.includes('approval during Mac use')).value`);
    assert.ok(approval);
    await open(`aux-chat-preview.html?frame=panel&chat=10&composer=${approval}`, 400, '.suspension__top .suspension__detail');
    await read(`document.querySelector('.preview__bar').style.display = 'none'; document.querySelector('.preview__stage').style.width = '100%'`);
    for (const [width, height, scale, rtl = false] of [[320, 500, 1], [320, 500, 1, true], [380, 600, 1], [390, 500, 1], [880, 500, 1], [200, 300, 2]]) {
      await send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: scale, mobile: false});
      const layout = await read(`(async () => {
        await new Promise(requestAnimationFrame);
        const top = document.querySelector('.suspension__top');
        const card = top.parentElement;
        const grant = card.querySelector('.suspension__exact-words:last-child');
        grant.dataset.original ??= grant.textContent;
        grant.textContent = ${rtl} ? ' في مشروع الأطلس الطويل التجريبي' : grant.dataset.original;
        card.dir = ${rtl} ? 'rtl' : 'ltr';
        card.scrollTop = 0;
        const visible = node => {
          const r = node.getBoundingClientRect();
          return r.height > 0 && r.top >= 0 && r.bottom <= innerHeight && node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        };
        top.scrollTop = 0;
        const command = top.querySelector('.suspension__detail').getBoundingClientRect();
        const firstLine = command.top + 22 <= top.getBoundingClientRect().bottom + 1;
        top.focus();
        top.scrollTop = top.scrollHeight;
        const end = document.querySelector('.suspension__detail').getBoundingClientRect().bottom;
        const readToEnd = top.scrollTop > 0 && end <= top.getBoundingClientRect().bottom + 1;
        const choices = [...document.querySelectorAll('.suspension__choices button')];
        return {
          firstLine: firstLine || innerHeight < 500,
          scope: grant.scrollWidth <= grant.clientWidth + 1,
          room: document.querySelector('.chat-list').clientHeight > 0 && document.documentElement.scrollHeight === innerHeight,
          readToEnd,
          decisions: choices.map(button => { button.focus(); return visible(button); }),
          stop: visible(document.querySelector('.composer-waiting .composer-send')),
          expand: visible(document.querySelector('.mac-view [aria-haspopup="dialog"]')),
        };
      })()`);
      assert.deepEqual(layout, {firstLine: true, scope: true, room: true, readToEnd: true, decisions: [true, true], stop: true, expand: true});
      if (height === 500) await checkCapture();
    }

    // Enter twice must close the expanded capture without stopping the task.
    const keypress = async (key, windowsVirtualKeyCode) => {
      await send('Input.dispatchKeyEvent', {type: 'keyDown', key, code: key, windowsVirtualKeyCode, ...(key === 'Enter' ? {text: '\r'} : {})});
      await send('Input.dispatchKeyEvent', {type: 'keyUp', key, code: key, windowsVirtualKeyCode});
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
    };
    await read(`document.querySelector('.suspension__scope [aria-haspopup="dialog"]').focus()`);
    await keypress('Enter', 13);
    assert.equal(await read(`document.querySelector('.suspension-detail-dialog[open] pre').textContent === document.querySelector('.suspension__top > pre').textContent`), true);
    await keypress('Escape', 27);
    assert.equal(await read(`document.activeElement.matches('.suspension__scope [aria-haspopup="dialog"]')`), true);
    await read(`document.querySelector('.mac-view [aria-haspopup="dialog"]').focus()`);
    for (const [key, code] of [['Enter', 13], ['Escape', 27]]) {
      await keypress('Enter', 13);
      assert.equal(await read(`document.activeElement.matches('.mac-preview-dialog[open] [aria-label="Close"]')`), true);
      await keypress(key, code);
      assert.equal(await read(`!document.querySelector('.mac-preview-dialog[open]') && document.activeElement.matches('.mac-view [aria-haspopup="dialog"]')`), true);
    }

    // Dismissing a composer alert must not recenter the mark or move the field.
    const notice = await read(`[...document.querySelector('[aria-label="Composer state"]').options].find(option => option.textContent.includes('dictation notice')).value`);
    await open(`aux-chat-preview.html?frame=page&composer=${notice}`, 390, '.composer-notice[role=alert]');
    const layout = await read(`(async () => {
      const position = () => ['.chat-frame__empty-mark', '.composer-card', '.composer-below'].map(selector => document.querySelector(selector).getBoundingClientRect().top);
      const before = position();
      const row = document.querySelector('.composer-notice');
      row.querySelector('button').click();
      await Promise.all(row.getAnimations().map(animation => animation.finished));
      await new Promise(requestAnimationFrame);
      return {before, after: position(), dismissed: !row.isConnected};
    })()`);
    assert.ok(layout.dismissed);
    assert.deepEqual(layout.before, layout.after);

    // A provider opened mid-animation must still clear the menu at its full size.
    await open('aux-chat-preview.html?frame=page&chat=2', 920, '.composer-trigger--model');
    await read(`document.querySelector('button.composer-trigger--model').click()`);
    await waitForLayout('.kit-menu__provider');
    const gap = await read(`(async () => {
      const row = document.querySelector('.kit-menu__provider');
      const menu = row.closest('.kit-menu');
      Object.assign(menu.style, {transition: 'none', scale: '0.92'});
      row.click();
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const side = menu.querySelector('.kit-menu--side:popover-open');
      Object.assign(side.style, {transition: 'none', scale: '1'});
      menu.style.scale = '1';
      const parent = menu.getBoundingClientRect();
      const child = side.getBoundingClientRect();
      return Math.round(Math.max(parent.left - child.right, child.left - parent.right));
    })()`);
    assert.equal(gap, 4);

    // Crossing into the flyout keeps it open. Moving off dismisses only the
    // flyout, then an outside click dismisses the model menu.
    const center = selector => read(`(() => {
      const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
    })()`);
    const hover = async selector => send('Input.dispatchMouseEvent', {type: 'mouseMoved', ...await center(selector)});
    const click = async selector => {
      const point = await center(selector);
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', {type, button: 'left', ...point, clickCount: 1});
      }
    };
    const openMenus = () => read(`new Promise(resolve => setTimeout(() => resolve(document.querySelectorAll('.kit-menu:popover-open').length), 250))`);
    await hover('.kit-menu__provider');
    await hover('.kit-menu--side:popover-open');
    assert.equal(await openMenus(), 2);
    await send('Input.dispatchMouseEvent', {type: 'mouseMoved', x: 8, y: 8});
    assert.equal(await openMenus(), 1);
    assert.ok(await read(`!!document.querySelector('.kit-menu--model:popover-open')`));
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', {type, button: 'left', x: 8, y: 8, clickCount: 1});
    assert.equal(await openMenus(), 0);

    const fastMode = await read(`[...document.querySelector('[aria-label="Composer state"]').options].find(option => option.textContent.includes('Fast mode')).value`);
    for (const [width, dir, side] of [[1050, 'ltr', 'left'], [1050, 'rtl', 'right'], [530, 'ltr', 'inline'], [390, 'ltr', 'inline']]) {
      await open(`aux-chat-preview.html?frame=page&chat=2&composer=${fastMode}&dir=${dir}`, width, 'button.composer-trigger--model');
      await click('button.composer-trigger--model');
      await waitForLayout('.kit-menu__effort');
      await click('.kit-menu__effort');
      await waitForLayout('label[data-menu-key="f"]');
      const measured = await read(`(() => {
        const row = document.querySelector('label[data-menu-key="f"]');
        const label = row.querySelector('.kit-menu__name');
        const menu = row.closest('.kit-menu');
        const picker = document.querySelector('.kit-menu--model');
        const rect = menu.getBoundingClientRect();
        const parent = picker.getBoundingClientRect();
        const fits = ['Fast mode', 'Швидкий режим', 'الوضع السريع'].every(text => {
          label.textContent = text;
          const range = document.createRange();
          range.selectNodeContents(label);
          return range.getClientRects().length === 1 && label.scrollWidth <= label.clientWidth;
        });
        return {
          fits, aligned: row.offsetHeight === menu.querySelector('[role="menuitemradio"]').offsetHeight,
          side: menu === picker ? 'inline' : rect.right < parent.left ? 'left' : rect.left > parent.right ? 'right' : 'overlap',
        };
      })()`);
      assert.deepEqual(measured, {fits: true, aligned: true, side});
      await keypress('f', 70);
      assert.equal(await read(`document.querySelector('label[data-menu-key="f"] input').checked`), true);
      await click('label[data-menu-key="f"]');
      assert.equal(await read(`document.querySelector('label[data-menu-key="f"] input').checked`), false);
    }

    // Light dismissal is local to the page. An adjacent tab takes focus
    // without a pointer event in the chat.
    const eye = '.chat-visibility-trigger';
    await open('aux-app-preview.html?hash=%23%2Fu%2F4%2Ftasks%2Fc1', 1050, eye);
    await click(eye);
    assert.equal(await openMenus(), 1);
    // In a native window a drag region receives the press before Blink.
    // Only the header should move the window while this menu is open.
    assert.deepEqual(await read(`(() => {
      const menu = document.querySelector('.chat-visibility-menu');
      const region = (node, pseudo) => getComputedStyle(node, pseudo).getPropertyValue('-webkit-app-region');
      return [region(menu.closest('.chat-frame__header')), region(menu), region(menu, '::backdrop')];
    })()`), ['drag', 'no-drag', 'none']);
    await click('.composer-field');
    assert.equal(await openMenus(), 0);
    assert.ok(await read(`document.activeElement.matches('.composer-field')`));
    await click(eye);
    assert.equal(await openMenus(), 1);
    await read(`document.dispatchEvent(new Event('aux-native-outside-press'))`);
    assert.equal(await openMenus(), 0);
    assert.equal(await read(`document.querySelector('.chat-visibility-trigger').ariaLabel`), 'Tool visibility: Show all');
    await click(eye);
    await keypress('Escape', 27);
    assert.ok(await read(`document.activeElement.matches('.chat-visibility-trigger[aria-expanded="false"]')`));
    await click(eye);
    assert.equal(await openMenus(), 1);
    // Activation can return before the renderer has actually changed
    // tabs. Observe both transitions before inspecting the menu again.
    const waitForVisibility = hidden => read(`new Promise(resolve => {
      const check = () => {
        if (document.hidden !== ${hidden}) return;
        document.removeEventListener('visibilitychange', check);
        resolve(true);
      };
      document.addEventListener('visibilitychange', check);
      check();
    })`);
    assert.equal(await read('document.hidden'), false);
    const other = await browser.send('Target.createTarget', {url: 'about:blank'});
    await browser.send('Target.activateTarget', other);
    await waitForVisibility(true);
    await browser.send('Target.activateTarget', {targetId});
    await waitForVisibility(false);
    assert.equal(await openMenus(), 0);
    await keypress('z', 90);
    assert.equal(await read(`document.querySelector('.chat-visibility-trigger').ariaLabel`), 'Tool visibility: Show all');

    // A card under 440 (frame.css's narrow composer) with room to spare keeps the name; a longer one is cut to fit.
    await open('aux-chat-preview.html?frame=page&chat=2', 470, '.composer-trigger--model');
    assert.deepEqual(await read(MODEL_NAME), {shown: 40, full: 40, title: 'Ember', row: 28});
    await open('aux-chat-preview.html?frame=page&chat=2', 230, '.composer-trigger--model');
    await read(`document.querySelector('.composer-trigger--model .composer-trigger__label').textContent = 'google/gemini-4-hydrogen-preview'`);
    const cut = await read(MODEL_NAME);
    assert.ok(cut.shown > 16 && cut.shown < 112 && cut.row === 28, JSON.stringify(cut));

    // Settings › Agent beside its navigation: the label keeps the row's width when the field goes under it.
    await open('aux-newtab-preview.html?paused&default', 480, '.nt-nudge[role=status]');
    const paused = await read(`(() => {
      const card = document.querySelector('.nt-nudge[role=status]');
      const account = card.querySelector('button');
      const rect = account.getBoundingClientRect();
      return [account.textContent, rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight,
        card.scrollWidth <= card.clientWidth, document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === account];
    })()`);
    assert.deepEqual(paused, ['Account', true, true, true]);

    await open('aux-settings-preview.html?page=agents&state=as%20usual', 700, '.settings-search-key');
    const key = await read(SEARCH_KEY);
    assert.ok(key.label > key.row * 0.8, JSON.stringify(key));
  } finally {
    browser?.close();
    server?.close();
    await vite?.close();
    rmSync(cacheDir, {recursive: true, force: true});
  }
});
