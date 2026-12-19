// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_profile_preview_retention.h"

#include <algorithm>
#include <utility>

#include "base/check.h"
#include "base/check_op.h"
#include "base/i18n/rtl.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/vertical_tab_strip_state_controller.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_profile_preview_admission.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/multi_contents_view.h"
#include "chrome/browser/ui/views/toolbar/toolbar_view.h"
#include "ui/display/screen.h"
#include "ui/events/event.h"
#include "ui/gfx/geometry/outsets.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/views/event_monitor.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"

namespace aux {

ProfilePreviewRetention::ProfilePreviewRetention(
    BrowserWindowInterface& browser,
    views::View& region,
    ProfilePreviewAdmission& admission,
    base::RepeatingCallback<bool()> force_collapse_locked)
    : browser_(browser.GetWeakPtr()),
      region_(&region),
      admission_(admission.GetWeakPtr()),
      force_collapse_locked_(std::move(force_collapse_locked)) {
  CHECK(force_collapse_locked_);
  // Keep the region tracked while it moves between parents.
  region_.SetTrackEntireViewHierarchy(true);
  observed_model_ = browser.GetTabStripModel();
  CHECK(observed_model_);
  observed_model_->AddObserver(this);
}

ProfilePreviewRetention::~ProfilePreviewRetention() {
  Retire();
}

bool ProfilePreviewRetention::AttachToWidget() {
  if (retired_ || !browser_ || !admission_ || !region_.view()) {
    return false;
  }
  if (monitor_) {
    return true;
  }
  views::Widget* widget = region_.view()->GetWidget();
  if (!widget || !widget->GetTopLevelWidget()) {
    return false;
  }
  // Watch the whole browser window: the pointer reaching the window edge
  // holds the preview even where the region itself is not under it.
  const gfx::NativeWindow window =
      widget->GetTopLevelWidget()->GetNativeWindow();
  if (!window) {
    return false;
  }
  monitor_ = views::EventMonitor::CreateWindowMonitor(
      this, window, {ui::EventType::kMouseMoved, ui::EventType::kMouseExited});
  return !!monitor_;
}

void ProfilePreviewRetention::DetachFromWidget() {
  monitor_.reset();
  // Without the monitor the edge can no longer release its hold.
  if (admission_) {
    admission_->ClearEdgeRetentionWithoutLayout();
  }
}

void ProfilePreviewRetention::Retire() {
  retired_ = true;
  DetachFromWidget();
  TabStripModelObserver::StopObservingAll(this);
  observed_model_ = nullptr;
}

void ProfilePreviewRetention::ToolbarPointerChanged(bool inside) {
  if (retired_ || !browser_ || !admission_ || !region_.view()) {
    return;
  }
  BrowserView* browser_view =
      BrowserView::GetBrowserViewForBrowser(browser_.get());
  admission_->SetBrowserRetention(inside && browser_view &&
                                  browser_view->ShouldDrawVerticalTabStrip());
}

bool ProfilePreviewRetention::RetainedPointerInside() const {
  if (retired_ || !browser_ || !admission_ || !region_.view() ||
      !admission_->retained()) {
    return false;
  }
  const views::View* region = region_.view();
  if (!region->GetWidget()) {
    return false;
  }
  BrowserView* browser_view =
      BrowserView::GetBrowserViewForBrowser(browser_.get());
  if (!browser_view) {
    return false;
  }
  // The region plus the gutter on its outer and vertical sides, reaching up
  // over the toolbar band so a pointer moving from the toolbar keeps it.
  gfx::Rect bounds = region->GetBoundsInScreen();
  const int gutter = frame_metrics::Gutter();
  bounds.Outset(gfx::Outsets::TLBR(gutter, base::i18n::IsRTL() ? 0 : gutter,
                                   gutter, base::i18n::IsRTL() ? gutter : 0));
  const views::View* toolbar = browser_view->toolbar();
  if (toolbar && toolbar->GetWidget()) {
    const gfx::Rect toolbar_bounds = toolbar->GetBoundsInScreen();
    bounds.Union(gfx::Rect(bounds.x(), toolbar_bounds.y(), bounds.width(),
                           std::max(0, bounds.y() - toolbar_bounds.y())));
  }
  display::Screen* screen = display::Screen::Get();
  if (!screen) {
    return false;
  }
  const gfx::Point cursor = screen->GetCursorScreenPoint();
  return bounds.Contains(cursor) || EdgeContains(cursor);
}

bool ProfilePreviewRetention::EdgeContains(
    const gfx::Point& screen_point) const {
  if (retired_ || !browser_ || !admission_ || !region_.view()) {
    return false;
  }
  BrowserView* browser_view =
      BrowserView::GetBrowserViewForBrowser(browser_.get());
  const views::Widget* widget = region_.view()->GetWidget();
  const tabs::VerticalTabStripStateController* state =
      tabs::VerticalTabStripStateController::From(browser_.get());
  if (!browser_view || !widget) {
    return false;
  }
  if (!browser_view->ShouldDrawVerticalTabStrip() || !state ||
      !state->IsCollapsed() || force_collapse_locked_.Run()) {
    return false;
  }
  if (!widget->GetNativeWindow()) {
    return false;
  }
  // The edge strip runs down the window's outer side beside the page
  // contents; without visible contents it spans the window's full height.
  gfx::Rect band = widget->GetWindowBoundsInScreen();
  const views::View* contents = browser_view->multi_contents_view();
  if (contents && contents->GetVisible()) {
    const gfx::Rect contents_bounds = contents->GetBoundsInScreen();
    if (!contents_bounds.IsEmpty()) {
      band.set_y(contents_bounds.y());
      band.set_height(contents_bounds.height());
    }
  }
  if (!band.Contains(screen_point)) {
    return false;
  }
  const bool rtl = base::i18n::IsRTL();
  const int width = frame_metrics::Gutter();
  const gfx::Rect edge(rtl ? band.right() - width : band.x(), band.y(), width,
                       band.height());
  return edge.Contains(screen_point);
}

void ProfilePreviewRetention::OnEvent(const ui::Event& event) {
  if (retired_ || !browser_ || !admission_ || !monitor_) {
    return;
  }
  switch (event.type()) {
    case ui::EventType::kMouseMoved:
    case ui::EventType::kMouseDragged:
    case ui::EventType::kMouseExited:
      break;
    default:
      return;
  }
  admission_->SetEdgeRetention(EdgeContains(monitor_->GetLastMouseLocation()));
}

void ProfilePreviewRetention::OnTabStripModelDestroyed(TabStripModel* model) {
  CHECK_EQ(observed_model_, model);
  Retire();
}

}  // namespace aux
