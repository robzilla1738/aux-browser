import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ACTION_TOAST_MS, createToaster, TOAST_MS} from './toasts.ts';

test('a toast said again while it is on screen is that one toast, staying its time over; a different one is added', context => {
  context.mock.timers.enable({apis: ['setTimeout']});
  const toaster = createToaster();
  const failure = {kind: 'error', title: 'Couldn’t update the ad blocker', description: 'Offline.'} as const;
  toaster.show(failure);
  context.mock.timers.tick(TOAST_MS - 1_000);
  toaster.show({...failure});
  toaster.show({...failure, description: 'Refused.'});
  toaster.show({...failure, kind: 'warning'});
  toaster.show({kind: 'error', title: failure.title});
  assert.deepEqual(toaster.toasts.get().map(toast => [toast.id, toast.kind, toast.description]), [[1, 'error', 'Offline.'], [2, 'error', 'Refused.'], [3, 'warning', 'Offline.'], [4, 'error', undefined]]);
  context.mock.timers.tick(1_000);
  assert.deepEqual(toaster.toasts.get().map(toast => toast.id), [1, 2, 3, 4], 'the first one’s time began again when it was said again');
  context.mock.timers.tick(TOAST_MS - 1_000);
  assert.deepEqual(toaster.toasts.get(), []);
  toaster.show(failure);
  assert.deepEqual(toaster.toasts.get().map(toast => toast.id), [5], 'one that has left is shown anew');
});

test('a toast that offers an action is never folded into another: each Undo undoes its own act', context => {
  context.mock.timers.enable({apis: ['setTimeout']});
  const toaster = createToaster();
  const undone: string[] = [];
  for (const chat of ['first', 'second']) toaster.show({kind: 'success', title: 'Chat archived', action: {label: 'Undo', run: () => void undone.push(chat)}});
  toaster.show({kind: 'success', title: 'Chat archived'});
  toaster.show({kind: 'success', title: 'Chat archived'});
  assert.equal(toaster.toasts.get().length, 3);
  toaster.toasts.get()[0]!.action!.run();
  assert.deepEqual(undone, ['first']);
  context.mock.timers.tick(TOAST_MS);
  assert.deepEqual(toaster.toasts.get().map(toast => toast.action?.label), ['Undo', 'Undo']);
  context.mock.timers.tick(ACTION_TOAST_MS - TOAST_MS);
  assert.deepEqual(toaster.toasts.get(), []);
});

test('dismissing a toast takes it away at once, and its timer with it', context => {
  context.mock.timers.enable({apis: ['setTimeout']});
  const toaster = createToaster();
  toaster.show({kind: 'success', title: 'Updated'});
  toaster.dismiss(1);
  toaster.show({kind: 'success', title: 'Updated'});
  context.mock.timers.tick(TOAST_MS - 1);
  assert.deepEqual(toaster.toasts.get().map(toast => toast.id), [2], 'the dismissed one’s timer did not take the new one');
});
