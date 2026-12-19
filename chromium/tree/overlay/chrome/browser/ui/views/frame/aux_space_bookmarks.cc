// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_space_bookmarks.h"

#include <algorithm>
#include <vector>

#include "base/location.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "components/bookmarks/browser/bookmark_utils.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/pref_service.h"
#include "url/gurl.h"

namespace aux {
namespace {
constexpr char kHomeSpacePref[] = "aux.bookmarks_home_space";
constexpr char kSpaceMetaKey[] = "aux_space_id";
using bookmarks::BookmarkModel;
using bookmarks::BookmarkNode;
}  // namespace

void RegisterSpaceBookmarkPrefs(PrefRegistrySimple* registry) {
  registry->RegisterStringPref(kHomeSpacePref, std::string());
}

std::string SpaceBookmarksHome(Profile& profile) {
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(&profile);
  if (!owner || !owner->model()) return {};
  const auto& spaces = owner->model()->snapshot().spaces;
  auto home = profile.GetPrefs()->GetString(kHomeSpacePref);
  if (spaces.contains(home)) return home;
  if (spaces.empty()) return {};
  home = std::ranges::min_element(spaces, {}, [](const auto& item) {
           return item.second.order;
         })->first;
  profile.GetPrefs()->SetString(kHomeSpacePref, home);
  return home;
}

bool CanKeepPageUrl(const GURL& url) {
  return url.is_valid() && (url.SchemeIsHTTPOrHTTPS() || url.SchemeIsFile());
}

bool IsSpaceBookmarkFolder(const BookmarkNode& node) {
  std::string space;
  return node.is_folder() && node.GetMetaInfo(kSpaceMetaKey, &space);
}

const BookmarkNode* FindSpaceBookmarkFolder(const BookmarkModel& model, std::string_view space) {
  for (const auto& child : model.other_node()->children()) {
    std::string tagged;
    if (child->is_folder() && child->GetMetaInfo(kSpaceMetaKey, &tagged) && tagged == space)
      return child.get();
  }
  return nullptr;
}

const BookmarkNode* EnsureSpaceBookmarkFolder(BookmarkModel& model, const std::string& space,
                                              const std::u16string& name) {
  if (const auto* folder = FindSpaceBookmarkFolder(model, space)) return folder;
  const auto* other = model.other_node();
  const auto* folder = model.AddFolder(other, other->children().size(), name);
  if (folder) model.SetNodeMetaInfo(folder, kSpaceMetaKey, space);
  return folder;
}

std::string SpaceOfBookmark(Profile& profile, const BookmarkNode& node) {
  for (const BookmarkNode* at = &node; at; at = at->parent()) {
    std::string space;
    if (at->is_folder() && at->GetMetaInfo(kSpaceMetaKey, &space)) return space;
  }
  return SpaceBookmarksHome(profile);
}

bool AddBookmarkToActiveSpace(BrowserWindowInterface& browser, BookmarkModel& model,
                              const GURL& url, const std::u16string& title) {
  auto& profile = *browser.GetProfile();
  const auto* window = AuxOrganizationWindowController::FromBrowser(&browser);
  const auto space = window ? window->ActiveSpaceId() : std::string();
  const BookmarkNode* folder = nullptr;
  if (auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(&profile);
      owner && owner->model() && !space.empty() && space != SpaceBookmarksHome(profile)) {
    const auto& spaces = owner->model()->snapshot().spaces;
    if (const auto found = spaces.find(space); found != spaces.end())
      folder = EnsureSpaceBookmarkFolder(model, space, base::UTF8ToUTF16(found->second.name));
  }
  const auto in_space = [&](const BookmarkNode* node) {
    if (folder) return node->HasAncestor(folder);
    for (; node; node = node->parent())
      if (IsSpaceBookmarkFolder(*node)) return false;
    return true;
  };
  if (std::ranges::any_of(model.GetNodesByURL(url), in_space)) return true;
  const auto* parent = folder ? folder : bookmarks::GetParentForNewNodes(&model);
  model.AddNewURL(parent, parent->children().size(), title, url);
  return false;
}

void HandOverSpaceBookmarks(Profile& profile, const std::string& deleted,
                            const std::string& target) {
  auto* model = BookmarkModelFactory::GetForBrowserContext(&profile);
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(&profile);
  if (!model || !model->loaded() || !owner || !owner->model()) return;
  const auto& spaces = owner->model()->snapshot().spaces;
  const auto space = spaces.find(target);
  if (space == spaces.end()) return;
  const auto move_children = [&](const BookmarkNode* from, const BookmarkNode* to) {
    while (!from->children().empty())
      model->Move(from->children().front().get(), to, to->children().size());
  };
  // The roots keep their contents, so a deleted home makes the target the home.
  const auto home = profile.GetPrefs()->GetString(kHomeSpacePref);
  if (deleted == home || !spaces.contains(home)) {
    profile.GetPrefs()->SetString(kHomeSpacePref, target);
    if (const auto* folder = FindSpaceBookmarkFolder(*model, target)) {
      move_children(folder, model->other_node());
      model->Remove(folder, bookmarks::metrics::BookmarkEditSource::kUser, FROM_HERE);
    }
    return;
  }
  const auto* folder = FindSpaceBookmarkFolder(*model, deleted);
  if (!folder) return;
  const auto* destination = target == home
      ? model->other_node()
      : EnsureSpaceBookmarkFolder(*model, target, base::UTF8ToUTF16(space->second.name));
  if (destination) move_children(folder, destination);
  model->Remove(folder, bookmarks::metrics::BookmarkEditSource::kUser, FROM_HERE);
}

BookmarkSnapshotNode::BookmarkSnapshotNode() = default;
BookmarkSnapshotNode::BookmarkSnapshotNode(BookmarkSnapshotNode&&) = default;
BookmarkSnapshotNode& BookmarkSnapshotNode::operator=(BookmarkSnapshotNode&&) = default;
BookmarkSnapshotNode::BookmarkSnapshotNode(const BookmarkSnapshotNode&) = default;
BookmarkSnapshotNode& BookmarkSnapshotNode::operator=(const BookmarkSnapshotNode&) = default;
BookmarkSnapshotNode::~BookmarkSnapshotNode() = default;

BookmarkSnapshot::BookmarkSnapshot() = default;
BookmarkSnapshot::BookmarkSnapshot(BookmarkSnapshot&&) = default;
BookmarkSnapshot& BookmarkSnapshot::operator=(BookmarkSnapshot&&) = default;
BookmarkSnapshot::~BookmarkSnapshot() = default;

namespace {
std::vector<BookmarkSnapshotNode> SnapshotChildren(const BookmarkNode& parent,
                                                   bool skip_space_folders) {
  std::vector<BookmarkSnapshotNode> out;
  out.reserve(parent.children().size());
  for (const auto& child : parent.children()) {
    if (skip_space_folders && IsSpaceBookmarkFolder(*child)) continue;
    BookmarkSnapshotNode node;
    node.is_folder = child->is_folder();
    node.title = child->GetTitle();
    if (node.is_folder) {
      child->GetMetaInfo(kBookmarkFolderIconKey, &node.icon);
      node.children = SnapshotChildren(*child, /*skip_space_folders=*/false);
    } else {
      node.url = child->url();
    }
    out.push_back(std::move(node));
  }
  return out;
}

void WriteNodes(BookmarkModel& model,
                const BookmarkNode* parent,
                const std::vector<BookmarkSnapshotNode>& nodes) {
  if (!parent) return;
  for (const auto& node : nodes) {
    if (node.is_folder) {
      const BookmarkNode* added =
          model.AddFolder(parent, parent->children().size(), node.title);
      if (added) {
        if (!node.icon.empty())
          model.SetNodeMetaInfo(added, kBookmarkFolderIconKey, node.icon);
        WriteNodes(model, added, node.children);
      }
    } else if (node.url.is_valid()) {
      model.AddURL(parent, parent->children().size(), node.title, node.url);
    }
  }
}
}  // namespace

BookmarkSnapshot SnapshotSpaceBookmarks(Profile& source,
                                        const std::string& space_id) {
  BookmarkSnapshot snapshot;
  auto* model = BookmarkModelFactory::GetForBrowserContext(&source);
  if (!model || !model->loaded() || space_id.empty()) return snapshot;
  if (space_id == SpaceBookmarksHome(source)) {
    snapshot.from_home = true;
    snapshot.bar = SnapshotChildren(*model->bookmark_bar_node(), /*skip_space_folders=*/false);
    snapshot.other = SnapshotChildren(*model->other_node(), /*skip_space_folders=*/true);
    snapshot.mobile = SnapshotChildren(*model->mobile_node(), /*skip_space_folders=*/false);
    return snapshot;
  }
  if (const BookmarkNode* folder = FindSpaceBookmarkFolder(*model, space_id)) {
    snapshot.space = SnapshotChildren(*folder, /*skip_space_folders=*/false);
  }
  return snapshot;
}

void WriteSpaceBookmarks(Profile& target,
                         const std::string& target_space_id,
                         const std::u16string& space_name,
                         bool target_is_fresh_home,
                         const BookmarkSnapshot& snapshot) {
  auto* model = BookmarkModelFactory::GetForBrowserContext(&target);
  if (!model || !model->loaded() || target_space_id.empty()) return;
  if (target_is_fresh_home) {
    target.GetPrefs()->SetString(kHomeSpacePref, target_space_id);
    if (snapshot.from_home) {
      WriteNodes(*model, model->bookmark_bar_node(), snapshot.bar);
      WriteNodes(*model, model->other_node(), snapshot.other);
      WriteNodes(*model, model->mobile_node(), snapshot.mobile);
    } else {
      WriteNodes(*model, model->bookmark_bar_node(), snapshot.space);
    }
    return;
  }
  if (snapshot.empty()) return;
  const BookmarkNode* folder =
      EnsureSpaceBookmarkFolder(*model, target_space_id, space_name);
  if (!folder) return;
  if (snapshot.from_home) {
    WriteNodes(*model, folder, snapshot.bar);
    WriteNodes(*model, folder, snapshot.other);
    WriteNodes(*model, folder, snapshot.mobile);
  } else {
    WriteNodes(*model, folder, snapshot.space);
  }
}

void RemoveMovedSpaceBookmarks(Profile& source,
                               const std::string& space_id,
                               const std::string& surviving_space_id) {
  auto* model = BookmarkModelFactory::GetForBrowserContext(&source);
  if (!model || !model->loaded() || space_id.empty()) return;
  const auto home = source.GetPrefs()->GetString(kHomeSpacePref);
  if (space_id != home) {
    if (const BookmarkNode* folder = FindSpaceBookmarkFolder(*model, space_id)) {
      model->Remove(folder, bookmarks::metrics::BookmarkEditSource::kUser, FROM_HERE);
    }
    return;
  }
  // Remove only the moved home Space's root bookmarks; leave other Spaces'
  // tagged folders under other_node untouched.
  auto clear_root = [&](const BookmarkNode* root, bool skip_space_folders) {
    std::vector<const BookmarkNode*> to_remove;
    for (const auto& child : root->children()) {
      if (skip_space_folders && IsSpaceBookmarkFolder(*child)) continue;
      to_remove.push_back(child.get());
    }
    for (const BookmarkNode* child : to_remove) {
      model->Remove(child, bookmarks::metrics::BookmarkEditSource::kUser, FROM_HERE);
    }
  };
  clear_root(model->bookmark_bar_node(), /*skip_space_folders=*/false);
  clear_root(model->other_node(), /*skip_space_folders=*/true);
  clear_root(model->mobile_node(), /*skip_space_folders=*/false);
  if (!surviving_space_id.empty()) {
    source.GetPrefs()->SetString(kHomeSpacePref, surviving_space_id);
    if (const BookmarkNode* folder = FindSpaceBookmarkFolder(*model, surviving_space_id)) {
      while (!folder->children().empty()) {
        model->Move(folder->children().front().get(), model->other_node(),
                    model->other_node()->children().size());
      }
      model->Remove(folder, bookmarks::metrics::BookmarkEditSource::kUser, FROM_HERE);
    }
  }
}
}  // namespace aux
