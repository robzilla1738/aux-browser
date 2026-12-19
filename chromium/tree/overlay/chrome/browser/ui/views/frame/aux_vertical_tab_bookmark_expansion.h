// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_VERTICAL_TAB_BOOKMARK_EXPANSION_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_VERTICAL_TAB_BOOKMARK_EXPANSION_H_

#include <cstdint>

#include "base/containers/flat_set.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ref.h"
#include "components/prefs/pref_change_registrar.h"

class PrefRegistrySimple;
class PrefService;

namespace bookmarks {
class BookmarkNode;
}

namespace aux {

inline constexpr char kExpandedBookmarkFolderIdsPref[] =
    "aux.vertical_tabs.expanded_bookmark_folder_ids";

void RegisterVerticalTabBookmarkExpansionPrefs(PrefRegistrySimple* registry);

// The sidebar and the tab strip share the profile's open folders. Only the
// view that initiated a toggle animates it.
class VerticalTabBookmarkExpansion {
 public:
  using RebuildCallback = base::RepeatingCallback<void(bool animate)>;

  VerticalTabBookmarkExpansion(PrefService& preferences, RebuildCallback update);
  VerticalTabBookmarkExpansion(const VerticalTabBookmarkExpansion&) = delete;
  VerticalTabBookmarkExpansion& operator=(const VerticalTabBookmarkExpansion&) =
      delete;
  ~VerticalTabBookmarkExpansion();

  bool ToggleFolder(const bookmarks::BookmarkNode* node);
  bool IsExpanded(int64_t id) const;
  const base::flat_set<int64_t>& expanded_ids() const { return open_folders_; }

 private:
  void RefreshFromPreferences();

  const raw_ref<PrefService> preferences_;
  const RebuildCallback update_;
  base::flat_set<int64_t> open_folders_;
  PrefChangeRegistrar changes_;
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_VERTICAL_TAB_BOOKMARK_EXPANSION_H_
