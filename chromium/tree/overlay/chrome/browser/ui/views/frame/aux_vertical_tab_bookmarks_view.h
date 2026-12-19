// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_VERTICAL_TAB_BOOKMARKS_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_VERTICAL_TAB_BOOKMARKS_VIEW_H_

#include <cstdint>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "base/callback_list.h"
#include "base/functional/callback.h"
#include "chrome/browser/ui/tabs/aux_bookmark_tab_representation.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_drag_callbacks.h"
#include "chrome/browser/ui/views/tabs/dragging/tab_drag_target.h"
#include "components/tabs/public/tab_interface.h"
#include "ui/views/controls/scroll_view.h"
#include "url/gurl.h"

class BrowserWindowInterface;
class TabHoverCardController;
class TabStripModel;

namespace bookmarks {
class BookmarkModel;
class BookmarkNode;
}  // namespace bookmarks

namespace tabs {
class VerticalTabStripStateController;
}  // namespace tabs

namespace aux {

class VerticalTabBookmarksView final : public views::ScrollView,
                                      public TabDragTarget {
  METADATA_HEADER(VerticalTabBookmarksView, views::ScrollView)

 public:
  using TabsDropCallback = base::RepeatingCallback<
      bool(const bookmarks::BookmarkNode&, const gfx::Point&)>;

  VerticalTabBookmarksView(BrowserWindowInterface* window,
                           TabStripModel* tabs,
                           TabHoverCardController* hover_cards,
                           tabs::VerticalTabStripStateController* strip);
  ~VerticalTabBookmarksView() override;
  void RetireForProfileChange();

  bookmarks::BookmarkModel* bookmark_model() const;
  const bookmarks::BookmarkNode* FindNode(int64_t node_id) const;
  void NewFolder(const GURL& url, const std::u16string& title);
  void SetCompact(bool compact);
  void SetFoldersOnly(bool folders_only);
  void SetExcludedUrls(std::vector<GURL> urls);
  void SetActiveBookmark(std::optional<int64_t> node_id, bool show_selection);
  void SetActivatedCallback(base::RepeatingClosure on_activate);
  void SetContentsChangedCallback(base::RepeatingCallback<void(bool)> notify);

  std::optional<tabs::TabHandle> GetAssociatedTabHandle(
      const bookmarks::BookmarkNode& node) const;
  void SetBookmarkTabAssociations(
      std::map<tabs::TabHandle, BookmarkTabRepresentation> tabs_by_handle);
  bool HasPendingNavigation() const;
  bool TakePendingNavigation(const GURL& url, BookmarkTabRepresentation* tab);

  // The tab strip can preview a drop without committing a bookmark.
  std::optional<gfx::Rect> UpdateExternalFolderInsertion(
      const gfx::Point& screen_point);
  std::optional<gfx::Rect> UpdateExternalBookmarkInsertion(
      const GURL& url,
      const std::u16string& title,
      const gfx::Point& screen_point);
  std::optional<gfx::Rect> external_insertion_slot() const;
  bool external_insertion_into_folder() const;
  void ClearExternalBookmarkInsertion(bool animate);
  bool CommitExternalTabFolder(
      const std::string& folder,
      base::OnceCallback<void(std::u16string)> on_failure);
  const bookmarks::BookmarkNode* CommitExternalBookmark(const GURL& url,
                                                       std::u16string title);

  void SetDragCallbacks(BookmarkDragBeginCallback begin,
                        BookmarkDragDetachedCallback detach,
                        BookmarkDragFinishedCallback finish,
                        BookmarkDragLandCallback land);
  void SetTabsDropCallback(TabsDropCallback on_drop);
  void SetProjectionChangedCallback(BookmarkDragProjectionChangedCallback changed);
  const bookmarks::BookmarkNode* dragged_node() const;
  const gfx::Point& drag_screen_point() const;
  const std::u16string& drag_title() const;
  bool drag_projection_active() const;
  bool drag_projection_detached() const;
  void ContinueDragAtLastPoint();
  void CancelDrag();
  void SettleDetachedDrag();

  bool AcceleratorPressed(const ui::Accelerator& shortcut) override;

  // TabDragTarget
  void OnTabDragEntered() override;
  TabDragContext* OnTabDragUpdated(DragController& controller,
                                  const gfx::Point& point) override;
  void OnTabDragExited(const gfx::Point& point) override;
  void OnTabDragEnded() override;
  bool CanDropTab() override;
  void HandleTabDrop(DragController& controller) override;
  base::CallbackListSubscription RegisterWillDestroyCallback(
      base::OnceClosure callback) override;

 private:
  class Impl;
  std::unique_ptr<Impl> impl_;
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_VERTICAL_TAB_BOOKMARKS_VIEW_H_
