// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_THEME_PICKER_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_THEME_PICKER_H_
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>
#include "base/functional/callback.h"
#include "base/values.h"
#include "chrome/browser/themes/aux_theme_presets.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/color/color_id.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/widget/widget.h"
class Profile;
namespace aux {
// Aux's theme picker: Auto/Light/Dark and the ready-made themes, with custom
// colors a step away (a color plane holding up to three colors, which blend
// into a gradient, and intensity and grain sliders). Every change shows live;
// clicking away or Done keeps it and Escape puts the old theme back. An empty
// `space_id` edits the profile theme, which every Space without its own uses.
void ShowAuxThemePicker(views::View* anchor, Profile* profile,
                        std::string space_id, std::u16string caption);
// The profile theme's picker under `anchor`, left edges aligned (or above it
// when there is no room below): opened from a control on a page.
void ShowAuxThemePickerUnder(views::View* anchor, Profile* profile,
                             std::u16string caption);

// The same picker over a theme that is not saved yet (Create a Space), open
// at custom colors. It previews on `preview_space`; `done` gets the tokens, or nullopt on Escape.
// The caller owns that preview from then on.
void ShowAuxThemeDraftPicker(views::View* anchor, Profile* profile,
    std::string preview_space, base::DictValue tokens,
    base::OnceCallback<void(std::optional<base::DictValue>)> done);

// One of Aux's own menus (the footer's menu, New, the Space switcher and their
// popups). Like every bubble it is the one popup surface (aux_popup_surface.h):
// the system's blurred material under its window, which every bubble's widget
// asks for (views::BubbleDialogDelegate::CanBeGlassPane), and the menu shade
// over that, which carries the veil's alpha (aux_theme_editor.cc). The class
// only names the menu's fill; nothing here is a surface of its own.
class AuxMenuBubble : public views::BubbleDialogDelegate {
 public:
  template <typename... Args>
  explicit AuxMenuBubble(Args&&... args)
      : views::BubbleDialogDelegate(std::forward<Args>(args)...) {
    SetBackgroundColor(ui::kColorMenuBackground);
  }
};

// The ready-made Aura themes, shared with Create a Space (aux_theme_presets.h).
using AuxThemePreset = aux_theme::Preset;
inline const std::vector<AuxThemePreset>& AuxThemePresets() { return aux_theme::Presets(); }
// A whole theme for a preset, at full strength.
inline base::DictValue AuxThemeTokensFor(const AuxThemePreset& preset) {
  return aux_theme::PresetTokens(preset);
}

// The profile theme as a page can show it without the picker (setup's Make it
// yours): `scheme` (system, light or dark), the built-in colors as `presets`
// ({name, color}) with Aux's own neutral as `defaultName` and `defaultColor`,
// and `selected`: a preset's index, -1 for Aux's own, -2 for a custom theme.
base::DictValue AuxProfileThemeChoice(Profile* profile);
// Saves a built-in color (-1 for Aux's own) and/or a mode as the profile
// theme, keeping the rest of it. False when either is not one of the listed
// choices or the profile's theme can't be changed.
bool ChooseAuxProfileTheme(Profile* profile, std::optional<int> preset,
                           const std::string* scheme);

// Constructs a standalone ThemePickerView for unit tests and visual proof
// captures without opening a native bubble widget.
std::unique_ptr<views::View> CreateAuxThemePickerViewForTesting(
    Profile* profile,
    std::string space_id,
    std::u16string caption,
    base::DictValue tokens,
    bool start_custom,
    bool window_keeps_own_theme = false,
    int available_height = 900);
}  // namespace aux
#endif
