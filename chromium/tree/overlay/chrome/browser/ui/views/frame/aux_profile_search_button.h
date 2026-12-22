// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PROFILE_SEARCH_BUTTON_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PROFILE_SEARCH_BUTTON_H_

#include <string>

#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/views/controls/button/button.h"

namespace gfx {
struct VectorIcon;
}
namespace views {
class ImageView;
}
namespace aux {

// The muted search button in the profile preview and the sidebar footer. The
// caller supplies its action; this creates no search UI.
class ProfileSearchButton : public views::Button {
  METADATA_HEADER(ProfileSearchButton, views::Button)
 public:
  explicit ProfileSearchButton(PressedCallback callback);
  // The same muted footer button with another icon (e.g. Downloads). Every
  // footer glyph is drawn at one size, so one family's stroke keeps one
  // weight from button to button.
  ProfileSearchButton(PressedCallback callback,
                      const gfx::VectorIcon& icon,
                      const std::u16string& accessible_name);
  ~ProfileSearchButton() override;
  // Another glyph in the same place, size and ink.
  void SetIcon(const gfx::VectorIcon& icon);
  // Pressed in, for a button that turns something on: it keeps a quiet wash
  // while the thing is on, and says so to assistive technology.
  void SetSelected(bool selected);
  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override;
  void OnThemeChanged() override;
  void AddedToWidget() override;

 protected:
  void PaintButtonContents(gfx::Canvas* canvas) override;
  void StateChanged(ButtonState old_state) override;
  void OnEnabledChanged() override;

 private:
  void UpdateImage();
  bool selected_ = false;
  raw_ptr<views::ImageView> image_ = nullptr;
  raw_ref<const gfx::VectorIcon> icon_;
};
}  // namespace aux
#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PROFILE_SEARCH_BUTTON_H_
