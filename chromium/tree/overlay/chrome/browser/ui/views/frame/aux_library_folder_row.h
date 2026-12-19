// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_FOLDER_ROW_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_FOLDER_ROW_H_

#include <optional>
#include <string>

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "chrome/browser/ui/views/frame/aux_library_model.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/mojom/menu_source_type.mojom-forward.h"
#include "ui/gfx/geometry/point.h"
#include "ui/views/context_menu_controller.h"
#include "ui/views/controls/button/button.h"

namespace views { class ImageButton; class ImageView; class Label; }

namespace aux {
class AuxTabExpandChevronView;
enum class ProjectDragPhase { kPress, kMove, kDrop, kCancel };

// The sidebar's neutral ink at `alpha`, through the Space theme: text, secondary
// text and the soft fills behind hovered rows and fields.
SkColor LibraryInk(const views::View& view, SkAlpha alpha);

// A Library folder shows the Project name and its icon in the Project color.
// When collapsed, it shows the chat count and the most urgent hidden status.
// Hover or keyboard focus reveals the new-chat pencil and folder chevron.
// The pencil starts a chat in the Project. The chevron toggles the folder.
// The folder shares the interaction pattern of sidebar section headers.
// See chromium/NOTICES.md for MIT attribution.
class AuxLibraryFolderRow final : public views::Button, public views::ContextMenuController {
  METADATA_HEADER(AuxLibraryFolderRow, views::Button)

 public:
  using Action = base::RepeatingCallback<void(const std::string&)>;
  using Context = base::RepeatingCallback<void(views::View*, const std::string&, const gfx::Point&,
                                               ui::mojom::MenuSourceType)>;
  using Drag = base::RepeatingCallback<bool(ProjectDragPhase, const std::string&, const gfx::Point&)>;
  AuxLibraryFolderRow(Action toggle, Action new_chat, Context context, bool collapsed, Drag drag = {});
  void SetDropAfter(std::optional<bool> after);
  ~AuxLibraryFolderRow() override;

  // While closed it shows the Project's chats' count, and its most urgent state.
  // `icon` is the emoji or glyph chosen for it; empty draws the folder.
  void Set(const LibraryProject& project, const std::string& icon, bool collapsed);
  const std::string& project_id() const { return id_; }

  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override;

 protected:
  void OnThemeChanged() override;
  bool OnMousePressed(const ui::MouseEvent& event) override;
  bool OnMouseDragged(const ui::MouseEvent& event) override;
  void OnMouseReleased(const ui::MouseEvent& event) override;
  void OnMouseCaptureLost() override;
  bool OnKeyPressed(const ui::KeyEvent& event) override;
  void OnFocus() override;
  void OnBlur() override;
  void OnPaintBackground(gfx::Canvas*) override;
  void StateChanged(ButtonState old_state) override;

 private:
  void Refresh();
  // views::ContextMenuController:
  void ShowContextMenuForViewImpl(views::View* source, const gfx::Point& point,
                                  ui::mojom::MenuSourceType source_type) override;

  Action toggle_;
  Action new_chat_;
  Context context_;
  Drag drag_;
  std::optional<gfx::Point> pressed_at_;
  bool dragging_ = false;
  std::optional<bool> drop_after_;
  std::string id_;
  std::u16string name_;
  std::string color_;
  std::string icon_name_;
  bool collapsed_ = false;
  FolderDot dot_ = FolderDot::kNone;
  size_t count_ = 0;
  bool more_ = false;
  raw_ptr<views::ImageView> icon_ = nullptr;
  raw_ptr<views::Label> label_ = nullptr;
  raw_ptr<views::View> dot_view_ = nullptr;
  raw_ptr<views::Label> count_label_ = nullptr;
  raw_ptr<views::ImageButton> new_chat_button_ = nullptr;
  raw_ptr<AuxTabExpandChevronView> chevron_ = nullptr;
};
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_FOLDER_ROW_H_
