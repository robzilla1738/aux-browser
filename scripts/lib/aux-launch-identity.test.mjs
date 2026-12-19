import test from 'node:test';
import assert from 'node:assert/strict';
import {assertNativeUserAuxLaunchIdentity} from './aux-launch-identity.mjs';

const ordinary = {version: 1, implementation: 'aux', identityProfile: 'aux-v1', stateIdentityVersion: 2, nativeStartupMode: 'ordinary-user-v1'};

test('only the ordinary native-user generation selects a launch, before any state exists', () => {
  assert.equal(assertNativeUserAuxLaunchIdentity(ordinary).service, 'aux-daemon');
  for (const delta of [{version: 2}, {implementation: 'other'}, {identityProfile: 'compatibility'}, {stateIdentityVersion: 1},
    {stateIdentityVersion: 3}, {nativeStartupMode: undefined}, {nativeStartupMode: 'ordinary-fresh-v1'}]) {
    assert.throws(() => assertNativeUserAuxLaunchIdentity({...ordinary, ...delta}), /ordinary native-user/, JSON.stringify(delta));
  }
  for (const value of [undefined, null, {}, []]) assert.throws(() => assertNativeUserAuxLaunchIdentity(value));
});
