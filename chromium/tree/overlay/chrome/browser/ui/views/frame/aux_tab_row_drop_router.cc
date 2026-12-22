// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_space_bookmarks.h"
#include "chrome/browser/ui/views/frame/aux_tab_row_drop_router.h"
#include <limits>
#include <optional>
#include <vector>
#include "chrome/browser/ui/views/frame/aux_organization_ui_commands.h"
#include "chrome/grit/aux_library_strings.h"
#include "chrome/grit/generated_resources.h"
#include "ui/base/l10n/l10n_util.h"
#include <algorithm>
#include <utility>
#include "base/functional/bind.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/aux_pinned_tab_entry_identity.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_bookmarks_section.h"
#include "chrome/browser/ui/views/frame/aux_cross_section_drag_preview.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_haptics.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_delegate.h"
#include "chrome/browser/ui/views/frame/aux_profile_preview_admission.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_presentation.h"
#include "chrome/browser/ui/views/frame/aux_split_commands.h"
#include "chrome/browser/ui/views/frame/aux_vertical_tab_bookmarks_view.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/multi_contents_view.h"
#include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"
#include "chrome/browser/ui/views/tabs/common/pinned_tab_container_view.h"
#include "chrome/browser/ui/views/tabs/vertical/vertical_pinned_tab_entries_view.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"
#include "base/time/time.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/views/background.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/style/typography.h"
#include "ui/views/widget/widget.h"
#include "ui/color/color_id.h"
namespace aux {
TabRowDropRouter::TabRowDropRouter(BrowserWindowInterface& browser,
    VerticalTabStripRegionView& region, views::ScrollView& body,
    AuxBookmarksSection& bookmarks, views::View& tabs,
    VerticalPinnedTabEntriesView& pins,
    PinnedTabContainerView& live_pins, CrossSectionDragPreview& preview,
    OrganizationWindowDelegate& window)
    : browser_(browser.GetWeakPtr()), region_(region), body_(body),
      bookmarks_(bookmarks), tabs_(tabs), pins_(pins), live_pins_(live_pins),
      preview_(preview), window_(window) {}
TabRowDropRouter::~TabRowDropRouter() {
  carried_.clear();
  Clear(Target::kNone);
  preview_->Hide();
}
drag_math::Section TabRowDropRouter::SectionAt(const AuxOrganizationTreeView::OutsideDrag& drag,
                                               const gfx::Point& point) {
  auto sections = GetAuxSidebarDragSections(*region_, *body_,
      bookmarks_->expanded() ? &*bookmarks_ : nullptr, &*tabs_, *pins_);
  // A page that can't be kept has only the tab list to go to.
  if (drag.folder) sections.pins = gfx::Rect();
  else if (!CanKeepPageUrl(drag.url)) sections.pins = sections.bookmarks = gfx::Rect();
  section_ = drag_math::SectionAt(sections, point, section_);
  return section_;
}
bool TabRowDropRouter::UpdateOutsideDrop(const AuxOrganizationTreeView::OutsideDrag& drag,
                                         const gfx::Point& point) {
  if (!browser_) return false;
  const Target was = target_;
  const std::string was_folder = pinned_folder_;
  const bool was_leading = leading_;
  const bool was_stacked = stacked_;
  into_folder_ = tab_split_ = false;
  bool taken = false;
  switch (SectionAt(drag, point)) {
    case drag_math::Section::kBookmarks:
      taken = UpdateBookmarks(drag, point);
      break;
    case drag_math::Section::kPins:
      taken = UpdatePinnedFolder(drag, point) || UpdatePins(drag, point);
      break;
    case drag_math::Section::kNone:
      taken = !drag.folder && UpdateSplit(drag, point);
      break;
    case drag_math::Section::kTabs:
      break;
  }
  if (!taken) {
    Clear(Target::kNone);
    return false;
  }
  // Aux: from one place outside the list to another (Bookmarks, Pins, a
  // pinned folder, the page) is a level change on the trackpad, and the
  // page's other half an alignment. Leaving the list is the list's to feel
  // (AuxOrganizationTreeView::SetDetent), and Bookmarks and Pins feel their
  // own places.
  if (was != Target::kNone) {
    if (target_ != was || pinned_folder_ != was_folder)
      PerformHaptic(Haptic::kLevelChange);
    else if (target_ == Target::kSplit && (leading_ != was_leading || stacked_ != was_stacked))
      PerformHaptic(Haptic::kAlignment);
  }
  ShowCard(drag, point);
  return true;
}
void TabRowDropRouter::CarryRow(const AuxOrganizationTreeView::OutsideDrag& drag,
                                const gfx::Point& point, bool into_folder) {
  if (!browser_) return;
  into_folder_ = into_folder;
  // The pointer is over the list, so the next time it leaves starts afresh.
  section_ = drag_math::Section::kTabs;
  ShowCard(drag, point);
}
bool TabRowDropRouter::UpdateBookmarks(const AuxOrganizationTreeView::OutsideDrag& drag,
                                       const gfx::Point& point) {
  auto* view = bookmarks_->bookmarks_view();
  // Anywhere in the section's part of the sidebar counts: over its heading
  // the row goes first, under its last bookmark it goes last.
  const gfx::Rect rows = gfx::IntersectRects(view->GetBoundsInScreen(), body_->GetBoundsInScreen());
  if (rows.IsEmpty()) return false;
  const gfx::Point in_rows(std::clamp(point.x(), rows.x(), rows.right() - 1),
                           std::clamp(point.y(), rows.y(), rows.bottom() - 1));
  const auto insertion = drag.folder ? view->UpdateExternalFolderInsertion(in_rows)
                                     : view->UpdateExternalBookmarkInsertion(drag.url, drag.title, in_rows);
  if (!insertion) return false;
  Clear(Target::kBookmarks);
  target_ = Target::kBookmarks;
  slot_ = *insertion;
  into_folder_ = view->external_insertion_into_folder();
  return true;
}
bool TabRowDropRouter::UpdatePinnedFolder(const AuxOrganizationTreeView::OutsideDrag& drag,
                                          const gfx::Point& point) {
  auto* tree = region_->aux_pinned_folders_tree();
  const auto folder = tree ? tree->MarkFolderAt(point) : std::nullopt;
  if (!folder) return false;
  Clear(Target::kPinnedFolder);
  target_ = Target::kPinnedFolder;
  pinned_folder_ = *folder;
  into_folder_ = true;
  return true;
}
bool TabRowDropRouter::UpdatePins(const AuxOrganizationTreeView::OutsideDrag& drag,
                                  const gfx::Point& point) {
  // The tiles make room at the nearest place; with nothing pinned yet, the
  // grid shows its first place at the top of the sidebar.
  auto target = pins_->UpdateDropInsertion(point);
  if (target && target->IsEmpty()) {
    // The grid has only now come into the sidebar: lay it out to learn the place.
    if (auto* widget = region_->GetWidget()) widget->LayoutRootViewIfNecessary();
    target = pins_->UpdateDropInsertion(point);
  }
  if (!target || target->IsEmpty()) return false;
  Clear(Target::kPins);
  target_ = Target::kPins;
  slot_ = *target;
  return true;
}
bool TabRowDropRouter::UpdateSplit(const AuxOrganizationTreeView::OutsideDrag& drag,
                                   const gfx::Point& point) {
  auto* browser_view = BrowserView::GetBrowserViewForBrowser(browser_.get());
  auto* contents = browser_view ? browser_view->contents_container() : nullptr;
  auto* panes = browser_view ? browser_view->multi_contents_view() : nullptr;
  auto active = window_->SelectedLogicalTabId();
  if (!contents || !panes || region_->GetBoundsInScreen().Contains(point)) return false;
  const gfx::Rect page = contents->GetBoundsInScreen();
  if (!page.Contains(point)) return false;
  // Pressing the row opened the dragged tab; the page it is carried onto is
  // the one that was open before.
  if (active == drag.id) {
    active = drag.previous;
    if (active.empty() || active == drag.id) return false;
    carried_ = drag.id;
    window_->OpenLogicalTab(active, base::DoNothing());
  }
  if (active.empty()) return false;
  gfx::Point in_panes = point;
  views::View::ConvertPointFromScreen(panes, &in_panes);
  // Over a split, the pane under the pointer is the one that divides: the tab
  // joins that split beside it.
  if (auto* under = panes->IsInSplitView() ? panes->GetAuxSplitDropContents(in_panes) : nullptr) {
    if (const auto id = GetRememberedPinnedTabEntryId(*under); id && !id->empty() && *id != drag.id)
      active = *id;
  }
  split_target_ = active;
  // The side of the page that divides (the card, or that pane of a split)
  // the pointer is over.
  const auto drop = SplitDropAt(panes->GetAuxSplitDropTarget(in_panes), in_panes, false);
  leading_ = drop.before;
  stacked_ = drop.stacked;
  Clear(Target::kSplit);
  target_ = Target::kSplit;
  split_.Show(*browser_, *panes, drag.title, drag.image, leading_, in_panes, stacked_);
  return true;
}
void TabRowDropRouter::ShowCard(const AuxOrganizationTreeView::OutsideDrag& drag,
                                const gfx::Point& point) {
  // An expanded-on-hover sidebar stays open until the drop.
  if (auto* admission = region_->GetAuxProfilePreviewAdmission();
      admission && admission->hover_expanded() && !lock_)
    lock_ = region_->AcquireDragExpansionLock();
  using Shape = CrossSectionDragPreview::Shape;
  const bool tile = target_ == Target::kPins;
  preview_->Carry(drag.title, drag.image, drag.source, Shape::kRow, point,
                  tile ? Shape::kTile : Shape::kRow, tile ? slot_.size() : drag.source.size());
  // The page shows a split's own picture of the tab, and a folder its light:
  // the card gives way to both.
  preview_->SetShown(target_ == Target::kSplit || tab_split_ ? 0.f : into_folder_ ? 0.55f : 1.f);
}
void TabRowDropRouter::Clear(Target keep) {
  if (keep != Target::kBookmarks) bookmarks_->bookmarks_view()->ClearExternalBookmarkInsertion(true);
  if (keep != Target::kPins) {
    pins_->SetDropInsertion(std::nullopt);
    region_->ClearAuxEmptyPinnedDrop();
  }
  if (keep != Target::kPinnedFolder)
    if (auto* tree = region_->aux_pinned_folders_tree()) tree->MarkFolderAt(std::nullopt);
  if (keep != Target::kSplit) {
    split_.Hide();
    // The page showed what the tab would join; with no split it shows that tab again.
    if (!carried_.empty()) window_->OpenLogicalTab(std::exchange(carried_, {}), base::DoNothing());
  }
  if (keep != target_) target_ = Target::kNone;
}
GURL TabRowDropRouter::LiveUrl(const AuxOrganizationTreeView::OutsideDrag& drag) const {
  // The list's record of a tab's address can trail the tab (a navigation
  // still on its way). A bookmark saved under the old one would never take
  // the tab, and both would show.
  auto* model = browser_->GetTabStripModel();
  for (int i = 0; i < model->count(); ++i) {
    auto* contents = model->GetTabAtIndex(i)->GetContents();
    if (!contents || GetRememberedPinnedTabEntryId(*contents) != drag.id) continue;
    GURL url = contents->GetVisibleURL();
    if (!url.is_valid()) url = contents->GetLastCommittedURL();
    return CanKeepPageUrl(url) ? url : drag.url;
  }
  return drag.url;
}
bool TabRowDropRouter::FinishOutsideDrop(const AuxOrganizationTreeView::OutsideDrag& drag,
                                         base::OnceCallback<void(std::u16string)> failed) {
  using Shape = CrossSectionDragPreview::Shape;
  const Target target = std::exchange(target_, Target::kNone);
  // A folder that sprang open under the row moved the place it goes to.
  if (target == Target::kBookmarks)
    slot_ = bookmarks_->bookmarks_view()->external_insertion_slot().value_or(slot_);
  section_ = drag_math::Section::kNone;
  lock_.reset();
  if (!browser_) carried_.clear();
  if (!browser_) { Clear(Target::kNone); preview_->Hide(); return false; }
  if (target == Target::kSplit) carried_.clear();
  bool leaves = false;
  switch (target) {
    case Target::kBookmarks:
      // The tab stays open; Aux then shows it as that bookmark, in the place
      // the gap showed, and the card settles there.
      if (drag.folder) {
        auto* view = bookmarks_->bookmarks_view();
        leaves = view->CommitExternalTabFolder(drag.id, std::move(failed));
      } else {
        leaves = !!bookmarks_->bookmarks_view()->CommitExternalBookmark(LiveUrl(drag), drag.title);
      }
      if (leaves) preview_->Settle(slot_, Shape::kRow);
      break;
    case Target::kPins:
      pins_->CommitDroppedEntryAsync(drag.url, drag.title, drag.id, base::BindOnce(
          [](base::WeakPtr<TabRowDropRouter> router, std::string logical_id,
             bool success, std::string pin_id) {
            if (!router) return;
            if (success) router->PinLiveTab(logical_id, pin_id);
            // Nothing was pinned: the place that opened for it closes.
            else router->pins_->SetDropInsertion(std::nullopt);
          }, weak_.GetWeakPtr(), drag.id));
      preview_->Settle(slot_, Shape::kTile);
      leaves = true;
      break;
    case Target::kPinnedFolder: {
      organization::Command move;
      move.action = organization::Action::kMoveEntry;
      move.id = drag.id; move.space_id = organization::PinScope(window_->ActiveSpaceId());
      move.parent_id = pinned_folder_; move.index = std::numeric_limits<uint64_t>::max();
      std::vector<organization::Command> commands;
      commands.push_back(std::move(move));
      RunOrganizationCommands(browser_, std::move(commands), base::BindOnce(
          [](base::OnceCallback<void(std::u16string)> failed, organization::CommitResult result) {
            if (result.error != organization::Error::kNone)
              std::move(failed).Run(OrganizationErrorMessage(result.error));
          }, std::move(failed)));
      leaves = true;
      break;
    }
    case Target::kSplit:
      // The drop lands with a tap, as the zone did when it opened.
      PerformHaptic(Haptic::kLevelChange);
      window_->SplitLogicalTabs(drag.id, split_target_, stacked_, leading_,
          base::BindOnce([](base::OnceCallback<void(std::u16string)> failed, bool success) {
            if (!success) std::move(failed).Run(l10n_util::GetStringUTF16(IDS_AUX_ORG_SPLIT_FAILED));
          }, std::move(failed)));
      break;
    case Target::kNone:
      break;
  }
  // The place a pin opened stays open until the pin itself is in it.
  Clear(target == Target::kPins ? Target::kPins : Target::kNone);
  if (!preview_->landing()) preview_->Hide();
  return leaves;
}
void TabRowDropRouter::PinLiveTab(const std::string& logical_id, const std::string& pin_id) {
  if (!browser_) return;
  // As when a tab is dropped on Pins from the strip: the open page becomes the
  // pin's page. A tab that isn't loaded leaves the list for the pin instead.
  auto* model = browser_->GetTabStripModel();
  for (int i = 0; i < model->count(); ++i) {
    auto* tab = model->GetTabAtIndex(i);
    if (!tab->GetContents() || tab->GetGroup() ||
        GetRememberedPinnedTabEntryId(*tab->GetContents()) != logical_id) continue;
    RememberPinnedTabEntryId(*tab->GetContents(), pin_id);
    model->PinTabsForAuxSavedEntryDrop({i});
    region_->SavedPinConversionCompleted();
    return;
  }
  window_->ArchiveLogicalEntry(logical_id, base::DoNothing());
}
void TabRowDropRouter::CancelOutsideDrop() {
  section_ = drag_math::Section::kNone;
  into_folder_ = tab_split_ = false;
  Clear(Target::kNone);
}
void TabRowDropRouter::LandRow(const gfx::Rect& slot, bool dropped, base::OnceClosure landed) {
  using Shape = CrossSectionDragPreview::Shape;
  lock_.reset();
  section_ = drag_math::Section::kNone;
  into_folder_ = tab_split_ = false;
  if (slot.IsEmpty()) {
    preview_->Hide();
    if (landed) std::move(landed).Run();
  } else if (dropped) {
    preview_->Settle(slot, Shape::kRow, std::move(landed));
  } else {
    preview_->Return(slot, Shape::kRow, std::move(landed));
  }
}
void TabRowDropRouter::ShowTabSplit(const AuxOrganizationTreeView::OutsideDrag& target,
                                    bool dragged_leading) {
  auto* browser_view = BrowserView::GetBrowserViewForBrowser(browser_.get());
  auto* panes = browser_view ? browser_view->multi_contents_view() : nullptr;
  if (!panes) return;
  // The page shows the dragged tab, opened on press; the other half previews
  // the tab it joins.
  split_.Show(*browser_, *panes, target.title, target.image, !dragged_leading,
              std::nullopt, /*stacked=*/false);
  // The row it joins is lit under the pointer: the card would cover it.
  tab_split_ = true;
  preview_->SetShown(0.f);
}
void TabRowDropRouter::HideTabSplit() {
  split_.Hide();
  tab_split_ = false;
}
void TabRowDropRouter::BookmarkRow(const AuxOrganizationTreeView::OutsideDrag& drag) {
  if (browser_) bookmarks_->bookmarks_view()->CommitExternalBookmark(LiveUrl(drag), drag.title);
}
}  // namespace aux
