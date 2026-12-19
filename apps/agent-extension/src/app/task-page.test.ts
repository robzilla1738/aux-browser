import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import {followTaskPage} from './task-page.ts';

test('a new chat, a live conversation and a comparison share the window ground; the other pages do not', () => {
  const browser = new Window({url: 'http://localhost/aux-app.html#/u/0/tasks/new'});
  const globals = {document: browser.document, location: browser.location, addEventListener: browser.addEventListener.bind(browser)};
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, {value, configurable: true, writable: true});
  try {
    followTaskPage();
    const marked = () => browser.document.documentElement.hasAttribute('data-aux-task-page');
    const navigate = (hash: string) => {
      browser.location.hash = hash;
      browser.dispatchEvent(new browser.Event('hashchange'));
    };
    assert.equal(marked(), true);
    navigate('#/u/0/tasks/example-chat?turnId=4&role=assistant');
    assert.equal(marked(), true);
    navigate('#/u/0/tasks/');
    assert.equal(marked(), false);
    navigate('#/u/0/compare/cmp1');
    assert.equal(marked(), true);
    navigate('#/u/0/projects');
    assert.equal(marked(), false);
  } finally {
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
