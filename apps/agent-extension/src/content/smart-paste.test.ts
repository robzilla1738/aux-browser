// DOM tests for Smart Paste (`⌘⇧V` — Semantic Twin to Smart Copy).
// Proves: native prototype setters + React `_valueTracker` reset + real `input`/`change` events
// across text, email, date, textarea, select, checkbox, radio, and contenteditable controls;
// Space-accent field tint via adoptedStyleSheets (ZERO innerHTML); compact Shadow DOM Undo (`⌘Z`) pill;
// 1-beat Undo (click AND `⌘Z`) reverting every field; Escape dismissal; and NEVER auto-submitting.
import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import {createSmartPasteController, type SmartPasteFillPayload} from './smart-paste.ts';

const browser = new Window({url: 'https://crm.example/contacts/new', width: 1200, height: 900, settings: {disableIframePageLoading: true}});
const domWin = browser as unknown as globalThis.Window;
const document = browser.document as unknown as Document;
for (const name of [
  'window', 'document', 'location', 'Node', 'Element', 'HTMLElement',
  'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLFormElement',
  'CSSStyleSheet', 'Event', 'InputEvent', 'KeyboardEvent',
] as const) {
  const value = (browser as unknown as Record<string, unknown>)[name];
  if (value !== undefined) {
    Object.defineProperty(globalThis, name, {
      value: typeof value === 'function' && !/^[A-Z]/.test(name) ? value.bind(browser) : value,
      configurable: true,
      writable: true,
    });
  }
}
after(() => browser.close());

function renderContactForm() {
  document.body.innerHTML = `
    <form id="contact-form">
      <label for="fn">First Name</label>
      <input id="fn" name="first_name" type="text" value="OldFirst" />
      <label for="em">Work Email</label>
      <input id="em" name="email" type="email" value="" />
      <label for="sd">Start Date</label>
      <input id="sd" name="start_date" type="date" value="" />
      <label for="st">State</label>
      <select id="st" name="state">
        <option value="">Choose</option>
        <option value="AL">Alabama</option>
        <option value="CA">California</option>
      </select>
      <label for="sub">Subscribed</label>
      <input id="sub" name="subscribed" type="checkbox" />
      <label><input id="plan-free" name="plan" type="radio" value="free" checked /> Free</label>
      <label><input id="plan-pro" name="plan" type="radio" value="pro" /> Pro</label>
      <label for="notes">Notes</label>
      <textarea id="notes" name="notes">Initial note</textarea>
      <div id="bio" contenteditable="true" aria-label="Bio">Old bio</div>
      <input id="pw" name="password" type="password" value="keep-secret" />
      <button type="submit" id="save">Save</button>
    </form>`;
}

const SAMPLE_FILLS: SmartPasteFillPayload[] = [
  {fieldId: 'apc:1', controlType: 'text', name: 'first_name', label: 'First Name', placeholder: '', index: 0, value: 'Grace'},
  {fieldId: 'apc:2', controlType: 'email', name: 'email', label: 'Work Email', placeholder: '', index: 1, value: 'grace@navy.mil'},
  {fieldId: 'apc:3', controlType: 'date', name: 'start_date', label: 'Start Date', placeholder: '', index: 2, value: '2026-12-08'},
  {fieldId: 'apc:4', controlType: 'select', name: 'state', label: 'State', placeholder: '', index: 3, value: 'CA'},
  {fieldId: 'apc:5', controlType: 'checkbox', name: 'subscribed', label: 'Subscribed', placeholder: '', index: 4, value: true},
  {fieldId: 'apc:6', controlType: 'radio', name: 'plan', label: 'Pro', placeholder: '', index: 5, value: 'pro'},
  {fieldId: 'apc:7', controlType: 'textarea', name: 'notes', label: 'Notes', placeholder: '', index: 6, value: 'Met at conference'},
  {fieldId: 'apc:8', controlType: 'contenteditable', name: '', label: 'Bio', placeholder: '', index: 7, value: 'Compiler pioneer'},
  // Password fields MUST be skipped even if passed in a payload.
  {fieldId: 'apc:9', controlType: 'text', name: 'password', label: 'Password', placeholder: '', index: 8, value: 'injected'},
];

test('Smart Paste fills React/native inputs, selects, checkboxes, radios, dates & contenteditable, tints fields, shows compact Undo pill, and NEVER auto-submits', () => {
  renderContactForm();
  const form = document.getElementById('contact-form') as HTMLFormElement;
  let submits = 0;
  form.addEventListener('submit', event => {
    event.preventDefault();
    submits++;
  });

  const fn = document.getElementById('fn') as HTMLInputElement;
  const em = document.getElementById('em') as HTMLInputElement;
  const sd = document.getElementById('sd') as HTMLInputElement;
  const st = document.getElementById('st') as HTMLSelectElement;
  const sub = document.getElementById('sub') as HTMLInputElement;
  const free = document.getElementById('plan-free') as HTMLInputElement;
  const pro = document.getElementById('plan-pro') as HTMLInputElement;
  assert.equal(free.checked, true, 'pre-checked radio sibling starts checked');
  const notes = document.getElementById('notes') as HTMLTextAreaElement;
  const bio = document.getElementById('bio') as HTMLDivElement;
  const pw = document.getElementById('pw') as HTMLInputElement;

  // Simulate React's internal `_valueTracker` + real framework listeners.
  const trackerValues: string[] = [];
  (fn as unknown as {_valueTracker?: {setValue(v: string): void}})._valueTracker = {
    setValue(v: string) { trackerValues.push(v); },
  };
  const firedEvents: string[] = [];
  fn.addEventListener('input', () => firedEvents.push('fn:input'));
  fn.addEventListener('change', () => firedEvents.push('fn:change'));
  st.addEventListener('change', () => firedEvents.push('st:change'));
  sub.addEventListener('change', () => firedEvents.push('sub:change'));

  const controller = createSmartPasteController({doc: document, win: domWin});
  const result = controller.apply(SAMPLE_FILLS, {accent: '#0071E8'});

  assert.equal(result.applied, 8);
  assert.equal(result.autoSubmitted, false);
  assert.equal(submits, 0, 'Smart Paste MUST NEVER auto-submit');

  // Verify every fillable control updated cleanly and password stayed untouched.
  assert.equal(fn.value, 'Grace');
  assert.equal(em.value, 'grace@navy.mil');
  assert.equal(sd.value, '2026-12-08');
  assert.equal(st.value, 'CA');
  assert.equal(sub.checked, true);
  assert.equal(free.checked, false, 'browser unchecks previous radio sibling when switching to pro');
  assert.equal(pro.checked, true);
  assert.equal(notes.value, 'Met at conference');
  assert.equal(bio.textContent, 'Compiler pioneer');
  assert.equal(pw.value, 'keep-secret');

  // Framework events + React _valueTracker reset verified.
  assert.deepEqual(trackerValues, ['OldFirst']);
  assert.ok(firedEvents.includes('fn:input'));
  assert.ok(firedEvents.includes('fn:change'));
  assert.ok(firedEvents.includes('st:change'));
  assert.ok(firedEvents.includes('sub:change'));

  // Space-accent tint applied via data attribute + adoptedStyleSheets (zero injected <style>).
  assert.equal(document.querySelectorAll('style').length, 0);
  assert.equal(fn.getAttribute('data-aux-smart-paste-filled'), 'true');
  assert.equal(st.getAttribute('data-aux-smart-paste-filled'), 'true');
  assert.equal(pw.hasAttribute('data-aux-smart-paste-filled'), false);

  // Floating Undo pill mounted in Shadow DOM.
  const pillHost = document.querySelector('aux-smart-paste-pill') as HTMLElement;
  assert.ok(pillHost?.shadowRoot);
  assert.match(pillHost.shadowRoot.textContent ?? '', /Filled 8 fields/);
  const undoBtn = pillHost.shadowRoot.querySelector('button.undo') as HTMLButtonElement;
  assert.ok(undoBtn);

  // Click Undo -> reverts EVERY field in one atomic beat and removes tints & pill.
  undoBtn.click();
  assert.equal(fn.value, 'OldFirst');
  assert.equal(em.value, '');
  assert.equal(sd.value, '');
  assert.equal(st.value, '');
  assert.equal(sub.checked, false);
  assert.equal(pro.checked, false);
  assert.equal(free.checked, true, 'Undo restores previously checked radio sibling in the same name group');
  assert.equal(notes.value, 'Initial note');
  assert.equal(bio.textContent, 'Old bio');
  assert.equal(fn.hasAttribute('data-aux-smart-paste-filled'), false);
  assert.equal(document.querySelector('aux-smart-paste-pill'), null);
  assert.equal(submits, 0);

  controller.dispose();
});

test('Cmd+Z reverts all Smart Paste fields in one beat and Escape dismisses the pill cleanly', () => {
  renderContactForm();
  const fn = document.getElementById('fn') as HTMLInputElement;
  const em = document.getElementById('em') as HTMLInputElement;
  const controller = createSmartPasteController({doc: document, win: domWin});

  controller.apply(SAMPLE_FILLS.slice(0, 2));
  assert.equal(fn.value, 'Grace');
  assert.equal(em.value, 'grace@navy.mil');
  assert.ok(document.querySelector('aux-smart-paste-pill'));

  // Cmd+Z triggers 1-beat atomic undo.
  browser.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'z', metaKey: true, cancelable: true}));
  assert.equal(fn.value, 'OldFirst');
  assert.equal(em.value, '');
  assert.equal(document.querySelector('aux-smart-paste-pill'), null);

  // Re-apply then press Escape -> dismisses pill and clears tint while keeping filled values.
  controller.apply(SAMPLE_FILLS.slice(0, 1));
  assert.equal(fn.value, 'Grace');
  assert.equal(fn.getAttribute('data-aux-smart-paste-filled'), 'true');
  browser.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape'}));
  assert.equal(document.querySelector('aux-smart-paste-pill'), null);
  assert.equal(fn.hasAttribute('data-aux-smart-paste-filled'), false);
  assert.equal(fn.value, 'Grace');

  controller.dispose();
});
