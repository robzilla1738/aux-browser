// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_BOOKMARK_TAB_ASSOCIATIONS_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_BOOKMARK_TAB_ASSOCIATIONS_H_

#include <cstdint>
#include <map>
#include <set>

#include "base/memory/raw_ref.h"
#include "chrome/browser/ui/tabs/aux_bookmark_tab_representation.h"
#include "components/tabs/public/tab_interface.h"

class BrowserWindowInterface;
namespace bookmarks {
class BookmarkModel;
}

namespace aux {

class VerticalTabBookmarksView;

// Associations are keyed by TabInterface handles. A tab can navigate
// without changing its handle, and multiple tabs can share the same URL.
// Recreate the cache when the window changes profiles.
class BookmarkTabAssociations {
 public:
  explicit BookmarkTabAssociations(BrowserWindowInterface& browser);
  ~BookmarkTabAssociations();

  // An existing association takes precedence over per-tab data.
  void Import(tabs::TabInterface* tab);
  // Consume queued navigations only. Update the cache, tab data and session
  // before removing the tab handle from the pending set.
  bool BindPendingNavigation(tabs::TabInterface* tab,
                             VerticalTabBookmarksView& bookmarks,
                             std::set<tabs::TabHandle>& pending_tabs);
  // Wait for the bookmark model to load and the current transaction to
  // finish before invalidating associations.
  void Reconcile(tabs::TabInterface* tab,
                 const bookmarks::BookmarkModel* bookmark_model,
                 bool suppress_missing_node_invalidation);

  // Binding the tab to a chat retires its previous bookmark association.
  // Clear the tab data and persist the change for session restore.
  void RemoveForTab(tabs::TabInterface* tab);

  const std::map<tabs::TabHandle, BookmarkTabRepresentation>& entries() const {
    return associations_;
  }

 private:
  void Persist(tabs::TabInterface& tab,
               const BookmarkTabRepresentation& representation);
  void PersistClear(tabs::TabInterface& tab);

  raw_ref<BrowserWindowInterface> browser_;
  std::map<tabs::TabHandle, BookmarkTabRepresentation> associations_;
};

}  // namespace aux
#endif
