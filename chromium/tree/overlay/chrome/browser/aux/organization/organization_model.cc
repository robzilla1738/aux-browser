// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/organization/organization_model.h"
#include "base/no_destructor.h"
#include "base/strings/strcat.h"

#include <algorithm>
#include <limits>
#include <set>
#include <tuple>
#include <utility>

namespace aux::organization {
namespace {
constexpr char kPinScopePrefix[] = "pin:";
bool Text(std::string_view value, size_t limit, bool empty = true) {
  return (empty || !value.empty()) && value.size() <= limit &&
         value.find('\0') == std::string_view::npos;
}
bool ValidScope(const std::optional<std::vector<std::string>>& ids) {
  if (!ids) return true;
  if (ids->size() > kMaxSpaces) return false;
  std::set<std::string> seen;
  for (const auto& id : *ids)
    if (!IsCanonicalId(id) || !seen.insert(id).second) return false;
  return true;
}
bool ValidTitleMode(TitleMode mode) {
  return mode == TitleMode::kLegacyPreserved || mode == TitleMode::kAutomatic || mode == TitleMode::kManual;
}
bool ValidCommandScope(const Command& command, Origin origin) {
  return (!command.space_ids || command.action == Action::kSetCleanupPolicy) &&
         ValidScope(command.space_ids) &&
         (!command.title_mode ||
          (command.action == Action::kCreateTab && ValidTitleMode(*command.title_mode)) ||
          // A rename back to the page's own title.
          (command.action == Action::kRenameEntry &&
           (*command.title_mode == TitleMode::kAutomatic ||
            (origin == Origin::kRemote && ValidTitleMode(*command.title_mode)))));
}
// Same sibling group: one Space scope, one parent, archived or not.
bool SameGroup(const Entry& a, const Entry& b) {
  return a.archived == b.archived && a.parent_id == b.parent_id && a.space_id == b.space_id;
}
// Siblings together, each group in its own order. Compares in place: this
// runs for every command of a batch, so it copies no key (NCR-20).
bool GroupOrderLess(const Entry* a, const Entry* b) {
  return std::tie(a->space_id, a->parent_id, a->archived, a->order, a->id) <
         std::tie(b->space_id, b->parent_id, b->archived, b->order, b->id);
}
void Normalize(Snapshot& snapshot) {
  std::vector<Entry*> entries;
  entries.reserve(snapshot.entries.size());
  for (auto& [id, entry] : snapshot.entries) entries.push_back(&entry);
  std::ranges::sort(entries, GroupOrderLess);
  uint64_t order = 0;
  for (size_t i = 0; i < entries.size(); ++i) {
    order = i && SameGroup(*entries[i - 1], *entries[i]) ? order + 1 : 0;
    entries[i]->order = order;
  }
  std::vector<Space*> spaces;
  for (auto& [id, space] : snapshot.spaces)
    spaces.push_back(&space);
  std::ranges::sort(spaces, [](const auto* a, const auto* b) {
    return std::tie(a->order, a->id) < std::tie(b->order, b->id);
  });
  for (size_t i = 0; i < spaces.size(); ++i)
    spaces[i]->order = i;
}
std::vector<std::string> Subtree(const Snapshot& snapshot,
                               const std::string& root) {
  std::map<std::string, std::vector<std::string>> children;
  for (const auto& [id, entry] : snapshot.entries)
    children[entry.parent_id].push_back(id);
  std::vector<std::string> result{root};
  // Validate bounds/cycles before calling; no recursive C++ stack walk.
  for (size_t i = 0; i < result.size(); ++i) {
    if (auto it = children.find(result[i]); it != children.end())
      result.insert(result.end(), it->second.begin(), it->second.end());
  }
  return result;
}
Error CheckDestination(const Snapshot& snapshot, const Command& command) {
  if (!snapshot.spaces.contains(std::string(ScopeSpace(command.space_id))))
    return Error::kMissing;
  if (!command.parent_id.empty()) {
    auto it = snapshot.entries.find(command.parent_id);
    if (it == snapshot.entries.end())
      return Error::kMissing;
    if (it->second.kind != EntryKind::kFolder || it->second.archived ||
        it->second.space_id != command.space_id)
      return Error::kInvalid;
  }
  return Error::kNone;
}
// A deleted Space's pins go to the Space that takes its place.
void RehomePins(Snapshot& snapshot, const std::string& space) {
  const auto order = snapshot.spaces.at(space).order;
  const Space* next = nullptr;
  const Space* previous = nullptr;
  for (const auto& [id, candidate] : snapshot.spaces) {
    if (candidate.order > order && (!next || candidate.order < next->order)) next = &candidate;
    if (candidate.order < order && (!previous || candidate.order > previous->order))
      previous = &candidate;
  }
  if (!next) next = previous;
  if (!next) return;
  for (auto& [id, entry] : snapshot.entries)
    if (entry.space_id == PinScope(space)) entry.space_id = PinScope(next->id);
}
void Place(Snapshot& snapshot, const std::string& id, uint64_t index) {
  auto& target = snapshot.entries.at(id);
  auto siblings = OrderedChildren(snapshot, target.space_id, target.parent_id,
                                  target.archived);
  std::erase(siblings, id);
  const auto position = static_cast<size_t>(
      std::min(index, static_cast<uint64_t>(siblings.size())));
  siblings.insert(siblings.begin() + position, id);
  for (size_t i = 0; i < siblings.size(); ++i)
    snapshot.entries.at(siblings[i]).order = i;
}
Delta Difference(const Snapshot& old, const Snapshot& next,
                 const std::string& operation) {
  Delta delta{old.revision, next.revision, operation, {}, {}, false};
  for (const auto& [id, space] : old.spaces) {
    auto it = next.spaces.find(id);
    if (it == next.spaces.end() || it->second != space)
      delta.changed_spaces.push_back(id);
  }
  for (const auto& [id, space] : next.spaces) {
    if (!old.spaces.contains(id))
      delta.changed_spaces.push_back(id);
  }
  for (const auto& [id, entry] : old.entries) {
    auto it = next.entries.find(id);
    if (it == next.entries.end() || it->second != entry)
      delta.changed_entries.push_back(id);
  }
  for (const auto& [id, entry] : next.entries) {
    if (!old.entries.contains(id))
      delta.changed_entries.push_back(id);
  }
  delta.sections_changed = old.bookmarks_collapsed != next.bookmarks_collapsed ||
                           old.pins_collapsed != next.pins_collapsed ||
                           old.cleanup_enabled != next.cleanup_enabled ||
                           old.cleanup_inactivity_hours != next.cleanup_inactivity_hours ||
                           old.cleanup_space_ids != next.cleanup_space_ids;
  delta.activity_only = delta.changed_spaces.empty() && !delta.sections_changed &&
      !delta.changed_entries.empty() &&
      std::ranges::all_of(delta.changed_entries, [&](const std::string& id) {
        const auto before = old.entries.find(id);
        const auto after = next.entries.find(id);
        if (before == old.entries.end() || after == next.entries.end()) return false;
        Entry same = after->second;
        same.last_active_unix_ms = before->second.last_active_unix_ms;
        return same == before->second;
      });
  return delta;
}
Error ValidateEntryFields(const Snapshot& snapshot,
                          const std::string& id,
                          const Entry& entry) {
  if (!IsCanonicalId(id) || id != entry.id || !Text(entry.title, 4096) ||
      !ValidTitleMode(entry.title_mode) ||
      (entry.kind == EntryKind::kFolder && entry.title_mode == TitleMode::kAutomatic) ||
      entry.last_active_unix_ms > 253402300799999ULL ||
      !Text(entry.launch_url, 32768) || !Text(entry.current_url, 32768) ||
      (entry.kind != EntryKind::kTab && entry.kind != EntryKind::kFolder) ||
      !snapshot.spaces.contains(std::string(ScopeSpace(entry.space_id))) ||
      (entry.archived ? !IsCanonicalId(entry.archive_operation_id)
                      : !entry.archive_operation_id.empty()) ||
      (entry.kind == EntryKind::kFolder &&
       (!entry.launch_url.empty() || !entry.current_url.empty())) ||
      (entry.kind == EntryKind::kTab &&
       (entry.launch_url.empty() || entry.current_url.empty() || entry.collapsed)))
    return Error::kInvalid;
  return Error::kNone;
}
Delta DifferenceTouched(const Snapshot& old, const Snapshot& next,
                        const std::set<std::string>& dirty_ids,
                        const std::string& operation) {
  Delta delta{old.revision, next.revision, operation, {}, {}, false};
  for (const auto& id : dirty_ids) {
    const auto before = old.entries.find(id);
    const auto after = next.entries.find(id);
    if (before == old.entries.end() || after == next.entries.end() ||
        after->second != before->second) {
      delta.changed_entries.push_back(id);
    }
  }
  delta.activity_only = !delta.changed_entries.empty() &&
      std::ranges::all_of(delta.changed_entries, [&](const std::string& id) {
        const auto before = old.entries.find(id);
        const auto after = next.entries.find(id);
        if (before == old.entries.end() || after == next.entries.end()) return false;
        Entry same = after->second;
        same.last_active_unix_ms = before->second.last_active_unix_ms;
        return same == before->second;
      });
  return delta;
}
Error CheckContextImpl(const Snapshot& current, const Context& context,
                       std::string_view fingerprint, bool validate_current) {
  if ((validate_current && Validate(current) != Error::kNone) ||
      !IsCanonicalId(context.operation_id) ||
      !Text(context.owner_generation, 256, false))
    return Error::kInvalid;
  if (context.profile_id != current.profile_id)
    return Error::kForeignProfile;
  for (const auto& replay : current.replay) {
    if (replay.operation_id == context.operation_id) {
      return replay.fingerprint == fingerprint &&
                     replay.base_revision == context.expected_revision
                 ? Error::kReplay : Error::kOperationConflict;
    }
  }
  if (context.expected_revision != current.revision)
    return Error::kStaleRevision;
  if (current.revision == std::numeric_limits<uint64_t>::max())
    return Error::kOverflow;
  return Error::kNone;
}
Error CheckContext(const Snapshot& current, const Context& context,
                   std::string_view fingerprint) {
  return CheckContextImpl(current, context, fingerprint, /*validate_current=*/true);
}
Mutation Finish(const Snapshot& current, Snapshot next, const Context& context,
                std::string fingerprint, bool normalize = true) {
  if (normalize) Normalize(next);
  next.revision = current.revision + 1;
  next.replay = current.replay;
  next.replay.push_back({context.operation_id, std::move(fingerprint),
                        current.revision, next.revision});
  if (next.replay.size() > kReplayLimit)
    next.replay.erase(next.replay.begin());
  const Error error = Validate(next);
  if (error != Error::kNone)
    return {error, {}, {}};
  Delta delta = Difference(current, next, context.operation_id);
  delta.origin = context.origin;
  return {Error::kNone, std::move(next), std::move(delta)};
}
Mutation FinishMetadata(const Snapshot& current, Snapshot next,
                        const Context& context, std::string fingerprint,
                        const std::set<std::string>& dirty_ids) {
  next.revision = current.revision + 1;
  next.replay = current.replay;
  next.replay.push_back({context.operation_id, std::move(fingerprint),
                        current.revision, next.revision});
  if (next.replay.size() > kReplayLimit)
    next.replay.erase(next.replay.begin());
  if (!Text(next.replay.back().fingerprint, 131072, false))
    return {Error::kInvalid, {}, {}};
  for (const auto& id : dirty_ids) {
    const auto it = next.entries.find(id);
    if (it == next.entries.end()) return {Error::kInvalid, {}, {}};
    if (const Error error = ValidateEntryFields(next, id, it->second);
        error != Error::kNone) {
      return {error, {}, {}};
    }
  }
  Delta delta = DifferenceTouched(current, next, dirty_ids, context.operation_id);
  delta.origin = context.origin;
  return {Error::kNone, std::move(next), std::move(delta)};
}
// One archive operation's rows go or stay together, so a folder and the
// children archived with it are never split. An operation's time is its
// newest row's; legacy rows with no time count as oldest.
struct ArchiveOperation {
  uint64_t time = 0;
  size_t rows = 0;
};
std::map<std::string, ArchiveOperation> ArchiveOperations(const Snapshot& snapshot) {
  std::map<std::string, ArchiveOperation> operations;
  for (const auto& [id, entry] : snapshot.entries) {
    if (!entry.archived) continue;
    auto& operation = operations[entry.archive_operation_id];
    operation.time = std::max(operation.time, entry.last_active_unix_ms);
    ++operation.rows;
  }
  return operations;
}
// Removes the archived rows of the named operations, and any row left without
// its parent (only archived rows can sit under an archived folder).
size_t RemoveArchived(Snapshot& snapshot, const std::set<std::string>& operations) {
  if (operations.empty()) return 0;
  const size_t before = snapshot.entries.size();
  std::erase_if(snapshot.entries, [&](const auto& item) {
    return item.second.archived && operations.contains(item.second.archive_operation_id);
  });
  for (bool removed = true; removed;) {
    removed = std::erase_if(snapshot.entries, [&](const auto& item) {
      return item.second.archived && !item.second.parent_id.empty() &&
             !snapshot.entries.contains(item.second.parent_id);
    }) != 0;
  }
  if (snapshot.entries.size() != before) Normalize(snapshot);
  return before - snapshot.entries.size();
}
Mutation FinishArchiveRemoval(const Snapshot& current, Snapshot next,
                              const Context& context, size_t removed,
                              std::string fingerprint) {
  if (!removed) return {Error::kMissing, {}, {}};
  return Finish(current, std::move(next), context, std::move(fingerprint));
}
}  // namespace

namespace {
bool BookmarkMoveMatchesSource(const Snapshot& snapshot,
                               const BookmarkFolderMove& move) {
  if (!IsCanonicalId(move.operation_id) ||
      !IsCanonicalId(move.destination_folder_id) ||
      move.source_index >= kMaxEntries ||
      (move.phase != BookmarkFolderMovePhase::kCreateCopies &&
       move.phase != BookmarkFolderMovePhase::kRemoveCopies)) {
    return false;
  }
  const auto folder = snapshot.entries.find(move.source_folder_id);
  if (folder == snapshot.entries.end() || !folder->second.archived ||
      folder->second.kind != EntryKind::kFolder || IsPin(folder->second) ||
      folder->second.space_id != move.source_space_id ||
      folder->second.parent_id != move.source_parent_id ||
      folder->second.archive_operation_id != move.operation_id) {
    return false;
  }
  if (move.source_parent_id.empty()) {
    return true;
  }
  const auto parent = snapshot.entries.find(move.source_parent_id);
  return parent != snapshot.entries.end() && !parent->second.archived;
}
}  // namespace

size_t PruneArchived(Snapshot& snapshot, uint64_t now) {
  if (!now) return 0;
  std::vector<std::pair<std::string, ArchiveOperation>> newest;
  for (auto& item : ArchiveOperations(snapshot)) newest.push_back(std::move(item));
  if (newest.empty()) return 0;
  std::ranges::sort(newest, [](const auto& a, const auto& b) {
    return std::tie(a.second.time, a.first) > std::tie(b.second.time, b.first);
  });
  std::set<std::string> expired;
  size_t kept = 0;
  for (const auto& [id, operation] : newest) {
    if (snapshot.bookmark_folder_move &&
        snapshot.bookmark_folder_move->operation_id == id) {
      continue;
    }
    const bool recent = operation.time && (operation.time >= now ||
                                           now - operation.time <= kArchivedKeepWindowMs);
    if (kept < kArchivedKeepRows || recent) kept += operation.rows;
    else expired.insert(id);
  }
  return RemoveArchived(snapshot, expired);
}

bool IsSyncedEntry(const Snapshot& snapshot, const Entry& entry) {
  if (entry.archived) return false;
  if (IsPin(entry) || entry.kind == EntryKind::kFolder || entry.keep_in_space)
    return true;
  auto parent = snapshot.entries.find(entry.parent_id);
  return parent != snapshot.entries.end() &&
         parent->second.kind == EntryKind::kFolder;
}

bool IsCanonicalId(std::string_view id) {
  if (id.size() != 36)
    return false;
  bool nonzero = false;
  for (size_t i = 0; i < id.size(); ++i) {
    if (i == 8 || i == 13 || i == 18 || i == 23) {
      if (id[i] != '-') return false;
    } else {
      if (!((id[i] >= '0' && id[i] <= '9') ||
            (id[i] >= 'a' && id[i] <= 'f')))
        return false;
      nonzero |= id[i] != '0';
    }
  }
  return nonzero;
}
const char* ErrorName(Error error) {
  switch (error) {
    case Error::kNone: return "NONE";
    case Error::kReplay: return "REPLAY";
    case Error::kInvalid: return "INVALID";
    case Error::kForeignProfile: return "FOREIGN_PROFILE";
    case Error::kStaleRevision: return "STALE_REVISION";
    case Error::kOperationConflict: return "OPERATION_CONFLICT";
    case Error::kMissing: return "MISSING";
    case Error::kCycle: return "CYCLE";
    case Error::kDepth: return "DEPTH";
    case Error::kCapacity: return "CAPACITY";
    case Error::kProtectedPin: return "PROTECTED_PIN";
    case Error::kNotEmpty: return "NOT_EMPTY";
    case Error::kOverflow: return "OVERFLOW";
    case Error::kBusy: return "BUSY";
    case Error::kOwnerLost: return "OWNER_LOST";
    case Error::kStorageRefused: return "STORAGE_REFUSED";
    case Error::kStorageFailed: return "STORAGE_FAILED";
    case Error::kStorageUncertain: return "STORAGE_UNCERTAIN";
    case Error::kUndoUnavailable: return "UNDO_UNAVAILABLE";
  }
  return "UNKNOWN";
}
std::string PinScope(std::string_view space_id) {
  return base::StrCat({kPinScopePrefix, space_id});
}
bool IsPinScope(std::string_view scope) { return scope.starts_with(kPinScopePrefix); }
std::string_view ScopeSpace(std::string_view scope) {
  return IsPinScope(scope) ? scope.substr(std::size(kPinScopePrefix) - 1) : scope;
}
bool IsPin(const Entry& entry) { return IsPinScope(entry.space_id); }
bool HasRetention(const Snapshot& snapshot, std::string_view id) {
  for (size_t depth = 0; depth <= kMaxDepth && !id.empty(); ++depth) {
    const auto found = snapshot.entries.find(std::string(id));
    if (found == snapshot.entries.end()) return true;  // Unknown ancestry is protected.
    if (IsPin(found->second) || found->second.keep_in_space) return true;
    id = found->second.parent_id;
  }
  return !id.empty();
}
bool IsTidyFileable(const Snapshot& snapshot, std::string_view id,
                    std::string_view space_id, bool pending_shared_update) {
  const auto found = snapshot.entries.find(std::string(id));
  if (found == snapshot.entries.end() || pending_shared_update) return false;
  const auto& entry = found->second;
  return entry.kind == EntryKind::kTab && !entry.archived &&
         entry.space_id == space_id && entry.parent_id.empty();
}
CloseDisposition GetCloseDisposition(const Entry& entry) {
  return IsPin(entry) || entry.keep_in_space ? CloseDisposition::kUnloadView
                            : CloseDisposition::kArchiveLogicalTab;
}
std::vector<std::string> OrderedChildren(const Snapshot& snapshot,
                                       std::string_view space_id,
                                       std::string_view parent_id,
                                       bool archived) {
  std::vector<const Entry*> entries;
  for (const auto& [id, entry] : snapshot.entries) {
    if (entry.space_id == space_id && entry.parent_id == parent_id &&
        entry.archived == archived)
      entries.push_back(&entry);
  }
  std::ranges::sort(entries, [](const auto* a, const auto* b) {
    return std::tie(a->order, a->id) < std::tie(b->order, b->id);
  });
  std::vector<std::string> result;
  for (const auto* entry : entries)
    result.push_back(entry->id);
  return result;
}
ChildIndex::ChildIndex(const Snapshot& snapshot, bool archived) {
  std::map<std::pair<std::string, std::string>, std::vector<const Entry*>> grouped;
  for (const auto& [id, entry] : snapshot.entries)
    if (entry.archived == archived)
      grouped[{entry.space_id, entry.parent_id}].push_back(&entry);
  for (auto& [key, entries] : grouped) {
    std::ranges::sort(entries, [](const auto* a, const auto* b) {
      return std::tie(a->order, a->id) < std::tie(b->order, b->id);
    });
    auto& ids = children_[key];
    ids.reserve(entries.size());
    for (const auto* entry : entries) ids.push_back(entry->id);
  }
}
ChildIndex::ChildIndex(ChildIndex&&) = default;
ChildIndex& ChildIndex::operator=(ChildIndex&&) = default;
ChildIndex::~ChildIndex() = default;
const std::vector<std::string>& ChildIndex::Of(std::string_view space_id,
                                               std::string_view parent_id) const {
  static const base::NoDestructor<std::vector<std::string>> kNone;
  const auto found = children_.find({std::string(space_id), std::string(parent_id)});
  return found == children_.end() ? *kNone : found->second;
}
bool CleanupIncludesSpace(const Snapshot& snapshot, std::string_view space_id) {
  if (!snapshot.spaces.contains(std::string(space_id))) return false;
  return !snapshot.cleanup_space_ids ||
         std::ranges::find(*snapshot.cleanup_space_ids, space_id) !=
             snapshot.cleanup_space_ids->end();
}
Error Validate(const Snapshot& snapshot) {
  if (snapshot.bookmark_folder_move &&
      !BookmarkMoveMatchesSource(snapshot, *snapshot.bookmark_folder_move)) {
    return Error::kInvalid;
  }
  if (!ValidScope(snapshot.cleanup_space_ids) ||
      (snapshot.cleanup_enabled && snapshot.cleanup_space_ids &&
       snapshot.cleanup_space_ids->empty())) return Error::kInvalid;
  if (snapshot.cleanup_space_ids) {
    for (const auto& id : *snapshot.cleanup_space_ids)
      if (!snapshot.spaces.contains(id)) return Error::kMissing;
  }
  if (snapshot.cleanup_inactivity_hours < 1 || snapshot.cleanup_inactivity_hours > kMaxCleanupHours) return Error::kInvalid;
  if (snapshot.schema_version != kSchemaVersion ||
      !Text(snapshot.profile_id, 256, false))
    return Error::kInvalid;
  if (snapshot.entries.size() > kMaxEntries ||
      snapshot.spaces.size() > kMaxSpaces || snapshot.replay.size() > kReplayLimit)
    return Error::kCapacity;
  std::set<uint64_t> space_orders;
  for (const auto& [id, space] : snapshot.spaces) {
    if (!IsCanonicalId(id) || id != space.id ||
        snapshot.entries.contains(id) || !Text(space.name, 1024, false) ||
        !Text(space.icon, 256) || space.order >= snapshot.spaces.size() ||
        !space_orders.insert(space.order).second)
      return Error::kInvalid;
  }
  std::vector<const Entry*> ordered;
  ordered.reserve(snapshot.entries.size());
  for (const auto& [id, entry] : snapshot.entries) {
    if (const Error error = ValidateEntryFields(snapshot, id, entry);
        error != Error::kNone)
      return error;
    ordered.push_back(&entry);
    if (entry.parent_id.empty()) continue;
    // A sound chain within the depth limit is the ordinary case and needs no
    // set. Anything else is walked again below for its exact error.
    bool sound = true;
    size_t depth = 1;
    for (const Entry* cursor = &entry; sound && !cursor->parent_id.empty();) {
      const auto parent = snapshot.entries.find(cursor->parent_id);
      sound = ++depth <= kMaxDepth && parent != snapshot.entries.end() &&
              parent->second.kind == EntryKind::kFolder &&
              parent->second.space_id == cursor->space_id &&
              (!parent->second.archived || cursor->archived);
      if (sound) cursor = &parent->second;
    }
    if (sound) continue;
    std::set<std::string> ancestors{id};
    const Entry* cursor = &entry;
    while (!cursor->parent_id.empty()) {
      if (!ancestors.insert(cursor->parent_id).second)
        return Error::kCycle;
      if (ancestors.size() > kMaxDepth)
        return Error::kDepth;
      auto parent = snapshot.entries.find(cursor->parent_id);
      if (parent == snapshot.entries.end() ||
          parent->second.kind != EntryKind::kFolder ||
          parent->second.space_id != cursor->space_id ||
          (parent->second.archived && !cursor->archived))
        return Error::kInvalid;
      cursor = &parent->second;
    }
  }
  // Each sibling group's orders are exactly 0..n-1.
  std::ranges::sort(ordered, GroupOrderLess);
  uint64_t order = 0;
  for (size_t i = 0; i < ordered.size(); ++i) {
    order = i && SameGroup(*ordered[i - 1], *ordered[i]) ? order + 1 : 0;
    if (ordered[i]->order != order) return Error::kInvalid;
  }
  std::set<std::string> operations;
  uint64_t prior = 0;
  for (const auto& replay : snapshot.replay) {
    if (!IsCanonicalId(replay.operation_id) ||
        !operations.insert(replay.operation_id).second ||
        !Text(replay.fingerprint, 131072, false) ||
        replay.base_revision == std::numeric_limits<uint64_t>::max() ||
        replay.revision != replay.base_revision + 1 ||
        replay.revision > snapshot.revision || replay.revision <= prior)
      return Error::kInvalid;
    prior = replay.revision;
  }
  return Error::kNone;
}
std::string Fingerprint(const Command& command) {
  std::string result = std::to_string(static_cast<int>(command.action)) + ":";
  for (const auto* value : {&command.id, &command.space_id, &command.parent_id,
                            &command.title, &command.icon, &command.url}) {
    result += std::to_string(value->size()) + ":" + *value;
  }
  result += ":" + std::to_string(command.index) + ":" +
            (command.value ? "1" : "0");
  if (command.title_mode) result += ":title-mode:" + std::to_string(static_cast<int>(*command.title_mode));
  // Leave the legacy unscoped fingerprint unchanged for persisted replay IDs.
  if (command.space_ids) {
    result += ":spaces:" + std::to_string(command.space_ids->size()) + ":";
    for (const auto& id : *command.space_ids)
      result += std::to_string(id.size()) + ":" + id;
  }
  return result;
}
namespace {
// Commands that mutate only in-place metadata fields of an existing entry and
// cannot add/remove entries or spaces, change space_id/parent_id/order/archived,
// or alter cleanup or bookmark_folder_move invariants.
bool IsInPlaceEntryMetadata(Action action) {
  switch (action) {
    case Action::kMarkTabActive:
    case Action::kUpdateAutomaticTitle:
    case Action::kUpdateTabUrl:
    case Action::kRenameEntry:
    case Action::kSetKeepInSpace:
    case Action::kSetFolderCollapsed:
    case Action::kSetFolderIcon:
      return true;
    default:
      return false;
  }
}
// Commands after which every sibling group and the Spaces are still numbered
// 0..n-1, given that they were before. The rest are renumbered by the caller.
bool KeepsOrdersDense(Action action) {
  switch (action) {
    case Action::kCreateSpace: case Action::kRenameSpace: case Action::kMoveSpace:
    case Action::kCreateTab: case Action::kCreateFolder: case Action::kRenameEntry:
    case Action::kSetFolderCollapsed: case Action::kSetBookmarksCollapsed:
    case Action::kSetPinsCollapsed: case Action::kUpdateTabUrl:
    case Action::kSetKeepInSpace: case Action::kMarkTabActive:
    case Action::kSetCleanupPolicy: case Action::kUpdateAutomaticTitle:
    case Action::kSetFolderIcon:
      return true;
    default:
      return false;
  }
}
// One command against `next`, in place. On an error `next` is part-changed
// and the caller drops it. Every lookup here is guarded by the command's own
// checks, never by a later Validate: a batch validates only its result.
Error ApplyCommand(Snapshot& next, const Context& context, const Command& command) {
  if (next.bookmark_folder_move) {
    const auto entry = next.entries.find(command.id);
    if (entry != next.entries.end() &&
        entry->second.archive_operation_id ==
            next.bookmark_folder_move->operation_id) {
      return Error::kBusy;
    }
  }
  switch (command.action) {
    case Action::kCreateSpace: {
      if (!IsCanonicalId(command.id) || next.spaces.contains(command.id) ||
          next.entries.contains(command.id) || command.title.empty())
        return Error::kInvalid;
      if (next.spaces.size() >= kMaxSpaces) return Error::kCapacity;
      next.spaces.emplace(command.id, Space{command.id, command.title,
                                            command.icon, next.spaces.size()});
      break;
    }
    case Action::kRenameSpace: {
      auto it = next.spaces.find(command.id);
      if (it == next.spaces.end()) return Error::kMissing;
      it->second.name = command.title;
      it->second.icon = command.icon;
      break;
    }
    case Action::kMoveSpace: {
      auto it = next.spaces.find(command.id);
      if (it == next.spaces.end()) return Error::kMissing;
      const auto target = std::min(command.index,
                                  static_cast<uint64_t>(next.spaces.size() - 1));
      const auto old = it->second.order;
      for (auto& [id, space] : next.spaces) {
        if (space.order >= target && space.order < old) ++space.order;
        else if (space.order > old && space.order <= target) --space.order;
      }
      it->second.order = target;
      break;
    }
    case Action::kRemoveEmptySpace: {
      if (!next.spaces.contains(command.id)) return Error::kMissing;
      if (next.spaces.size() == 1) return Error::kNotEmpty;
      for (const auto& [id, entry] : next.entries) {
        if (entry.space_id == command.id) return Error::kNotEmpty;
      }
      RehomePins(next, command.id);
      next.spaces.erase(command.id);
      if (next.cleanup_space_ids) {
        std::erase(*next.cleanup_space_ids, command.id);
        if (next.cleanup_space_ids->empty()) next.cleanup_enabled = false;
      }
      break;
    }
    case Action::kRetireSpace: {
      if (next.spaces.size() != 1 || !next.spaces.contains(command.id))
        return Error::kInvalid;
      // Entries are organization records, not WebContents. Window reconciliation
      // leaves live pages alone until this dormant group receives another Space;
      // a local delete closes them itself (DeleteAuxSpace).
      next.entries.clear();
      next.spaces.clear();
      next.cleanup_enabled = false;
      if (next.cleanup_space_ids) next.cleanup_space_ids->clear();
      break;
    }
    case Action::kDeleteSpace: {
      if (!next.spaces.contains(command.id)) return Error::kMissing;
      if (next.spaces.size() == 1) return Error::kNotEmpty;
      for (const auto& [id, entry] : next.entries) {
        if (entry.space_id == command.id && !entry.archived)
          return Error::kNotEmpty;
      }
      std::erase_if(next.entries, [&](const auto& item) {
        return item.second.space_id == command.id;
      });
      RehomePins(next, command.id);
      next.spaces.erase(command.id);
      if (next.cleanup_space_ids) {
        std::erase(*next.cleanup_space_ids, command.id);
        if (next.cleanup_space_ids->empty()) next.cleanup_enabled = false;
      }
      break;
    }
    case Action::kEvictSpace: {
      if (!next.spaces.contains(command.id)) return Error::kMissing;
      if (next.spaces.size() < 2) return Error::kNotEmpty;
      if (next.bookmark_folder_move &&
          ScopeSpace(next.bookmark_folder_move->source_space_id) == command.id)
        return Error::kBusy;
      const std::string pin_scope = PinScope(command.id);
      std::erase_if(next.entries, [&](const auto& item) {
        return item.second.space_id == command.id ||
               item.second.space_id == pin_scope;
      });
      next.spaces.erase(command.id);
      if (next.cleanup_space_ids) {
        std::erase(*next.cleanup_space_ids, command.id);
        if (next.cleanup_space_ids->empty()) next.cleanup_enabled = false;
      }
      break;
    }
    case Action::kMoveSpaceEntries: {
      if (!next.spaces.contains(command.id)) return Error::kMissing;
      if (command.space_id == command.id || !next.spaces.contains(command.space_id))
        return Error::kInvalid;
      // What one kMoveEntry to the end per open top-level record would do, in
      // order, however many there are.
      uint64_t order = OrderedChildren(next, command.space_id, "").size();
      std::vector<Entry*> moving;
      for (const auto& id : OrderedChildren(next, command.id, "")) {
        auto& entry = next.entries.at(id);
        entry.order = order++;
        moving.push_back(&entry);
      }
      std::map<std::string, std::vector<Entry*>> children;
      for (auto& [id, entry] : next.entries)
        if (entry.space_id == command.id && !entry.parent_id.empty())
          children[entry.parent_id].push_back(&entry);
      for (size_t i = 0; i < moving.size(); ++i) {
        if (auto found = children.find(moving[i]->id); found != children.end())
          moving.insert(moving.end(), found->second.begin(), found->second.end());
        moving[i]->space_id = command.space_id;
      }
      break;
    }
    case Action::kCreateTab:
    case Action::kCreateFolder: {
      if (!IsCanonicalId(command.id) || next.entries.contains(command.id) ||
          next.spaces.contains(command.id)) return Error::kInvalid;
      if (next.entries.size() >= kMaxEntries) return Error::kCapacity;
      if (auto error = CheckDestination(next, command); error != Error::kNone)
        return error;
      Entry entry;
      entry.id = command.id;
      entry.kind = command.action == Action::kCreateTab ? EntryKind::kTab
                                                       : EntryKind::kFolder;
      entry.space_id = command.space_id;
      entry.parent_id = command.parent_id;
      entry.title = command.title;
      if (entry.kind == EntryKind::kTab) {
        entry.title_mode = command.title_mode.value_or(TitleMode::kLegacyPreserved);
        // A new tab starts at its launch URL. Remote updates keep a device's
        // current URL (kUpdateTabUrl), but a created entry has none yet, and
        // Validate requires every tab to have one.
        entry.launch_url = command.url;
        entry.current_url = command.url;
      }
      next.entries.emplace(command.id, std::move(entry));
      Place(next, command.id, command.index);
      break;
    }
    case Action::kDissolveFolder: {
      const auto found = next.entries.find(command.id);
      if (found == next.entries.end()) return Error::kMissing;
      const Entry folder = found->second;
      if (folder.kind != EntryKind::kFolder || folder.archived) return Error::kInvalid;
      // Preserve both active and separately archived children; dissolving a
      // container never deletes or revives its contents.
      const auto children = OrderedChildren(next, folder.space_id, folder.id);
      uint64_t index = folder.order;
      for (const auto& id : children) {
        auto& child = next.entries.at(id);
        child.parent_id = folder.parent_id;
        child.keep_in_space |= folder.keep_in_space;
        Place(next, id, index++);
      }
      for (auto& [id, child] : next.entries) {
        if (child.parent_id == folder.id) {
          child.parent_id = folder.parent_id;
          child.keep_in_space |= folder.keep_in_space;
        }
      }
      next.entries.erase(command.id);
      break;
    }
    case Action::kSetFolderIcon: {
      auto it = next.entries.find(command.id);
      if (it == next.entries.end()) return Error::kMissing;
      if (it->second.kind != EntryKind::kFolder) return Error::kInvalid;
      it->second.icon = command.icon;
      break;
    }
    case Action::kUpdateAutomaticTitle:
    case Action::kMarkTabActive:
    case Action::kSetKeepInSpace:
    case Action::kRenameEntry:
    case Action::kMoveEntry:
    case Action::kArchive:
    case Action::kRestore:
    case Action::kSetFolderCollapsed:
    case Action::kUpdateTabUrl: {
      auto it = next.entries.find(command.id);
      if (it == next.entries.end()) return Error::kMissing;
      auto& entry = it->second;
      if (command.action == Action::kUpdateAutomaticTitle) {
        if (entry.kind != EntryKind::kTab || entry.archived ||
            entry.title_mode != TitleMode::kAutomatic || entry.current_url != command.url)
          return Error::kInvalid;
        entry.title = command.title;
      } else if (command.action == Action::kMarkTabActive) {
        if (entry.kind != EntryKind::kTab || entry.archived || !command.index || command.index > 253402300799999ULL)
          return Error::kInvalid;
        entry.last_active_unix_ms = std::max(entry.last_active_unix_ms, command.index);
      } else if (command.action == Action::kSetKeepInSpace) {
        if (entry.archived || IsPin(entry)) return Error::kInvalid;
        entry.keep_in_space = command.value;
      } else if (command.action == Action::kRenameEntry) {
        if (command.title_mode == TitleMode::kAutomatic) {
          if (entry.kind != EntryKind::kTab) return Error::kInvalid;
          entry.title_mode = TitleMode::kAutomatic;
          if (!command.title.empty()) entry.title = command.title;
        } else {
          entry.title = command.title;
          entry.title_mode = context.origin == Origin::kRemote && command.title_mode
                                 ? *command.title_mode : TitleMode::kManual;
        }
      }
      else if (command.action == Action::kSetFolderCollapsed) {
        if (entry.kind != EntryKind::kFolder) return Error::kInvalid;
        entry.collapsed = command.value;
      } else if (command.action == Action::kUpdateTabUrl) {
        if (entry.kind != EntryKind::kTab || entry.archived)
          return Error::kInvalid;
        if (context.origin == Origin::kRemote) entry.launch_url = command.url;
        else entry.current_url = command.url;
      } else if (command.action == Action::kMoveEntry) {
        if (entry.archived) return Error::kInvalid;
        if (auto error = CheckDestination(next, command); error != Error::kNone)
          return error;
        const auto subtree = Subtree(next, command.id);
        if (std::ranges::find(subtree, command.parent_id) != subtree.end())
          return Error::kCycle;
        // A pin opens at the page it was pinned on, not where its tab began.
        // Another Mac's pin carries its own address (kUpdateTabUrl).
        const bool pinning = context.origin == Origin::kLocal && !IsPin(entry) &&
                             IsPinScope(command.space_id);
        entry.parent_id = command.parent_id;
        for (const auto& id : subtree) {
          auto& moved = next.entries.at(id);
          moved.space_id = command.space_id;
          if (pinning && moved.kind == EntryKind::kTab) moved.launch_url = moved.current_url;
        }
        Place(next, command.id, command.index);
      } else {
        const bool archive = command.action == Action::kArchive;
        if (archive && IsPin(entry)) return Error::kProtectedPin;
        if (!archive && !entry.parent_id.empty() &&
            next.entries.at(entry.parent_id).archived)
          return Error::kInvalid;
        if (entry.archived == archive) return Error::kInvalid;
        const std::string batch = entry.archive_operation_id;
        for (const auto& id : Subtree(next, command.id)) {
          auto& child = next.entries.at(id);
          // Restoring a folder must not revive children archived earlier.
          if ((archive && !child.archived) ||
              (!archive && child.archive_operation_id == batch)) {
            child.archived = archive;
            child.archive_operation_id = archive ? context.operation_id : "";
            if (archive && context.now_unix_ms <= 253402300799999ULL)
              child.last_active_unix_ms = std::max(child.last_active_unix_ms, context.now_unix_ms);
          }
        }
        Place(next, command.id, command.index);
        if (archive) PruneArchived(next, context.now_unix_ms);
      }
      break;
    }
    case Action::kSetCleanupPolicy:
      if (command.index < 1 || command.index > kMaxCleanupHours) return Error::kInvalid;
      next.cleanup_enabled = command.value;
      next.cleanup_inactivity_hours = command.index;
      next.cleanup_space_ids = command.space_ids;
      break;
    case Action::kSetBookmarksCollapsed:
      next.bookmarks_collapsed = command.value; break;
    case Action::kSetPinsCollapsed:
      next.pins_collapsed = command.value; break;
    default: return Error::kInvalid;
  }
  return Error::kNone;
}
Mutation ApplyImpl(const Snapshot& current, const Context& context,
                   const Command& command, bool validate_current) {
  if (!ValidCommandScope(command, context.origin) ||
      !Text(command.id, 36) || !Text(command.space_id, 36 + std::size(kPinScopePrefix) - 1) ||
      !Text(command.parent_id, 36) || !Text(command.title, 4096) ||
      !Text(command.icon, 256) || !Text(command.url, 32768))
    return {Error::kInvalid, {}, {}};
  const std::string fingerprint = Fingerprint(command);
  if (const auto error = CheckContextImpl(current, context, fingerprint, validate_current);
      error != Error::kNone)
    return {error, {}, {}};
  Snapshot next = current;
  if (const auto error = ApplyCommand(next, context, command); error != Error::kNone)
    return {error, {}, {}};
  if (IsInPlaceEntryMetadata(command.action)) {
    std::set<std::string> dirty{command.id};
    return FinishMetadata(current, std::move(next), context, fingerprint, dirty);
  }
  return Finish(current, std::move(next), context, fingerprint,
                /*normalize=*/!KeepsOrdersDense(command.action));
}
Mutation ApplyBatchImpl(const Snapshot& current, const Context& context,
                        const std::vector<Command>& commands, bool validate_current) {
  if (commands.empty() || commands.size() > 512)
    return {Error::kCapacity, {}, {}};
  std::string fingerprint = "batch:";
  for (const auto& command : commands) {
    if (!ValidCommandScope(command, context.origin) ||
        !Text(command.id, 36) || !Text(command.space_id, 36 + std::size(kPinScopePrefix) - 1) ||
        !Text(command.parent_id, 36) || !Text(command.title, 4096) ||
        !Text(command.icon, 256) || !Text(command.url, 32768))
      return {Error::kInvalid, {}, {}};
    const auto part = Fingerprint(command);
    fingerprint += std::to_string(part.size()) + ":" + part;
    if (fingerprint.size() > 131072) return {Error::kCapacity, {}, {}};
  }
  if (const auto error = CheckContextImpl(current, context, fingerprint, validate_current);
      error != Error::kNone) return {error, {}, {}};
  // One copy and one validation for the whole batch (NCR-20). Each command
  // changes the candidate in place and sees the one before it renumbered as
  // a commit would leave it; Finish validates the result, the only state
  // that is ever stored.
  Snapshot next = current;
  bool all_metadata = true;
  std::set<std::string> dirty_ids;
  for (const auto& command : commands) {
    if (const auto error = ApplyCommand(next, context, command); error != Error::kNone)
      return {error, {}, {}};
    if (IsInPlaceEntryMetadata(command.action)) {
      if (all_metadata) dirty_ids.insert(command.id);
    } else {
      all_metadata = false;
      if (!KeepsOrdersDense(command.action)) Normalize(next);
    }
  }
  if (all_metadata) {
    return FinishMetadata(current, std::move(next), context,
                          std::move(fingerprint), dirty_ids);
  }
  return Finish(current, std::move(next), context, std::move(fingerprint),
                /*normalize=*/false);
}
}  // namespace
Mutation Apply(const Snapshot& current, const Context& context,
               const Command& command) {
  return ApplyImpl(current, context, command, /*validate_current=*/true);
}
Mutation ApplyBatch(const Snapshot& current, const Context& context,
                    const std::vector<Command>& commands) {
  return ApplyBatchImpl(current, context, commands, /*validate_current=*/true);
}
Mutation ApplyValidated(const Snapshot& current, const Context& context,
                        const Command& command) {
  return ApplyImpl(current, context, command, /*validate_current=*/false);
}
Mutation ApplyBatchValidated(const Snapshot& current, const Context& context,
                             const std::vector<Command>& commands) {
  return ApplyBatchImpl(current, context, commands, /*validate_current=*/false);
}
Mutation PrepareBookmarkFolderMove(const Snapshot& current,
                                   const Context& context,
                                   std::string source_folder_id,
                                   std::string destination_folder_id,
                                   uint64_t destination_index) {
  if (context.origin != Origin::kLocal || !IsCanonicalId(source_folder_id) ||
      !IsCanonicalId(destination_folder_id)) {
    return {Error::kInvalid, {}, {}};
  }
  auto fingerprint = "bookmark-folder-move:" + source_folder_id + ":" +
                     destination_folder_id + ":" +
                     std::to_string(destination_index);
  if (const auto error = CheckContext(current, context, fingerprint);
      error != Error::kNone) {
    return {error, {}, {}};
  }
  if (current.bookmark_folder_move) {
    return {Error::kBusy, {}, {}};
  }
  const auto folder = current.entries.find(source_folder_id);
  if (folder == current.entries.end() || folder->second.archived ||
      folder->second.kind != EntryKind::kFolder || IsPin(folder->second)) {
    return {Error::kInvalid, {}, {}};
  }
  Command archive;
  archive.action = Action::kArchive;
  archive.id = source_folder_id;
  Snapshot next = current;
  if (const auto error = ApplyCommand(next, context, archive);
      error != Error::kNone) {
    return {error, {}, {}};
  }
  next.bookmark_folder_move.emplace(
      context.operation_id, std::move(source_folder_id), folder->second.space_id,
      folder->second.parent_id, std::move(destination_folder_id),
      folder->second.order, destination_index);
  return Finish(current, std::move(next), context, std::move(fingerprint));
}

Mutation PrepareBookmarkFolderUndo(const Snapshot& current,
                                   const Context& context,
                                   BookmarkFolderMove move,
                                   std::string_view undo_token) {
  if (context.origin != Origin::kLocal || !IsCanonicalId(undo_token) ||
      move.phase != BookmarkFolderMovePhase::kCreateCopies) {
    return {Error::kInvalid, {}, {}};
  }
  auto fingerprint = "undo:" + std::string(undo_token);
  if (const auto error = CheckContext(current, context, fingerprint);
      error != Error::kNone) {
    return {error, {}, {}};
  }
  if (current.bookmark_folder_move) {
    return {Error::kBusy, {}, {}};
  }
  if (!BookmarkMoveMatchesSource(current, move)) {
    return {Error::kUndoUnavailable, {}, {}};
  }
  move.phase = BookmarkFolderMovePhase::kRemoveCopies;
  Snapshot next = current;
  next.bookmark_folder_move = std::move(move);
  return Finish(current, std::move(next), context, std::move(fingerprint));
}

Mutation FinishBookmarkFolderMove(const Snapshot& current,
                                  const Context& context,
                                  const BookmarkFolderMove& move,
                                  bool completed) {
  if (context.origin != Origin::kLocal) {
    return {Error::kInvalid, {}, {}};
  }
  const bool undo = move.phase == BookmarkFolderMovePhase::kRemoveCopies;
  auto fingerprint = std::string(undo ? "finish-bookmark-folder-undo:"
                                      : "finish-bookmark-folder-move:") +
                     move.operation_id + (completed ? ":yes" : ":no");
  if (const auto error = CheckContext(current, context, fingerprint);
      error != Error::kNone) {
    return {error, {}, {}};
  }
  if (current.bookmark_folder_move != move) {
    return {Error::kOperationConflict, {}, {}};
  }
  Snapshot next = current;
  next.bookmark_folder_move.reset();
  if (undo == completed) {
    Command restore;
    restore.action = Action::kRestore;
    restore.id = move.source_folder_id;
    restore.index = move.source_index;
    if (const auto error = ApplyCommand(next, context, restore);
        error != Error::kNone) {
      return {error, {}, {}};
    }
  }
  return Finish(current, std::move(next), context, std::move(fingerprint));
}

Mutation ApplyImportFolderTree(const Snapshot& current,
                               const Context& context,
                               std::string destination_space_id,
                               std::string destination_parent_id,
                               uint64_t destination_index,
                               const std::vector<ImportedNode>& nodes) {
  if (context.origin != Origin::kLocal || nodes.empty() ||
      (nodes.front().kind != EntryKind::kFolder &&
       !(nodes.size() == 1 && nodes.front().kind == EntryKind::kTab)) ||
      IsPinScope(destination_space_id) ||
      !IsCanonicalId(destination_space_id) ||
      (!destination_parent_id.empty() &&
       !IsCanonicalId(destination_parent_id)) ||
      !IsCanonicalId(nodes.front().id)) {
    return {Error::kInvalid, {}, {}};
  }
  std::string fingerprint =
      "import-folder-tree:" + nodes.front().id + ":" + destination_space_id +
      ":" + destination_parent_id + ":" + std::to_string(destination_index) +
      ":" + std::to_string(nodes.size());
  if (const auto error = CheckContext(current, context, fingerprint);
      error != Error::kNone) {
    return {error, {}, {}};
  }
  if (current.bookmark_folder_move) {
    return {Error::kBusy, {}, {}};
  }
  if (!current.spaces.contains(destination_space_id)) {
    return {Error::kMissing, {}, {}};
  }
  size_t base_depth = 0;
  if (!destination_parent_id.empty()) {
    const auto parent = current.entries.find(destination_parent_id);
    if (parent == current.entries.end()) {
      return {Error::kMissing, {}, {}};
    }
    if (parent->second.kind != EntryKind::kFolder || parent->second.archived ||
        parent->second.space_id != destination_space_id) {
      return {Error::kInvalid, {}, {}};
    }
    for (std::string cursor = destination_parent_id; !cursor.empty();) {
      ++base_depth;
      if (base_depth >= kMaxDepth) {
        return {Error::kDepth, {}, {}};
      }
      cursor = current.entries.at(cursor).parent_id;
    }
  }
  if (nodes.size() > kMaxEntries ||
      current.entries.size() + nodes.size() > kMaxEntries) {
    return {Error::kCapacity, {}, {}};
  }
  Snapshot next = current;
  std::vector<size_t> depths(nodes.size(), 0);
  std::vector<uint64_t> child_orders(nodes.size(), 0);
  for (size_t i = 0; i < nodes.size(); ++i) {
    const auto& node = nodes[i];
    if (!IsCanonicalId(node.id) || next.entries.contains(node.id) ||
        next.spaces.contains(node.id) || !Text(node.title, 4096) ||
        !Text(node.icon, 256)) {
      return {Error::kInvalid, {}, {}};
    }
    if (node.kind != EntryKind::kFolder && node.kind != EntryKind::kTab) {
      return {Error::kInvalid, {}, {}};
    }
    std::string parent_id;
    size_t depth = 0;
    uint64_t order = 0;
    if (i == 0) {
      parent_id = destination_parent_id;
      depth = base_depth + 1;
    } else {
      if (node.parent_row >= i ||
          nodes[node.parent_row].kind != EntryKind::kFolder) {
        return {Error::kInvalid, {}, {}};
      }
      parent_id = nodes[node.parent_row].id;
      depth = depths[node.parent_row] + 1;
      order = child_orders[node.parent_row]++;
    }
    if (depth > kMaxDepth) {
      return {Error::kDepth, {}, {}};
    }
    depths[i] = depth;
    Entry entry;
    entry.id = node.id;
    entry.kind = node.kind;
    entry.space_id = destination_space_id;
    entry.parent_id = std::move(parent_id);
    entry.title = node.title;
    entry.order = order;
    entry.title_mode = TitleMode::kLegacyPreserved;
    if (node.kind == EntryKind::kFolder) {
      if (!node.url.empty()) {
        return {Error::kInvalid, {}, {}};
      }
      entry.collapsed = node.collapsed;
      entry.icon = node.icon;
    } else {
      if (node.url.empty() || !Text(node.url, 32768) || node.collapsed ||
          !node.icon.empty()) {
        return {Error::kInvalid, {}, {}};
      }
      entry.launch_url = node.url;
      entry.current_url = node.url;
    }
    next.entries.emplace(entry.id, std::move(entry));
  }
  Place(next, nodes.front().id, destination_index);
  return Finish(current, std::move(next), context, std::move(fingerprint),
                /*normalize=*/false);
}

Mutation ApplyUndo(const Snapshot& current, const Snapshot& previous,
                   const Context& context, std::string_view token) {
  const auto fingerprint = "undo:" + std::string(token);
  if (const auto error = CheckContext(current, context, fingerprint);
      error != Error::kNone) return {error, {}, {}};
  if (!IsCanonicalId(token) || previous.profile_id != current.profile_id ||
      Validate(previous) != Error::kNone || previous.revision >= current.revision)
    return {Error::kUndoUnavailable, {}, {}};
  if (current.bookmark_folder_move) {
    return {Error::kBusy, {}, {}};
  }
  Snapshot restored = previous;
  restored.bookmark_folder_move.reset();
  // Undo brings back what the user's action changed, never closed tabs that
  // retention has pruned since: an archived row gone from its still-present
  // Space stays gone (NC-23). A deleted Space comes back with its own rows.
  std::erase_if(restored.entries, [&](const auto& item) {
    const auto& entry = item.second;
    return entry.archived && !current.entries.contains(item.first) &&
           current.spaces.contains(entry.space_id);
  });
  for (auto& [id, entry] : restored.entries) {
    const auto live = current.entries.find(id);
    if (live != current.entries.end()) {
      entry.last_active_unix_ms = std::max(entry.last_active_unix_ms, live->second.last_active_unix_ms);
      if (entry.title_mode == TitleMode::kAutomatic && live->second.title_mode == TitleMode::kAutomatic &&
          entry.current_url == live->second.current_url) entry.title = live->second.title;
    }
  }
  return Finish(current, std::move(restored), context, fingerprint);
}
Mutation ApplyArchiveClear(const Snapshot& current, const Context& context,
                           uint64_t begin_unix_ms, uint64_t end_unix_ms) {
  const auto fingerprint = "archive-clear:" + std::to_string(begin_unix_ms) + ":" +
                           std::to_string(end_unix_ms);
  if (const auto error = CheckContext(current, context, fingerprint);
      error != Error::kNone) return {error, {}, {}};
  std::set<std::string> cleared;
  // Rows with no archive time predate it, so a clear from the beginning
  // takes them too.
  for (const auto& [id, operation] : ArchiveOperations(current)) {
    if (operation.time < begin_unix_ms || operation.time > end_unix_ms) {
      continue;
    }
    if (current.bookmark_folder_move &&
        id == current.bookmark_folder_move->operation_id) {
      return {Error::kBusy, {}, {}};
    }
    cleared.insert(id);
  }
  Snapshot next = current;
  const size_t removed = RemoveArchived(next, cleared);
  return FinishArchiveRemoval(current, std::move(next), context, removed, fingerprint);
}
}  // namespace aux::organization
