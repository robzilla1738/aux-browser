// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_LOCATION_BAR_AUX_AGENT_BUTTON_H_
#define CHROME_BROWSER_UI_VIEWS_LOCATION_BAR_AUX_AGENT_BUTTON_H_

#include <memory>
#include "base/callback_list.h"
#include <optional>

#include "base/callback_list.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/ui/views/frame/aux_chats_model.h"
#include "chrome/browser/ui/views/frame/aux_native_task_feed.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/views/context_menu_controller.h"
#include "ui/views/controls/button/button.h"

class BrowserWindowInterface;
namespace views { class MenuRunner; }

namespace aux {
// The Agent: its face (the Aux mark, or its picture), an amber dot when it
// waits on you and an accent dot when it replied while you were away. Clicking
// it opens the Agent's side chat. The same plain tile sits at the center of
// the sidebar's footer and across the top beside the navigation buttons.
class AuxAgentButton final : public views::Button,
                             public views::ContextMenuController,
                             public ui::SimpleMenuModel::Delegate {
  METADATA_HEADER(AuxAgentButton, views::Button)

 public:
  explicit AuxAgentButton(BrowserWindowInterface& browser);
  AuxAgentButton(const AuxAgentButton&) = delete;
  AuxAgentButton& operator=(const AuxAgentButton&) = delete;
  ~AuxAgentButton() override;

  // In the footer a press always opens the side chat, where a task that waits
  // on you is answered too, rather than the approval popover.
  void set_opens_chat_directly(bool directly) { opens_chat_directly_ = directly; }
  // Told when the pointer comes or goes, and when the agent starts or stops
  // working, so the footer around it can follow.
  void SetHoverChangedCallback(base::RepeatingClosure changed) { hover_changed_ = std::move(changed); }
  // The agent's own chat is running.
  bool working() const;

 protected:
  // views::Button:
  void AddedToWidget() override;
  void RemovedFromWidget() override;
  void OnThemeChanged() override;
  void StateChanged(ButtonState old_state) override;
  void PaintButtonContents(gfx::Canvas* canvas) override;
  gfx::Size CalculatePreferredSize(const views::SizeBounds& available_size) const override;
  // A right-click offers Stop while the agent works.
  void ShowContextMenuForViewImpl(views::View* source, const gfx::Point& point,
                                  ui::mojom::MenuSourceType source_type) override;
  void ExecuteCommand(int command_id, int event_flags) override;

 private:
  // The footer mark opens side chat, including when a task needs attention.
  void Activate();
  void IdentityChanged();
  // The amber dot: Approve or Deny here, without opening the panel.
  void ShowApproval();
  void FeedUpdated(const AuxNativeTaskFeed::Snapshot& snapshot);
  void ApprovalClosed();
  void PaintBezel(gfx::Canvas* canvas, const gfx::RectF& bounds) const;
  void PaintFace(gfx::Canvas* canvas, const gfx::Point& center) const;
  ChatStatus status() const;
  bool Dark() const;

  base::WeakPtr<BrowserWindowInterface> browser_;
  base::CallbackListSubscription approval_space_;
  base::WeakPtr<views::Widget> approval_widget_;
  std::unique_ptr<AuxNativeTaskFeed> feed_;
  ChatStatus announced_ = ChatStatus::kIdle;
  bool opens_chat_directly_ = false;
  base::RepeatingClosure hover_changed_;
  base::CallbackListSubscription subscription_;
  std::unique_ptr<ui::SimpleMenuModel> menu_model_;
  std::unique_ptr<views::MenuRunner> menu_runner_;
  std::optional<ShortcutTip::ScopedSuppression> popup_tip_suppression_;
  base::WeakPtrFactory<AuxAgentButton> weak_{this};
};
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_LOCATION_BAR_AUX_AGENT_BUTTON_H_
