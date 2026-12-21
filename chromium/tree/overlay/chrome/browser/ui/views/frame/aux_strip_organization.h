// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_STRIP_ORGANIZATION_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_STRIP_ORGANIZATION_H_

#include <cstdint>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/callback_list.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "chrome/browser/ui/tabs/aux_pinned_tab_entries.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "components/bookmarks/browser/base_bookmark_model_observer.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/tabs/public/tab_interface.h"
#include "ui/base/class_property.h"
#include "ui/base/mojom/menu_source_type.mojom-forward.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/views/context_menu_controller.h"
#include "ui/views/view_tracker.h"

class BrowserWindowInterface;
class Profile;
class TabContainer;
namespace bookmarks {
class BookmarkNode;
}
namespace views {
class View;
class Widget;
}  // namespace views

namespace aux {
// Set on a horizontal drag context while dragging tabs that can join a
// folder. Even a single remaining tab has a destination within that strip.
inline constexpr ui::ClassProperty<bool> kHasFolderDropTargets{
    false, "HasFolderDropTargets", false, nullptr};

class ActionMenu;

class AuxOrganizationWindowController;
class VerticalTabBookmarkExpansion;

// A Space's folders are the folders of its bookmarks (aux_space_bookmarks.h):
// one store, which the sidebar lists in its Bookmarks section and the strip
// across the top shows as tab groups. These read and change that store for a
// window that has no sidebar.

// The top-level folders of `browser`'s Space, in the order the sidebar lists
// them. Empty until the bookmarks have loaded.
std::vector<const bookmarks::BookmarkNode*> SpaceBookmarkFolders(BrowserWindowInterface& browser);
// New Folder with tabs across the top: asks for the name, then adds the folder
// at the end of the Space's bookmarks. With `tab`, the folder holds that tab's
// page and the tab joins it. The sidebar adds it and names it in place; here
// there is no row to type in. False when the Space's bookmarks can't take one.
bool NewSpaceBookmarkFolder(BrowserWindowInterface& browser, tabs::TabInterface* tab);
// Opens the bookmark `id`: the tab already showing it comes to the front, else
// it opens in a new tab that stands for the bookmark, as a tab opened from the
// sidebar's row does.
void OpenSpaceBookmark(BrowserWindowInterface& browser, int64_t id);
// Bookmarks the tab in front into folder `id`, and the tab joins the folder.
void BookmarkActiveTabInFolder(BrowserWindowInterface& browser, int64_t id);

// What the strip across the top shows of the window's Space, as the sidebar
// shows it: only that Space's tabs; its pins, as tiles in the pinned tray
// where they aren't open (open ones are pinned tabs, as in Chrome); and its
// folders as Chrome shows tab groups: a header chip after the pins, the
// folder's open tabs after it with a line under them, a click on the chip
// collapsing or expanding them, a tab dragged into or out of the folder
// joining or leaving it, and the chip's menu doing what the sidebar folder's
// does. It keeps the tab strip model in that order: this Space's open pins in
// their order, then each folder's open tabs, then the rest.
class AuxStripOrganization final : public TabStripModelObserver,
                                   public bookmarks::BaseBookmarkModelObserver,
                                   public views::ContextMenuController,
                                   public ui::SimpleMenuModel::Delegate {
 public:
  AuxStripOrganization(BrowserWindowInterface& browser, TabContainer& container);
  AuxStripOrganization(const AuxStripOrganization&) = delete;
  AuxStripOrganization& operator=(const AuxStripOrganization&) = delete;
  ~AuxStripOrganization() override;

  // The strip's tab views changed (TabStrip::AddTabsAt).
  void StripChanged();
  // A dragged tab and where it is, in the tab container's coordinates.
  struct Dropped {
    tabs::TabHandle tab;
    gfx::Rect bounds;
  };
  // A drag of `tabs` (where they were) in this strip started, and stopped in
  // it with them let go at `dropped`. Their place decides which folder they
  // are in, or for a pin where it goes among the Space's pins.
  bool CanDropInFolder(tabs::TabInterface* tab) const;
  void DragStarted(const std::vector<Dropped>& tabs);
  void DragUpdated(const gfx::Point& screen_point);
  void DragStopped(const std::vector<Dropped>& dropped);
  // The drag is over however it ended: dropped, cancelled, closed, or its
  // tabs gone to another strip. Until then the strip isn't laid out under it.
  void DragEnded();
  // Cmd+1-8 and Cmd+9 (`index` -1 is the last) with tabs across the top: the
  // tab or pin tile at that place among those the strip shows.
  bool SelectNumbered(int index);

  // The rooms' own controls.
  void PinPressed(const std::string& id);
  void FolderPressed(views::View& chip, int64_t id);
  // Lists folder `id`'s pages, hung from `anchor`, which a press closes again.
  void ShowFolderList(views::View& anchor, int64_t id);
  bool IsFolderExpanded(int64_t id) const;
  bool IsFolderListOpen(int64_t id) const;

  // TabStripModelObserver:
  void OnTabStripModelChanged(TabStripModel* model,
                              const TabStripModelChange& change,
                              const TabStripSelectionChange& selection) override;
  void OnTabPinnedStateChanged(tabs::TabInterface* tab, int index) override;
  void OnTabStripModelDestroyed(TabStripModel* model) override;

  // bookmarks::BaseBookmarkModelObserver:
  void BookmarkModelChanged() override;
  void BookmarkModelBeingDeleted() override;

  // views::ContextMenuController:
  void ShowContextMenuForViewImpl(views::View* source, const gfx::Point& point,
                                  ui::mojom::MenuSourceType source_type) override;

  // ui::SimpleMenuModel::Delegate:
  bool IsCommandIdEnabled(int command_id) const override;
  void ExecuteCommand(int command_id, int event_flags) override;

 private:
  struct Room {
    std::string key;
    raw_ptr<views::View> view = nullptr;
    int64_t folder = 0;
    std::string pin;
  };

  void Bind();
  // Follows the window's organization and counts Cmd+1-9 by this strip.
  void BindWindow(AuxOrganizationWindowController& window);
  void QueueRefresh();
  void Refresh();
  // Moves this Space's open pins and folder tabs to their places; true when
  // it moved any (the model's notices then refresh again).
  bool Reorder(const std::vector<tabs::TabInterface*>& pins,
               const std::vector<tabs::TabInterface*>& members);
  void SetRoomViews(std::vector<Room> rooms);
  void FolderListClosed(int generation);
  void SetDropFolder(int64_t id);
  void DropPin(tabs::TabInterface& tab, int center);
  // `start` is where the tab was when the drag began.
  void DropIntoFolders(tabs::TabInterface& tab, int center,
                       const gfx::Rect& start, int64_t target);
  // Folder `id` while it is still a folder of this profile's bookmarks, and
  // only one the person may change when `editable`.
  const bookmarks::BookmarkNode* Folder(int64_t id, bool editable) const;
  bookmarks::BookmarkModel* Model() const;
  // The open tabs of folder `id` in this window.
  std::vector<tabs::TabInterface*> FolderTabs(int64_t id) const;

  base::WeakPtr<BrowserWindowInterface> browser_;
  const raw_ref<TabContainer> container_;
  base::WeakPtr<Profile> bound_profile_;
  base::ScopedObservation<bookmarks::BookmarkModel, bookmarks::BookmarkModelObserver>
      bookmarks_{this};
  // The sidebar's own record of which folders are open, shared with it.
  std::unique_ptr<VerticalTabBookmarkExpansion> expansion_;
  base::CallbackListSubscription window_changes_;
  bool window_bound_ = false;
  bool refresh_queued_ = false;
  bool dragging_ = false;
  bool can_drop_in_folder_ = false;
  int64_t drop_folder_ = 0;
  std::optional<int> drag_pointer_x_;
  // Passes in a row that moved tabs (Reorder).
  int reorder_passes_ = 0;
  // Where each dragged tab started: its model index and its bounds.
  std::map<tabs::TabHandle, std::pair<int, gfx::Rect>> drag_start_;
  // The rooms the strip shows now, in strip order, and what was last set.
  std::vector<Room> rooms_;
  std::vector<std::pair<int, int>> placed_;
  // The Space the strip last showed.
  std::string shown_space_;
  // The pins shown as tiles, by logical id.
  std::map<std::string, PinnedTabEntry> pins_;
  // The open folder's list, and when it last closed: the press that closes it
  // reaches its chip a moment later, and must not open it again.
  base::WeakPtr<views::Widget> list_;
  int64_t list_folder_ = 0;
  int list_generation_ = 0;
  // A chip's or tile's right-click menu, and what it is for.
  std::unique_ptr<ui::SimpleMenuModel> menu_model_;
  std::unique_ptr<ActionMenu> menu_runner_;
  int64_t menu_folder_ = 0;
  std::string menu_pin_;
  views::ViewTracker menu_source_;
  base::WeakPtrFactory<AuxStripOrganization> weak_{this};
};
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_STRIP_ORGANIZATION_H_
