// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPACE_BOOKMARKS_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPACE_BOOKMARKS_H_

#include <string>
#include <string_view>
#include <vector>

#include "url/gurl.h"

class BrowserWindowInterface;
class Profile;
class PrefRegistrySimple;
namespace bookmarks {
class BookmarkModel;
class BookmarkNode;
}

namespace aux {
inline constexpr char kBookmarkFolderIconKey[] = "aux_folder_icon";

// Bookmarks and pins keep addresses to come back to.
bool CanKeepPageUrl(const GURL& url);

// The sidebar's Bookmarks belong to one Space each; Chromium's model stays the
// store. One Space per data group, its home, owns the model's plain roots, so
// everything that was there, and everything imports add, stays in place. Every
// other Space has a folder of its own under Other Bookmarks, tagged by meta info
// and left out of the home Space's list.
void RegisterSpaceBookmarkPrefs(PrefRegistrySimple* registry);
// The home Space: the first Space when first asked, and it stays that one.
std::string SpaceBookmarksHome(Profile& profile);
bool IsSpaceBookmarkFolder(const bookmarks::BookmarkNode& node);
// `space`'s folder; null until it has one.
const bookmarks::BookmarkNode* FindSpaceBookmarkFolder(const bookmarks::BookmarkModel& model,
                                                       std::string_view space);
const bookmarks::BookmarkNode* EnsureSpaceBookmarkFolder(bookmarks::BookmarkModel& model,
                                                         const std::string& space,
                                                         const std::u16string& name);
// Bookmarks `url` in `browser`'s Space unless it is already there, and says
// whether it was.
bool AddBookmarkToActiveSpace(BrowserWindowInterface& browser,
                              bookmarks::BookmarkModel& model, const GURL& url,
                              const std::u16string& title);
// The Space whose bookmarks hold `node`: the Space of the tagged folder it is
// in, else the home Space.
std::string SpaceOfBookmark(Profile& profile, const bookmarks::BookmarkNode& node);
// A deleted Space's bookmarks go to `target`, the Space that took its tabs.
void HandOverSpaceBookmarks(Profile& profile, const std::string& deleted,
                            const std::string& target);

// Portable snapshot of a Space's bookmarks for moving a Space across data groups.
struct BookmarkSnapshotNode {
  BookmarkSnapshotNode();
  BookmarkSnapshotNode(BookmarkSnapshotNode&&);
  BookmarkSnapshotNode& operator=(BookmarkSnapshotNode&&);
  BookmarkSnapshotNode(const BookmarkSnapshotNode&);
  BookmarkSnapshotNode& operator=(const BookmarkSnapshotNode&);
  ~BookmarkSnapshotNode();

  bool is_folder = false;
  std::u16string title;
  GURL url;
  std::string icon;
  std::vector<BookmarkSnapshotNode> children;
};

struct BookmarkSnapshot {
  BookmarkSnapshot();
  BookmarkSnapshot(BookmarkSnapshot&&);
  BookmarkSnapshot& operator=(BookmarkSnapshot&&);
  ~BookmarkSnapshot();

  bool from_home = false;
  std::vector<BookmarkSnapshotNode> bar;
  std::vector<BookmarkSnapshotNode> other;
  std::vector<BookmarkSnapshotNode> mobile;
  std::vector<BookmarkSnapshotNode> space;

  bool empty() const {
    return bar.empty() && other.empty() && mobile.empty() && space.empty();
  }
};

// Captures `space_id`'s bookmarks without mutating `source`.
BookmarkSnapshot SnapshotSpaceBookmarks(Profile& source,
                                        const std::string& space_id);
// Writes `snapshot` into `target` for `target_space_id` (`target`'s BookmarkModel
// must be loaded). When `target_is_fresh_home` is true, populates the profile's
// root folders and sets `target_space_id` as bookmark home; otherwise writes into
// `EnsureSpaceBookmarkFolder`.
void WriteSpaceBookmarks(Profile& target,
                         const std::string& target_space_id,
                         const std::u16string& space_name,
                         bool target_is_fresh_home,
                         const BookmarkSnapshot& snapshot);
// Removes `space_id`'s bookmarks from `source` after a durable move. If `space_id`
// was `source`'s bookmark home and `surviving_space_id` is non-empty, promotes
// `surviving_space_id` as the new bookmark home after clearing the moved roots.
void RemoveMovedSpaceBookmarks(Profile& source,
                               const std::string& space_id,
                               const std::string& surviving_space_id);
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPACE_BOOKMARKS_H_
