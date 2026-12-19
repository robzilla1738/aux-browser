// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ORGANIZATION_ORGANIZATION_MODEL_H_
#define CHROME_BROWSER_AUX_ORGANIZATION_ORGANIZATION_MODEL_H_

#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace aux::organization {
inline constexpr uint32_t kSchemaVersion = 4;
inline constexpr size_t kMaxEntries = 100000;
inline constexpr size_t kMaxSpaces = 1024;
// Ten years, the longest tab cleanup interval.
inline constexpr uint64_t kMaxCleanupHours = 87600;
inline constexpr size_t kMaxDepth = 128;
inline constexpr size_t kReplayLimit = 64;
inline constexpr size_t kUndoLimit = 32;
// Closed tabs stay archived for Undo and reopening only for a while: the
// newest kArchivedKeepRows rows, or every row archived within
// kArchivedKeepWindowMs, whichever keeps more. An archived row's
// last_active_unix_ms is when it was archived. Archived rows never sync.
inline constexpr size_t kArchivedKeepRows = 50;
inline constexpr uint64_t kArchivedKeepWindowMs = 24 * 60 * 60 * 1000;
inline constexpr char kOrganizationPref[] = "aux.organization";

// Fields a record carried that this build does not know: optional keys a
// newer build added, by name, each as its JSON text. They are read, kept and
// written back unchanged, so a file an older build reads and rewrites loses
// nothing (NCR-9). No command reads or changes them.
using UnknownFields = std::map<std::string, std::string>;
inline constexpr size_t kMaxUnknownFields = 16;
inline constexpr size_t kMaxUnknownFieldBytes = 4096;
enum class EntryKind { kTab, kFolder };
// V1 snapshots and historical pins have unknown title authorship. Preserve
// those strings until explicitly renamed; never guess from title/URL equality.
enum class TitleMode { kLegacyPreserved, kAutomatic, kManual };
struct Space {
  std::string id;
  std::string name;
  std::string icon;
  uint64_t order = 0;
  UnknownFields unknown;
  bool operator==(const Space&) const = default;
};
struct Entry {
  std::string id;
  EntryKind kind = EntryKind::kTab;
  // A Space's id for its tabs and folders, or that Space's pin scope
  // (PinScope) for its pins, including folder descendants.
  std::string space_id;
  std::string parent_id;
  std::string title;
  std::string launch_url;
  std::string current_url;
  uint64_t order = 0;
  bool archived = false;
  std::string archive_operation_id;
  bool collapsed = false;
  bool keep_in_space = false;
  uint64_t last_active_unix_ms = 0;  // Unknown is never an old-tab candidate.
  TitleMode title_mode = TitleMode::kLegacyPreserved;
  // A folder's chosen emoji or glyph (see aux_space_glyph.h); empty is the folder icon.
  std::string icon;
  UnknownFields unknown;
  bool operator==(const Entry&) const = default;
};
struct ReplayRecord {
  std::string operation_id;
  std::string fingerprint;
  uint64_t base_revision = 0;
  uint64_t revision = 0;
  bool operator==(const ReplayRecord&) const = default;
};
enum class BookmarkFolderMovePhase { kCreateCopies, kRemoveCopies };

// The bookmark root uses the operation's UUID. The archived rows tagged with
// that operation retain the immutable source tree until both stores agree.
struct BookmarkFolderMove {
  std::string operation_id;
  std::string source_folder_id;
  std::string source_space_id;
  std::string source_parent_id;
  std::string destination_folder_id;
  uint64_t source_index = 0;
  uint64_t destination_index = 0;
  BookmarkFolderMovePhase phase = BookmarkFolderMovePhase::kCreateCopies;
  bool operator==(const BookmarkFolderMove&) const = default;
};
// One node of a folder tree imported into Tabs (e.g. from Bookmarks), in
// pre-order with `parent_row` referencing an earlier folder row (ignored for
// row 0, which lands under `destination_parent_id` at `destination_index`).
struct ImportedNode {
  std::string id;
  EntryKind kind = EntryKind::kTab;
  size_t parent_row = 0;
  std::string title;
  std::string url;
  std::string icon;
  bool collapsed = false;
  bool operator==(const ImportedNode&) const = default;
};
struct Snapshot {
  uint32_t schema_version = kSchemaVersion;
  std::string profile_id;
  uint64_t revision = 0;
  std::map<std::string, Space> spaces;
  std::map<std::string, Entry> entries;
  bool bookmarks_collapsed = false;
  bool pins_collapsed = false;
  bool cleanup_enabled = false;
  // How long a tab may sit unused before cleanup archives it.
  uint64_t cleanup_inactivity_hours = 720;
  // Absent preserves profile-wide cleanup. An empty selection is disabled.
  std::optional<std::vector<std::string>> cleanup_space_ids;
  std::vector<ReplayRecord> replay;
  // Organization and Bookmarks are separate stores. An incomplete move or
  // Undo survives process exit in the same snapshot as its archived source.
  std::optional<BookmarkFolderMove> bookmark_folder_move;
  // Set once, when these records were started again from nothing because the
  // file that held them could not be decoded and was set aside. Sync reads it
  // to take what this profile then shows as a first restore, never as the
  // deletion of everything it held before. Empty for every other snapshot.
  std::string reset_id;
  UnknownFields unknown;
  bool operator==(const Snapshot&) const = default;
};
enum class Origin { kLocal, kRemote };
struct Context {
  std::string profile_id;
  std::string owner_generation;
  uint64_t expected_revision = 0;
  std::string operation_id;
  Origin origin = Origin::kLocal;
  // The browser's clock, in-memory only. Archiving stamps it on the rows it
  // archives and then prunes past the Undo window; 0 does neither.
  uint64_t now_unix_ms = 0;
};
// ID allocation and URL parsing are browser-owned; the model does not navigate.
// IDs are canonical UUIDs. URL fields must pass GURL validation at the native
// adapter. No command performs network I/O, closes or creates WebContents.
enum class Action {
  kCreateSpace, kRenameSpace, kMoveSpace, kRemoveEmptySpace,
  kCreateTab, kCreateFolder, kRenameEntry, kMoveEntry,
  kArchive, kRestore, kSetFolderCollapsed,
  kSetBookmarksCollapsed, kSetPinsCollapsed, kUpdateTabUrl,
  kSetKeepInSpace, kDissolveFolder, kMarkTabActive, kSetCleanupPolicy,
  kUpdateAutomaticTitle,  // Browser-owned page metadata, never a rename.
  // Removes a Space and its archived records. Open records must be moved out
  // first (the same batch may do so); deleting never closes a page.
  kDeleteSpace,
  // Removes a moved Space together with its open/archived entries and pins
  // without rehoming pins into another Space.
  kEvictSpace,
  // Removes a group's final Space without deleting its profile or pages.
  kRetireSpace,
  // A folder's icon, from `icon`; empty restores the folder icon.
  kSetFolderIcon,
  // Moves every open top-level record of Space `id`, with what is under it,
  // to the end of Space `space_id`, in order: one command however many there
  // are, where one kMoveEntry each could outgrow a batch (NCR-19).
  kMoveSpaceEntries,
};
struct Command {
  Action action = Action::kCreateSpace;
  std::string id;
  std::string space_id;
  std::string parent_id;
  std::string title;
  std::string icon;
  std::string url;
  uint64_t index = 0;
  bool value = false;
  // Only kSetCleanupPolicy: absent selects all Spaces; present selects these IDs.
  std::optional<std::vector<std::string>> space_ids;
  // Only explicit native new-tab capture opts into automatic page titles.
  // Omission preserves earlier callers and their exact replay fingerprints.
  std::optional<TitleMode> title_mode;
};
enum class Error {
  kNone, kReplay, kInvalid, kForeignProfile, kStaleRevision,
  kOperationConflict, kMissing, kCycle, kDepth, kCapacity,
  kProtectedPin, kNotEmpty, kOverflow, kBusy, kOwnerLost,
  kStorageRefused, kStorageFailed, kStorageUncertain, kUndoUnavailable,
};
// Stable name for an Error, for diagnostics such as sync rejection codes.
const char* ErrorName(Error error);
struct Delta {
  uint64_t from_revision = 0;
  uint64_t to_revision = 0;
  std::string operation_id;
  std::vector<std::string> changed_spaces;
  std::vector<std::string> changed_entries;
  // A subscriber with another revision must request a full snapshot.
  bool sections_changed = false;
  // Only tabs' last_active_unix_ms changed: nothing an open list shows.
  bool activity_only = false;
  Origin origin = Origin::kLocal;
  bool empty() const {
    return changed_spaces.empty() && changed_entries.empty() && !sections_changed;
  }
};
struct Mutation {
  Error error = Error::kInvalid;
  Snapshot snapshot;
  Delta delta;
};

bool IsCanonicalId(std::string_view id);
bool IsSyncedEntry(const Snapshot& snapshot, const Entry& entry);
Error Validate(const Snapshot& snapshot);
std::string Fingerprint(const Command& command);
bool CleanupIncludesSpace(const Snapshot&, std::string_view space_id);
std::vector<std::string> OrderedChildren(const Snapshot& snapshot,
                                       std::string_view space_id,
                                       std::string_view parent_id,
                                       bool archived = false);
// OrderedChildren for every (space_id, parent_id) of one snapshot, built in a
// single pass, for callers that walk many folders of the same revision.
class ChildIndex {
 public:
  ChildIndex(const Snapshot& snapshot, bool archived);
  ChildIndex(ChildIndex&&);
  ChildIndex& operator=(ChildIndex&&);
  ~ChildIndex();
  const std::vector<std::string>& Of(std::string_view space_id,
                                     std::string_view parent_id) const;
 private:
  std::map<std::pair<std::string, std::string>, std::vector<std::string>> children_;
};
// Global pins are a separate projection shown in every Space of this profile.
// The space_id of a Space's pins: pins belong to one Space, and sibling
// grouping and ordering follow from this one field.
std::string PinScope(std::string_view space_id);
bool IsPinScope(std::string_view scope);
// The Space a space_id belongs to, whichever of the two it is.
std::string_view ScopeSpace(std::string_view scope);
bool IsPin(const Entry& entry);
// Inherited retention includes global pins and Space-local retained folders.
bool HasRetention(const Snapshot&, std::string_view id);
// Whether Tidy may file `id` into a folder of `space_id`: a tab record loose
// in that Space (in no folder, not a pin, not archived) whose shared address
// change, if one came, is already shown (`pending_shared_update` false).
// Filing moves only the record: it never closes, unloads or navigates the
// page, so nothing about a live page (loading, sound, capture, a download, a
// debugger attached, a split) keeps it out. Those are close protections
// (AuxOrganizationWindowController::IsLogicalEntryProtected), not Tidy's.
bool IsTidyFileable(const Snapshot&, std::string_view id,
                    std::string_view space_id, bool pending_shared_update);
// Close policy does not remove records. Callers must still consult all actual
// view protections before unloading; this is not authority to discard work.
enum class CloseDisposition { kUnloadView, kArchiveLogicalTab };
CloseDisposition GetCloseDisposition(const Entry& entry);
Mutation Apply(const Snapshot& current, const Context& context,
               const Command& command);
Mutation ApplyBatch(const Snapshot& current, const Context& context,
                    const std::vector<Command>& commands);
// Fast paths for callers (such as OrganizationService) holding a snapshot
// already verified by Validate() that cannot be mutated externally.
Mutation ApplyValidated(const Snapshot& current, const Context& context,
                        const Command& command);
Mutation ApplyBatchValidated(const Snapshot& current, const Context& context,
                             const std::vector<Command>& commands);
Mutation PrepareBookmarkFolderMove(const Snapshot& current, const Context& context,
                                   std::string source_folder_id,
                                   std::string destination_folder_id,
                                   uint64_t destination_index);
Mutation PrepareBookmarkFolderUndo(const Snapshot& current, const Context& context,
                                   BookmarkFolderMove move,
                                   std::string_view undo_token);
// Browser-native only. For a move, success means the copies were flushed;
// for Undo it means removal was flushed. Failure can settle only when
// inspection proved it safe to leave the opposite side unchanged.
Mutation FinishBookmarkFolderMove(const Snapshot& current,
                                  const Context& context,
                                  const BookmarkFolderMove& move,
                                  bool completed);
// Atomically imports a folder (with nested folders/tabs) or single tab into
// `destination_space_id` under `destination_parent_id` (empty for top level)
// at `destination_index`. Bounded only by kMaxEntries and kMaxDepth (no
// 512-command batch cap).
Mutation ApplyImportFolderTree(const Snapshot& current,
                               const Context& context,
                               std::string destination_space_id,
                               std::string destination_parent_id,
                               uint64_t destination_index,
                               const std::vector<ImportedNode>& nodes);
Mutation ApplyUndo(const Snapshot& current, const Snapshot& previous,
                   const Context& context, std::string_view token);
// Drops archived rows past the Undo window as of now (0 drops none) and
// returns how many went. Archiving runs it; a just-loaded snapshot runs it
// too, and its next write persists the result.
size_t PruneArchived(Snapshot& snapshot, uint64_t now_unix_ms);
// Clear browsing data with history: a write that drops the rows archived
// between begin and end inclusive. kMissing when no row would go.
Mutation ApplyArchiveClear(const Snapshot& current, const Context& context,
                           uint64_t begin_unix_ms, uint64_t end_unix_ms);
}  // namespace aux::organization
#endif
