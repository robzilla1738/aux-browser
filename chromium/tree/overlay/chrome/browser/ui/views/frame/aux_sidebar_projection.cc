// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_sidebar_projection.h"

#include <utility>

#include "base/check.h"
#include "base/functional/bind.h"
#include "base/task/single_thread_task_runner.h"
#include "base/time/time.h"
#include "base/trace_event/trace_event.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/aux_chat_tab_owner.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_agent_session_tabs_view.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_tab_associations.h"
#include "chrome/browser/ui/views/frame/aux_bookmarks_section.h"
#include "chrome/browser/ui/views/frame/aux_chats_controller.h"
#include "chrome/browser/ui/views/frame/aux_chats_section.h"
#include "chrome/browser/ui/views/frame/aux_ordinary_tab_projection.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_vertical_tab_bookmarks_view.h"
#include "chrome/browser/ui/views/tabs/common/tab_collection_node.h"
#include "chrome/browser/ui/views/tabs/vertical/vertical_pinned_tab_entries_view.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/web_contents.h"

namespace aux {

AuxSidebarProjection::AuxSidebarProjection(
    BrowserWindowInterface& browser, BookmarkTabAssociations& associations,
    VerticalTabBookmarksView& bookmarks, AuxChatsController& chats,
    VerticalPinnedTabEntriesView& pins, TabHoverCardController& hover,
    AgentSessionTabsView& agent, TabCollectionNode& node, base::RepeatingClosure changed)
    : browser_(browser.GetWeakPtr()), profile_(browser.GetProfile()->GetWeakPtr()),
      model_(browser.GetTabStripModel()), associations_(associations), bookmarks_(bookmarks),
      chats_(chats), agent_(agent), node_(node), changed_(std::move(changed)),
      ordinary_(std::make_unique<AuxOrdinaryTabProjection>(browser, chats, associations, pins, hover,
          base::BindRepeating(&AgentSessionTabsView::RepresentsTab, base::Unretained(&agent)))) {
  CHECK(model_ && changed_);
  bookmarks_view_.SetView(&bookmarks);
  agent_view_.SetView(&agent);
  pins_view_.SetView(&pins);
  node_destroyed_ = node_->RegisterWillDestroyCallback(
      base::BindOnce(&AuxSidebarProjection::Retire, weak_.GetWeakPtr()));
}

AuxSidebarProjection::~AuxSidebarProjection() {
  Retire();
}

void AuxSidebarProjection::Start() {
  if (retired_ || !Live() || started_) {
    return;
  }
  CHECK(bookmarks_->parent() && agent_->parent());
  started_ = true;
  if (auto* organization = AuxOrganizationWindowController::FromBrowser(browser_.get())) {
    organization->SetOrdinaryEligibility(base::BindRepeating(
        [](base::WeakPtr<AuxSidebarProjection> self, const tabs::TabInterface& tab) {
          return self && self->Live() && self->ordinary_->BaselineEligible(tab);
        },
        weak_.GetWeakPtr()));
    window_state_ = organization->ObserveWindowState(
        base::BindRepeating(&AuxSidebarProjection::QueueRefresh, weak_.GetWeakPtr()));
  }
  model_->AddObserver(this);
  if (auto* bookmark_model = bookmarks_->bookmark_model()) {
    bookmark_observation_.Observe(bookmark_model);
  }
  prefs_.Init(profile_->GetPrefs());
  prefs_.Add(kBookmarksSectionEnabledPref,
             base::BindRepeating(&AuxSidebarProjection::QueueRefresh, weak_.GetWeakPtr()));
  chats_->SetProjectionChangedCallback(
      base::BindRepeating(&AuxSidebarProjection::QueueRefresh, weak_.GetWeakPtr()));
  Refresh();
}

void AuxSidebarProjection::Retire() {
  if (retired_) {
    return;
  }
  retired_ = true;
  if (browser_ && profile_ && browser_->GetProfile() == profile_.get()) {
    if (auto* organization = AuxOrganizationWindowController::FromBrowser(browser_.get())) {
      organization->SetOrdinaryEligibility({});
    }
  }
  window_state_ = {};
  weak_.InvalidateWeakPtrs();
  TabStripModelObserver::StopObservingAll(this);
  bookmark_observation_.Reset();
  prefs_.Reset();
  ordinary_->Retire();
  node_destroyed_ = {};
}

void AuxSidebarProjection::QueueRefresh() {
  if (retired_ || !Live() || !started_ || refreshing_ || capturing_metadata_ || queued_) {
    return;
  }
  queued_ = true;
  TRACE_EVENT_INSTANT("browser", "QueueRefresh");
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&AuxSidebarProjection::Refresh, weak_.GetWeakPtr()));
}

void AuxSidebarProjection::Refresh() {
  TRACE_EVENT("browser", "AuxSidebarProjection::Refresh");
  queued_ = false;
  if (retired_ || !Live() || !started_ || refreshing_ || capturing_metadata_) {
    return;
  }
  // Cleared only when the refresh completes: if the window changes profile
  // part way through, nothing is published for the old profile again.
  refreshing_ = true;
  auto weak = weak_.GetWeakPtr();
  if (bookmarks_->HasPendingNavigation()) {
    associations_->BindPendingNavigation(model_->GetActiveTab(), *bookmarks_,
                                         pending_bookmark_tabs_);
    if (!weak || !Live()) {
      return;
    }
    for (int i = 0; i < model_->count() && bookmarks_->HasPendingNavigation(); ++i) {
      associations_->BindPendingNavigation(model_->GetTabAtIndex(i), *bookmarks_,
                                           pending_bookmark_tabs_);
      if (!weak || !Live()) {
        return;
      }
    }
  }
  if (!bookmarks_->HasPendingNavigation()) {
    pending_bookmark_tabs_.clear();
  }
  const bool restored = std::exchange(metadata_restored_, false);
  for (int i = 0; i < model_->count(); ++i) {
    tabs::TabInterface* tab = model_->GetTabAtIndex(i);
    associations_->Import(tab);
    if (!weak || !Live()) {
      return;
    }
    associations_->Reconcile(tab, bookmarks_->bookmark_model(), restored);
    if (!weak || !Live()) {
      return;
    }
  }
  chats_->tabs().Reconcile();
  if (!weak || !Live()) {
    return;
  }
  const std::optional<Published> previous = published_;
  PublishBookmarks();
  if (!weak || !Live()) {
    return;
  }
  std::set<tabs::TabHandle> ordinary;
  for (tabs::TabInterface* tab : *model_) {
    if (ordinary_->BaselineEligible(*tab)) {
      const tabs::TabHandle handle = tab->GetHandle();
      ordinary.insert(handle);
    }
  }
  // Before the first publish the controller treats no tab as ordinary.
  const bool eligibility_changed =
      published_ ? published_->ordinary != ordinary : !ordinary.empty();
  if (!published_) {
    published_.emplace();
  }
  published_->ordinary = std::move(ordinary);
  const bool content_changed = published_ != previous;
  if (eligibility_changed) {
    if (auto* organization = AuxOrganizationWindowController::FromBrowser(browser_.get())) {
      organization->RefreshOrdinaryEligibility();
    }
  }
  const bool ordinary_moved = ordinary_->Update(*node_);
  if (!weak || !Live()) {
    return;
  }
  if (content_changed || ordinary_moved) {
    ++publication_;
  }
  refreshing_ = false;
  changed_.Run();
}

void AuxSidebarProjection::BeginMetadataCapture() {
  if (retired_ || !Live()) {
    return;
  }
  capturing_metadata_ = true;
  metadata_restored_ = false;
}

void AuxSidebarProjection::DidRestoreMetadata() {
  if (retired_ || !Live()) {
    return;
  }
  metadata_restored_ = capturing_metadata_;
}

void AuxSidebarProjection::FinishMetadataTransfer() {
  if (retired_ || !Live() || !capturing_metadata_) {
    return;
  }
  capturing_metadata_ = false;
  auto weak = weak_.GetWeakPtr();
  Refresh();
  if (weak) {
    metadata_restored_ = false;
  }
}

void AuxSidebarProjection::OnTabStripModelChanged(TabStripModel* model,
                                                  const TabStripModelChange& change,
                                                  const TabStripSelectionChange& selection) {
  if (retired_ || !Live() || capturing_metadata_) {
    return;
  }
  if (change.type() == TabStripModelChange::kSelectionOnly &&
      selection.active_tab_changed()) {
    TRACE_EVENT_INSTANT("browser", "AuxPerf.TabSelection", "ticks_us",
                        base::TimeTicks::Now().since_origin().InMicroseconds());
  }
  auto weak = weak_.GetWeakPtr();
  switch (change.type()) {
    case TabStripModelChange::kSelectionOnly:
      if (UpdateSelectionOnly(selection)) {
        return;
      }
      break;
    case TabStripModelChange::kInserted:
      for (const auto& inserted : change.GetInsert()->contents) {
        BindOrRetainPending(inserted.tab);
        if (!weak || !Live()) {
          return;
        }
      }
      break;
    case TabStripModelChange::kReplaced:
      BindOrRetainPending(change.GetReplace()->tab);
      if (!weak || !Live()) {
        return;
      }
      break;
    case TabStripModelChange::kRemoved:
      for (const auto& removed : change.GetRemove()->contents) {
        if (!removed.tab) {
          continue;
        }
        const tabs::TabHandle handle = removed.tab->GetHandle();
        urls_.erase(handle);
        pending_bookmark_tabs_.erase(handle);
      }
      break;
    case TabStripModelChange::kMoved:
      break;
  }
  QueueRefresh();
}

void AuxSidebarProjection::OnTabChangedAt(tabs::TabInterface* tab, TabChangeType type) {
  if (type == TabChangeType::kLoadingOnly || !tab || !tab->GetContents()) {
    return;
  }
  content::WebContents* contents = tab->GetContents();
  std::pair<GURL, GURL> urls{contents->GetLastCommittedURL(), contents->GetVisibleURL()};
  std::pair<GURL, GURL>& known = urls_[tab->GetHandle()];
  if (known == urls) {
    return;
  }
  known = std::move(urls);
  QueueRefresh();
}

void AuxSidebarProjection::OnTabGroupChanged(const TabGroupChange& change) {
  QueueRefresh();
}

void AuxSidebarProjection::OnSplitTabChanged(const SplitTabChange& change) {
  QueueRefresh();
}

void AuxSidebarProjection::TabGroupedStateChanged(TabStripModel* model,
                                                  std::optional<tab_groups::TabGroupId> old_group,
                                                  std::optional<tab_groups::TabGroupId> new_group,
                                                  tabs::TabInterface* tab,
                                                  int index) {
  QueueRefresh();
}

void AuxSidebarProjection::OnTabStripModelDestroyed(TabStripModel* model) {
  Retire();
}

void AuxSidebarProjection::BookmarkModelLoaded(bool ids_reassigned) {
  QueueRefresh();
}

void AuxSidebarProjection::BookmarkModelBeingDeleted() {
  bookmark_observation_.Reset();
}

void AuxSidebarProjection::BookmarkNodeMoved(const bookmarks::BookmarkNode* old_parent,
                                             size_t old_index,
                                             const bookmarks::BookmarkNode* new_parent,
                                             size_t new_index) {
  QueueRefresh();
}

void AuxSidebarProjection::BookmarkNodeAdded(const bookmarks::BookmarkNode* parent,
                                             size_t index,
                                             bool added_by_user) {
  QueueRefresh();
}

void AuxSidebarProjection::BookmarkNodeRemoved(const bookmarks::BookmarkNode* parent,
                                               size_t old_index,
                                               const bookmarks::BookmarkNode* node,
                                               const std::set<GURL>& no_longer_bookmarked,
                                               const base::Location& location) {
  QueueRefresh();
}

void AuxSidebarProjection::BookmarkNodeChanged(const bookmarks::BookmarkNode* node) {
  QueueRefresh();
}

void AuxSidebarProjection::BookmarkNodeFaviconChanged(const bookmarks::BookmarkNode* node) {
  QueueRefresh();
}

void AuxSidebarProjection::BookmarkNodeChildrenReordered(const bookmarks::BookmarkNode* node) {
  QueueRefresh();
}

void AuxSidebarProjection::BookmarkAllUserNodesRemoved(const std::set<GURL>& removed_urls,
                                                       const base::Location& location) {
  QueueRefresh();
}

bool AuxSidebarProjection::ScopeCurrent() const {
  return browser_ && profile_ && browser_->GetProfile() == profile_.get() &&
         browser_->GetTabStripModel() == model_;
}

bool AuxSidebarProjection::BookmarkRepresents(const tabs::TabInterface& tab) const {
  if (!profile_->GetPrefs()->GetBoolean(kBookmarksSectionEnabledPref)) {
    return false;
  }
  const AuxChatTabOwner& owner = chats_->tabs();
  const tabs::TabHandle handle = tab.GetHandle();
  return !tab.IsPinned() && !tab.GetSplit() && !owner.split_handles().contains(handle) &&
         !owner.Association(handle) && owner.represented_new_chat() != handle &&
         owner.pending_new_chat() != handle;
}

void AuxSidebarProjection::BindOrRetainPending(tabs::TabInterface* tab) {
  if (!tab || !Live() || !bookmarks_->HasPendingNavigation()) {
    return;
  }
  auto weak = weak_.GetWeakPtr();
  const tabs::TabHandle handle = tab->GetHandle();
  const bool bound =
      associations_->BindPendingNavigation(tab, *bookmarks_, pending_bookmark_tabs_);
  if (!weak || !Live()) {
    return;
  }
  if (!bound && bookmarks_->HasPendingNavigation()) {
    pending_bookmark_tabs_.insert(handle);
  }
}

namespace {

// The chat the active tab shows, if the agent is installed and the tab is an
// ordinary one; the Chats section selects it, or nothing. Returns the active
// tab and that chat. The section may run code that destroys the caller.
std::pair<std::optional<tabs::TabHandle>, std::optional<std::string>>
PublishSelectedChat(TabStripModel& model, AuxChatsController& chats) {
  tabs::TabInterface* const active = model.GetActiveTab();
  std::optional<tabs::TabHandle> active_handle;
  if (active) {
    active_handle = active->GetHandle();
  }
  std::optional<std::string> chat;
  if (active && !active->IsPinned() && !active->GetSplit() && chats.agent_installed()) {
    const tabs::TabHandle handle = active->GetHandle();
    if (!chats.tabs().split_handles().contains(handle) &&
        !chats.tabs().ordinary_chat_tab_handles().contains(handle)) {
      chat = chats.tabs().Association(handle);
    }
  }
  if (AuxChatsSection* section = chats.section()) {
    section->SetSelectedChat(chat);
  }
  return {active_handle, std::move(chat)};
}

}  // namespace

void AuxSidebarProjection::PublishBookmarks() {
  tabs::TabInterface* const active = model_->GetActiveTab();
  const auto& entries = associations_->entries();
  // One row per bookmark: the active tab wins, otherwise the first tab.
  std::map<int64_t, tabs::TabHandle> tab_for_node;
  for (int i = 0; i < model_->count(); ++i) {
    tabs::TabInterface* tab = model_->GetTabAtIndex(i);
    if (!BookmarkRepresents(*tab)) {
      continue;
    }
    auto found = entries.find(tab->GetHandle());
    if (found == entries.end()) {
      continue;
    }
    auto [it, inserted] = tab_for_node.emplace(found->second.node_id, tab->GetHandle());
    if (!inserted && tab == active) {
      it->second = tab->GetHandle();
    }
  }
  std::map<tabs::TabHandle, BookmarkTabRepresentation> shown;
  for (const auto& [node_id, handle] : tab_for_node) {
    auto found = associations_->entries().find(handle);
    CHECK(found != associations_->entries().end());
    shown.emplace(handle, found->second);
  }
  auto weak = weak_.GetWeakPtr();
  bookmarks_->SetExcludedUrls({});
  if (!weak || !Live()) {
    return;
  }
  bookmarks_->SetBookmarkTabAssociations(shown);
  if (!weak || !Live()) {
    return;
  }
  active_bookmark_.reset();
  if (active && shown.contains(active->GetHandle())) {
    active_bookmark_ = shown.at(active->GetHandle()).node_id;
  }
  const std::optional<int64_t> active_bookmark = active_bookmark_;
  bookmarks_->SetActiveBookmark(active_bookmark, active_bookmark.has_value());
  if (!weak || !Live()) {
    return;
  }
  auto [published_active, published_chat] =
      PublishSelectedChat(*model_, *chats_);
  if (!weak) {
    return;
  }
  // Recorded only once every part is shown; a part a refresh could not show
  // keeps its previous record.
  Published& record = published_ ? *published_ : published_.emplace();
  record.active = published_active;
  record.chat = std::move(published_chat);
  record.bookmarks = std::move(shown);
}

bool AuxSidebarProjection::UpdateSelectionOnly(
    const TabStripSelectionChange& selection) {
  const auto& entries = associations_->entries();
  // A grouped tab, or one a bookmark row may stand for, changes more than the
  // selection, so it takes a full refresh.
  auto involves_bookmark_or_group = [&](tabs::TabInterface* tab) {
    return tab && (tab->GetGroup() || entries.contains(tab->GetHandle()));
  };
  if (!Live() || !started_ || refreshing_ || queued_ || !published_ ||
      bookmarks_->HasPendingNavigation() || active_bookmark_ ||
      involves_bookmark_or_group(selection.old_tab) ||
      involves_bookmark_or_group(selection.new_tab)) {
    return false;
  }
  // A later refresh that finds this selection already published does not
  // count it as a new publication.
  auto weak = weak_.GetWeakPtr();
  auto [active, chat] = PublishSelectedChat(*model_, *chats_);
  if (!weak || !Live()) {
    return true;
  }
  published_->active = active;
  published_->chat = std::move(chat);
  return true;
}

}  // namespace aux
