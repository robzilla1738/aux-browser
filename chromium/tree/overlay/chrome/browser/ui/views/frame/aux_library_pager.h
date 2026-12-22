// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_PAGER_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_PAGER_H_

#include <memory>
#include <string>

#include "base/callback_list.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/views/frame/aux_library_swipe.h"
#include "chrome/browser/ui/views/tabs/hovercard/tab_hover_card_controller.h"
#include "ui/compositor/compositor_animation_observer.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/view_observer.h"
#include "ui/views/view_tracker.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_observer.h"

class BrowserWindowInterface;
class VerticalTabStripRegionView;
namespace ui { class Compositor; }

namespace aux {
class AuxChatsController;
class AuxLibraryView;
class AuxSidebarToast;

// Library and Widgets flank the active Space in the sidebar. The same swipe
// moves it, the Show Library command and its back button spring it, and
// LibrarySwipe owns where it is. The top row and footer stay put; the Space's
// own content (pins, the list, the address row) slides off as the Library
// slides in, clipped to the sidebar. While it shows, the Space's content is
// out of reach: not under the pointer, not in the accessibility tree, and
// focus that wanders into it comes back to the Library's search.
class AuxLibraryPager final : public views::ViewObserver,
                              public views::WidgetObserver,
                              public views::FocusChangeListener,
                              public ui::CompositorAnimationObserver {
 public:
  AuxLibraryPager(BrowserWindowInterface& browser, VerticalTabStripRegionView& region);
  ~AuxLibraryPager() override;

  // Pick up the sidebar at its current position, including during a glide.
  bool Begin(float leading_delta);
  // How far they moved, in widths of the sidebar (-1 Library, +1 Widgets).
  void Move(float delta);
  // They lifted, at `velocity` widths per second.
  void Release(float velocity);
  // The gesture was cancelled: back where it started.
  void Interrupt();
  // The same spring, from wherever it is. Showing can focus the search.
  void Show(bool focus_search);
  void Hide();

  bool tracking() const { return swipe_.phase() == LibrarySwipe::Phase::kTracking; }
  bool moving() const { return swipe_.moving(); }
  bool shown() const { return swipe_.phase() == LibrarySwipe::Phase::kShown; }
  // The Library is out, or on its way there.
  bool library_target() const {
    return swipe_.phase() != LibrarySwipe::Phase::kHidden && swipe_.target() < 0;
  }

 private:
  void Dispatch(LibrarySwipe::Event event);
  void Run(const LibrarySwipe::Effect& effect);
  void Prepare(bool from_shown);
  void Place(double position);
  void Landed(bool shown);
  // The Space's own content, out of reach while the Library covers it.
  void SetSpaceContentReachable(bool reachable);
  AuxLibraryView* EnsureLibrary();
  bool CreateWidgets();
  views::View* Page();
  void FocusPage();
  gfx::Rect LibraryBounds() const;
  std::string CurrentKey() const;
  void OnWindowState();
  void ObserveWidget();

  void StartFrames();
  void StopFrames();
  void Step();
  void BackstopStep();
  // ui::CompositorAnimationObserver:
  void OnAnimationStep(base::TimeTicks timestamp) override;
  void OnCompositingShuttingDown(ui::Compositor* compositor) override;
  // views::ViewObserver: the column follows the sidebar's size.
  void OnViewBoundsChanged(views::View* observed_view) override;
  // views::WidgetObserver:
  void OnWidgetActivationChanged(views::Widget* widget, bool active) override;
  void OnWidgetDestroying(views::Widget* widget) override;
  // views::FocusChangeListener:
  void OnDidChangeFocus(views::View* focused_before, views::View* focused_now) override;

  base::WeakPtr<BrowserWindowInterface> browser_;
  views::ViewTracker region_;
  LibrarySwipe swipe_;
  // The Library, made the first time it comes in; the Space it came over.
  views::ViewTracker library_;
  // Widgets belong to this window's Space. Drop their WebContents on close,
  // so a hidden sidebar never runs custom widgets or shows another Space.
  views::ViewTracker widgets_;
  bool widgets_side_ = false;
  std::string library_key_;
  bool focus_search_ = false;
  // No hover card while the sidebar slides.
  std::unique_ptr<TabHoverCardController::ScopedHideHoverCardLock> hover_lock_;
  raw_ptr<views::FocusManager> focus_manager_ = nullptr;
  raw_ptr<ui::Compositor> compositor_ = nullptr;
  base::TimeTicks last_step_;
  // Frames stop while the window is hidden or occluded, and a flight must
  // still land: this steps it whenever no frame has for a while.
  base::RepeatingTimer backstop_;
  // A flight that outlives this lands at once.
  base::OneShotTimer flight_limit_;
  base::CallbackListSubscription window_state_;
  base::ScopedObservation<views::View, views::ViewObserver> region_observation_{this};
  base::ScopedObservation<views::Widget, views::WidgetObserver> widget_observation_{this};
  base::WeakPtrFactory<AuxLibraryPager> weak_factory_{this};
};

// The Library's view for `browser`, wherever it is shown: in the sidebar or
// beside the page. `chats` and `toast` find its feed and its notices, and
// `back` puts it away.
std::unique_ptr<AuxLibraryView> CreateLibraryView(
    BrowserWindowInterface& browser,
    base::RepeatingCallback<AuxChatsController*()> chats,
    base::RepeatingCallback<AuxSidebarToast*()> toast,
    base::RepeatingClosure back);

// Shows `browser`'s Library and focuses its search: in the sidebar as the
// swipe would open it, or beside the page with tabs across the top. False when
// this window has no Library to show.
bool ShowAuxLibrary(BrowserWindowInterface& browser);
// The Library's button: shows it, or puts it away.
bool ToggleAuxLibrary(BrowserWindowInterface& browser);
bool CanShowAuxLibrary(BrowserWindowInterface& browser);
// Whether it shows now, or is on its way in.
bool IsAuxLibraryShown(BrowserWindowInterface& browser);
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_PAGER_H_
