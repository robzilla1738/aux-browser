// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_PANEL_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_PANEL_H_

#include <memory>
#include <optional>

#include "base/callback_list.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/views/accessible_pane_view.h"
#include "ui/views/animation/animation_delegate_views.h"
#include "ui/views/controls/resize_area_delegate.h"

class BrowserView;

namespace tabs {
class VerticalTabStripStateController;
}  // namespace tabs

namespace views {
class ResizeArea;
}  // namespace views

namespace aux {

class AuxChatsController;
class AuxChatsSection;
class AuxLibraryView;
class AuxSidebarToast;
class BookmarkTabAssociations;
class ResizeEdge;

// The Library beside the page, for a window with its tabs across the top. The
// sidebar button after the window buttons, ⌘S and Show Library slide it in at
// the leading edge, on the window's own surface, while the tab row and the page
// card move over for it as they do for the sidebar. Whether it is open and how
// wide belong to the window's VerticalTabStripStateController, which saves them
// with the window; this view only follows. The layout asks for its width and
// places it, and tells it where the window's top row ends.
//
// With tabs in the sidebar, the sidebar's own pager (AuxLibraryPager) shows the
// Library and this view stays empty and hidden.
class AuxLibraryPanel final : public views::AccessiblePaneView,
                              public views::ResizeAreaDelegate,
                              public views::AnimationDelegateViews {
  METADATA_HEADER(AuxLibraryPanel, views::AccessiblePaneView)

 public:
  explicit AuxLibraryPanel(BrowserView& browser_view);
  AuxLibraryPanel(const AuxLibraryPanel&) = delete;
  AuxLibraryPanel& operator=(const AuxLibraryPanel&) = delete;
  ~AuxLibraryPanel() override;

  // Whether this window shows the Library here: its tabs run across the top
  // and are drawn now, and it has a Library.
  bool Available() const;
  // Open, or on its way in.
  bool open() const { return open_; }
  void Toggle();
  void ShowAndFocusSearch();

  // For the layout: how far in it is, 0 to 1; whether it is on its way; and
  // the width it takes when it is all the way in.
  double shown() const { return slide_.GetCurrentValue(); }
  bool sliding() const { return slide_.is_animating(); }
  int PreferredPanelWidth() const;
  // `width` is its full width, of which its bounds show the leading part;
  // `content_top` is where its content starts, under the tab row it shares the
  // top of the window with, and `surface_top` where the frame's own painting
  // of the window's surface ends.
  void SetPlacement(int width, int content_top, int surface_top);
  // Blank parts of it drag the window, as the sidebar's do.
  bool IsPositionInWindowCaption(const gfx::Point& point);

  // The window is about to change profile in place, or to go: the Library of
  // the profile it leaves goes. Resume() loads the next one's if the panel is
  // open.
  void Retire();
  void Resume();

  // views::View:
  void AddedToWidget() override;
  void Layout(PassKey) override;
  void OnPaint(gfx::Canvas* canvas) override;
  bool OnKeyPressed(const ui::KeyEvent& event) override;

  // views::ResizeAreaDelegate:
  void OnResize(int resize_amount, bool done_resizing) override;

  // views::AnimationDelegateViews:
  void AnimationProgressed(const gfx::Animation* animation) override;
  void AnimationEnded(const gfx::Animation* animation) override;

 private:
  // Tabs across the top, in a window of a profile that keeps a Library.
  bool Supported() const;
  void SetOpen(bool open);
  // Follows the window's state: slides in or out, or takes a new width.
  void StateChanged(bool animate);
  // The Library's view and the feed under it, made as it first opens.
  void EnsureLibrary();
  void DiscardLibrary();
  void UpdateResizeEdge();

  const raw_ref<BrowserView> browser_view_;
  const raw_ptr<tabs::VerticalTabStripStateController> state_;
  base::CallbackListSubscription state_changed_;
  base::CallbackListSubscription mode_changed_;

  gfx::SlideAnimation slide_{this};
  bool open_ = false;
  bool retired_ = false;
  int full_width_ = 0;
  int content_top_ = 0;
  int surface_top_ = 0;
  // The width under the pointer while the edge is dragged, and the one the
  // drag began at.
  std::optional<int> drag_width_;
  int drag_origin_ = 0;

  // Everything the panel shows, at the panel's full width.
  raw_ptr<views::View> content_ = nullptr;
  raw_ptr<views::ResizeArea> resize_area_ = nullptr;
  raw_ptr<ResizeEdge> resize_edge_ = nullptr;

  // The feed, as the sidebar's body has it.
  std::unique_ptr<BookmarkTabAssociations> associations_;
  std::unique_ptr<AuxChatsController> chats_;
  raw_ptr<AuxChatsSection> chats_section_ = nullptr;
  raw_ptr<AuxLibraryView> library_ = nullptr;
  raw_ptr<AuxSidebarToast> toast_ = nullptr;

  base::WeakPtrFactory<AuxLibraryPanel> weak_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_PANEL_H_
