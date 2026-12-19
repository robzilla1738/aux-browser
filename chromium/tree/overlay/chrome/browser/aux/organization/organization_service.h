// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ORGANIZATION_ORGANIZATION_SERVICE_H_
#define CHROME_BROWSER_AUX_ORGANIZATION_ORGANIZATION_SERVICE_H_

#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "base/callback_list.h"
#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "base/sequence_checker.h"
#include "base/time/time.h"
#include "base/values.h"
#include "chrome/browser/aux/organization/organization_model.h"
#include "components/keyed_service/core/keyed_service.h"

namespace aux::organization {
enum class WriteOutcome { kCommitted, kRefused, kFailed, kUncertain };
struct WriteReceipt {
  WriteOutcome outcome = WriteOutcome::kUncertain;
  std::string profile_id;
  std::string owner_generation;
  uint64_t revision = 0;
  // Present only after a durable commit. The storage adapter returns the
  // proposal it serialized so the service can install it without a copy.
  std::unique_ptr<Snapshot> committed;
};
// Production adapter is native and profile-owned. It retains real writer
// custody until settlement and must not call kCommitted for merely queued I/O
// or PrefService::CommitPendingWrite's success-less closure. Never expose this
// interface or owner_generation allocation to a renderer.
class OrganizationStorage {
 public:
  virtual ~OrganizationStorage() = default;
  virtual bool IsCurrentOwner(std::string_view profile_id,
                              std::string_view owner_generation) const = 0;
  // Encoding and serialization happen on the storage's own sequence.
  virtual void Commit(std::unique_ptr<Snapshot> snapshot,
                      std::string profile_id,
                      std::string owner_generation, uint64_t expected_revision,
                      uint64_t new_revision,
                      base::OnceCallback<void(WriteReceipt)> done) = 0;
};
struct CommitResult {
  Error error = Error::kInvalid;
  uint64_t revision = 0;
  std::string undo_token;
};
// One instance per regular native profile, NOT per window. A factory must bind
// actual loaded Profile identity and admitted storage; incognito must not be
// redirected into a regular profile's organization service.
class OrganizationService final : public KeyedService {
 public:
  using Reply = base::OnceCallback<void(CommitResult)>;
  using BookmarkFolderUndo = base::RepeatingCallback<void(
      Context, std::string, BookmarkFolderMove, Reply)>;
  using BookmarkFolderImportUndo = base::RepeatingCallback<void(
      Context, std::string, std::string, Reply)>;
  OrganizationService(Snapshot initial, std::string owner_generation,
                      std::unique_ptr<OrganizationStorage> storage);
  ~OrganizationService() override;
  const Snapshot& snapshot() const;
  void Execute(Context context, Command command, Reply reply);
  void ExecuteBatch(Context context, std::vector<Command> commands, Reply reply);
  void ExecuteRemoteBatch(Context context, std::vector<Command> commands, Reply reply);
  // Single profile-owned coordinator. The BookmarkModel tree is checked
  // before either phase begins, and settled only after its durable write.
  void SetBookmarkFolderUndoHandler(BookmarkFolderUndo handler);
  void SetBookmarkFolderImportUndoHandler(BookmarkFolderImportUndo handler);
  void BeginBookmarkFolderMove(Context context, std::string source_folder_id,
                               std::string destination_folder_id,
                               uint64_t destination_index, Reply reply);
  void BeginBookmarkFolderUndo(Context context, std::string undo_token,
                               BookmarkFolderMove move, Reply reply);
  void ResolveBookmarkFolderMove(Context context, BookmarkFolderMove move,
                                 bool completed, Reply reply);
  void ExecuteImportFolderTree(Context context,
                               std::string destination_space_id,
                               std::string destination_parent_id,
                               uint64_t destination_index,
                               std::vector<ImportedNode> nodes,
                               bool track_bookmark_import_undo,
                               Reply reply);
  // Completes Undo of an imported bookmark folder once BookmarkModel has
  // durably restored the original bookmarks.
  void FinishBookmarkImportUndo(Context context, std::string token,
                                Reply reply);
  // The native caller binds observations to the current document. Titles and
  // activity share a maintenance write that preserves the user's Undo token.
  void RecordTabMetadata(Context context, std::vector<Command> commands,
                         Reply reply);
  // Clear browsing data with history: drops the closed tabs archived between
  // begin and end, and all in-memory Undo, which holds closed tabs too.
  // kMissing when no archived row was in range.
  void ClearArchived(Context context, base::Time begin, base::Time end, Reply reply);
  // Shared across windows; one pass per hour, and immediately after policy changes.
  bool TryClaimCleanupPass();
  std::string LastUndoToken() const;
  void Undo(Context context, std::string token, Reply reply);
  base::CallbackListSubscription Observe(
      base::RepeatingCallback<void(const Delta&)> callback);
  // Signals an actual storage callback, including refusal/failure; observers
  // must still inspect blocked()/pending(). Shutdown alone never signals it.
  base::CallbackListSubscription ObserveSettled(base::RepeatingClosure callback);
  bool blocked() const;
  bool pending() const;
  // Writes storage refused before writing, in a row. One is a passing state
  // (admission, another write). Several mean the file is not the one this
  // model was read from, and only reading it again helps (NCR-8).
  int consecutive_storage_refusals() const { return consecutive_storage_refusals_; }
  void Shutdown() override;
 private:
  struct Pending;
  struct UndoRecord {
    std::string token;
    uint64_t revision;
    Snapshot previous;
    size_t estimated_bytes;
    std::optional<BookmarkFolderMove> bookmark_folder_move;
    std::string bookmark_import_operation_id;
  };
  void Start(Context context, Mutation mutation, Reply reply,
             bool make_undo, bool maintenance = false,
             std::string drop_move_undo = {},
             std::string bookmark_import_undo_id = {});
  void DidCommit(WriteReceipt receipt);
  Error Check(const Context& context, bool settle_bookmark_move = false) const;
  Snapshot snapshot_;
  const std::string owner_generation_;
  std::unique_ptr<OrganizationStorage> storage_;
  std::unique_ptr<Pending> pending_;
  std::vector<UndoRecord> undo_;
  size_t undo_bytes_ = 0;
  BookmarkFolderUndo bookmark_folder_undo_;
  BookmarkFolderImportUndo bookmark_folder_import_undo_;
  base::RepeatingCallbackList<void(const Delta&)> observers_;
  base::RepeatingClosureList settled_;
  bool blocked_ = false;
  int consecutive_storage_refusals_ = 0;
  bool shutdown_ = false;
  base::TimeTicks next_cleanup_;
  SEQUENCE_CHECKER(sequence_checker_);
  base::WeakPtrFactory<OrganizationService> weak_{this};
};
}  // namespace aux::organization
#endif
