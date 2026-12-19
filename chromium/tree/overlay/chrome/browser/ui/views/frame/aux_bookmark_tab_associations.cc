// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_bookmark_tab_associations.h"

#include <algorithm>
#include <array>
#include <string>
#include <utility>

#include "base/strings/string_number_conversions.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/sessions/session_service.h"
#include "chrome/browser/sessions/session_service_factory.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_tab_exclusion.h"
#include "chrome/browser/ui/views/frame/aux_vertical_tab_bookmarks_view.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "components/bookmarks/browser/bookmark_utils.h"
#include "components/sessions/content/session_tab_helper.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/web_contents.h"

namespace aux {

namespace {

void SaveSessionBookmark(BrowserWindowInterface& browser,
                         const tabs::TabInterface& tab,
                         const std::string& id,
                         const std::string& host) {
  auto* contents = tab.GetContents();
  auto* profile = browser.GetProfile();
  if (!contents || !profile || profile->IsOffTheRecord() ||
      ghost::IsGhost(contents)) {
    return;
  }
  const SessionID window = browser.GetSessionID();
  const SessionID tab_id = sessions::SessionTabHelper::IdForTab(contents);
  if (!window.is_valid() || !tab_id.is_valid()) {
    return;
  }
  if (auto* service = SessionServiceFactory::GetForProfile(profile)) {
    service->AddTabExtraData(window, tab_id, kBookmarkTabRepresentationNodeId,
                             id);
    service->AddTabExtraData(window, tab_id, kBookmarkTabRepresentationHost,
                             host);
  }
}

}  // namespace

BookmarkTabAssociations::BookmarkTabAssociations(BrowserWindowInterface& browser)
    : browser_(browser) {}

BookmarkTabAssociations::~BookmarkTabAssociations() = default;

void BookmarkTabAssociations::Import(tabs::TabInterface* tab) {
  if (!tab || associations_.contains(tab->GetHandle())) {
    return;
  }
  auto* contents = tab->GetContents();
  if (!contents || ghost::IsGhost(contents)) {
    return;
  }
  if (auto existing = GetBookmarkTabRepresentation(contents)) {
    const auto entry =
        associations_.emplace(tab->GetHandle(), std::move(*existing)).first;
    Persist(*tab, entry->second);
  }
}

bool BookmarkTabAssociations::BindPendingNavigation(
    tabs::TabInterface* tab,
    VerticalTabBookmarksView& bookmarks,
    std::set<tabs::TabHandle>& pending_tabs) {
  if (!tab || IsAgentGroupTab(tab, browser_->GetTabStripModel())) {
    return false;
  }
  auto* contents = tab->GetContents();
  if (!contents || ghost::IsGhost(contents)) {
    return false;
  }
  const GURL& url = contents->GetVisibleURL().is_valid()
                        ? contents->GetVisibleURL()
                        : contents->GetLastCommittedURL();
  if (!url.is_valid()) {
    return false;
  }
  BookmarkTabRepresentation bookmark{};
  if (!bookmarks.TakePendingNavigation(url, &bookmark)) {
    return false;
  }
  if (bookmark.host.empty()) {
    bookmark.host = url.host();
    if (bookmark.host.empty()) {
      return false;
    }
  }
  const auto entry =
      associations_.insert_or_assign(tab->GetHandle(), std::move(bookmark)).first;
  const auto& current = entry->second;
  SetBookmarkTabRepresentation(contents, current.node_id, current.host);
  Persist(*tab, current);
  pending_tabs.erase(tab->GetHandle());
  return true;
}

void BookmarkTabAssociations::Reconcile(
    tabs::TabInterface* tab,
    const bookmarks::BookmarkModel* bookmark_model,
    bool suppress_missing_node_invalidation) {
  if (!tab) {
    return;
  }
  const auto entry = associations_.find(tab->GetHandle());
  if (entry == associations_.end()) {
    return;
  }
  if (bookmark_model && bookmark_model->loaded() &&
      !suppress_missing_node_invalidation) {
    const auto* node =
        bookmarks::GetBookmarkNodeByID(bookmark_model, entry->second.node_id);
    const std::array roots{
        bookmark_model->bookmark_bar_node(), bookmark_model->other_node(),
        bookmark_model->mobile_node(), bookmark_model->account_bookmark_bar_node(),
        bookmark_model->account_other_node(), bookmark_model->account_mobile_node()};
    if (!node || !std::ranges::any_of(roots, [node](const auto* root) {
          return root && node->HasAncestor(root);
        })) {
      RemoveForTab(tab);
      return;
    }
  }
  auto* contents = tab->GetContents();
  const auto& bookmark = entry->second;
  if (!contents) {
    associations_.erase(entry);
    return;
  }
  if (GetBookmarkTabRepresentation(contents) != bookmark) {
    SetBookmarkTabRepresentation(contents, bookmark.node_id, bookmark.host);
    Persist(*tab, bookmark);
  }
}

void BookmarkTabAssociations::RemoveForTab(tabs::TabInterface* tab) {
  if (!tab || !associations_.erase(tab->GetHandle())) {
    return;
  }
  ClearBookmarkTabRepresentation(tab->GetContents());
  PersistClear(*tab);
}

void BookmarkTabAssociations::Persist(
    tabs::TabInterface& tab,
    const BookmarkTabRepresentation& representation) {
  SaveSessionBookmark(*browser_, tab,
                      base::NumberToString(representation.node_id),
                      representation.host);
}

void BookmarkTabAssociations::PersistClear(tabs::TabInterface& tab) {
  SaveSessionBookmark(*browser_, tab, {}, {});
}

}  // namespace aux
