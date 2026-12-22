// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_strip_split_drop.h"

#include <algorithm>
#include <utility>

#include "base/location.h"
#include "base/time/time.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tab_ui_helper.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/tab_style.h"
#include "chrome/browser/ui/views/frame/aux_haptics.h"
#include "chrome/browser/ui/views/frame/aux_split_commands.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/multi_contents_view.h"
#include "chrome/browser/ui/views/tabs/tab.h"
#include "components/split_tabs/split_pane_tree.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/models/image_model.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/views/view.h"
#include "ui/views/view_utils.h"

namespace aux {
namespace {

// How long the tab stays put over another before it means to join it, rather
// than pass, and how far the pointer may stray meanwhile.
constexpr base::TimeDelta kHold = base::Milliseconds(260);
constexpr int kStill = 4;
// The share of the other tab it covers to be over it. The two change places
// at half.
constexpr float kCovered = 0.25f;

}  // namespace

StripSplitDrop::StripSplitDrop(BrowserWindowInterface& browser,
                               tabs::TabInterface& tab,
                               tabs::TabHandle open_before,
                               TabViewAt tab_view_at)
    : browser_(browser.GetWeakPtr()),
      tab_(tab.GetHandle()),
      open_before_(open_before),
      tab_view_at_(std::move(tab_view_at)) {}

StripSplitDrop::~StripSplitDrop() {
  Clear();
}

bool StripSplitDrop::HasPartner() const {
  return carried_ || Partner();
}

void StripSplitDrop::OverWindow(const gfx::Point& screen_point) {
  hold_.Stop();
  BrowserView* const view =
      browser_ ? BrowserView::GetBrowserViewForBrowser(browser_.get())
               : nullptr;
  MultiContentsView* const panes = Panes();
  tabs::TabInterface* const tab = tab_.Get();
  if (!panes || !tab ||
      !view->contents_container()->GetBoundsInScreen().Contains(screen_point)) {
    Clear();
    return;
  }
  if (!carried_) {
    LetGo();
    // Pressing the tab opened it. The page it is carried onto is the one that
    // was open before.
    tabs::TabInterface* const partner = Partner();
    if (!partner) {
      return;
    }
    carried_ = true;
    Model()->ActivateTabAt(Model()->GetIndexOfTab(partner));
  }
  const gfx::Point point =
      views::View::ConvertPointFromScreen(panes, screen_point);
  tabs::TabInterface* target = Model()->GetActiveTab();
  // Over a split, the pane under the pointer is the one that divides.
  if (panes->IsInSplitView()) {
    if (content::WebContents* const under =
            panes->GetAuxSplitDropContents(point)) {
      target = tabs::TabInterface::MaybeGetFromContents(under);
    }
  }
  if (!CanJoinNativeSplit(*browser_, target, tab)) {
    LetGo();
    return;
  }
  const SplitDrop drop =
      SplitDropAt(panes->GetAuxSplitDropTarget(point), point,
                  /*moving_pane=*/false);
  const tabs::TabHandle was = std::exchange(target_, target->GetHandle());
  if (was != target_) {
    PerformHaptic(Haptic::kLevelChange);
  } else if (leading_ != drop.before || stacked_ != drop.stacked) {
    PerformHaptic(Haptic::kAlignment);
  }
  leading_ = drop.before;
  stacked_ = drop.stacked;
  TabUIHelper* const ui = TabUIHelper::From(tab);
  preview_.Show(*browser_, *panes, ui->GetTitle(), ui->GetFavicon(), leading_,
                point, stacked_);
}

void StripSplitDrop::ReturnToStrip() {
  if (carried_) {
    Clear();
  }
}

void StripSplitDrop::OverStrip(const gfx::Point& screen_point) {
  tabs::TabInterface* const covered = CoveredTab();
  const tabs::TabHandle handle =
      covered ? covered->GetHandle() : tabs::TabHandle::Null();
  if (handle == target_ && covered) {
    return;
  }
  LetGo();
  if (!covered) {
    covered_ = handle;
    hold_.Stop();
    return;
  }
  const gfx::Vector2d strayed = screen_point - still_at_;
  if (handle != covered_ || !hold_.IsRunning() ||
      std::max(std::abs(strayed.x()), std::abs(strayed.y())) > kStill) {
    covered_ = handle;
    still_at_ = screen_point;
    hold_.Start(FROM_HERE, kHold, this, &StripSplitDrop::Hold);
  }
}

void StripSplitDrop::Clear() {
  hold_.Stop();
  LetGo();
  if (!std::exchange(carried_, false)) {
    return;
  }
  tabs::TabInterface* const tab = tab_.Get();
  TabStripModel* const model = Model();
  const int index =
      tab && model ? model->GetIndexOfTab(tab) : TabStripModel::kNoTab;
  if (index != TabStripModel::kNoTab && !model->closing_all()) {
    model->ActivateTabAt(index);
  }
}

void StripSplitDrop::Abandon() {
  hold_.Stop();
  LetGo();
  carried_ = false;
}

void StripSplitDrop::Drop() {
  hold_.Stop();
  tabs::TabInterface* const tab = tab_.Get();
  tabs::TabInterface* const target = target_.Get();
  if (browser_ && tab && target &&
      JoinNativeSplit(*browser_, target, tab,
                      stacked_ ? split_tabs::SplitPaneTree::Axis::kVertical
                               : split_tabs::SplitPaneTree::Axis::kHorizontal,
                      leading_)) {
    PerformHaptic(Haptic::kLevelChange);
    // The tab dropped is the one to go on with.
    carried_ = true;
  }
  Clear();
}

TabStripModel* StripSplitDrop::Model() const {
  return browser_ ? browser_->GetTabStripModel() : nullptr;
}

MultiContentsView* StripSplitDrop::Panes() const {
  BrowserView* const view =
      browser_ ? BrowserView::GetBrowserViewForBrowser(browser_.get())
               : nullptr;
  return view ? view->multi_contents_view() : nullptr;
}

tabs::TabInterface* StripSplitDrop::Partner() const {
  TabStripModel* const model = Model();
  tabs::TabInterface* const tab = tab_.Get();
  if (!model || !tab) {
    return nullptr;
  }
  tabs::TabInterface* latest = nullptr;
  for (int i = 0; i < model->count(); ++i) {
    tabs::TabInterface* const other = model->GetTabAtIndex(i);
    const views::View* const view = tab_view_at_.Run(i);
    // Another Space's tabs are in the model but not on the strip.
    if (view && view->GetVisible() && !view->bounds().IsEmpty() &&
        CanJoinNativeSplit(*browser_, other, tab)) {
      if (other->GetHandle() == open_before_) {
        return other;
      }
      if (!latest || other->GetContents()->GetLastActiveTimeTicks() >
                         latest->GetContents()->GetLastActiveTimeTicks()) {
        latest = other;
      }
    }
  }
  return latest;
}

tabs::TabInterface* StripSplitDrop::CoveredTab() const {
  TabStripModel* const model = Model();
  tabs::TabInterface* const tab = tab_.Get();
  const int index =
      model && tab ? model->GetIndexOfTab(tab) : TabStripModel::kNoTab;
  const views::View* const dragged =
      index == TabStripModel::kNoTab ? nullptr : tab_view_at_.Run(index);
  if (!dragged) {
    return nullptr;
  }
  const gfx::Rect bounds = dragged->GetBoundsInScreen();
  for (const int beside : {index - 1, index + 1}) {
    if (!model->ContainsIndex(beside)) {
      continue;
    }
    const views::View* const view = tab_view_at_.Run(beside);
    if (!view || !view->GetVisible() || view->bounds().IsEmpty()) {
      continue;
    }
    // Neighbors overlap a little even at rest.
    const int covered =
        gfx::IntersectRects(bounds, view->GetBoundsInScreen()).width() -
        TabStyle::Get()->GetTabOverlap();
    tabs::TabInterface* const other = model->GetTabAtIndex(beside);
    if (covered >= kCovered * std::min(bounds.width(), view->width()) &&
        CanJoinNativeSplit(*browser_, other, tab)) {
      return other;
    }
  }
  return nullptr;
}

void StripSplitDrop::Hold() {
  tabs::TabInterface* const covered = CoveredTab();
  MultiContentsView* const panes = Panes();
  if (!covered || !panes || covered->GetHandle() != covered_) {
    return;
  }
  target_ = covered_;
  stacked_ = false;
  const int index = Model()->GetIndexOfTab(covered);
  leading_ = Model()->GetIndexOfTab(tab_.Get()) < index;
  PerformHaptic(Haptic::kLevelChange);
  if (Tab* const view =
          views::AsViewClass<Tab>(tab_view_at_.Run(index))) {
    view->ShowHover(TabStyle::ShowHoverStyle::kPronounced);
    lit_.SetView(view);
  }
  // The page shows the dragged tab; the other half, the tab it joins.
  TabUIHelper* const ui = TabUIHelper::From(covered);
  preview_.Show(*browser_, *panes, ui->GetTitle(), ui->GetFavicon(), !leading_,
                std::nullopt, /*stacked=*/false);
}

void StripSplitDrop::LetGo() {
  target_ = tabs::TabHandle::Null();
  preview_.Hide();
  if (Tab* const view = views::AsViewClass<Tab>(lit_.view())) {
    view->HideHover(TabStyle::HideHoverStyle::kGradual);
  }
  lit_.SetView(nullptr);
}

}  // namespace aux
