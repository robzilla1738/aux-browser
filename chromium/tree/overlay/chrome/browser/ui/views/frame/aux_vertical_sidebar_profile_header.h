// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_VERTICAL_SIDEBAR_PROFILE_HEADER_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_VERTICAL_SIDEBAR_PROFILE_HEADER_H_

#include <cstdint>
#include <memory>
#include <optional>

#include "chrome/browser/ui/views/frame/aux_display_clock.h"
#include "base/callback_list.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/views/frame/aux_profile_page_indicator.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "chrome/browser/ui/views/frame/aux_window_seen.h"
#include "third_party/skia/include/core/SkPath.h"
#include "ui/gfx/animation/animation_delegate.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/view.h"

class BrowserView;
class BrowserWindowInterface;
namespace content {
class WebContents;
}
namespace aux {
class AuxAgentButton;
class AuxChatsController;
class AuxFooterChats;
class MouseDownMonitor;
class ProfileSearchButton;
class VerticalTabSidebarProfileButton;
class VerticalTabSidebarProfileButtonController;

// The plain parent of the sidebar's profile row, page indicator and profile
// button, in that child order.
class VerticalTabSidebarProfileHeader : public views::View,
                                        public gfx::AnimationDelegate {
  METADATA_HEADER(VerticalTabSidebarProfileHeader, views::View)
 public:
  struct HeldChildBounds {
    gfx::Rect profile;
    gfx::Rect pager;
    gfx::Rect search;
    gfx::Rect new_menu;
  };
  VerticalTabSidebarProfileHeader(
      BrowserView& browser_view,
      views::Button::PressedCallback profile_pressed,
      views::Button::PressedCallback search_pressed,
      ProfilePageIndicator::SelectProfile select,
      ProfilePageIndicator::ShowProfileContext context,
      base::RepeatingCallback<bool()> preview_idle);
  ~VerticalTabSidebarProfileHeader() override;

  VerticalTabSidebarProfileButton* profile_button() const { return profile_; }
  // The footer's trailing button (Downloads), whose place a held layout keeps.
  ProfileSearchButton* search_button() const { return downloads_; }
  // The + that ends the row, beside Downloads.
  ProfileSearchButton* new_menu_button() const { return new_menu_; }
  ProfilePageIndicator* pager() const { return pager_; }
  // The region owns the distinct source presentation, eligibility and held
  // geometry decisions. No width-derived collapse policy lives in this leaf.
  void SetPresentation(bool compact,
                       std::optional<int> profile_width_limit,
                       bool pager_collapsed,
                       std::optional<bool> held_pager_visibility);
  void SetHeldChildBounds(std::optional<HeldChildBounds> bounds);
  // Actual toolbar attachment/completed profile rebind and roster changes.
  void RefreshNow();
  // The chats the footer lists when it opens: the sidebar body's.
  void SetChatsSource(base::RepeatingCallback<AuxChatsController*()> chats);
  // Downloads, for the window's download controller (which is made after the
  // sidebar, so it asks here each time rather than being told once). The
  // button a download's chip flies to and a download bubble hangs from; null
  // while it isn't drawn.
  views::View* DownloadsAnchor() const;
  // A download began. Its chip flies from `contents` into the button, which
  // then shows it in the footer's list for a moment; with no page to fly
  // from, or motion reduced, the list shows it at once.
  void DownloadStarted(content::WebContents* contents);
  // One finished: the button says so and the list shows it for a moment.
  void DownloadFinished();
  // What the button draws: a ring while `count` downloads run, filled to
  // `percentage` when their size is `certain`, and a dot while a finished one
  // is `unseen`.
  void SetDownloadProgress(int count, int percentage, bool certain, bool unseen);
  void Layout(PassKey) override;
  void AddedToWidget() override;
  void OnPaintBackground(gfx::Canvas* canvas) override;
  bool AcceleratorPressed(const ui::Accelerator& accelerator) override;
  // gfx::AnimationDelegate:
  void AnimationProgressed(const gfx::Animation* animation) override;
  void AnimationEnded(const gfx::Animation* animation) override;
  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override;

 private:
  // The Agent at the row's center, level with its other buttons.
  void LayoutAgent();
  // The row's center line, measured up from the window's edge.
  int RowCenter() const;
  // The open card over the row, empty while closed.
  gfx::RectF CardRect() const;
  // The footer's height over the window's edge, from the row to the open card.
  float Rise() const;
  // The running chats' button's shape: a ring around the Agent and the card.
  SkPath ChatsHitPath() const;
  bool InChats(const gfx::Point& point) const;
  // Resting the pointer on the Agent while chats run or wait on you opens
  // their list over it, which goes when the pointer has left.
  void AgentHoverChanged();
  void WatchPointer();
  bool HasActiveChats() const;
  void SetSessionsOpen(bool open);
  void RebuildSessions();
  int ListHeight() const;
  void LayoutChats();
  AuxChatsController* Chats() const;
  void ObserveChats();
  void ChatsChanged();
  // The dither in the Agent's well: lit and drifting while a chat runs.
  void UpdateGlow();
  void Shimmer();
  void PaintDither(gfx::Canvas* canvas) const;
  raw_ptr<VerticalTabSidebarProfileButton> profile_;
  raw_ptr<ProfilePageIndicator> pager_;
  raw_ptr<AuxAgentButton> agent_;
  raw_ptr<ProfileSearchButton> search_;
  raw_ptr<ProfileSearchButton> downloads_;
  raw_ptr<ProfileSearchButton> new_menu_;
  std::optional<HeldChildBounds> held_bounds_;
  base::WeakPtr<BrowserWindowInterface> browser_;
  std::unique_ptr<VerticalTabSidebarProfileButtonController> controller_;
  raw_ptr<AuxFooterChats> chats_button_ = nullptr;
  raw_ptr<views::View> sessions_ = nullptr;
  // The list's height, from its rows: two-line ones are taller.
  int list_height_ = 32;
  bool sessions_open_ = false;
  bool running_ = false;
  float phase_ = 0;
  gfx::SlideAnimation open_{this};
  gfx::SlideAnimation glow_{this};
  aux::DisplayClock clock_{*this, {raw_ref<gfx::Animation>(open_), raw_ref<gfx::Animation>(glow_)}};
  base::RepeatingTimer shimmer_;
  base::OneShotTimer peek_;
  base::RepeatingTimer pointer_watch_;
  // Looks in a row that found the pointer off the open list.
  int looks_away_ = 0;
  std::unique_ptr<MouseDownMonitor> outside_press_;
  // Suppresses footer shortcut tips while the running-chats card is open (or
  // animating closed), and on the Agent button while hover-peek is pending.
  std::optional<ShortcutTip::ScopedSuppression> sessions_tip_suppression_;
  std::optional<ShortcutTip::ScopedSuppression> peek_tip_suppression_;
  base::RepeatingCallback<AuxChatsController*()> chats_source_;
  base::CallbackListSubscription chats_changed_;
  // The controller chats_changed_ is on; a replacement at its address doesn't match.
  base::WeakPtr<AuxChatsController> observed_chats_;
  bool observing_ = false;
  // Last but the factory: it calls UpdateGlow, so it goes before what that reads.
  AuxWindowSeen seen_;
  base::WeakPtrFactory<VerticalTabSidebarProfileHeader> weak_{this};
};
}  // namespace aux
#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_VERTICAL_SIDEBAR_PROFILE_HEADER_H_
