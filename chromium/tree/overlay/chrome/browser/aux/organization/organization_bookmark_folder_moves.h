// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ORGANIZATION_ORGANIZATION_BOOKMARK_FOLDER_MOVES_H_
#define CHROME_BROWSER_AUX_ORGANIZATION_ORGANIZATION_BOOKMARK_FOLDER_MOVES_H_

#include <deque>
#include <map>
#include <string>
#include <vector>

#include "base/callback_list.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/uuid.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "components/bookmarks/browser/base_bookmark_model_observer.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "url/gurl.h"

class Profile;

namespace bookmarks {
class BookmarkModel;
}

namespace aux::organization {

// Profile-owned coordinator for the two durable stores. Phase intent comes
// only from Organization's journal, which can resume without a window.
class BookmarkFolderMoves final : public bookmarks::BaseBookmarkModelObserver {
 public:
  BookmarkFolderMoves(Profile& profile, OrganizationService& organization,
                      bookmarks::BookmarkModel& bookmarks,
                      std::string owner_generation);
  ~BookmarkFolderMoves() override;

  void Move(Context context, std::string source_folder_id,
            std::string destination_folder_id, uint64_t destination_index,
            OrganizationService::Reply reply);
  void MoveFromBookmarks(Context context, std::string source_bookmark_uuid,
                         std::string destination_space_id,
                         std::string destination_parent_id,
                         uint64_t destination_index,
                         OrganizationService::Reply reply,
                         std::string preferred_root_id = std::string());
  bool flushing() const { return flushing_ || import_busy_; }

 private:
  struct ImportRow {
    std::string logical_id;
    base::Uuid bookmark_uuid;
    int64_t original_bookmark_id = 0;
    bool is_folder = false;
    size_t parent_row = 0;
    size_t child_index = 0;
    std::u16string title;
    GURL url;
    std::string icon;
    bookmarks::BookmarkNode::MetaInfoMap meta_info;
    bool expanded = false;
  };
  struct ImportRecord {
    std::string operation_id;
    base::Uuid source_parent_uuid;
    size_t source_index = 0;
    std::string destination_space_id;
    std::vector<ImportRow> rows;
  };

  void BookmarkModelChanged() override;
  void BookmarkModelLoaded(bool ids_reassigned) override;
  void BookmarkModelBeingDeleted() override;
  void Undo(Context context, std::string token, BookmarkFolderMove move,
            OrganizationService::Reply reply);
  void UndoImport(Context context, std::string token, std::string operation_id,
                  OrganizationService::Reply reply);
  void OnImportCommitted(ImportRecord record,
                         OrganizationService::Reply reply,
                         CommitResult result);
  void OnImportRemovedFlushed(CommitResult result,
                              OrganizationService::Reply reply,
                              bool saved);
  void OnImportUndoFlushed(Context context,
                           std::string token,
                           std::string operation_id,
                           base::Uuid restored_root_uuid,
                           std::map<std::string, int64_t> restored_by_logical,
                           OrganizationService::Reply reply,
                           bool saved);
  OrganizationService::Reply WaitForJournal(OrganizationService::Reply reply);
  void Began(OrganizationService::Reply reply, CommitResult result);
  void Wake();
  void Resume();
  void Flushed(BookmarkFolderMove move, bool saved);
  void Resolve(BookmarkFolderMove move, bool completed, Error error);
  void Resolved(Error result_error, CommitResult result);
  void Retry();

  const raw_ref<Profile> profile_;
  const raw_ref<OrganizationService> organization_;
  const std::string owner_generation_;
  base::ScopedObservation<bookmarks::BookmarkModel,
                          bookmarks::BaseBookmarkModelObserver>
      bookmarks_{this};
  base::CallbackListSubscription settled_;
  base::OneShotTimer retry_;
  base::TimeDelta retry_delay_;
  bool flushing_ = false;
  bool import_busy_ = false;
  bool wake_posted_ = false;
  OrganizationService::Reply reply_;
  // Retains original bookmark subtrees for in-session Undo of Bookmark->Tabs
  // folder moves, bounded to kUndoLimit.
  std::deque<ImportRecord> import_undos_;
  base::WeakPtrFactory<BookmarkFolderMoves> weak_{this};
};

}  // namespace aux::organization

#endif  // CHROME_BROWSER_AUX_ORGANIZATION_ORGANIZATION_BOOKMARK_FOLDER_MOVES_H_
