// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_ordinary_tab_projection.h"

#include <utility>
#include <variant>

#include "base/check.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/aux_chat_tab_association.h"
#include "chrome/browser/ui/tabs/aux_chat_tab_owner.h"
#include "chrome/browser/ui/tabs/aux_pinned_tab_entry_identity.h"
#include "chrome/browser/ui/tabs/tab_group_features.h"
#include "chrome/browser/ui/tabs/tab_group_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_tab_associations.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_tab_exclusion.h"
#include "chrome/browser/ui/views/frame/aux_bookmarks_section.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "chrome/browser/ui/views/frame/aux_chats_controller.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/tabs/common/tab_collection_node.h"
#include "chrome/browser/ui/views/tabs/hovercard/tab_hover_card_controller.h"
#include "chrome/browser/ui/views/tabs/vertical/vertical_pinned_tab_entries_view.h"
#include "components/prefs/pref_service.h"
#include "components/tab_groups/tab_group_visual_data.h"
#include "components/tabs/public/tab_group.h"
#include "components/tabs/public/tab_group_tab_collection.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/web_contents.h"
#include "ui/views/view.h"
#include "url/gurl.h"

namespace aux {

namespace {

// The Agent's own group stays out of Tabs even while its tabs are open.
bool IsAgentGroup(const TabCollectionNode& node) {
  const auto* collection = static_cast<const tabs::TabGroupTabCollection*>(
      std::get<1>(node.GetNodeData()).get());
  CHECK(collection);
  const TabGroup* group = collection->GetTabGroup();
  const TabGroupFeatures* features =
      group ? group->GetTabGroupFeatures() : nullptr;
  return features && features->is_agent_group();
}

}  // namespace

AuxOrdinaryTabProjection::AuxOrdinaryTabProjection(
    BrowserWindowInterface& browser,
    AuxChatsController& chats,
    BookmarkTabAssociations& bookmarks,
    VerticalPinnedTabEntriesView& pins,
    TabHoverCardController& hover,
    AgentRepresents agent_represents)
    : browser_(browser.GetWeakPtr()),
      profile_(browser.GetProfile()->GetWeakPtr()),
      chats_(chats),
      bookmarks_(bookmarks),
      pins_(pins),
      hover_(hover),
      agent_represents_(std::move(agent_represents)) {
  CHECK(agent_represents_);
}

AuxOrdinaryTabProjection::~AuxOrdinaryTabProjection() {
  Retire();
}

void AuxOrdinaryTabProjection::Retire() {
  retired_ = true;
  weak_.InvalidateWeakPtrs();
}

bool AuxOrdinaryTabProjection::ScopeCurrent() const {
  return !retired_ && browser_ && profile_ &&
         browser_->GetProfile() == profile_.get() &&
         browser_->GetTabStripModel();
}

bool AuxOrdinaryTabProjection::BookmarkRepresents(
    const tabs::TabInterface& tab) const {
  if (bookmarks_->entries().empty()) {
    return false;
  }
  // Without the Bookmarks section a bookmark's tab is an ordinary tab.
  const PrefService* prefs = profile_->GetPrefs();
  if (prefs && prefs->FindPreference(kBookmarksSectionEnabledPref) &&
      !prefs->GetBoolean(kBookmarksSectionEnabledPref)) {
    return false;
  }
  const AuxChatTabOwner& chat_tabs = chats_->tabs();
  const tabs::TabHandle handle = tab.GetHandle();
  if (tab.IsPinned() || tab.GetSplit() ||
      chat_tabs.split_handles().contains(handle)) {
    return false;
  }
  // A chat's tab is the chat's row, never the bookmark's.
  if (chat_tabs.Association(handle) ||
      chat_tabs.represented_new_chat() == handle) {
    return false;
  }
  return bookmarks_->entries().contains(handle);
}

bool AuxOrdinaryTabProjection::BaselineEligible(const tabs::TabInterface& tab) {
  if (!ScopeCurrent() || pins_->RepresentsTab(tab)) {
    return false;
  }
  const AuxChatTabOwner& chat_tabs = chats_->tabs();
  content::WebContents* contents = tab.GetContents();
  if (!tab.IsPinned() && !tab.GetSplit()) {
    // The placeholder Aux opened for a new chat is the chat list's row.
    if (IsAuxNewChatPlaceholder(*contents) &&
        (IsNewChatDocument(*contents, *profile_) ||
         chat_tabs.pending_new_chat() == tab.GetHandle())) {
      return false;
    }
    // Library pages belong to the Library unless placed as tabs; a chat or a
    // new chat open in a tab stays a tab.
    const GURL& visible = contents->GetVisibleURL();
    const GURL& url =
        visible.is_valid() ? visible : contents->GetLastCommittedURL();
    if (!IsPlacedAuxLibraryTab(*contents) && IsAuxLibraryPage(url) &&
        !ChatIdFromWebContents(*contents, ChatAccountForProfile(*profile_)) &&
        !IsNewChatDocument(*contents, *profile_)) {
      return false;
    }
  }
  if (BookmarkRepresents(tab)) {
    return false;
  }
  // The Agent's predicate may close this window; nothing here is read after it.
  return !agent_represents_.Run(tab);
}

bool AuxOrdinaryTabProjection::Eligible(const tabs::TabInterface& tab,
                                        std::optional<bool>& projection_ready) {
  // Pins and grouped tabs can change readiness, so they never reuse it.
  if (projection_ready &&
      (tab.IsPinned() || HasCurrentOrRetainedGroup(tab))) {
    projection_ready.reset();
  }
  const auto guard = weak_.GetWeakPtr();
  if (!BaselineEligible(tab) || !guard || !ScopeCurrent()) {
    return false;
  }
  const AuxOrganizationWindowController* organization =
      AuxOrganizationWindowController::FromBrowser(browser_.get());
  if (!organization) {
    return true;
  }
  if (tab.IsPinned() && (organization->IsPinOfAnotherSpace(tab) ||
                         organization->IsPinInFolder(tab))) {
    return false;
  }
  bool ready = false;
  if (projection_ready) {
    ready = *projection_ready;
  } else {
    bool cacheable = false;
    ready = organization->IsProjectionReadyForUpdate(&cacheable);
    if (!guard || !ScopeCurrent()) {
      return false;
    }
    if (cacheable) {
      projection_ready = ready;
    }
  }
  // Until the Space's logical rows are ready every live tab stays a row.
  if (!ready || tab.IsPinned()) {
    return true;
  }
  // Once ready, splits, Ghost tabs and remembered pins have rows of their own.
  if (tab.GetSplit() || ghost::IsGhost(tab.GetContents())) {
    return false;
  }
  return !GetRememberedPinnedTabEntryId(*tab.GetContents());
}

bool AuxOrdinaryTabProjection::Update(TabCollectionNode& root) {
  if (!ScopeCurrent()) {
    return false;
  }
  bool changed = false;
  std::optional<bool> projection_ready;
  UpdateNode(root, changed, projection_ready);
  return changed;
}

bool AuxOrdinaryTabProjection::UpdateNode(
    TabCollectionNode& node,
    bool& changed,
    std::optional<bool>& projection_ready) {
  if (!ScopeCurrent()) {
    return false;
  }
  const auto guard = weak_.GetWeakPtr();
  if (node.type() == TabCollectionNode::Type::TAB) {
    const tabs::TabInterface* tab = std::get<0>(node.GetNodeData()).get();
    CHECK(tab);
    const bool eligible = Eligible(*tab, projection_ready);
    if (!guard || !ScopeCurrent()) {
      return false;
    }
    TabStripModel* model = browser_->GetTabStripModel();
    const tabs::TabInterface* active = model->GetActiveTab();
    // The active tab and its split partner show even in a collapsed group.
    const bool shown_as_active =
        active && ((tab->GetSplit() && active->GetSplit() == tab->GetSplit()) ||
                   active == tab);
    bool visible = eligible;
    if (eligible && !shown_as_active && tab->GetGroup()) {
      TabGroupModel* groups = model->group_model();
      const TabGroup* group =
          groups ? groups->GetTabGroup(*tab->GetGroup()) : nullptr;
      CHECK(group && group->visual_data());
      visible = !group->visual_data()->is_collapsed();
    }
    views::View* view = node.view();
    if (view && view->GetVisible() != visible) {
      if (!visible) {
        hover_->UpdateHoverCard(nullptr, HoverCardUpdateType::kTabRemoved);
        if (!guard || !ScopeCurrent()) {
          return false;
        }
      }
      view->SetVisible(visible);
      changed = true;
      projection_ready.reset();
    }
    return eligible;
  }

  bool any_eligible = false;
  for (const auto& child : node.children()) {
    any_eligible |= UpdateNode(*child, changed, projection_ready);
    if (!guard || !ScopeCurrent()) {
      return false;
    }
  }
  const bool is_group = node.type() == TabCollectionNode::Type::GROUP;
  if (!is_group && node.type() != TabCollectionNode::Type::SPLIT) {
    return any_eligible;
  }
  const bool show = any_eligible && !(is_group && IsAgentGroup(node));
  views::View* view = node.view();
  if (view && view->GetVisible() != show) {
    view->SetVisible(show);
    changed = true;
    projection_ready.reset();
  }
  return show;
}

}  // namespace aux
