// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SHEET_BUTTON_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SHEET_BUTTON_H_

#include <string>

#include "ui/views/controls/button/label_button.h"

namespace aux {

// The buttons of Aux's sheets (Create a Space, installing a page as an app):
// the full-width pill that does the sheet's work, in the address field's ink,
// or the plain Cancel under it. Disabled, either rests quieter in place.
class SheetButton final : public views::LabelButton {
  METADATA_HEADER(SheetButton, views::LabelButton)

 public:
  // The pill's height, which the sheets' fields share.
  static constexpr int kHeight = 40;

  SheetButton(PressedCallback pressed, std::u16string text, bool primary);
  SheetButton(const SheetButton&) = delete;
  SheetButton& operator=(const SheetButton&) = delete;
  ~SheetButton() override;

  // views::LabelButton:
  void OnThemeChanged() override;
  void StateChanged(ButtonState old_state) override;

 private:
  void UpdateColors();

  const bool primary_;
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SHEET_BUTTON_H_
