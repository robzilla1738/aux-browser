// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/frame/aux_vertical_tab_bookmark_expansion.h"

#include <string>
#include <utility>
#include <vector>

#include "base/check.h"
#include "base/containers/to_value_list.h"
#include "base/functional/bind.h"
#include "base/strings/string_number_conversions.h"
#include "base/values.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/pref_service.h"

namespace aux {
namespace {

base::flat_set<int64_t> OpenFolders(const PrefService& preferences) {
  const auto& list = preferences.GetList(kExpandedBookmarkFolderIdsPref);
  std::vector<int64_t> ids;
  ids.reserve(list.size());
  for (const auto& entry : list) {
    const auto* text = entry.GetIfString();
    int64_t id;
    if (text && base::StringToInt64(*text, &id)) {
      ids.push_back(id);
    }
  }
  return base::flat_set<int64_t>(std::move(ids));
}

}  // namespace

void RegisterVerticalTabBookmarkExpansionPrefs(PrefRegistrySimple* registry) {
  registry->RegisterListPref(kExpandedBookmarkFolderIdsPref);
}

VerticalTabBookmarkExpansion::VerticalTabBookmarkExpansion(
    PrefService& preferences,
    RebuildCallback update)
    : preferences_(preferences), update_(std::move(update)) {
  CHECK(preferences.FindPreference(kExpandedBookmarkFolderIdsPref));
  open_folders_ = OpenFolders(preferences);
  changes_.Init(&preferences);
  changes_.Add(kExpandedBookmarkFolderIdsPref,
               base::BindRepeating(
                   &VerticalTabBookmarkExpansion::RefreshFromPreferences,
                   base::Unretained(this)));
}

VerticalTabBookmarkExpansion::~VerticalTabBookmarkExpansion() = default;

bool VerticalTabBookmarkExpansion::IsExpanded(int64_t id) const {
  return open_folders_.contains(id);
}

bool VerticalTabBookmarkExpansion::ToggleFolder(
    const bookmarks::BookmarkNode* node) {
  if (!node || !node->is_folder()) {
    return false;
  }

  // Collapse just this folder. Opening it also reveals its ancestors.
  if (!open_folders_.erase(node->id())) {
    do {
      open_folders_.insert(node->id());
      node = node->parent();
    } while (node && node->is_folder());
  }

  // Publish after updating local state so our own notification is a no-op.
  preferences_->SetList(kExpandedBookmarkFolderIdsPref,
                        base::ToValueList(open_folders_, [](int64_t id) {
                          return base::NumberToString(id);
                        }));
  if (update_) {
    update_.Run(true);
  }
  return true;
}

void VerticalTabBookmarkExpansion::RefreshFromPreferences() {
  auto current = OpenFolders(preferences_.get());
  if (current == open_folders_) {
    return;
  }
  open_folders_ = std::move(current);
  if (update_) {
    update_.Run(false);
  }
}

}  // namespace aux
