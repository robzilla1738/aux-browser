import assert from 'node:assert/strict';
import {test} from 'node:test';
import {answerCoverage, askFirstReason, cardMessage, isBankingHost, ownScripts, REASONS} from '../src/agent/ask-first/rules.ts';

const control = fields => ({tag: 'button', inForm: false, editable: false, formHasPassword: false, formHasPayment: false, label: '', ...fields});
const press = {kind: 'press'}, enter = {kind: 'key', key: 'Enter'}, space = {kind: 'key', key: ' '};

test('submit, send and pay controls ask; ordinary clicks and searches do not', () => {
  assert.equal(askFirstReason(press, control({inForm: true, formMethod: 'post', type: 'submit', label: 'Go'}), 'shop.test'), null, 'a posting form\'s button asks only when its label commits');
  assert.equal(askFirstReason(press, control({inForm: true, formMethod: 'post', type: 'submit', label: 'Send message'}), 'shop.test'), 'This presses “Send message”.');
  assert.equal(askFirstReason(press, control({inForm: true, formMethod: 'post', type: 'submit', formHasPayment: true}), 'shop.test'), REASONS.payment);
  assert.equal(askFirstReason(press, control({inForm: true, formMethod: 'get', type: 'submit', formHasPassword: true}), 'shop.test'), REASONS.signIn);
  assert.equal(askFirstReason(press, control({inForm: true, formMethod: 'get', type: 'submit', label: 'Search'}), 'shop.test'), null, 'a GET form with no secret is a read');
  assert.equal(askFirstReason(press, control({inForm: true, formMethod: 'get', type: 'submit', label: 'Send'}), 'shop.test'), null, 'whatever its submit says, as in 709');
  for (const label of ['Save', 'Submit', 'Confirm', 'Apply', 'Reset', 'Cancel']) assert.equal(askFirstReason(press, control({label}), 'notes.test'), null, `${label} commits nothing`);
  assert.equal(askFirstReason(press, control({label: 'Place order now'}), 'shop.test'), 'This presses “Place order now”.');
  assert.equal(askFirstReason(press, control({label: 'Show more'}), 'shop.test'), null);
  assert.equal(askFirstReason(press, control({tag: 'a', label: 'Posts'}), 'blog.test'), null, 'a link is not a button; "Posts" is not "post"');
  assert.equal(askFirstReason(press, control({tag: 'input', type: 'text', label: 'Send to'}), 'mail.test'), null, 'text-like inputs never count');
  assert.equal(askFirstReason(press, control({label: 'Submit '.repeat(8)}), 'a.test'), null, 'a label over 40 characters');
  assert.equal(askFirstReason(press, control({tag: 'iframe', iframe: {src: 'https://js.stripe.com/v3/elements', title: ''}}), 'shop.test'), REASONS.paymentFrame);
  assert.equal(askFirstReason(press, control({tag: 'iframe', iframe: {src: 'https://www.paypal.com/sdk/js', title: ''}}), 'shop.test'), REASONS.paymentFrame);
  assert.equal(askFirstReason(press, control({tag: 'iframe', iframe: {src: 'https://shop.test/frame', title: 'Secure payment'}}), 'shop.test'), REASONS.paymentFrame);
  for (const iframe of [{src: 'https://cdn.display.test/ad', title: ''}, {src: 'https://postcards.test/embed', title: 'Postcard designer'}, {src: 'https://notstripe.com.evil.test/', title: ''}, {src: 'https://assets.braintreegateway.com/hosted-fields', title: ''}, {src: 'https://checkout.shopify.com/x', title: ''}])
    assert.equal(askFirstReason(press, control({tag: 'iframe', iframe}), 'shop.test'), null, iframe.src);
});

test('Enter asks where it submits or sends, not while typing; Space only on buttons; banking sites on any press; unreadable is sensitive', () => {
  assert.equal(askFirstReason(enter, control({tag: 'textarea', editable: true, label: 'Message'}), 'chat.test'), null, 'a new line in a textarea');
  assert.equal(askFirstReason(enter, control({tag: 'div', role: 'textbox', editable: true, label: 'Write a reply'}), 'chat.test'), REASONS.message);
  assert.equal(askFirstReason(enter, control({tag: 'div', editable: true, label: 'Notes'}), 'chat.test'), null);
  assert.equal(askFirstReason(enter, control({tag: 'input', type: 'text', editable: true, inForm: true, formMethod: 'post'}), 'site.test'), REASONS.form, 'Enter in a posting form\'s field submits it');
  assert.equal(askFirstReason(enter, control({tag: 'input', type: 'search', editable: true, inForm: true, formMethod: 'get'}), 'site.test'), null, 'a search');
  assert.equal(askFirstReason(space, control({tag: 'div', label: 'Save'}), 'a.test'), null, 'Space presses only buttons');
  assert.equal(askFirstReason(space, control({label: 'Send'}), 'a.test'), 'This presses “Send”.', 'Space on a button asks');
  assert.equal(askFirstReason(press, control({label: 'Statements'}), 'secure.chase.com'), REASONS.banking);
  assert.ok(isBankingHost('my.tdbank.com'), 'a known bank\'s subdomain');
  assert.ok(!isBankingHost('example.com'));
  assert.equal(askFirstReason(press, null, 'a.test'), REASONS.unreadable);
});

test('script that can change the page asks, whatever control it was handed; a submit sent to a form asks as its form does', () => {
  // No control's facts speak for a script: handed a plain link, it can still press the Pay button beside it.
  assert.equal(askFirstReason({kind: 'script'}, control({tag: 'a', label: 'Docs'}), 'a.test'), REASONS.script);
  assert.equal(askFirstReason({kind: 'script'}, null, 'a.test'), REASONS.script);
  const form = fields => control({tag: 'form', inForm: true, ...fields});
  assert.equal(askFirstReason({kind: 'submit'}, form({formMethod: 'post'}), 'a.test'), REASONS.form);
  assert.equal(askFirstReason({kind: 'submit'}, form({formMethod: 'get', formHasPayment: true}), 'a.test'), REASONS.payment);
  assert.equal(askFirstReason({kind: 'submit'}, form({formMethod: 'get'}), 'a.test'), null, 'a search');
  assert.equal(askFirstReason({kind: 'submit'}, form({formMethod: 'get'}), 'my.chase.com'), REASONS.banking);
  assert.equal(askFirstReason({kind: 'submit'}, null, 'a.test'), REASONS.unreadable);
});

test('a confirmation carries to the same control in the same call for a second, and no further; one Cancel covers the gesture', () => {
  let clock = 0;
  const cover = answerCoverage(() => clock);
  cover.confirm('call1', 'save');
  assert.equal(cover.covered('step1', 'call1', 'save'), 'confirmed');
  assert.equal(cover.covered('step1', 'call2', 'save'), undefined, 'another call asks');
  assert.equal(cover.covered('step1', 'call1', 'other'), undefined, 'another control asks');
  clock = 1000;
  assert.equal(cover.covered('step1', 'call1', 'save'), undefined, 'a second later it asks again');
  cover.cancel('step2', 'pay');
  assert.equal(cover.covered('step2', 'call3', 'anything'), 'refused', 'the rest of that step is refused without a card');
  assert.equal(cover.covered('step3', 'call4', 'pay'), 'refused', 'the same action within five seconds');
  assert.equal(cover.covered('step3', 'call4', 'else'), undefined, 'the next step asks afresh');
  clock = 6001;
  assert.equal(cover.covered('step3', 'call5', 'pay'), undefined);
});

test('5.6a\'s data: words in every language, whole English words, the banking labels, the card\'s text and Aux\'s own scripts', () => {
  for (const label of ['Enviar', 'Bestellung bestätigen', 'Pay now', 'Check out', 'Conferma ordine', '送信する', '결제하기', '立即付款']) assert.ok(askFirstReason(press, control({label}), 'a.test'), label);
  for (const label of ['Postcode lookup', 'Saved items', 'Sendung verfolgen']) assert.equal(askFirstReason(press, control({label}), 'a.test'), null, `${label}: not a whole word`);
  assert.equal(askFirstReason(press, control({tag: 'input', type: 'email', label: 'Send'}), 'a.test'), null, 'an email field');
  for (const label of ['Escribe un mensaje', 'Nachricht schreiben', 'メッセージを入力', '메시지 입력', '发送消息']) assert.equal(askFirstReason(enter, control({tag: 'div', editable: true, label}), 'a.test'), REASONS.message, label);
  // Word-boundary matching for ASCII MESSAGE_WORDS: "Postal code" / "Postcode" do not match "post", while "Post reply" does.
  for (const label of ['Postal code', 'Postcode', 'Composting notes', 'Outpost']) assert.equal(askFirstReason(enter, control({tag: 'div', editable: true, label}), 'a.test'), null, label);
  for (const label of ['Post', 'Post reply', 'New comment']) assert.equal(askFirstReason(enter, control({tag: 'div', editable: true, label}), 'a.test'), REASONS.message, label);
  for (const host of ['chase.com', 'secure.bankofamerica.com', 'www.scotiabank.com', 'online.citi.com']) assert.ok(isBankingHost(host), host);
  for (const host of ['banksy.com', 'softbank.com', 'worldbank.org', 'foodbank.org', 'databank.com', 'bloodbank.org', 'powerbank.com', 'codebank.io', 'navyfederal.org', 'monzo.com']) assert.ok(!isBankingHost(host), host);
  assert.equal(cardMessage(REASONS.payment, 'shop.example.com'), 'This submits a payment form. shop.example.com');
  assert.equal(cardMessage(REASONS.payment, ''), REASONS.payment);
  const own = ownScripts();
  for (const text of ['document.readyState', "document.visibilityState!=='visible'||!document.hasFocus()"]) assert.ok(own.isOwn(text));
  assert.ok(!own.isOwn('document.readyState ')); 
  own.register('(() => auxProbe())()');
  assert.ok(own.isOwn('(() => auxProbe())()'));
  // Only its exact registered text makes a script Aux's own: naming Aux's page helper claims nothing.
  for (const text of ['globalThis.__aux.read()', 'globalThis.__auxPage; document.querySelector("#pay").click()', '(() => auxProbe())() ']) assert.ok(!own.isOwn(text), text);
});
