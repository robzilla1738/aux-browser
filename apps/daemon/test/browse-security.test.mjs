import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createReports} from '../src/browse/reports.ts';
import {classify, securityLine} from '../src/browse/security.ts';
import {createSnapshots} from '../src/browse/snapshot.ts';

const probe = (fields = {}) => ({title: 'Shop', text: 'Welcome to the shop. '.repeat(200), length: 4200, scripts: [], frames: [], present: [], visible: [], ...fields});

test('classified by vendor and kind; generic pages only when short', () => {
  const cases = [
    [{title: 'Just a moment...', scripts: ['https://shop.test/cdn-cgi/challenge-platform/h/b/orchestrate/jsch/v1']}, ['Cloudflare', 'non-interactive']],
    [{present: ['.cf-turnstile'], visible: ['.cf-turnstile']}, ['Cloudflare', 'interactive']],
    [{title: 'Attention Required! | Cloudflare'}, ['Cloudflare', 'block']],
    [{present: ['#px-captcha']}, ['HUMAN/PerimeterX', 'interactive']],
    [{frames: ['https://geo.captcha-delivery.com/captcha/?initialCid=x']}, ['DataDome', 'interactive']],
    [{frames: ['https://geo.captcha-delivery.com/captcha/?initialCid=x&t=bv']}, ['DataDome', 'block']],
    [{title: 'Access Denied', text: 'You don\'t have permission. Reference #18.6f2c1702.1700000000.1a2b3c', length: 120}, ['Akamai', 'block']],
    [{text: 'Request unsuccessful. Incapsula incident ID: 123', length: 60}, ['Imperva', 'block']],
    [{present: ['#captcha-container'], visible: ['#captcha-container'], scripts: ['https://abc.token.awswaf.com/abc/captcha.js']}, ['AWS WAF', 'interactive']],
    [{present: ['.g-recaptcha'], visible: ['.g-recaptcha']}, ['reCAPTCHA', 'interactive']],
    [{frames: ['https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html']}, ['hCaptcha', 'interactive']],
    [{text: 'Please verify you are human to continue.', length: 42}, ['the site', 'interactive']],
    [{title: '403 Forbidden', text: 'Access denied', length: 13}, ['the site', 'block']],
  ];
  for (const [fields, [vendor, kind]] of cases) assert.deepEqual([classify(probe(fields))?.vendor, classify(probe(fields))?.kind], [vendor, kind], JSON.stringify(fields));
  assert.equal(classify(probe({text: `An essay on how sites verify you are human. ${'More. '.repeat(500)}`, length: 3100})), undefined, 'a long page about bots is not a check');
  assert.equal(classify(probe({scripts: ['https://shop.test/cdn-cgi/challenge-platform/h/b/orchestrate/jsch/v1'], length: 4200})), undefined, 'a full page with leftover Cloudflare challenge script is not a check');
  assert.equal(classify(probe()), undefined);
});

test('readSourcePage reads articles with embedded challenge widgets and only blocks minimal-prose challenge pages', async () => {
  const {readSourcePage} = await import('../src/browse/source-page.ts');
  const makeHost = (probeResult, blocks) => {
    const page = {
      sessionId: 's1',
      url: () => 'https://articles.example/post',
      goto: async () => {},
      close: async () => {},
      inWorld: async fn => String(fn).includes('extractBlocks')
        ? {url: 'https://articles.example/post', title: 'Article', blocks, cut: false}
        : probeResult,
    };
    return {
      world: {openTab: async () => page},
      coordinator: {hold: async () => async () => {}},
      admit() {},
      permit() {},
      checkSite: async () => {},
    };
  };
  const turnstileProbe = probe({present: ['.cf-turnstile'], visible: ['.cf-turnstile']});
  const articleBlocks = [{type: 'heading', text: 'Cloudflare Setup'}, {type: 'para', text: 'Detailed technical explanation of how modern web applications work reliably across networks. '.repeat(5)}];
  const read = await readSourcePage(makeHost(turnstileProbe, articleBlocks), 'https://articles.example/post', 'web applications');
  assert.equal(read.title, 'Article');
  assert.equal(read.passages.length, 1);

  const interstitialBlocks = [{type: 'para', text: 'Checking your browser...'}];
  await assert.rejects(
    readSourcePage(makeHost(turnstileProbe, interstitialBlocks), 'https://articles.example/post', 'web applications'),
    /The site requires a person to continue/,
  );
});

const pageShowing = (...probes) => ({url: () => 'https://shop.test/checkout?step=2', inWorld: async () => probes.length > 1 ? probes.shift() : probes[0]});

test('the report lines: a block, a check waiting for a person, and an automatic check that clears or stays', async () => {
  let clock = 0;
  const timing = {wait: async ms => void (clock += ms), now: () => clock};
  assert.equal(await securityLine(pageShowing(probe({title: 'Attention Required! | Cloudflare'})), timing),
    'Blocked: https://shop.test refused the visit (Cloudflare, Cloudflare block page). Wait about a minute and try it once more; if it is still blocked, stop or tell the user. Don\'t reload it again and again: that makes a block worse.');
  assert.equal(await securityLine(pageShowing(probe({present: ['.g-recaptcha'], visible: ['.g-recaptcha']})), timing),
    'Security check: reCAPTCHA on https://shop.test is waiting for an answer (reCAPTCHA widget). Call handoff("Complete the security check on shop.test, then click Continue") and verify the page afterwards.');
  const moment = probe({title: 'Just a moment...'});
  assert.equal(await securityLine(pageShowing(moment, moment, moment, probe()), timing), 'Security check: Cloudflare\'s automatic check on https://shop.test cleared after 2 s.');
  clock = 0;
  assert.match(await securityLine(pageShowing(moment), timing), /^Security check: Cloudflare on https:\/\/shop\.test is waiting for an answer \("Just a moment" check, still there after 15 s\)\./);
  const stopped = new AbortController();
  stopped.abort();
  assert.doesNotMatch(await securityLine(pageShowing(moment), {...timing, signal: stopped.signal}), /still there after/, 'never watched past a Stop');
  assert.equal(await securityLine(pageShowing(probe()), timing), undefined);
});

test('the step report probes after a step that failed, and not after one that neither moved nor failed', async () => {
  const asked = [], security = async () => (asked.push(true), 'Security check: reCAPTCHA on https://shop.test is waiting for an answer (reCAPTCHA widget).');
  const reports = createReports(createSnapshots(), {security});
  const page = {targetId: 'T1', cdp: {auxActs: 0}, url: () => 'https://shop.test/', title: async () => 'Shop', waitForLoadState: async () => {}, snapshot: async () => ({tree: '', refs: 0})};
  const globals = {page, tabs: [page]};
  assert.deepEqual(await reports.after(globals, reports.observe(globals)), []);
  assert.deepEqual(await reports.after(globals, reports.observe(globals), undefined, {failed: true}), ['[Aux] Security check: reCAPTCHA on https://shop.test is waiting for an answer (reCAPTCHA widget).']);
  assert.equal(asked.length, 1);
});
