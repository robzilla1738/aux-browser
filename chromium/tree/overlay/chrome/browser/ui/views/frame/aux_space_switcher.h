// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPACE_SWITCHER_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPACE_SWITCHER_H_

#include <memory>
#include <optional>
#include <string>

#include "base/callback_list.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/views/context_menu_controller.h"
#include "ui/views/controls/button/button.h"

class BrowserWindowInterface;
class Profile;
namespace views {
class ImageView;
class Label;
class Widget;
}

namespace aux {
class AuxSpaceMenu;

// What a Space's options in the list do.
enum class SpaceCommand { kTheme, kIcon, kRename, kOpen, kDelete };

// A Space's mark, `size` DIPs square: its emoji or glyph (in `ink`), or a dot
// in its color (the ink without one).
gfx::ImageSkia SpaceMarkImage(const std::string& icon, std::optional<SkColor> color,
                              SkColor ink, int size);

// The current Space, shown by its mark (the tab strip's end) or by its name
// (the sidebar's top row, between the traffic lights and the navigation
// buttons). A click lists every Space to switch to, with their shortcuts, and
// New Space; a right-click opens the current Space's own menu (theme, icon,
// rename and the rest).
class AuxSpaceSwitcher final : public views::Button,
                               public views::ContextMenuController {
  METADATA_HEADER(AuxSpaceSwitcher, views::Button)

 public:
  enum class Style { kMark, kName };
  explicit AuxSpaceSwitcher(BrowserWindowInterface& browser, Style style = Style::kMark);
  AuxSpaceSwitcher(const AuxSpaceSwitcher&) = delete;
  AuxSpaceSwitcher& operator=(const AuxSpaceSwitcher&) = delete;
  ~AuxSpaceSwitcher() override;

  // A command from a Space's options in the list. Pickers anchor to this button.
  void RunSpaceCommand(SpaceCommand command, const std::string& group, const std::string& id);

  base::WeakPtr<AuxSpaceSwitcher> GetWeakPtr() { return weak_.GetWeakPtr(); }

 protected:
  // views::Button:
  void AddedToWidget() override;
  void OnThemeChanged() override;
  void StateChanged(ButtonState old_state) override;
  void PaintButtonContents(gfx::Canvas* canvas) override;
  void Layout(PassKey) override;
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override;
  void ShowContextMenuForViewImpl(views::View* source, const gfx::Point& point,
                                  ui::mojom::MenuSourceType source_type) override;

 private:
  bool IsPrivateMode() const;
  int PrivateFullNameWidth() const;
  int PrivateCompactIconWidth() const;
  void Bind();
  void QueueRefresh();
  void Refresh();
  // The name style's link mark: the Space is shared, or follows a shared one.
  void UpdateCollectionMark();
  void Toggle();

  base::WeakPtr<BrowserWindowInterface> browser_;
  base::WeakPtr<Profile> bound_profile_;
  std::optional<organization::DirectorySpace> space_;
  std::optional<SkColor> color_;
  gfx::ImageSkia mark_;
  // The name style's optional private-mode icon, label and chevron.
  raw_ptr<views::ImageView> private_icon_ = nullptr;
  raw_ptr<views::Label> name_ = nullptr;
  raw_ptr<views::ImageView> chevron_ = nullptr;
  raw_ptr<views::ImageView> collection_ = nullptr;
  base::CallbackListSubscription ready_, changes_, window_changes_, directory_, collections_;
  bool refresh_queued_ = false;
  std::unique_ptr<AuxSpaceMenu> menu_;
  base::WeakPtr<views::Widget> switcher_;
  base::WeakPtrFactory<AuxSpaceSwitcher> weak_{this};
};
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPACE_SWITCHER_H_
