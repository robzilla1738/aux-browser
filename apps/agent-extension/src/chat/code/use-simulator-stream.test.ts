// A hidden pane releases its lease even when its previous frame is still in flight.
import assert from 'node:assert/strict';
import {resolveObjectURL} from 'node:buffer';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import {act, createElement} from 'react';
import type {CodeApi} from './data.ts';
import {useSimulatorStream} from './use-simulator-stream.ts';

test('visibility, device switches and unmount release the right live readers and ignore late replies', async () => {
  const browser = new Window();
  Object.assign(globalThis, {window: browser, document: browser.document, IS_REACT_ACT_ENVIRONMENT: true});
  const {createRoot} = await import('react-dom/client');
  const root = createRoot(browser.document.body as unknown as HTMLElement);
  type Request = {viewerId: string; deviceId: string; close?: boolean; after?: number};
  const requests: Request[] = [];
  const answers: ((reply: {sequence: number; image: string}) => void)[] = [];
  const api = {mutate(_procedure: string, input: Request) {
    requests.push(input);
    return input.close ? Promise.resolve(null) : new Promise(resolve => answers.push(resolve));
  }} as unknown as CodeApi;
  function Pane({id}: {id: string}) {
    const {frame} = useSimulatorStream(api, id, true);
    return createElement('output', null, frame);
  }
  const visibility = (value: string) => {
    Object.defineProperty(browser.document, 'visibilityState', {value, configurable: true});
    browser.document.dispatchEvent(new browser.Event('visibilitychange'));
  };
  visibility('visible');
  const image = (text: string) => Buffer.from(text).toString('base64');
  const current = () => browser.document.body.textContent ?? '';
  try {
    await act(async () => {root.render(createElement(Pane, {id: 'phone'}));});
    const first = requests[0]!;
    assert.equal(first.deviceId, 'phone');
    await act(async () => {answers.shift()!({sequence: 1, image: image('first')});});
    const firstFrame = current();
    assert.equal(await resolveObjectURL(firstFrame)?.text(), 'first');
    assert.deepEqual(requests[1], {...first, after: 1});
    await act(async () => {visibility('hidden');});
    assert.deepEqual(requests.at(-1), {deviceId: 'phone', viewerId: first.viewerId, close: true});
    await act(async () => {answers.shift()!({sequence: 2, image: image('late')});});
    assert.equal(requests.length, 3);
    assert.equal(current(), '');
    assert.equal(resolveObjectURL(firstFrame), undefined);
    await act(async () => {visibility('visible');});
    const second = requests.at(-1)!;
    assert.notEqual(first.viewerId, second.viewerId);
    await act(async () => {root.render(createElement(Pane, {id: 'tablet'}));});
    assert.deepEqual(requests.at(-2), {deviceId: 'phone', viewerId: second.viewerId, close: true});
    const tablet = requests.at(-1)!;
    assert.equal(tablet.deviceId, 'tablet');
    assert.equal(browser.document.body.textContent, '');
    await act(async () => {answers.shift()!({sequence: 3, image: image('old phone')});answers.shift()!({sequence: 1, image: image('tablet')});});
    const tabletFrame = current();
    assert.equal(await resolveObjectURL(tabletFrame)?.text(), 'tablet');
    await act(async () => {answers.shift()!({sequence: 2, image: image('next frame')});});
    assert.equal(resolveObjectURL(tabletFrame), undefined);
    const last = current();
    await act(async () => {root.unmount();});
    assert.equal(resolveObjectURL(last), undefined);
    assert.deepEqual(requests.at(-1), {deviceId: 'tablet', viewerId: tablet.viewerId, close: true});
  } finally {
    await browser.happyDOM.close();
  }
});
