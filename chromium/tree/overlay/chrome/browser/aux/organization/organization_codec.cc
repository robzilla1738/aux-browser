// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/organization/organization_codec.h"

#include <algorithm>
#include <initializer_list>
#include <set>
#include <utility>

#include "base/check.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/strings/string_number_conversions.h"
#include "url/gurl.h"

namespace aux::organization {
namespace {
bool Keys(const base::DictValue& dict,
          std::initializer_list<std::string_view> allowed,
          std::initializer_list<std::string_view> optional = {}) {
  size_t expected = allowed.size();
  for (const auto key : optional) if (dict.contains(key)) ++expected;
  if (dict.size() != expected) return false;
  for (const auto key : allowed) {
    if (!dict.contains(key)) return false;
  }
  return true;
}
const std::string* String(const base::DictValue& dict, std::string_view key) {
  return dict.FindString(key);
}
std::optional<uint64_t> Number(const base::DictValue& dict, std::string_view key) {
  const auto* text = String(dict, key);
  return text ? ParseCanonicalUint64(*text) : std::nullopt;
}
DecodeResult Fail(std::string error) { return {std::nullopt, std::move(error)}; }
DecodeResult FailIntact(std::string error) { return {std::nullopt, std::move(error), true}; }
bool Has(const base::DictValue& dict, std::initializer_list<std::string_view> required) {
  for (const auto key : required)
    if (!dict.contains(key)) return false;
  return true;
}
// Keys that are neither `required` nor `optional` are kept in `unknown` as
// JSON text; false when there are too many or one is too large to carry.
bool Carry(const base::DictValue& dict,
           std::initializer_list<std::string_view> required,
           std::initializer_list<std::string_view> optional,
           UnknownFields& unknown) {
  for (const auto [key, value] : dict) {
    if (std::ranges::find(required, key) != required.end() ||
        std::ranges::find(optional, key) != optional.end()) continue;
    auto text = base::WriteJson(value);
    if (!text || text->size() > kMaxUnknownFieldBytes || key.empty() || key.size() > 64 ||
        unknown.size() >= kMaxUnknownFields) return false;
    unknown.emplace(key, std::move(*text));
  }
  return true;
}
// Written first, so a field this build does know always wins.
void Restore(const UnknownFields& unknown, base::DictValue& row) {
  for (const auto& [key, text] : unknown)
    if (auto value = base::JSONReader::Read(text, base::JSON_PARSE_RFC)) row.Set(key, std::move(*value));
}
bool Url(std::string_view value) {
  // No navigation occurs here. The real navigation owner still applies scheme,
  // file permission, routing and profile policy before opening a record.
  return !value.empty() && value.size() <= 32768 && GURL(value).is_valid();
}
}  // namespace
base::ListValue ExportSyncedEntries(const Snapshot& snapshot,
                                  std::string_view space_id,
                                  const std::set<std::string>& live_tab_ids) {
  base::ListValue result;
  const ChildIndex children(snapshot, false);
  for (const auto& scope : {std::string(space_id), PinScope(space_id)}) {
    auto append = [&](auto&& self, const std::string& parent) -> void {
      std::string after;
      for (const auto& id : children.Of(scope, parent)) {
        const auto& entry = snapshot.entries.at(id);
        if (!IsSyncedEntry(snapshot, entry)) continue;
        base::DictValue row;
        row.Set("entryId", id);
        row.Set("kind", entry.kind == EntryKind::kTab ? "tab" : "folder");
        row.Set("pinned", IsPin(entry));
        row.Set("parentId", parent.empty() ? base::Value() : base::Value(parent));
        row.Set("afterId", after.empty() ? base::Value() : base::Value(after));
        row.Set("title", entry.title);
        row.Set("titleMode", entry.title_mode == TitleMode::kAutomatic ? "automatic" :
            entry.title_mode == TitleMode::kManual ? "manual" : "legacy-preserved");
        if (entry.kind == EntryKind::kTab) row.Set("launchUrl", entry.launch_url);
        row.Set("keepInSpace", entry.keep_in_space);
        row.Set("hasLiveTab", live_tab_ids.contains(id));
        result.Append(std::move(row));
        after = id;
        if (entry.kind == EntryKind::kFolder) self(self, id);
      }
    };
    append(append, "");
  }
  return result;
}

SyncCommandResult TranslateOrganizationSyncOp(
    const Snapshot& snapshot, const base::DictValue& op,
    const std::set<std::string>& live_tab_ids, bool allow_dormant_group) {
  const auto* type = op.FindString("op");
  if (!type) return {{}, "INVALID_OP"};
  const auto text = [&](const char* key) {
    const auto* value = op.FindString(key);
    return value ? *value : std::string();
  };
  SyncCommandResult result;
  const auto add = [&](Action action, const std::string& id) -> Command& {
    result.commands.emplace_back();
    auto& command = result.commands.back();
    command.action = action;
    command.id = id;
    return command;
  };
  if (*type == "upsertSpace") {
    const auto id = text("spaceId");
    if (!IsCanonicalId(id) || !op.FindString("name") || !op.FindString("icon"))
      return {{}, "INVALID_SPACE"};
    auto& command = add(snapshot.spaces.contains(id) ? Action::kRenameSpace
                                                   : Action::kCreateSpace, id);
    command.title = text("name");
    command.icon = text("icon");
    command.index = snapshot.spaces.size();
    return result;
  }
  if (*type == "removeSpace") {
    const auto id = text("spaceId");
    if (!snapshot.spaces.contains(id)) return result;
    if (snapshot.spaces.size() < 2) {
      if (!allow_dormant_group) return {{}, "LAST_SPACE"};
      add(Action::kRetireSpace, id);
      return result;
    }
    auto target = text("successorSpaceId");
    if (target == id || !snapshot.spaces.contains(target)) {
      std::vector<const Space*> spaces;
      for (const auto& [key, space] : snapshot.spaces) spaces.push_back(&space);
      std::ranges::sort(spaces, {}, &Space::order);
      auto at = std::ranges::find(spaces, id, &Space::id);
      target = (at + 1 == spaces.end() ? *(at - 1) : *(at + 1))->id;
    }
    // One command for all of them: a Space may hold more records than a
    // batch holds commands.
    if (!OrderedChildren(snapshot, id, "").empty())
      add(Action::kMoveSpaceEntries, id).space_id = target;
    add(Action::kDeleteSpace, id);
    return result;
  }
  if (*type != "upsertEntry" && *type != "removeEntry")
    return {{}, "NOT_MODEL_OP"};
  const auto id = text("entryId");
  if (!IsCanonicalId(id)) return {{}, "INVALID_ENTRY"};
  const auto found = snapshot.entries.find(id);
  if (*type == "removeEntry") {
    if (found == snapshot.entries.end() || found->second.archived) return result;
    const auto& entry = found->second;
    const auto action = text("action");
    if (action != "unkeep" && action != "archive") return {{}, "INVALID_ACTION"};
    bool live = false;
    for (const auto& live_id : live_tab_ids) {
      auto at = snapshot.entries.find(live_id);
      while (at != snapshot.entries.end()) {
        if (at->first == id) { live = true; break; }
        at = snapshot.entries.find(at->second.parent_id);
      }
    }
    // A folder cannot become an ordinary tab. Keep its live descendants by
    // moving them out before archiving the remaining unloaded folder tree.
    if (entry.kind == EntryKind::kFolder && live) {
      for (const auto& live_id : live_tab_ids) {
        auto at = snapshot.entries.find(live_id);
        if (at == snapshot.entries.end()) continue;
        auto parent = at;
        while (parent != snapshot.entries.end() && parent->first != id)
          parent = snapshot.entries.find(parent->second.parent_id);
        if (parent == snapshot.entries.end()) continue;
        auto& move = add(Action::kMoveEntry, live_id);
        move.space_id = std::string(ScopeSpace(entry.space_id));
        move.index = UINT64_MAX;
        add(Action::kSetKeepInSpace, live_id).value = false;
      }
    }
    if (IsPin(entry) || !entry.parent_id.empty()) {
      auto& move = add(Action::kMoveEntry, id);
      move.space_id = std::string(ScopeSpace(entry.space_id));
      move.index = UINT64_MAX;
    }
    if (entry.kind == EntryKind::kTab && (live || action == "unkeep"))
      add(Action::kSetKeepInSpace, id).value = false;
    else
      add(Action::kArchive, id);
    return result;
  }
  const auto space = text("spaceId");
  const auto kind = text("kind");
  const auto mode = text("titleMode");
  const auto pinned = op.FindBool("pinned");
  const auto keep = op.FindBool("keepInSpace");
  if (!snapshot.spaces.contains(space) || !pinned || !keep ||
      !op.FindString("title") || (kind != "tab" && kind != "folder") ||
      (mode != "automatic" && mode != "manual" && mode != "legacy-preserved"))
    return {{}, "INVALID_ENTRY"};
  const auto scope = *pinned ? PinScope(space) : space;
  const auto parent = text("parentId");
  const auto after = text("afterId");
  auto siblings = OrderedChildren(snapshot, scope, parent);
  std::erase(siblings, id);
  uint64_t index = 0;
  if (!after.empty()) {
    auto at = std::ranges::find(siblings, after);
    if (at == siblings.end()) return {{}, "MISSING_PREDECESSOR"};
    index = at - siblings.begin() + 1;
  }
  const auto title_mode = mode == "automatic" ? TitleMode::kAutomatic :
      mode == "manual" ? TitleMode::kManual : TitleMode::kLegacyPreserved;
  if (found == snapshot.entries.end()) {
    auto& create = add(kind == "tab" ? Action::kCreateTab : Action::kCreateFolder, id);
    create.space_id = scope;
    create.parent_id = parent;
    create.title = text("title");
    create.url = text("launchUrl");
    create.index = index;
    // Only a new tab takes its title mode as it is made; a folder takes it from
    // the rename after, as an existing one does (a folder made with one was
    // refused, so a new folder from another Mac or a live folder never landed).
    if (kind == "tab") {
      create.title_mode = title_mode;
    } else {
      auto& rename = add(Action::kRenameEntry, id);
      rename.title = text("title");
      rename.title_mode = title_mode;
    }
  } else {
    const auto& entry = found->second;
    if ((entry.kind == EntryKind::kTab) != (kind == "tab"))
      return {{}, "KIND_MISMATCH"};
    if (entry.archived) add(Action::kRestore, id);
    auto& rename = add(Action::kRenameEntry, id);
    rename.title = text("title");
    rename.title_mode = title_mode;
    auto& move = add(Action::kMoveEntry, id);
    move.space_id = scope;
    move.parent_id = parent;
    move.index = index;
    if (kind == "tab") add(Action::kUpdateTabUrl, id).url = text("launchUrl");
  }
  if (!*pinned) add(Action::kSetKeepInSpace, id).value = *keep;
  for (const auto& command : result.commands)
    if (!CommandUrlsValid(command)) return {{}, "INVALID_URL"};
  return result;
}

std::optional<uint64_t> ParseCanonicalUint64(std::string_view value) {
  if (value.empty() || (value.size() > 1 && value.front() == '0') ||
      value.size() > 20) return std::nullopt;
  for (const auto ch : value) {
    if (ch < '0' || ch > '9') return std::nullopt;
  }
  uint64_t result = 0;
  if (!base::StringToUint64(value, &result)) return std::nullopt;
  return result;
}
base::DictValue EncodeSnapshot(const Snapshot& snapshot) {
  CHECK(Validate(snapshot) == Error::kNone);
  base::DictValue value;
  Restore(snapshot.unknown, value);
  value.Set("schemaVersion", static_cast<int>(snapshot.schema_version));
  value.Set("profileId", snapshot.profile_id);
  value.Set("revision", std::to_string(snapshot.revision));
  value.Set("bookmarksCollapsed", snapshot.bookmarks_collapsed);
  value.Set("pinsCollapsed", snapshot.pins_collapsed);
  base::DictValue cleanup;
  cleanup.Set("enabled", snapshot.cleanup_enabled);
  cleanup.Set("inactivityHours", std::to_string(snapshot.cleanup_inactivity_hours));
  if (snapshot.cleanup_space_ids) {
    base::ListValue ids;
    for (const auto& id : *snapshot.cleanup_space_ids) ids.Append(id);
    cleanup.Set("spaceIds", std::move(ids));
  }
  value.Set("cleanup", std::move(cleanup));
  base::ListValue spaces;
  for (const auto& [id, space] : snapshot.spaces) {
    base::DictValue row;
    Restore(space.unknown, row);
    row.Set("id", id); row.Set("name", space.name); row.Set("icon", space.icon);
    row.Set("order", std::to_string(space.order));
    spaces.Append(std::move(row));
  }
  value.Set("spaces", std::move(spaces));
  base::ListValue entries;
  for (const auto& [id, entry] : snapshot.entries) {
    base::DictValue row;
    Restore(entry.unknown, row);
    row.Set("id", id);
    row.Set("kind", entry.kind == EntryKind::kTab ? "tab" : "folder");
    row.Set("spaceId", entry.space_id); row.Set("parentId", entry.parent_id);
    row.Set("title", entry.title); row.Set("launchUrl", entry.launch_url);
    row.Set("titleMode", entry.title_mode == TitleMode::kAutomatic ? "automatic" :
        entry.title_mode == TitleMode::kManual ? "manual" : "legacy-preserved");
    row.Set("currentUrl", entry.current_url);
    row.Set("order", std::to_string(entry.order));
    row.Set("archived", entry.archived);
    row.Set("archiveOperationId", entry.archive_operation_id);
    row.Set("collapsed", entry.collapsed);
    row.Set("keepInSpace", entry.keep_in_space);
    row.Set("lastActiveUnixMs", std::to_string(entry.last_active_unix_ms));
    // Additive: written only when chosen, so a folder without one reads as before.
    if (!entry.icon.empty()) row.Set("icon", entry.icon);
    entries.Append(std::move(row));
  }
  value.Set("entries", std::move(entries));
  base::ListValue replay;
  for (const auto& record : snapshot.replay) {
    base::DictValue row;
    row.Set("operationId", record.operation_id);
    row.Set("fingerprint", record.fingerprint);
    row.Set("baseRevision", std::to_string(record.base_revision));
    row.Set("revision", std::to_string(record.revision));
    replay.Append(std::move(row));
  }
  value.Set("replay", std::move(replay));
  if (snapshot.bookmark_folder_move) {
    const auto& move = *snapshot.bookmark_folder_move;
    base::DictValue pending;
    pending.Set("operationId", move.operation_id);
    pending.Set("sourceFolderId", move.source_folder_id);
    pending.Set("sourceSpaceId", move.source_space_id);
    pending.Set("sourceParentId", move.source_parent_id);
    pending.Set("destinationFolderId", move.destination_folder_id);
    pending.Set("sourceIndex", std::to_string(move.source_index));
    pending.Set("destinationIndex", std::to_string(move.destination_index));
    pending.Set("phase", move.phase == BookmarkFolderMovePhase::kCreateCopies
                             ? "createCopies" : "removeCopies");
    value.Set("bookmarkFolderMove", std::move(pending));
  }
  // Additive: written only for a profile that was started again.
  if (!snapshot.reset_id.empty()) value.Set("resetId", snapshot.reset_id);
  return value;
}
DecodeResult DecodeSnapshot(const base::DictValue& value,
                            std::string_view expected_profile_id) {
  // A later schema is a newer build's file, not a damaged one: say so before
  // anything else about it is judged.
  const auto version = value.FindInt("schemaVersion");
  if (version && *version > static_cast<int>(kSchemaVersion))
    return FailIntact("organization schema is newer than this build; original retained");
  if (!version || *version < 1)
    return Fail("unsupported organization schema; original retained");
  Snapshot snapshot;
  if (!Has(value, {"schemaVersion", "profileId", "revision", "bookmarksCollapsed",
                   "pinsCollapsed", "spaces", "entries", "replay"}))
    return Fail("organization fields missing");
  if (!Carry(value, {"schemaVersion", "profileId", "revision", "bookmarksCollapsed",
                     "pinsCollapsed", "spaces", "entries", "replay"},
             {"cleanup", "resetId", "bookmarkFolderMove"},
             snapshot.unknown))
    return FailIntact("organization has more unknown fields than this build can carry");
  // Historical read migrations preserve authorship. The next admitted mutation
  // writes the current version; load never rewrites the original bytes.
  // A future schema refuses. An optional field this build does not know, on
  // the snapshot, a Space or an entry, is carried through unchanged.
  const auto* profile = String(value, "profileId");
  const auto revision = Number(value, "revision");
  const auto bookmarks = value.FindBool("bookmarksCollapsed");
  const auto pins = value.FindBool("pinsCollapsed");
  const auto* spaces = value.FindList("spaces");
  const auto* entries = value.FindList("entries");
  const auto* replay = value.FindList("replay");
  if (!profile || !revision || !bookmarks ||
      !pins || !spaces || !entries || !replay || spaces->size() > kMaxSpaces ||
      entries->size() > kMaxEntries || replay->size() > kReplayLimit)
    return Fail("organization shape or capacity mismatch");
  // Another profile's records are whole; they are only not this profile's.
  if (*profile != expected_profile_id) return FailIntact("organization profile mismatch");
  // V4 permits an empty, dormant group. Earlier schemas required a Space;
  // preserve that validation on read and migrate valid old snapshots in memory.
  // The next admitted mutation writes v4; no old bytes are rewritten on load.
  if (*version < 4 && spaces->empty()) return Fail("legacy organization has no Space");
  if (value.contains("resetId")) {
    const auto* reset = String(value, "resetId");
    if (!reset || !IsCanonicalId(*reset)) return Fail("invalid reset id");
    snapshot.reset_id = *reset;
  }
  snapshot.profile_id = *profile; snapshot.revision = *revision;
  snapshot.bookmarks_collapsed = *bookmarks; snapshot.pins_collapsed = *pins;
  if (value.contains("cleanup")) {
    const auto* cleanup = value.FindDict("cleanup");
    // Policies saved before hours were stored in whole days.
    const bool hours = cleanup && cleanup->contains("inactivityHours");
    const auto amount = cleanup ? Number(*cleanup, hours ? "inactivityHours" : "inactivityDays") : std::nullopt;
    // The policy and replay records are fixed shapes with nowhere to carry
    // an extra field: one there is a newer build's, never damage.
    if (cleanup && cleanup->FindBool("enabled") && amount && *amount <= kMaxCleanupHours &&
        !Keys(*cleanup, {"enabled", hours ? "inactivityHours" : "inactivityDays"}, {"spaceIds"}))
      return FailIntact("cleanup policy has fields this build does not know");
    if (!cleanup || !cleanup->FindBool("enabled") || !amount || *amount > kMaxCleanupHours) return Fail("invalid cleanup policy");
    snapshot.cleanup_enabled = *cleanup->FindBool("enabled");
    snapshot.cleanup_inactivity_hours = hours ? *amount : *amount * 24;
    if (cleanup->contains("spaceIds")) {
      const auto* ids = cleanup->FindList("spaceIds");
      if (!ids || ids->size() > kMaxSpaces) return Fail("invalid cleanup Spaces");
      snapshot.cleanup_space_ids.emplace();
      for (const auto& id : *ids) {
        if (!id.is_string()) return Fail("invalid cleanup Space ID");
        snapshot.cleanup_space_ids->push_back(id.GetString());
      }
    }
  }
  for (const auto& item : *spaces) {
    const auto* row = item.GetIfDict();
    UnknownFields unknown;
    if (!row || !Has(*row, {"id", "name", "icon", "order"})) return Fail("invalid Space fields");
    if (!Carry(*row, {"id", "name", "icon", "order"}, {}, unknown))
      return FailIntact("a Space has more unknown fields than this build can carry");
    const auto* id = String(*row, "id");
    const auto* name = String(*row, "name");
    const auto* icon = String(*row, "icon");
    const auto order = Number(*row, "order");
    if (!id || !name || !icon || !order ||
        !snapshot.spaces.emplace(*id, Space{*id, *name, *icon, *order, std::move(unknown)}).second)
      return Fail("invalid or duplicate Space");
  }
  for (const auto& item : *entries) {
    const auto* row = item.GetIfDict();
    Entry entry;
    if (!row || !Has(*row, {"id", "kind", "spaceId", "parentId", "title",
          "launchUrl", "currentUrl", "order", "archived", "archiveOperationId",
          "collapsed"})) return Fail("invalid entry fields");
    if (!Carry(*row, {"id", "kind", "spaceId", "parentId", "title",
          "launchUrl", "currentUrl", "order", "archived", "archiveOperationId",
          "collapsed"}, {"keepInSpace", "lastActiveUnixMs", "titleMode", "icon"},
          entry.unknown))
      return FailIntact("an entry has more unknown fields than this build can carry");
    if ((*version == 1 && row->contains("titleMode")) ||
        (*version >= 2 && !row->contains("titleMode")))
      return Fail("title provenance does not match organization schema");
    const auto* id = String(*row, "id"); const auto* kind = String(*row, "kind");
    const auto* space = String(*row, "spaceId");
    const auto* parent = String(*row, "parentId");
    const auto* title = String(*row, "title");
    const auto* launch = String(*row, "launchUrl");
    const auto* current = String(*row, "currentUrl");
    const auto* batch = String(*row, "archiveOperationId");
    const auto order = Number(*row, "order");
    const auto archived = row->FindBool("archived");
    const auto collapsed = row->FindBool("collapsed");
    if (!id || !kind || !space || !parent || !title || !launch || !current ||
        !batch || !order || !archived || !collapsed ||
        (*kind != "tab" && *kind != "folder") ||
        (*kind == "tab" && (!Url(*launch) || !Url(*current))))
      return Fail("invalid entry");
    entry.id = *id; entry.kind = *kind == "tab" ? EntryKind::kTab : EntryKind::kFolder;
    entry.space_id = *space; entry.parent_id = *parent; entry.title = *title;
    if (*version >= 2) {
      const auto* mode = String(*row, "titleMode");
      if (!mode || (*mode != "automatic" && *mode != "manual" && *mode != "legacy-preserved"))
        return Fail("invalid title provenance; original retained");
      entry.title_mode = *mode == "automatic" ? TitleMode::kAutomatic :
          *mode == "manual" ? TitleMode::kManual : TitleMode::kLegacyPreserved;
    }
    entry.launch_url = *launch; entry.current_url = *current; entry.order = *order;
    entry.archived = *archived; entry.archive_operation_id = *batch;
    entry.collapsed = *collapsed;
    // Optional additive schema-v1 field: older snapshots mean false; malformed
    // present values refuse instead of silently stripping retention on rewrite.
    if (row->contains("keepInSpace") && !row->FindBool("keepInSpace"))
      return Fail("invalid keepInSpace");
    entry.keep_in_space = row->FindBool("keepInSpace").value_or(false);
    if (row->contains("lastActiveUnixMs") && !Number(*row, "lastActiveUnixMs")) return Fail("invalid last activation");
    entry.last_active_unix_ms = Number(*row, "lastActiveUnixMs").value_or(0);
    if (row->contains("icon")) {
      const auto* icon = String(*row, "icon");
      if (!icon || icon->size() > 256 || entry.kind != EntryKind::kFolder) return Fail("invalid folder icon");
      entry.icon = *icon;
    }
    if (!snapshot.entries.emplace(*id, std::move(entry)).second)
      return Fail("duplicate entry ID");
  }
  for (const auto& item : *replay) {
    const auto* row = item.GetIfDict();
    if (!row) return Fail("invalid replay");
    const auto* operation = String(*row, "operationId");
    const auto* fingerprint = String(*row, "fingerprint");
    const auto from = Number(*row, "baseRevision");
    const auto to = Number(*row, "revision");
    if (!operation || !fingerprint || !from || !to) return Fail("invalid replay");
    if (!Keys(*row, {"operationId", "fingerprint", "baseRevision", "revision"}))
      return FailIntact("replay record has fields this build does not know");
    snapshot.replay.push_back({*operation, *fingerprint, *from, *to});
  }
  if (value.contains("bookmarkFolderMove")) {
    const auto* pending = value.FindDict("bookmarkFolderMove");
    if (!pending ||
        !Keys(*pending, {"operationId", "sourceFolderId", "sourceSpaceId",
                         "sourceParentId", "destinationFolderId", "sourceIndex",
                         "destinationIndex", "phase"})) {
      return FailIntact("The bookmark move journal has an unsupported shape");
    }
    const auto* operation = String(*pending, "operationId");
    const auto* source = String(*pending, "sourceFolderId");
    const auto* space = String(*pending, "sourceSpaceId");
    const auto* parent = String(*pending, "sourceParentId");
    const auto* destination = String(*pending, "destinationFolderId");
    const auto source_index = Number(*pending, "sourceIndex");
    const auto destination_index = Number(*pending, "destinationIndex");
    const auto* phase = String(*pending, "phase");
    if (!operation || !source || !space || !parent || !destination ||
        !source_index || !destination_index || !phase ||
        (*phase != "createCopies" && *phase != "removeCopies")) {
      return FailIntact("The bookmark move journal has invalid data");
    }
    snapshot.bookmark_folder_move.emplace(
        *operation, *source, *space, *parent, *destination, *source_index,
        *destination_index,
        *phase == "createCopies" ? BookmarkFolderMovePhase::kCreateCopies
                                 : BookmarkFolderMovePhase::kRemoveCopies);
  }
  // Before schema 3 pins showed in every Space. Each now belongs to one: the
  // first, which every window could already reach them from.
  if (*version < 3 && !snapshot.spaces.empty()) {
    const auto first = std::ranges::min_element(snapshot.spaces, {},
        [](const auto& item) { return item.second.order; });
    for (auto& [id, entry] : snapshot.entries)
      if (entry.space_id.empty()) entry.space_id = PinScope(first->first);
  }
  if (Validate(snapshot) != Error::kNone) {
    if (snapshot.bookmark_folder_move)
      return FailIntact("The bookmark move journal does not match the snapshot");
    return Fail("organization invariant failed");
  }
  return {std::move(snapshot), {}};
}
DecodeResult ImportLegacyPins(std::string profile_id,
                              const base::ListValue& legacy,
                              base::RepeatingCallback<std::string()> allocate_id) {
  if (!allocate_id || legacy.size() > kMaxEntries)
    return Fail("legacy migration unavailable or exceeds capacity");
  Snapshot snapshot;
  snapshot.profile_id = std::move(profile_id);
  Space initial{allocate_id.Run(), "Main", "", 0};
  snapshot.spaces.emplace(initial.id, initial);
  for (const auto& item : legacy) {
    const auto* row = item.GetIfDict();
    if (!row || !row->contains("url") || row->size() > 2 ||
        (row->size() == 2 && !row->contains("title")))
      return Fail("unknown legacy pin fields; original retained");
    const auto* url = String(*row, "url");
    const auto* title = String(*row, "title");
    if (!url || !Url(*url) || (row->contains("title") && !title))
      return Fail("invalid legacy pin; original retained");
    Entry entry;
    entry.id = allocate_id.Run(); entry.title = title ? *title : "";
    entry.space_id = PinScope(initial.id);
    entry.launch_url = *url; entry.current_url = *url;
    entry.order = snapshot.entries.size();
    const auto id = entry.id;
    if (!snapshot.entries.emplace(id, std::move(entry)).second)
      return Fail("ID allocation collision; original retained");
  }
  if (Validate(snapshot) != Error::kNone) return Fail("invalid legacy projection");
  return {std::move(snapshot), {}};
}
bool CommandUrlsValid(const Command& command) {
  return (command.action != Action::kCreateTab &&
          command.action != Action::kUpdateTabUrl &&
          command.action != Action::kUpdateAutomaticTitle) || Url(command.url);
}
}  // namespace aux::organization
