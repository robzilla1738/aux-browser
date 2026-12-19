import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {chromiumTreeSource} from './chromium-tree-source.mjs';

const source = process.env.AUX_READINESS_SOURCE
  ? readFileSync(process.env.AUX_READINESS_SOURCE, 'utf8')
  : chromiumTreeSource('chrome/browser/ui/views/frame/aux_ntp_transition_state.cc').toString('utf8');
// The probe is one C++ string written as adjacent u"..." pieces; join them as the compiler does.
const pieces = source.match(/kBackgroundReadyScript\[\]\s*=((?:\s*u"(?:[^"\\\n]|\\.)*")+);/)?.[1];
assert.ok(pieces, 'the browser readiness probe exists');
const probe = [...pieces.matchAll(/u"((?:[^"\\\n]|\\.)*)"/g)].map(([, text]) => JSON.parse(`"${text}"`)).join('');
const ready = ({body = true, mode, color = 'rgba(0, 0, 0, 0)'} = {}) => runInNewContext(probe, {
  document: {body: body ? {} : null, documentElement: {hasAttribute: name => name === mode}},
  getComputedStyle: () => ({backgroundColor: color}),
});

test('glass and Aura surfaces can be ready at transparent and translucent body opacity', () => {
  for (const mode of ['data-aux-glass', 'data-aux-aura']) {
    for (const color of ['transparent', 'rgba(0, 0, 0, 0)', 'color(srgb 0.1 0.2 0.3 / 0.2)'])
      assert.equal(ready({mode, color}), true);
    assert.equal(ready({mode, body: false}), false, 'a document still needs its body');
  }
});

test('untinted pages retain the opaque-body readiness gate', () => {
  assert.equal(ready(), false);
  assert.equal(ready({color: 'rgba(10, 20, 30, 0.2)'}), false);
  assert.equal(ready({color: 'rgb(10, 20, 30)'}), true);
  assert.equal(ready({color: 'color(srgb 0.1 0.2 0.3 / 0.8)'}), true);
  assert.equal(ready({color: 'rgb(10 20 30 / 40%)'}), false);
});
