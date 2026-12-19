// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TAB_SWITCHER_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TAB_SWITCHER_H_

#include <optional>

#include "base/functional/callback.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/geometry/rect.h"

class BrowserWindowInterface;

// Ctrl-Tab switcher: lists the window's tabs by recent use, advances the
// selection on every call and activates it once Control is released.
void AuxCycleTabs(BrowserWindowInterface* browser, bool forward);

// Whether the invoking window's sidebar offers another tab to switch to.
bool AuxCanSwitchTabs(BrowserWindowInterface* browser);

// While the old field fades it remains key. Its host drives the picker from
// that same animation clock and transfers focus after the old window hides.
struct AuxArrowTabHandoff {
  base::RepeatingCallback<void(double)> paint;
  base::RepeatingCallback<void(ui::KeyboardCode)> key;
  base::OnceClosure focus;
  base::OnceClosure cancel;
};

std::optional<AuxArrowTabHandoff> AuxStageArrowTabSwitcher(
    BrowserWindowInterface* browser,
    bool forward,
    const gfx::Rect& field);

// Cancels a pending/visible Control gesture without changing the original
// active tab. Returns true only if Escape belongs to an active switcher.
bool AuxCancelTabSwitch();

// Whether Control is held for the key event being handled right now.
bool AuxIsControlKeyDown();

// Whether Control is still held, as seen by the events the app receives.
bool AuxIsControlStillDown();

// Called when the app sees Control go up: an open switcher activates its pick.
void AuxControlReleased();

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TAB_SWITCHER_H_
