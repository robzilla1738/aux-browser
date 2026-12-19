// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_PROJECTION_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_PROJECTION_H_

#include <cstdint>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <utility>

#include "base/callback_list.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "chrome/browser/ui/tabs/aux_bookmark_tab_representation.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_model_observer.h"
#include "components/prefs/pref_change_registrar.h"
#include "components/tabs/public/tab_interface.h"
#include "ui/views/view_tracker.h"
#include "url/gurl.h"

class BrowserWindowInterface;
class Profile;
class TabCollectionNode;
class TabHoverCardController;
class TabStripModel;
class VerticalPinnedTabEntriesView;

namespace aux {

class AgentSessionTabsView;
class AuxChatsController;
class AuxOrdinaryTabProjection;
class BookmarkTabAssociations;
class VerticalTabBookmarksView;

// Projects the window's tab strip onto the sidebar's lists: which tab each
// bookmark row stands for, which bookmark and chat show as selected, and which
// tabs stay ordinary Tabs rows. Changes coalesce into one queued refresh;
// selecting a tab that no bookmark or group involves takes a direct path.
class AuxSidebarProjection final : public TabStripModelObserver,
                                   public bookmarks::BookmarkModelObserver {
 public:
  AuxSidebarProjection(BrowserWindowInterface& browser,
                       BookmarkTabAssociations& associations,
                       VerticalTabBookmarksView& bookmarks,
                       AuxChatsController& chats,
                       VerticalPinnedTabEntriesView& pins,
                       TabHoverCardController& hover,
                       AgentSessionTabsView& agent,
                       TabCollectionNode& node,
                       base::RepeatingClosure changed);
  AuxSidebarProjection(const AuxSidebarProjection&) = delete;
  AuxSidebarProjection& operator=(const AuxSidebarProjection&) = delete;
  ~AuxSidebarProjection() override;

  // Starts observing and publishes once. Call after the lists are parented.
  void Start();
  // Stops observing for good; later calls do nothing.
  void Retire();
  void QueueRefresh();
  void Refresh();

  // A profile switch moves the window's tabs: refreshes hold while their
  // metadata is captured and restored, then one refresh publishes the result.
  void BeginMetadataCapture();
  void DidRestoreMetadata();
  void FinishMetadataTransfer();

  // True only while a refresh is applying its result to the lists.
  bool publishing() const { return refreshing_; }
  // Counts refreshes that published something different; the sidebar body
  // lays its list out again whenever this moves.
  uint64_t publication() const { return publication_; }

  // TabStripModelObserver:
  void OnTabStripModelChanged(TabStripModel* model,
                              const TabStripModelChange& change,
                              const TabStripSelectionChange& selection) override;
  void OnTabChangedAt(tabs::TabInterface* tab, TabChangeType type) override;
  void OnTabGroupChanged(const TabGroupChange& change) override;
  void OnSplitTabChanged(const SplitTabChange& change) override;
  void TabGroupedStateChanged(TabStripModel* model,
                              std::optional<tab_groups::TabGroupId> old_group,
                              std::optional<tab_groups::TabGroupId> new_group,
                              tabs::TabInterface* tab,
                              int index) override;
  void OnTabStripModelDestroyed(TabStripModel* model) override;

  // bookmarks::BookmarkModelObserver:
  void BookmarkModelLoaded(bool ids_reassigned) override;
  void BookmarkModelBeingDeleted() override;
  void BookmarkNodeMoved(const bookmarks::BookmarkNode* old_parent,
                         size_t old_index,
                         const bookmarks::BookmarkNode* new_parent,
                         size_t new_index) override;
  void BookmarkNodeAdded(const bookmarks::BookmarkNode* parent,
                         size_t index,
                         bool added_by_user) override;
  void BookmarkNodeRemoved(const bookmarks::BookmarkNode* parent,
                           size_t old_index,
                           const bookmarks::BookmarkNode* node,
                           const std::set<GURL>& no_longer_bookmarked,
                           const base::Location& location) override;
  void BookmarkNodeChanged(const bookmarks::BookmarkNode* node) override;
  void BookmarkNodeFaviconChanged(const bookmarks::BookmarkNode* node) override;
  void BookmarkNodeChildrenReordered(
      const bookmarks::BookmarkNode* node) override;
  void BookmarkAllUserNodesRemoved(const std::set<GURL>& removed_urls,
                                   const base::Location& location) override;

 private:
  // What the last refresh published: the bookmark rows, the active tab, the
  // selected chat and the tabs the organization controller treats as ordinary.
  struct Published {
    std::map<tabs::TabHandle, BookmarkTabRepresentation> bookmarks;
    std::optional<tabs::TabHandle> active;
    std::optional<std::string> chat;
    std::set<tabs::TabHandle> ordinary;
    bool operator==(const Published&) const = default;
  };

  // The window still shows the profile and tab strip this was built for.
  bool ScopeCurrent() const;
  // Current, and every list this publishes to still exists.
  bool Live() const {
    return ScopeCurrent() && bookmarks_view_.view() && agent_view_.view() &&
           pins_view_.view();
  }
  // Whether a bookmark row may stand for `tab`: the Bookmarks section is on
  // and no pin, split or chat already shows the tab.
  bool BookmarkRepresents(const tabs::TabInterface& tab) const;
  // Tries to bind `tab` to the bookmark the user just opened; a tab that
  // cannot bind yet stays pending while that navigation is outstanding.
  void BindOrRetainPending(tabs::TabInterface* tab);
  // Publishes the bookmark rows, active bookmark and selected chat, and
  // records them in `published_` once all are shown.
  void PublishBookmarks();
  // Publishes a selection that changes nothing but the active tab and chat;
  // false when it needs a full refresh instead.
  bool UpdateSelectionOnly(const TabStripSelectionChange& selection);

  base::WeakPtr<BrowserWindowInterface> browser_;
  base::WeakPtr<Profile> profile_;
  raw_ptr<TabStripModel> model_;
  raw_ref<BookmarkTabAssociations> associations_;
  raw_ref<VerticalTabBookmarksView> bookmarks_;
  raw_ref<AuxChatsController> chats_;
  raw_ref<AgentSessionTabsView> agent_;
  raw_ref<TabCollectionNode> node_;
  base::RepeatingClosure changed_;
  views::ViewTracker bookmarks_view_;
  views::ViewTracker agent_view_;
  views::ViewTracker pins_view_;
  std::unique_ptr<AuxOrdinaryTabProjection> ordinary_;
  PrefChangeRegistrar prefs_;
  base::ScopedObservation<bookmarks::BookmarkModel,
                          bookmarks::BookmarkModelObserver>
      bookmark_observation_{this};
  base::CallbackListSubscription node_destroyed_;
  base::CallbackListSubscription window_state_;
  // Tabs whose navigation may still bind them to the bookmark just opened.
  std::set<tabs::TabHandle> pending_bookmark_tabs_;
  // Each tab's last committed and visible URL, so only real changes refresh.
  std::map<tabs::TabHandle, std::pair<GURL, GURL>> urls_;
  std::optional<Published> published_;
  std::optional<int64_t> active_bookmark_;
  bool started_ = false;
  bool retired_ = false;
  bool queued_ = false;
  bool refreshing_ = false;
  bool capturing_metadata_ = false;
  bool metadata_restored_ = false;
  uint64_t publication_ = 0;
  base::WeakPtrFactory<AuxSidebarProjection> weak_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_PROJECTION_H_
