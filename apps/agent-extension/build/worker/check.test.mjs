// The worker build's check: what it refuses, and what it records.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {chromeApis, scriptProblems} from './check.mjs';

test('remote addresses are refused, except the daemon on this machine and the SVG namespace', () => {
  assert.deepEqual(scriptProblems('aux-worker/background.js', 'fetch("http://127.0.0.1:21520/trpc/a");const ns="http://www.w3.org/2000/svg"'), []);
  assert.deepEqual(scriptProblems('aux-worker/background.js', 'import("https://cdn.example/x.js")'), ['aux-worker/background.js: names a remote address: https://cdn.example/x.js']);
  assert.equal(scriptProblems('aux-worker/background.js', 'fetch("http://127.0.0.1:21520.evil.example/")').length, 1);
});

test('a build may name only the daemon port it compiled in', () => {
  const daemon = 'fetch("http://127.0.0.1:21620/health")';
  assert.deepEqual(scriptProblems('aux-worker/background.js', daemon, 21620), []);
  assert.equal(scriptProblems('aux-worker/background.js', daemon, 21520).length, 1);
  assert.equal(scriptProblems('aux-worker/background.js', 'fetch("http://127.0.0.1:21520/health")', 21620).length, 1);
});

test('the worker may name the filter lists it hands the ad blocker, whole and nothing near them; a content script may not', () => {
  const list = 'https://easylist.to/easylist/easylist.txt';
  assert.deepEqual(scriptProblems('aux-worker/background.js', `add({url:"${list}"})`), []);
  assert.deepEqual([scriptProblems('aux-worker/background.js', `fetch("${list}.js")`).length, scriptProblems('aux-worker/background.js', 'fetch("https://easylist.to/")').length, scriptProblems('aux-content/core.js', `fetch("${list}")`).length], [1, 1, 1]);
});

test('anything that runs text as code is refused', () => {
  for (const code of ['eval("1")', 'new Function("a", "b")', 'importScripts("x.js")', 'setTimeout("go()", 1)', 'node.innerHTML = text', 'node.insertAdjacentHTML("beforeend", text)'])
    assert.equal(scriptProblems('aux-content/core.js', code).length, 1, code);
  assert.deepEqual(scriptProblems('aux-content/core.js', 'send({method:"Runtime.evaluate"});setTimeout(()=>{},1);retrieval(1)'), []);
});

test('a content script may not import or export; the worker module may', () => {
  assert.equal(scriptProblems('aux-content/zoom.js', 'import("./more.js")').length, 1);
  assert.equal(scriptProblems('aux-content/zoom.js', 'export{a}').length, 0, 'only a statement counts');
  assert.equal(scriptProblems('aux-content/zoom.js', 'var a=1;\nexport {a};').length, 1);
  assert.deepEqual(scriptProblems('aux-worker/background.js', 'export {a};'), []);
});

test('the chrome members the sources call are listed by namespace, without comments or import paths', () => {
  const source = `
    import type {WorkerChrome} from './chrome.ts';
    // chrome.cookies.getAll is only mentioned here
    /** chrome.management.getAll too */
    chrome.tabs.query({});
    chrome.auxAccount.onProfileContextChanged?.addListener(() => {});
    const menus = createMenus({menus: chrome.contextMenus});
    chrome.i18n.getMessage('a');
  `;
  assert.deepEqual(chromeApis([source]), {auxAccount: ['onProfileContextChanged'], contextMenus: ['*'], i18n: ['getMessage'], tabs: ['query']});
});
