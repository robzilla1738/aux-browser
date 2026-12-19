// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_VERTICAL_SIDEBAR_PROFILE_BUTTON_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_VERTICAL_SIDEBAR_PROFILE_BUTTON_H_

#include <memory>
#include <optional>
#include <string>
#include <string_view>

#include "base/memory/raw_ptr.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/views/controls/button/button.h"

class ProfileMonogramAvatarView;
namespace gfx { struct VectorIcon; }
namespace views {
class ImageView;
}
namespace aux {

enum class SidebarProfileGlyph { kAccount, kGuest, kIncognito };
const gfx::VectorIcon& SidebarProfileVectorIcon(SidebarProfileGlyph glyph);

// The controller provides the current profile, avatar and menu callback.
// It observes account and profile changes and updates the view
// without requiring the button to open or load a profile.
// The button is the avatar and its chevron, one width whatever the account's
// state. A paused sign-in shows as a small dot on the avatar's corner and in
// the tooltip and accessible name; the menu the button opens says what to do.
// The sidebar's footer shows it that way. With tabs across the top the same
// button ends the strip as the avatar alone in a square control (SetSquareSize).
class VerticalTabSidebarProfileButton : public views::Button {
  METADATA_HEADER(VerticalTabSidebarProfileButton, views::Button)
 public:
  explicit VerticalTabSidebarProfileButton(PressedCallback callback);
  ~VerticalTabSidebarProfileButton() override;

  struct MenuAvatarPresentation {
    ui::ImageModel image;
    bool show_monogram = false;
  };
  // Capture the avatar shown at the moment the button is pressed.
  MenuAvatarPresentation CaptureMenuAvatarPresentation() const;
  std::unique_ptr<VerticalTabSidebarProfileButton> MenuToggle(PressedCallback close) const;

  void SetDisplayName(std::u16string_view name, bool auth_paused);
  void SetAvatarImage(ui::ImageModel image, int diameter,
                      bool show_monogram, bool profile_image);
  void SetCompact(bool compact);
  void SetWidthLimit(std::optional<int> width);
  // The avatar alone, centered in a control `size` on a side with the corner
  // the strip's other icon buttons have; nullopt is the footer's row.
  void SetSquareSize(std::optional<int> size);
  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override;

 protected:
  void PaintButtonContents(gfx::Canvas* canvas) override;
  void StateChanged(ButtonState old_state) override;

 private:
  void UpdateInsets();
  // Clears the avatar from around the paused mark, or restores it.
  void UpdateMark();
  int HoverRadius() const;

  raw_ptr<views::View> avatar_;
  raw_ptr<views::ImageView> image_;
  raw_ptr<ProfileMonogramAvatarView> monogram_;
  std::u16string display_name_;
  bool auth_paused_ = false;
  bool compact_ = false;
  bool profile_image_ = false;
  int avatar_diameter_ = 20;
  std::optional<int> width_limit_;
  std::optional<int> square_size_;
};
}  // namespace aux
#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_VERTICAL_SIDEBAR_PROFILE_BUTTON_H_
