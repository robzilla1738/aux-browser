// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_saved_entry_drop_target.h"

#include <algorithm>
#include <string>
#include <utility>
#include <vector>

#include "base/check.h"
#include "base/functional/bind.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/aux_pinned_tab_entry_identity.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_cross_section_drag_preview.h"
#include "chrome/browser/ui/views/frame/aux_profile_preview_admission.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_presentation.h"
#include "chrome/browser/ui/views/frame/base_tab_strip_region_view.h"
#include "chrome/browser/ui/views/tabs/common/pinned_tab_container_view.h"
#include "chrome/browser/ui/views/tabs/common/tab_drag_handler.h"
#include "chrome/browser/ui/views/tabs/common/tab_view.h"
#include "chrome/browser/ui/views/tabs/common/unpinned_tab_container_view.h"
#include "chrome/browser/ui/views/tabs/dragging/drag_session_data.h"
#include "chrome/browser/ui/views/tabs/dragging/tab_drag_context.h"
#include "chrome/browser/ui/views/tabs/dragging/tab_drag_controller.h"
#include "chrome/browser/ui/views/tabs/vertical/vertical_pinned_tab_entries_view.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"
#include "ui/compositor/layer.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/view_utils.h"

namespace aux {
namespace {

// Where a tab lands in an empty saved row: the band that opens there, drawn
// in from its edges to line up with the tab rows below it.
constexpr auto kEmptyRowTargetInsets = gfx::Insets::TLBR(4, 8, 8, 8);
// Once the list has scrolled, a band this tall along its top drops into the
// tab list rather than the saved row above it.
constexpr int kUnpinnedTopBandHeight = 15;
// The empty saved row's drop band when the region has no pinned container.
constexpr int kEmptyRowFallbackHeight = 52;

// The strip's own tab for a dragged page, unless it sits in a group: a saved
// entry holds a single page, never a member of a group.
tabs::TabInterface* UngroupedTab(TabStripModel& model,
                                 content::WebContents* contents) {
  const int index = model.GetIndexOfWebContents(contents);
  if (index == TabStripModel::kNoTab) {
    return nullptr;
  }
  tabs::TabInterface* tab = model.GetTabAtIndex(index);
  return tab && !tab->GetGroup() ? tab : nullptr;
}

}  // namespace

SavedEntryDropRoute GetSavedEntryDropRoute(
    TabDragContext* context,
    const VerticalPinnedTabEntriesView& pins,
    BaseTabStripRegionView& region,
    const views::ScrollView* scroll,
    const gfx::Point& point_in_screen) {
  if (!context || (!region.GetPinnedTabsContainer() &&
                   !region.GetUnpinnedTabsContainer())) {
    return SavedEntryDropRoute::kNone;
  }
  TabDragController* controller = context->GetDragController();
  if (!controller || !controller->active() ||
      controller->attached_context() != context) {
    return SavedEntryDropRoute::kNone;
  }
  const DragSessionData& session = controller->GetSessionData();
  const bool any_pinned = std::ranges::any_of(
      session.tab_drag_data_, [](const TabDragData& data) { return data.pinned; });
  // A scrolled list takes drops along its top edge into the tabs.
  if (scroll && scroll->contents() && !any_pinned &&
      scroll->contents()->GetVisibleBounds().y() >= 1 &&
      region.GetUnpinnedTabsContainer()) {
    const gfx::Rect bounds = scroll->GetBoundsInScreen();
    const gfx::Rect top_band(bounds.x(), bounds.y(), bounds.width(),
                             kUnpinnedTopBandHeight);
    if (top_band.Contains(point_in_screen)) {
      return SavedEntryDropRoute::kUnpinnedTopBand;
    }
  }
  // Unpinned tabs only, outside a dragged group, carrying at least one page.
  if (session.tab_drag_data_.empty() || any_pinned ||
      session.group_header_id()) {
    return SavedEntryDropRoute::kNone;
  }
  TabStripModel* model = context->GetTabStripModel();
  if (!model) {
    return SavedEntryDropRoute::kNone;
  }
  bool carries_page = false;
  for (const TabDragData& data : session.tab_drag_data_) {
    if (!data.contents) {
      continue;
    }
    if (!UngroupedTab(*model, data.contents)) {
      return SavedEntryDropRoute::kNone;
    }
    carries_page = true;
  }
  if (!carries_page) {
    return SavedEntryDropRoute::kNone;
  }
  gfx::Rect visible_tiles = pins.GetVisibleBounds();
  views::View::ConvertRectToScreen(&pins, &visible_tiles);
  if (pins.IsDrawn() && visible_tiles.Contains(point_in_screen)) {
    return SavedEntryDropRoute::kSavedEntries;
  }
  // Saved entries take drops only where they show; an empty row opens a band
  // where the first entry would sit.
  if (pins.HasSavedEntries() || !scroll) {
    return SavedEntryDropRoute::kNone;
  }
  gfx::Rect empty;
  if (PinnedTabContainerView* physical = region.GetPinnedTabsContainer()) {
    empty = GetAuxEmptyPinnedDropBounds(region, scroll, *physical);
  } else {
    const gfx::Rect bounds = region.GetBoundsInScreen();
    empty = gfx::Rect(bounds.x(), scroll->GetBoundsInScreen().y(),
                      bounds.width(), kEmptyRowFallbackHeight);
  }
  return empty.Contains(point_in_screen) ? SavedEntryDropRoute::kSavedEntries
                                         : SavedEntryDropRoute::kNone;
}

SavedEntryDropTarget::SavedEntryDropTarget(
    BrowserWindowInterface& browser,
    views::View& region,
    VerticalPinnedTabEntriesView& pins,
    PinnedTabContainerView& physical_pins,
    views::ScrollView& outer,
    TabDragHandler& drag,
    CrossSectionDragPreview& preview,
    ProfilePreviewAdmission& admission,
    AcquireLock acquire_lock,
    base::RepeatingClosure clear_empty_drop,
    base::RepeatingClosure saved_commit_completed)
    : browser_(browser.GetWeakPtr()),
      profile_(browser.GetProfile()),
      drag_(&drag),
      admission_(&admission),
      region_(&region),
      pins_(&pins),
      physical_pins_(&physical_pins),
      outer_(&outer),
      preview_(&preview),
      acquire_lock_(std::move(acquire_lock)),
      clear_empty_drop_(std::move(clear_empty_drop)),
      completed_(std::move(saved_commit_completed)) {
  CHECK(acquire_lock_ && clear_empty_drop_ && completed_);
}

SavedEntryDropTarget::~SavedEntryDropTarget() {
  Retire();
}

void SavedEntryDropTarget::Retire() {
  if (retired_) {
    return;
  }
  retired_ = true;
  url_ = GURL();
  title_.clear();
  RestoreDraggedView();
  auto release = std::move(lock_);
  if (auto* preview = static_cast<CrossSectionDragPreview*>(preview_.view())) {
    preview->Hide();
  }
  if (auto* pins = static_cast<VerticalPinnedTabEntriesView*>(pins_.view())) {
    pins->SetDropInsertion(std::nullopt);
  }
  destroying_.Notify();
  weak_.InvalidateWeakPtrs();
}

void SavedEntryDropTarget::OnTabDragEntered() {
  if (!Current()) {
    return;
  }
  auto weak = weak_.GetWeakPtr();
  static_cast<VerticalPinnedTabEntriesView*>(pins_.view())
      ->PreserveDropInsertionAtEnd();
  if (weak && Current()) {
    clear_empty_drop_.Run();
  }
}

TabDragContext* SavedEntryDropTarget::OnTabDragUpdated(
    DragController& controller,
    const gfx::Point& point_in_screen) {
  if (!Current()) {
    return nullptr;
  }
  TabDragContext* context = drag_->GetDragContext();
  if (controller.GetAttachedContext() != context) {
    return context;
  }
  // Exactly one tab, the one the pointer holds.
  const DragSessionData& session = controller.GetSessionData();
  const auto tab_count = std::ranges::count_if(
      session.tab_drag_data_,
      [](const TabDragData& data) { return !data.is_group_header; });
  if (tab_count != 1 ||
      session.source_view_index_ >= session.tab_drag_data_.size()) {
    Cleanup(/*retain_insertion=*/true);
    return nullptr;
  }
  content::WebContents* contents =
      session.tab_drag_data_[session.source_view_index_].contents.get();
  views::View* view = contents ? context->GetTabForContents(contents) : nullptr;
  auto* tab = view ? views::AsViewClass<TabView>(view) : nullptr;
  if (!contents || !tab) {
    Cleanup(/*retain_insertion=*/true);
    return nullptr;
  }
  url_ = contents->GetVisibleURL();
  if (!url_.is_valid()) {
    url_ = contents->GetLastCommittedURL();
  }
  title_ = contents->GetTitle();

  auto weak = weak_.GetWeakPtr();
  auto* pins = static_cast<VerticalPinnedTabEntriesView*>(pins_.view());
  std::optional<gfx::Rect> target;
  if ((pins->GetVisible() && !pins->GetBoundsInScreen().IsEmpty()) ||
      pins->HasSavedEntries()) {
    target = pins->UpdateDropInsertion(point_in_screen);
  } else {
    target = GetAuxEmptyPinnedDropBounds(
        *region_.view(), static_cast<views::ScrollView*>(outer_.view()),
        *static_cast<PinnedTabContainerView*>(physical_pins_.view()));
    target->Inset(kEmptyRowTargetInsets);
  }
  if (!weak || !Current()) {
    return nullptr;
  }
  // Nowhere to land: the tab shows again and no preview stands in for it.
  if (!url_.is_valid() || !target || target->IsEmpty()) {
    RestoreDraggedView();
    auto release = std::move(lock_);
    static_cast<CrossSectionDragPreview*>(preview_.view())->Hide();
    return context;
  }
  if (admission_->hover_expanded() && !lock_) {
    auto lock = acquire_lock_.Run();
    if (!weak || !Current()) {
      return nullptr;
    }
    CHECK(lock);
    lock_ = std::move(lock);
  }
  views::View* region = region_.view();
  static_cast<CrossSectionDragPreview*>(preview_.view())
      ->Update(tab->data().title, tab->data().favicon,
               views::View::ConvertRectFromScreen(region,
                                                  tab->GetBoundsInScreen()),
               views::View::ConvertRectFromScreen(region, *target),
               /*target_is_pinned_tile=*/true);
  if (!weak || !Current()) {
    return nullptr;
  }
  // The preview stands in for the tab, which hides until the drag ends.
  if (hidden_.view() != tab) {
    RestoreDraggedView();
    hidden_.SetView(tab);
    if (!tab->layer()) {
      tab->SetPaintToLayer();
      tab->layer()->SetFillsBoundsOpaquely(false);
    }
    previous_opacity_ = tab->layer()->opacity();
    tab->layer()->SetOpacity(0.f);
    tab->SchedulePaint();
  }
  return context;
}

void SavedEntryDropTarget::OnTabDragExited(const gfx::Point&) {
  Cleanup(/*retain_insertion=*/true);
}

void SavedEntryDropTarget::OnTabDragEnded() {
  Cleanup(/*retain_insertion=*/true);
}

bool SavedEntryDropTarget::CanDropTab() {
  return Current() && url_.is_valid();
}

void SavedEntryDropTarget::HandleTabDrop(DragController& controller) {
  if (!CanDropTab()) {
    return;
  }
  const DragSessionData& session = controller.GetSessionData();
  if (session.group_header_id()) {
    Cleanup(/*retain_insertion=*/true);
    return;
  }
  TabStripModel* model = browser_->GetTabStripModel();
  std::vector<tabs::TabHandle> handles;
  for (const TabDragData& data : session.tab_drag_data_) {
    if (!data.contents) {
      continue;
    }
    tabs::TabInterface* tab = UngroupedTab(*model, data.contents);
    if (!tab) {
      Cleanup(/*retain_insertion=*/true);
      return;
    }
    handles.push_back(tab->GetHandle());
  }
  if (handles.size() != 1 || !handles.front().Get()) {
    Cleanup(/*retain_insertion=*/true);
    return;
  }
  const std::string existing_id =
      GetRememberedPinnedTabEntryId(*handles.front().Get()->GetContents())
          .value_or(std::string());
  static_cast<VerticalPinnedTabEntriesView*>(pins_.view())
      ->CommitDroppedEntryAsync(
          url_, title_, existing_id,
          base::BindOnce(
              [](base::WeakPtr<SavedEntryDropTarget> self,
                 std::vector<tabs::TabHandle> handles, bool committed,
                 std::string id) {
                if (!self || !self->Current()) {
                  return;
                }
                if (committed) {
                  // The tab may have closed, joined a group or moved to
                  // another window while the entry was saved.
                  TabStripModel* model = self->browser_->GetTabStripModel();
                  std::vector<int> indices;
                  for (const tabs::TabHandle& handle : handles) {
                    tabs::TabInterface* tab = handle.Get();
                    const int index =
                        tab ? model->GetIndexOfTab(tab) : TabStripModel::kNoTab;
                    if (index == TabStripModel::kNoTab || tab->GetGroup() ||
                        !tab->GetContents() ||
                        tab->GetContents()->GetBrowserContext() !=
                            self->profile_) {
                      self->Cleanup(/*retain_insertion=*/true);
                      return;
                    }
                    RememberPinnedTabEntryId(*tab->GetContents(), id);
                    indices.push_back(index);
                  }
                  model->PinTabsForAuxSavedEntryDrop(indices);
                  if (!self || !self->Current()) {
                    return;
                  }
                  self->completed_.Run();
                }
                if (self && self->Current()) {
                  self->Cleanup(/*retain_insertion=*/true);
                }
              },
              weak_.GetWeakPtr(), std::move(handles)));
}

base::CallbackListSubscription SavedEntryDropTarget::RegisterWillDestroyCallback(
    base::OnceClosure callback) {
  return destroying_.Add(std::move(callback));
}

bool SavedEntryDropTarget::Current() const {
  return !retired_ && browser_ && browser_->GetProfile() == profile_ &&
         region_.view() && pins_.view() && physical_pins_.view() &&
         outer_.view() && preview_.view() && drag_->GetDragContext() &&
         drag_->GetDragContext()->GetTabStripModel() ==
             browser_->GetTabStripModel();
}

void SavedEntryDropTarget::Cleanup(bool retain_insertion) {
  url_ = GURL();
  title_.clear();
  RestoreDraggedView();
  // The lock goes when this returns, after the preview and row settle.
  auto release = std::move(lock_);
  auto weak = weak_.GetWeakPtr();
  if (auto* preview = static_cast<CrossSectionDragPreview*>(preview_.view())) {
    preview->Hide();
  }
  if (!weak || !Current()) {
    return;
  }
  // A drag that is still live keeps its place open, at the end when none
  // is chosen.
  auto* pins = static_cast<VerticalPinnedTabEntriesView*>(pins_.view());
  if (retain_insertion) {
    pins->PreserveDropInsertionAtEnd();
  } else {
    pins->SetDropInsertion(std::nullopt);
  }
  if (weak && Current()) {
    clear_empty_drop_.Run();
  }
}

void SavedEntryDropTarget::RestoreDraggedView() {
  views::View* view = hidden_.view();
  if (view && previous_opacity_ && view->layer()) {
    view->layer()->SetOpacity(*previous_opacity_);
    view->SchedulePaint();
  }
  hidden_.SetView(nullptr);
  previous_opacity_.reset();
}

}  // namespace aux
