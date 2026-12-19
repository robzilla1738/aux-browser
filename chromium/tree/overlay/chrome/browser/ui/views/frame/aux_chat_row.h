// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CHAT_ROW_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CHAT_ROW_H_

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/views/frame/aux_chats_model.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/mojom/menu_source_type.mojom-forward.h"
#include "ui/gfx/geometry/point.h"
#include "ui/views/context_menu_controller.h"
#include "ui/views/controls/button/button.h"

namespace views { class ImageButton; class ImageView; class Label; }
namespace aux {
// The inbox status pill's word for what a chat asks ("Working"), and how long
// it has been so while that counts ("2m 14s"; empty otherwise). The Library's
// rows and the menu bar item say both.
std::u16string InboxStatusLabel(const ChatInbox& inbox);
std::u16string InboxElapsedLabel(const ChatInbox& inbox);

// A click selects the chat. A double or triple click opens the rename field
// (the "Show all" row only opens). The hover action archives the chat. From the
// keyboard: the archive button shows while the row has focus, Delete archives
// and F2 renames. The menu opens as a context menu (a right press, VoiceOver's
// show-menu action, Shift+F10) at a point on screen.
class AuxChatRow final : public views::Button, public views::ContextMenuController {
  METADATA_HEADER(AuxChatRow, views::Button)
 public:
  using Action = base::RepeatingCallback<void(const std::string&)>;
  using Context = base::RepeatingCallback<void(views::View*, Chat, const gfx::Point&,
                                               ui::mojom::MenuSourceType)>;
  // Where a Library row's Settle control reports a press and drag: the
  // Library settles every row the drag crosses (after T3 Code's sidebar drag,
  // MIT, apps/web/src/components/Sidebar.drag.ts). A press without a drag, and
  // the control pressed from the keyboard, settle the one row.
  class SettleDrag {
   public:
    virtual void SettleDragStarted(AuxChatRow& row) = 0;
    virtual void SettleDragMoved(const gfx::Point& screen) = 0;
    virtual void SettleDragEnded() = 0;
    virtual void SettleDragCancelled() = 0;

   protected:
    virtual ~SettleDrag() = default;
  };
  AuxChatRow(Chat chat, Action selected, Action rename, Action archive,
             Context context, bool show_all = false);
  ~AuxChatRow() override;
  const Chat& chat() const { return chat_; }
  // A Library row: its state is the inbox's pill, which counts up while the
  // chat works or waits on the person.
  void SetLibraryPresentation(const std::u16string& project_name, int64_t wake_at);
  // A Library row the person can settle shows a Settle control under the
  // pointer and while it has focus. Call after SetLibraryPresentation.
  void SetSettleDrag(SettleDrag* drag);
  bool can_settle() const { return settle_button_ != nullptr; }
  // In a Settle drag's range.
  void SetSettleHighlighted(bool highlighted);
  bool settle_highlighted() const { return settle_highlighted_; }
  // `warm` runs once the mouse rests on the row for 150 ms, or at a press,
  // and not again until the mouse has been away for a second (T3 Code's
  // useThreadIntentPrefetch, MIT). `cool` runs when the mouse leaves a warmed
  // row, or the row goes: its owner lets the warm page go a second later.
  void SetIntent(Action warm, Action cool);
  void SetSelected(bool selected);
  bool selected() const { return is_selected_; }
  // Moves the row's contents in by `indent` (a chat inside a folder) while its
  // hover and selection fill keep the full width, as the sidebar's folders do.
  void SetLeadingIndent(int indent);
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override;
  bool OnKeyPressed(const ui::KeyEvent&) override;
  bool OnMousePressed(const ui::MouseEvent&) override;
  void OnMouseEntered(const ui::MouseEvent&) override;
  void OnMouseExited(const ui::MouseEvent&) override;
 protected:
  void Layout(PassKey) override;
  void OnThemeChanged() override;
  void OnFocus() override;
  void OnBlur() override;
  void OnPaintBackground(gfx::Canvas*) override;
  void StateChanged(ButtonState old_state) override;
 private:
  void Pressed(const ui::Event&);
  void ShowActions(const ui::Event&);
  void Archive();
  void Refresh();
  void Warm();
  // Keeps the title still as the pill grows or gives way to the controls.
  void UpdateControlsWidth();
  // views::ContextMenuController:
  void ShowContextMenuForViewImpl(views::View* source, const gfx::Point& point,
                                  ui::mojom::MenuSourceType source_type) override;
  Chat chat_;
  Action selected_;
  Action rename_;
  Action archive_;
  Context context_;
  bool show_all_;
  bool is_selected_ = false;
  bool library_row_ = false;
  int indent_ = 0;
  raw_ptr<views::Label> label_ = nullptr;
  raw_ptr<views::Label> detail_ = nullptr;
  raw_ptr<views::ImageView> pin_ = nullptr;
  raw_ptr<views::View> status_ = nullptr;
  raw_ptr<views::ImageButton> action_button_ = nullptr;
  raw_ptr<views::ImageButton> settle_button_ = nullptr;
  raw_ptr<SettleDrag> settle_drag_ = nullptr;
  bool settle_highlighted_ = false;
  Action warm_;
  Action cool_;
  bool warmed_ = false;
  base::OneShotTimer intent_;
  base::OneShotTimer intent_release_;
};
}  // namespace aux
#endif
