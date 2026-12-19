import assert from 'node:assert/strict';
import test from 'node:test';
import {chromiumTreeSource} from './chromium-tree-source.mjs';

test('Space readiness leaves subscription changes to the posted refresh', () => {
  const source = chromiumTreeSource('chrome/browser/ui/views/frame/aux_space_switcher.cc').toString('utf8');
  const bind = source.match(/void AuxSpaceSwitcher::Bind\(\) \{[\s\S]*?\n\}/)?.[0];
  const ready = bind?.match(/ready_ = owner->ObserveReady\([\s\S]*?weak_\.GetWeakPtr\(\)\)\);/)?.[0];
  assert.ok(ready, 'the native readiness subscription is present');
  // CallbackList visits newly appended callbacks during the same Notify. Binding here
  // would cancel and append this subscription forever, blocking startup and Quit.
  assert.doesNotMatch(ready, /button->Bind\(/);
  assert.match(ready, /button->bound_profile_\.reset\(\);[\s\S]*button->QueueRefresh\(\);/);
  assert.match(source, /void AuxSpaceSwitcher::QueueRefresh\(\)[\s\S]*if \(refresh_queued_\) return;[\s\S]*PostTask\(/);
  assert.match(source, /void AuxSpaceSwitcher::Refresh\(\)[\s\S]*bound_profile_\.get\(\) != browser_->GetProfile\(\)\) Bind\(\);/);
});
