// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ORDINARY_TAB_PROJECTION_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ORDINARY_TAB_PROJECTION_H_
#include <optional>
#include "base/functional/callback.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
class BrowserWindowInterface;
class Profile;
class TabCollectionNode;
class TabHoverCardController;
class VerticalPinnedTabEntriesView;
namespace tabs { class TabInterface; }
namespace aux {
class AuxChatsController;
class BookmarkTabAssociations;
// Keep the tab collection independent of task and tab ownership.
// AgentSessionTabsView supplies the predicate for its read-only rows.
class AuxOrdinaryTabProjection final {
 public:
  using AgentRepresents = base::RepeatingCallback<bool(const tabs::TabInterface&)>;
  AuxOrdinaryTabProjection(BrowserWindowInterface&, AuxChatsController&,
      BookmarkTabAssociations&, VerticalPinnedTabEntriesView&,
      TabHoverCardController&, AgentRepresents);
  ~AuxOrdinaryTabProjection();
  // Reconcile the Chats and Bookmarks associations first. Pass the live
  // TabStripView.collection_node(), never a copied or test-only model.
  // Returns whether any view's visibility changed.
  bool Update(TabCollectionNode&);
  bool BaselineEligible(const tabs::TabInterface&);
  void Retire();
 private:
  bool ScopeCurrent() const;
  bool UpdateNode(TabCollectionNode&, bool& changed, std::optional<bool>& projection_ready);
  bool Eligible(const tabs::TabInterface&, std::optional<bool>& projection_ready);
  bool BookmarkRepresents(const tabs::TabInterface&) const;
  base::WeakPtr<BrowserWindowInterface> browser_;
  base::WeakPtr<Profile> profile_;
  raw_ref<AuxChatsController> chats_;
  raw_ref<BookmarkTabAssociations> bookmarks_;
  raw_ref<VerticalPinnedTabEntriesView> pins_;
  raw_ref<TabHoverCardController> hover_;
  AgentRepresents agent_represents_;
  bool retired_ = false;
  base::WeakPtrFactory<AuxOrdinaryTabProjection> weak_{this};
};
}  // namespace aux
#endif
