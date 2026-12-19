// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CROSS_SECTION_DRAG_COORDINATOR_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CROSS_SECTION_DRAG_COORDINATOR_H_
#include <memory>
class BrowserWindowInterface;
class ExpandOnHoverLock;
class PinnedTabContainerView;
class VerticalPinnedTabEntriesView;
namespace bookmarks {
class BookmarkNode;
}
namespace views {
class View;
}
namespace aux {
class AuxBookmarksSection;
class AuxOrganizationTreeView;
class CrossSectionDragPreview;
class ProfilePreviewAdmission;
// The region coordinates drags across Bookmarks, Pins and Tabs.
// Construct the coordinator once all participating views exist.
class CrossSectionDragCoordinator final {
 public:
  class Delegate {
   public:
    virtual ~Delegate() = default;
    // Return a lock that keeps the region expanded during the drag.
    virtual std::unique_ptr<ExpandOnHoverLock> AcquireDragExpansionLock() = 0;
    // Refresh the layout after a saved pin conversion.
    virtual void SavedPinConversionCompleted() = 0;
    // Refresh the layout after a bookmark conversion.
    virtual void BookmarkConversionCompleted() = 0;
  };
  CrossSectionDragCoordinator(BrowserWindowInterface& browser,
                              views::View& region,
                              AuxBookmarksSection& bookmarks,
                              views::View& tabs_section,
                              AuxOrganizationTreeView* tabs_tree,
                              VerticalPinnedTabEntriesView& saved_pins,
                              views::View& actual_outer_scroll_body,
                              PinnedTabContainerView* actual_live_pinned_tabs,
                              ProfilePreviewAdmission& admission,
                              CrossSectionDragPreview& preview,
                              Delegate& delegate);
  ~CrossSectionDragCoordinator();
  CrossSectionDragCoordinator(const CrossSectionDragCoordinator&) = delete;
  CrossSectionDragCoordinator& operator=(const CrossSectionDragCoordinator&) =
      delete;
  // Call BEFORE genuine same-window profile/context retirement or child
  // teardown. Normal Hide is not profile retirement and must not manufacture a
  // new owner.
  void Retire();
  // Cancel the drag while preserving the callback bindings.
  void Cancel();
  bool remove_without_insertion() const;
  const bookmarks::BookmarkNode* candidate_bookmark() const;

 private:
  class Impl;
  std::unique_ptr<Impl> impl_;
};
}  // namespace aux
#endif
