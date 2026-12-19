// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/organization/organization_service.h"

#include <limits>
#include <utility>
#include "base/check.h"
#include "base/functional/bind.h"
#include "base/time/time.h"
#include "base/uuid.h"
#include "chrome/browser/aux/organization/organization_codec.h"
#include "url/gurl.h"

namespace aux::organization {
namespace {
constexpr size_t kUndoEstimatedBytesLimit = 16 * 1024 * 1024;
size_t SnapshotCost(const Snapshot& snapshot) {
  // Account capacities, records and conservative per-map-node allocation
  // overhead. This bounds retained undo history by size as well as count.
  size_t bytes = sizeof(Snapshot) + snapshot.profile_id.capacity();
  for (const auto& [id, space] : snapshot.spaces)
    bytes += sizeof(Space) + sizeof(std::string) + 64 + id.capacity() +
        space.id.capacity() + space.name.capacity() + space.icon.capacity();
  for (const auto& [id, entry] : snapshot.entries)
    bytes += sizeof(Entry) + sizeof(std::string) + 64 + id.capacity() +
        entry.id.capacity() + entry.space_id.capacity() + entry.parent_id.capacity() +
        entry.title.capacity() + entry.launch_url.capacity() + entry.current_url.capacity() +
        entry.archive_operation_id.capacity();
  if (snapshot.cleanup_space_ids) {
    bytes += snapshot.cleanup_space_ids->capacity() * sizeof(std::string);
    for (const auto& id : *snapshot.cleanup_space_ids) bytes += id.capacity();
  }
  bytes += snapshot.replay.capacity() * sizeof(ReplayRecord);
  for (const auto& replay : snapshot.replay)
    bytes += replay.operation_id.capacity() + replay.fingerprint.capacity();
  return bytes;
}
uint64_t UnixMs(base::Time time) {
  const int64_t ms = time.InMillisecondsSinceUnixEpoch();
  return ms > 0 ? static_cast<uint64_t>(ms) : 0;
}
// Archiving stamps the browser's clock and prunes past the Undo window,
// remote archives included.
void StampClock(Context& context) {
  if (!context.now_unix_ms) context.now_unix_ms = UnixMs(base::Time::Now());
}
}  // namespace
struct OrganizationService::Pending {
  Context context;
  uint64_t revision;
  Delta delta;
  Reply reply;
  bool make_undo = true;
  bool maintenance = false;
  std::string drop_move_undo;
  std::string bookmark_import_undo_id;
};
OrganizationService::OrganizationService(
    Snapshot initial, std::string owner_generation,
    std::unique_ptr<OrganizationStorage> storage)
    : snapshot_(std::move(initial)),
      owner_generation_(std::move(owner_generation)), storage_(std::move(storage)) {
  CHECK(storage_);
  CHECK(!owner_generation_.empty());
  CHECK(Validate(snapshot_) == Error::kNone);
}
OrganizationService::~OrganizationService() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  Shutdown();
}
const Snapshot& OrganizationService::snapshot() const {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  return snapshot_;
}
bool OrganizationService::blocked() const {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  return blocked_ || shutdown_;
}
bool OrganizationService::pending() const {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  return pending_ != nullptr;
}
Error OrganizationService::Check(const Context& context,
                                 bool settle_bookmark_move) const {
  if (shutdown_ || blocked_) return Error::kOwnerLost;
  if (context.profile_id != snapshot_.profile_id) return Error::kForeignProfile;
  if (context.owner_generation != owner_generation_ ||
      !storage_->IsCurrentOwner(snapshot_.profile_id, owner_generation_))
    return Error::kOwnerLost;
  if (pending_ || (!settle_bookmark_move && snapshot_.bookmark_folder_move))
    return Error::kBusy;
  return Error::kNone;
}
void OrganizationService::Execute(Context context, Command command, Reply reply) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  CHECK(reply);
  if (auto error = Check(context); error != Error::kNone) {
    std::move(reply).Run({error, snapshot_.revision, {}});
    return;
  }
  if (!CommandUrlsValid(command)) {
    std::move(reply).Run({Error::kInvalid, snapshot_.revision, {}});
    return;
  }
  StampClock(context);
  Mutation mutation = ApplyValidated(snapshot_, context, command);
  Start(std::move(context), std::move(mutation), std::move(reply), true);
}
void OrganizationService::ExecuteBatch(Context context,
                                        std::vector<Command> commands,
                                        Reply reply) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  CHECK(reply);
  if (auto error = Check(context); error != Error::kNone) {
    std::move(reply).Run({error, snapshot_.revision, {}});
    return;
  }
  for (const auto& command : commands) {
    if (context.origin == Origin::kRemote &&
        (command.action == Action::kMarkTabActive ||
         command.action == Action::kUpdateAutomaticTitle ||
         command.action == Action::kSetFolderCollapsed ||
         command.action == Action::kSetBookmarksCollapsed ||
         command.action == Action::kSetPinsCollapsed ||
         command.action == Action::kSetCleanupPolicy ||
         command.action == Action::kDissolveFolder)) {
      std::move(reply).Run({Error::kInvalid, snapshot_.revision, {}});
      return;
    }
    if (!CommandUrlsValid(command)) {
      std::move(reply).Run({Error::kInvalid, snapshot_.revision, {}});
      return;
    }
  }
  StampClock(context);
  Mutation mutation = ApplyBatchValidated(snapshot_, context, commands);
  Start(std::move(context), std::move(mutation), std::move(reply), true);
}
void OrganizationService::ExecuteRemoteBatch(Context context,
                                              std::vector<Command> commands,
                                              Reply reply) {
  context.origin = Origin::kRemote;
  ExecuteBatch(std::move(context), std::move(commands), std::move(reply));
}
void OrganizationService::SetBookmarkFolderUndoHandler(
    BookmarkFolderUndo handler) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  bookmark_folder_undo_ = std::move(handler);
}

void OrganizationService::SetBookmarkFolderImportUndoHandler(
    BookmarkFolderImportUndo handler) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  bookmark_folder_import_undo_ = std::move(handler);
}

void OrganizationService::BeginBookmarkFolderMove(
    Context context,
    std::string source_folder_id,
    std::string destination_folder_id,
    uint64_t destination_index,
    Reply reply) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  CHECK(reply);
  if (auto error = Check(context); error != Error::kNone) {
    std::move(reply).Run({error, snapshot_.revision});
    return;
  }
  StampClock(context);
  auto mutation = PrepareBookmarkFolderMove(
      snapshot_, context, std::move(source_folder_id),
      std::move(destination_folder_id), destination_index);
  Start(std::move(context), std::move(mutation), std::move(reply), true);
}

void OrganizationService::BeginBookmarkFolderUndo(
    Context context,
    std::string undo_token,
    BookmarkFolderMove move,
    Reply reply) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  CHECK(reply);
  if (auto error = Check(context); error != Error::kNone) {
    std::move(reply).Run({error, snapshot_.revision});
    return;
  }
  if (undo_.empty() || undo_.back().token != undo_token ||
      undo_.back().revision != snapshot_.revision ||
      undo_.back().bookmark_folder_move != move) {
    std::move(reply).Run({Error::kUndoUnavailable, snapshot_.revision});
    return;
  }
  auto mutation = PrepareBookmarkFolderUndo(snapshot_, context, std::move(move),
                                            undo_token);
  Start(std::move(context), std::move(mutation), std::move(reply), false, true);
}

void OrganizationService::ResolveBookmarkFolderMove(
    Context context,
    BookmarkFolderMove move,
    bool completed,
    Reply reply) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  CHECK(reply);
  if (auto error = Check(context, /*settle_bookmark_move=*/true);
      error != Error::kNone) {
    std::move(reply).Run({error, snapshot_.revision});
    return;
  }
  auto mutation = FinishBookmarkFolderMove(snapshot_, context, move, completed);
  const bool undo = move.phase == BookmarkFolderMovePhase::kRemoveCopies;
  Start(std::move(context), std::move(mutation), std::move(reply), false, true,
        undo == completed ? std::move(move.operation_id) : std::string());
}

void OrganizationService::ExecuteImportFolderTree(
    Context context,
    std::string destination_space_id,
    std::string destination_parent_id,
    uint64_t destination_index,
    std::vector<ImportedNode> nodes,
    bool track_bookmark_import_undo,
    Reply reply) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  CHECK(reply);
  if (auto error = Check(context); error != Error::kNone) {
    std::move(reply).Run({error, snapshot_.revision, {}});
    return;
  }
  for (const auto& node : nodes) {
    if (node.kind == EntryKind::kTab &&
        (node.url.empty() || node.url.size() > 32768 ||
         !GURL(node.url).is_valid())) {
      std::move(reply).Run({Error::kInvalid, snapshot_.revision, {}});
      return;
    }
  }
  StampClock(context);
  std::string undo_op_id =
      track_bookmark_import_undo ? context.operation_id : std::string();
  Mutation mutation = ApplyImportFolderTree(
      snapshot_, context, std::move(destination_space_id),
      std::move(destination_parent_id), destination_index, nodes);
  Start(std::move(context), std::move(mutation), std::move(reply),
        /*make_undo=*/true, /*maintenance=*/false, {}, std::move(undo_op_id));
}

void OrganizationService::FinishBookmarkImportUndo(Context context,
                                                   std::string token,
                                                   Reply reply) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  CHECK(reply);
  if (auto error = Check(context); error != Error::kNone) {
    std::move(reply).Run({error, snapshot_.revision, {}});
    return;
  }
  if (undo_.empty() || undo_.back().token != token ||
      undo_.back().revision != snapshot_.revision) {
    std::move(reply).Run({Error::kUndoUnavailable, snapshot_.revision, {}});
    return;
  }
  Mutation mutation = ApplyUndo(snapshot_, undo_.back().previous, context, token);
  Start(std::move(context), std::move(mutation), std::move(reply), false);
}

void OrganizationService::RecordTabMetadata(Context context,
                                             std::vector<Command> commands,
                                             Reply reply) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  CHECK(reply);
  if (auto error = Check(context); error != Error::kNone) {
    std::move(reply).Run({error, snapshot_.revision, {}});
    return;
  }
  if (context.origin != Origin::kLocal) {
    std::move(reply).Run({Error::kInvalid, snapshot_.revision, {}});
    return;
  }
  for (const auto& command : commands) {
    if (command.action != Action::kMarkTabActive &&
        (command.action != Action::kUpdateAutomaticTitle ||
         !CommandUrlsValid(command))) {
      std::move(reply).Run({Error::kInvalid, snapshot_.revision, {}});
      return;
    }
  }
  auto mutation = ApplyBatchValidated(snapshot_, context, commands);
  Start(std::move(context), std::move(mutation), std::move(reply), false, true);
}
void OrganizationService::ClearArchived(Context context, base::Time begin,
                                        base::Time end, Reply reply) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_); CHECK(reply);
  if (auto error = Check(context); error != Error::kNone) { std::move(reply).Run({error, snapshot_.revision, {}}); return; }
  undo_.clear(); undo_bytes_ = 0;
  const uint64_t last = end.is_max() ? std::numeric_limits<uint64_t>::max() : UnixMs(end);
  auto mutation = ApplyArchiveClear(snapshot_, context, UnixMs(begin), last);
  Start(std::move(context), std::move(mutation), std::move(reply), false, true);
}
std::string OrganizationService::LastUndoToken() const {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  return !blocked() && !pending_ && !snapshot_.bookmark_folder_move &&
                 !undo_.empty() && undo_.back().revision == snapshot_.revision
      ? undo_.back().token : std::string();
}
bool OrganizationService::TryClaimCleanupPass() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (shutdown_ || blocked_ || pending_ || !snapshot_.cleanup_enabled) return false;
  const auto now = base::TimeTicks::Now();
  if (!next_cleanup_.is_null() && now < next_cleanup_) return false;
  next_cleanup_ = now + base::Hours(1);
  return true;
}
void OrganizationService::Undo(Context context, std::string token, Reply reply) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  CHECK(reply);
  if (auto error = Check(context); error != Error::kNone) {
    std::move(reply).Run({error, snapshot_.revision, {}});
    return;
  }
  for (const auto& record : snapshot_.replay) {
    if (record.operation_id == context.operation_id) {
      const auto result = record.fingerprint == "undo:" + token &&
                                  record.base_revision == context.expected_revision
                              ? Error::kReplay : Error::kOperationConflict;
      std::move(reply).Run({result, snapshot_.revision, {}});
      return;
    }
  }
  if (undo_.empty() || undo_.back().token != token ||
      undo_.back().revision != snapshot_.revision) {
    std::move(reply).Run({Error::kUndoUnavailable, snapshot_.revision, {}});
    return;
  }
  if (const auto& move = undo_.back().bookmark_folder_move) {
    if (!bookmark_folder_undo_) {
      std::move(reply).Run({Error::kUndoUnavailable, snapshot_.revision});
      return;
    }
    // The profile verifies the same copied tree before preparing its
    // durable removal. Both native and extension Undo use this path.
    bookmark_folder_undo_.Run(std::move(context), std::move(token), *move,
                              std::move(reply));
    return;
  }
  if (!undo_.back().bookmark_import_operation_id.empty()) {
    if (!bookmark_folder_import_undo_) {
      std::move(reply).Run({Error::kUndoUnavailable, snapshot_.revision});
      return;
    }
    // Restores the original bookmark folder in BookmarkModel and flushes local
    // writes before removing the imported tab folder from OrganizationService.
    bookmark_folder_import_undo_.Run(
        std::move(context), std::move(token),
        undo_.back().bookmark_import_operation_id, std::move(reply));
    return;
  }
  Mutation mutation = ApplyUndo(snapshot_, undo_.back().previous, context, token);
  Start(std::move(context), std::move(mutation), std::move(reply), false);
}
void OrganizationService::Start(Context context, Mutation mutation, Reply reply,
                                bool make_undo, bool maintenance,
                                std::string drop_move_undo,
                                std::string bookmark_import_undo_id) {
  if (mutation.error != Error::kNone) {
    std::string token;
    if (mutation.error == Error::kReplay && !undo_.empty() &&
        undo_.back().revision == snapshot_.revision)
      token = undo_.back().token;
    std::move(reply).Run({mutation.error, snapshot_.revision, std::move(token)});
    return;
  }
  if (context.origin == Origin::kRemote) {
    make_undo = false;
    maintenance = false;
    bookmark_import_undo_id.clear();
  }
  CHECK(!pending_);
  const auto target_revision = mutation.snapshot.revision;
  pending_ = std::make_unique<Pending>(Pending{
      std::move(context), target_revision, std::move(mutation.delta),
      std::move(reply), make_undo, maintenance, std::move(drop_move_undo),
      std::move(bookmark_import_undo_id)});
  // Adapter may complete synchronously. Install pending state before calling.
  storage_->Commit(std::make_unique<Snapshot>(std::move(mutation.snapshot)),
                   snapshot_.profile_id, owner_generation_, snapshot_.revision,
                   target_revision,
                   base::BindOnce(&OrganizationService::DidCommit, weak_.GetWeakPtr()));
}
void OrganizationService::DidCommit(WriteReceipt receipt) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (!pending_) return;
  auto pending = std::move(pending_);
  const bool exact = receipt.profile_id == snapshot_.profile_id &&
                     receipt.owner_generation == owner_generation_ &&
                     receipt.revision == pending->revision;
  const bool valid_commit = receipt.committed &&
      receipt.committed->revision == receipt.revision &&
      receipt.committed->profile_id == receipt.profile_id;
  Error error = Error::kNone;
  if (!exact) error = Error::kStorageUncertain;
  else if (shutdown_ || !storage_->IsCurrentOwner(snapshot_.profile_id,
                                                  owner_generation_))
    error = Error::kOwnerLost;
  else {
    switch (receipt.outcome) {
      case WriteOutcome::kCommitted:
        if (!valid_commit) error = Error::kStorageUncertain;
        break;
      case WriteOutcome::kRefused: error = Error::kStorageRefused; break;
      case WriteOutcome::kFailed: error = Error::kStorageFailed; break;
      case WriteOutcome::kUncertain: error = Error::kStorageUncertain; break;
    }
  }
  if (error != Error::kNone) {
    // Only an exact, pre-write refusal establishes no state was committed.
    // All other cases require a fresh owned read/reconciliation, never rollback
    // another writer or publish an in-memory success to hide uncertainty.
    blocked_ |= error != Error::kStorageRefused;
    consecutive_storage_refusals_ = error == Error::kStorageRefused ? consecutive_storage_refusals_ + 1 : 0;
    const auto alive = weak_.GetWeakPtr();
    const auto revision = snapshot_.revision;
    settled_.Notify();
    if (alive && pending->reply)
      std::move(pending->reply).Run({error, revision, {}});
    return;
  }
  consecutive_storage_refusals_ = 0;
  auto& next = *receipt.committed;
  if (snapshot_.cleanup_enabled != next.cleanup_enabled ||
      snapshot_.cleanup_inactivity_hours != next.cleanup_inactivity_hours ||
      snapshot_.cleanup_space_ids != next.cleanup_space_ids) next_cleanup_ = {};
  if (pending->context.origin == Origin::kRemote) {
    undo_.clear();
    undo_bytes_ = 0;
  } else if (pending->make_undo) {
    const size_t cost = SnapshotCost(snapshot_);
    if (cost <= kUndoEstimatedBytesLimit) {
      undo_.push_back({base::Uuid::GenerateRandomV4().AsLowercaseString(),
                       next.revision, std::move(snapshot_), cost,
                       next.bookmark_folder_move,
                       std::move(pending->bookmark_import_undo_id)});
      undo_bytes_ += cost;
      while (undo_.size() > kUndoLimit || undo_bytes_ > kUndoEstimatedBytesLimit) {
        undo_bytes_ -= undo_.front().estimated_bytes;
        undo_.erase(undo_.begin());
      }
    } else {
      undo_.clear(); undo_bytes_ = 0;
    }
  } else if (pending->maintenance) {
    if (!pending->drop_move_undo.empty() && !undo_.empty()) {
      const auto& move = undo_.back().bookmark_folder_move;
      if (move && move->operation_id == pending->drop_move_undo) {
        undo_bytes_ -= undo_.back().estimated_bytes;
        undo_.pop_back();
      }
    }
    if (!undo_.empty()) undo_.back().revision = next.revision;
  } else {
    CHECK(!undo_.empty());
    undo_bytes_ -= undo_.back().estimated_bytes;
    undo_.pop_back();
    if (!undo_.empty()) undo_.back().revision = next.revision;
  }
  snapshot_ = std::move(next);
  CommitResult result{Error::kNone, snapshot_.revision,
                       undo_.empty() ? "" : undo_.back().token};
  const auto alive = weak_.GetWeakPtr();
  // Delta publishes only after the actual tuple-bound commit receipt.
  observers_.Notify(pending->delta);
  if (!alive) return;
  settled_.Notify();
  if (alive && pending->reply) std::move(pending->reply).Run(std::move(result));
}
base::CallbackListSubscription OrganizationService::Observe(
    base::RepeatingCallback<void(const Delta&)> callback) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  return observers_.Add(std::move(callback));
}
base::CallbackListSubscription OrganizationService::ObserveSettled(
    base::RepeatingClosure callback) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  return settled_.Add(std::move(callback));
}
void OrganizationService::Shutdown() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (shutdown_) return;
  shutdown_ = true;
  undo_.clear(); undo_bytes_ = 0;
  if (pending_ && pending_->reply)
    std::move(pending_->reply).Run({Error::kOwnerLost, snapshot_.revision, {}});
  // Storage owns custody through real completion even if this service retires.
  // No timeout/drop-callback is translated to successful drain.
}
}  // namespace aux::organization
