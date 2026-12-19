import assert from 'node:assert/strict';
import {mock, test} from 'node:test';
import {Window} from 'happy-dom';
import {createHandoff, DEFAULT_MESSAGE, drawCard, HANDOFF_LABELS, isRtlLanguage, labelsFor, readCard, removeCard, STOP_ANSWER} from '../src/browse/handoff.ts';
import {createSandbox} from '../src/repl/sandbox.ts';

/** A page whose isolated world answers the card's functions from a script of reads. */
function fakePage(reads, language = 'fr-FR') {
  const page = {targetId: 'T1', closed: false, address: 'https://bank.test/login', calls: [], url: () => page.address, bringToFront: async () => page.calls.push('front'),
    async inWorld(fn, arg) {
      if (fn === drawCard) return page.calls.push(['draw', arg.message, arg.labels.continue, arg.dir]), 'drawn';
      if (fn === removeCard) return page.calls.push('remove'), true;
      if (fn === readCard) {
        const next = reads.shift() ?? {answer: null};
        if (next instanceof Error) throw next;
        if (next.close) page.closed = true;
        return next;
      }
      return language;
    }};
  return page;
}
function handoffOn(page, {signal} = {}) {
  const held = [], notified = [];
  const handoff = createHandoff({currentPage: () => page, hold: work => (held.push(true), work()), signal: () => signal, notify: async (title, message) => notified.push([title, message]),
    sleep: async ms => mock.timers.tick(ms)});
  return {handoff, held, notified};
}

test('Continue answers with the page\'s address; the tab comes forward, the card speaks the browser\'s language, and it is taken down', async () => {
  mock.timers.enable({apis: ['Date']});
  try {
    const page = fakePage([{answer: null}, {missing: true}, {answer: 'continue'}]), {handoff, held, notified} = handoffOn(page);
    assert.deepEqual(await handoff('Sign in to the bank, then click Continue'), {continued: true, url: 'https://bank.test/login'});
    assert.deepEqual(page.calls, ['front', ['draw', 'Sign in to the bank, then click Continue', 'Continuer', 'ltr'], ['draw', 'Sign in to the bank, then click Continue', 'Continuer', 'ltr'], 'remove'],
      'drawn again after a navigation took the card');
    assert.deepEqual([held.length, notified], [1, [['Aux a besoin de vous', 'Sign in to the bank, then click Continue']]]);
    const again = fakePage([{answer: 'continue'}]);
    await handoffOn(again).handoff();
    assert.equal(again.calls[1][1], DEFAULT_MESSAGE);
  } finally {
    mock.timers.reset();
  }
});

test('the wait ends with Stop, a closed tab, a tab that stops answering, the time limit and a stopped step, and the card always goes', async () => {
  mock.timers.enable({apis: ['Date']});
  try {
    const ends = async (reads, expected, options = {}, signal) => {
      const page = fakePage(reads);
      await assert.rejects(handoffOn(page, {signal}).handoff('Approve the payment', options), {message: expected});
      if (!page.closed) assert.equal(page.calls.at(-1), 'remove', expected);
    };
    await ends([{answer: 'stop'}], STOP_ANSWER);
    await ends([{answer: null}, {close: true, answer: null}], 'The tab closed during the handoff.');
    await ends(Array.from({length: 10}, () => new Error('no context')), 'The tab stopped answering during the handoff.');
    await ends([], 'No one answered the handoff within 5 s.', {timeoutMs: 1000});
    await ends([], 'No one answered the handoff within 600 s.');
    const stopped = new AbortController();
    stopped.abort();
    await ends([], 'The handoff was stopped.', {}, stopped.signal);
  } finally {
    mock.timers.reset();
  }
});

test('the labels: language and region, legacy aliases (iw/in/no/nn), Traditional Chinese, Portuguese, and RTL direction', async () => {
  assert.equal(labelsFor('zh-Hant-HK').continue, '繼續');
  assert.equal(labelsFor('zh_Hant_HK').continue, '繼續');
  assert.equal(labelsFor('zh-TW').continue, '繼續');
  assert.equal(labelsFor('zh').continue, '继续');
  assert.equal(labelsFor('pt-PT').title, 'O Aux precisa de você');
  assert.equal(labelsFor('es-419').continue, 'Continuar');
  assert.equal(labelsFor('de-AT').stop, 'Stoppen');
  assert.equal(labelsFor('xx-YY').title, 'Aux needs you');

  // Verify all 25 UI languages are present in the live HANDOFF_LABELS table and resolve via canonical + legacy tags.
  const all25 = [
    'en', 'es', 'fr', 'de', 'pt-BR', 'it', 'ja', 'ko', 'zh-CN', 'zh-TW',
    'ru', 'tr', 'pl', 'nl', 'vi', 'id', 'uk', 'sv', 'da', 'nb', 'fi', 'th', 'cs', 'ar', 'he',
  ];
  assert.deepEqual(Object.keys(HANDOFF_LABELS).sort(), [...all25].sort());
  for (const locale of all25) {
    const labels = labelsFor(locale);
    assert.ok(labels.title && labels.continue && labels.stop, `missing handoff labels for ${locale}`);
    if (locale !== 'en') assert.notEqual(labels.title, HANDOFF_LABELS.en.title, `${locale} must be localized`);
  }
  assert.deepEqual(labelsFor('iw-IL'), HANDOFF_LABELS.he);
  assert.deepEqual(labelsFor('in-ID'), HANDOFF_LABELS.id);
  assert.deepEqual(labelsFor('no-NO'), HANDOFF_LABELS.nb);
  assert.deepEqual(labelsFor('nn-NO'), HANDOFF_LABELS.nb);

  // Legacy & regional alias resolution against a full-locale table (including exact-match precedence)
  const sample = {
    en: {title: 'en', continue: 'en', stop: 'en'},
    'pt-BR': {title: 'pt-BR', continue: 'pt-BR', stop: 'pt-BR'},
    'pt-PT': {title: 'pt-PT', continue: 'pt-PT', stop: 'pt-PT'},
    he: {title: 'he', continue: 'he', stop: 'he'},
    id: {title: 'id', continue: 'id', stop: 'id'},
    nb: {title: 'nb', continue: 'nb', stop: 'nb'},
    ar: {title: 'ar', continue: 'ar', stop: 'ar'},
  };
  assert.equal(labelsFor('iw', sample).title, 'he');
  assert.equal(labelsFor('iw-IL', sample).title, 'he');
  assert.equal(labelsFor('he_IL', sample).title, 'he');
  assert.equal(labelsFor('in', sample).title, 'id');
  assert.equal(labelsFor('in-ID', sample).title, 'id');
  assert.equal(labelsFor('no', sample).title, 'nb');
  assert.equal(labelsFor('no-NO', sample).title, 'nb');
  assert.equal(labelsFor('nb-NO', sample).title, 'nb');
  assert.equal(labelsFor('nn-NO', sample).title, 'nb');
  assert.equal(labelsFor('ar-SA', sample).title, 'ar');
  assert.equal(labelsFor('pt-PT', sample).title, 'pt-PT', 'exact regional match wins over base pt fallback');

  // RTL detection and dir propagation through createHandoff + drawCard
  for (const rtl of ['ar', 'ar-SA', 'ar_EG', 'he', 'he-IL', 'iw', 'iw-IL']) assert.equal(isRtlLanguage(rtl), true, rtl);
  for (const ltr of ['en', 'de', 'fr', 'ru', 'th', 'nb', 'id', 'zh-TW', undefined]) assert.equal(isRtlLanguage(ltr), false, String(ltr));

  mock.timers.enable({apis: ['Date']});
  try {
    for (const lang of ['ar-SA', 'he', 'iw-IL']) {
      const page = fakePage([{answer: 'continue'}], lang);
      await handoffOn(page).handoff('Verify');
      assert.equal(page.calls[1][3], 'rtl', `${lang} passes dir=rtl to drawCard`);
    }
  } finally {
    mock.timers.reset();
  }
});

test('the card on a page: drawn once under a closed root, a click that is not the person\'s is no answer, removed by its token', () => {
  const window = new Window({url: 'https://bank.test/'}), globals = ['document', 'getComputedStyle'];
  const saved = Object.fromEntries(globals.map(name => [name, globalThis[name]]));
  Object.assign(globalThis, {document: window.document, getComputedStyle: element => window.getComputedStyle(element)});
  try {
    const labels = labelsFor('en');
    assert.equal(drawCard(null, {token: 'a', message: 'Log in', labels}), 'drawn');
    assert.equal(drawCard(null, {token: 'a', message: 'Log in', labels}), 'shown');
    const host = window.document.querySelector('aux-handoff');
    assert.equal(host.shadowRoot, null, 'the root is closed to the page');
    assert.equal(host.style.getPropertyPriority('position'), 'important');
    host.dispatchEvent(new window.MouseEvent('click', {bubbles: true}));
    assert.deepEqual(readCard(null, {token: 'a'}), {answer: null});
    assert.deepEqual(readCard(null, {token: 'b'}), {missing: true});
    assert.equal(removeCard(null, {token: 'a'}), true);
    assert.equal(window.document.querySelector('aux-handoff'), null);

    // Verify drawCard renders explicit dir="rtl" and dir="ltr" inside its closed shadow root.
    const roots = [];
    const origAttach = window.HTMLElement.prototype.attachShadow;
    window.HTMLElement.prototype.attachShadow = function (init) {
      const shadow = origAttach.call(this, init);
      roots.push(shadow);
      return shadow;
    };
    try {
      assert.equal(drawCard(null, {token: 'rtl-1', message: 'Verify', labels, dir: 'rtl'}), 'drawn');
      assert.equal(roots.at(-1).querySelector('.card').getAttribute('dir'), 'rtl');
      assert.equal(removeCard(null, {token: 'rtl-1'}), true);
      assert.equal(drawCard(null, {token: 'ltr-1', message: 'Verify', labels}), 'drawn');
      assert.equal(roots.at(-1).querySelector('.card').getAttribute('dir'), 'ltr');
      assert.equal(removeCard(null, {token: 'ltr-1'}), true);
    } finally {
      window.HTMLElement.prototype.attachShadow = origAttach;
    }
  } finally {
    Object.assign(globalThis, saved);
    delete globalThis.__auxHandoff;
    window.close();
  }
});

test('the sandbox\'s hold: the step\'s clock stops while host work is held', async () => {
  let sandbox;
  sandbox = await createSandbox({timeoutMs: 300, globals: {
    held: () => sandbox.hold(() => new Promise(resolve => setTimeout(() => resolve('answered'), 600))),
    plain: () => new Promise(resolve => setTimeout(() => resolve('late'), 600)),
  }});
  try {
    const step = await sandbox.run('console.log(await held())');
    assert.deepEqual([step.error, step.output], [undefined, 'answered']);
  } finally {
    sandbox.dispose();
  }
  const other = await createSandbox({timeoutMs: 300, globals: {plain: () => new Promise(resolve => setTimeout(() => resolve('late'), 600))}});
  try {
    assert.match((await other.run('console.log(await plain())')).error, /Timed out after 300ms/);
  } finally {
    other.dispose();
  }
});
