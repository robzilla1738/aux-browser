// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TAB_ROW_DROP_ROUTER_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TAB_ROW_DROP_ROUTER_H_
#include <memory>
#include <optional>
#include "ui/gfx/geometry/point.h"
#include <string>
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/ui/views/frame/aux_organization_tree_view.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_drag_math.h"
class BrowserWindowInterface;
class ExpandOnHoverLock;
class MultiContentsView;
class PinnedTabContainerView;
class VerticalPinnedTabEntriesView;
class VerticalTabStripRegionView;
namespace views { class ScrollView; class Widget; }
namespace aux {
class AuxBookmarksSection;
class CrossSectionDragPreview;
class OrganizationWindowDelegate;
// Carries a dragged tab row's card and lands the row where it is dropped out
// of the list: on Bookmarks it becomes that bookmark's row (the tab stays
// open and leaves Tabs), on Pins a pin, and on the page it opens beside the
// current tab as a split. Every point of the sidebar belongs to one of its
// lists (drag_math::SectionAt), so no drop falls between them.
class TabRowDropRouter final : public AuxOrganizationTreeView::OutsideDropTarget {
 public:
  TabRowDropRouter(BrowserWindowInterface&, VerticalTabStripRegionView&,
                   views::ScrollView& body, AuxBookmarksSection&, views::View& tabs,
                   VerticalPinnedTabEntriesView&, PinnedTabContainerView&,
                   CrossSectionDragPreview&, OrganizationWindowDelegate&);
  ~TabRowDropRouter() override;
  bool UpdateOutsideDrop(const AuxOrganizationTreeView::OutsideDrag&,
                         const gfx::Point& screen_point) override;
  void CarryRow(const AuxOrganizationTreeView::OutsideDrag&, const gfx::Point& screen_point,
                bool into_folder) override;
  bool FinishOutsideDrop(const AuxOrganizationTreeView::OutsideDrag&,
                         base::OnceCallback<void(std::u16string)> failed) override;
  void CancelOutsideDrop() override;
  void LandRow(const gfx::Rect& slot, bool dropped, base::OnceClosure landed) override;
  void ShowTabSplit(const AuxOrganizationTreeView::OutsideDrag& target,
                    bool dragged_leading) override;
  void HideTabSplit() override;
  void BookmarkRow(const AuxOrganizationTreeView::OutsideDrag&) override;

 private:
  enum class Target { kNone, kBookmarks, kPinnedFolder, kPins, kSplit };
  bool UpdateBookmarks(const AuxOrganizationTreeView::OutsideDrag&, const gfx::Point&);
  bool UpdatePinnedFolder(const AuxOrganizationTreeView::OutsideDrag&, const gfx::Point&);
  bool UpdatePins(const AuxOrganizationTreeView::OutsideDrag&, const gfx::Point&);
  bool UpdateSplit(const AuxOrganizationTreeView::OutsideDrag&, const gfx::Point&);
  // The list the pointer is over; none beside the sidebar.
  drag_math::Section SectionAt(const AuxOrganizationTreeView::OutsideDrag&, const gfx::Point&);
  // The card under the pointer: a tile over Pins, the row everywhere else.
  void ShowCard(const AuxOrganizationTreeView::OutsideDrag&, const gfx::Point&);
  // The address the row's open tab shows now, which is the one a bookmark
  // takes the tab by.
  GURL LiveUrl(const AuxOrganizationTreeView::OutsideDrag&) const;
  // Previews the tab's pane on the `leading` or trailing half of the page;
  // `both` shows the other side's zone too (a drag over the page).
  void ShowSplit(const AuxOrganizationTreeView::OutsideDrag&, MultiContentsView& panes,
                 bool leading, bool both);
  // Puts away every indicator except the one for `keep`.
  void Clear(Target keep);
  void PinLiveTab(const std::string& logical_id, const std::string& pin_id);
  base::WeakPtr<BrowserWindowInterface> browser_;
  raw_ref<VerticalTabStripRegionView> region_;
  raw_ref<views::ScrollView> body_;
  raw_ref<AuxBookmarksSection> bookmarks_;
  raw_ref<views::View> tabs_;
  raw_ref<VerticalPinnedTabEntriesView> pins_;
  raw_ref<PinnedTabContainerView> live_pins_;
  raw_ref<CrossSectionDragPreview> preview_;
  raw_ref<OrganizationWindowDelegate> window_;
  Target target_ = Target::kNone;
  drag_math::Section section_ = drag_math::Section::kNone;
  // Where the row would land, on screen: a bookmark's slot or a pin's.
  gfx::Rect slot_;
  // Over a folder that would take the row; the split a row in the list shows.
  bool into_folder_ = false;
  bool tab_split_ = false;
  bool leading_ = false;
  bool stacked_ = false;
  std::string split_target_;
  // Where the pointer is over the page, in its panes' coordinates.
  std::optional<gfx::Point> split_point_;
  std::string pinned_folder_;
  // The tab to go back to when a drag leaves the page without splitting.
  std::string carried_;
  std::unique_ptr<ExpandOnHoverLock> lock_;
  std::unique_ptr<views::Widget> split_;
  base::WeakPtrFactory<TabRowDropRouter> weak_{this};
};
}  // namespace aux
#endif
