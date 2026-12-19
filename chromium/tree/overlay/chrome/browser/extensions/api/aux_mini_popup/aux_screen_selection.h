// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_MINI_POPUP_AUX_SCREEN_SELECTION_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_MINI_POPUP_AUX_SCREEN_SELECTION_H_

#include <optional>
#include <string>

#include "base/functional/callback.h"
#include "base/values.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/native_ui_types.h"

class Profile;

namespace extensions {

// Empty value and error means Escape. A Mini selection remains editable until
// sent or dismissed. Every adjustment has the same ID and replaces the crops.
using ScreenSelectionResult =
    base::RepeatingCallback<void(base::DictValue, gfx::Rect, std::string)>;
void StartScreenSelection(Profile* profile,
                          const std::string& space,
                          std::optional<SkColor> accent,
                          gfx::NativeWindow mini,
                          ScreenSelectionResult result);
void StopScreenSelection();
bool HasScreenSelection();

}  // namespace extensions

#endif
