// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/organization/organization_model.h"

#include <array>
#include <string>
#include <utility>
#include "chrome/browser/aux/organization/organization_codec.h"
#include "chrome/browser/aux/organization/organization_persistence.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/strings/string_number_conversions.h"
#include "base/test/bind.h"
#include "base/time/time.h"
#include <algorithm>
#include <limits>
#include <string>
#include <vector>
#include "base/check.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux::organization {
namespace {
constexpr char kSpace[] = "00000000-0000-4000-8000-000000000001";
constexpr char kFolder[] = "00000000-0000-4000-8000-000000000002";
constexpr char kTab[] = "00000000-0000-4000-8000-000000000003";
constexpr char kOther[] = "00000000-0000-4000-8000-000000000004";
std::string Operation(unsigned n) {
  return "10000000-0000-4000-8000-0000000000" +
         std::string(n < 10 ? "0" : "") + std::to_string(n);
}
Snapshot Initial() {
  Snapshot snapshot;
  snapshot.profile_id = "profile-one";
  snapshot.spaces.emplace(kSpace, Space{kSpace, "Main", "", 0});
  return snapshot;
}
Mutation Execute(const Snapshot& snapshot, Command command, unsigned op = 1) {
  return Apply(snapshot, {snapshot.profile_id, "native-generation",
                         snapshot.revision, Operation(op)}, command);
}
Command Create(Action action, std::string id, std::string parent = "",
               std::string space = kSpace) {
  Command command;
  command.action = action; command.id = std::move(id);
  command.space_id = std::move(space); command.parent_id = std::move(parent);
  command.title = "Entry"; command.url = "https://example.test/same";
  return command;
}
TEST(OrganizationModel, RemoteOriginAndSyncMembership) {
  auto created = Execute(Initial(), Create(Action::kCreateTab, kTab));
  ASSERT_EQ(created.error, Error::kNone);
  EXPECT_FALSE(IsSyncedEntry(created.snapshot, created.snapshot.entries.at(kTab)));
  Command keep;
  keep.action = Action::kSetKeepInSpace;
  keep.id = kTab;
  keep.value = true;
  Context context{created.snapshot.profile_id, "native-generation",
                  created.snapshot.revision, Operation(2), Origin::kRemote};
  auto kept = Apply(created.snapshot, context, keep);
  ASSERT_EQ(kept.error, Error::kNone);
  EXPECT_EQ(kept.delta.origin, Origin::kRemote);
  auto exported = ExportSyncedEntries(kept.snapshot, kSpace, {kTab});
  ASSERT_EQ(exported.size(), 1u);
  EXPECT_EQ(*exported[0].GetDict().FindString("entryId"), kTab);
  EXPECT_TRUE(exported[0].GetDict().FindBool("hasLiveTab").value());
  EXPECT_FALSE(exported[0].GetDict().contains("currentUrl"));
  Command url;
  url.action = Action::kUpdateTabUrl;
  url.id = kTab;
  url.url = "https://example.test/new-launch";
  context.expected_revision = kept.snapshot.revision;
  context.operation_id = Operation(3);
  auto updated = Apply(kept.snapshot, context, url);
  ASSERT_EQ(updated.error, Error::kNone);
  EXPECT_EQ(updated.snapshot.entries.at(kTab).launch_url, url.url);
  EXPECT_EQ(updated.snapshot.entries.at(kTab).current_url,
            kept.snapshot.entries.at(kTab).current_url);
}
TEST(OrganizationModel, FolderIconIsFoldersOnlyAndSurvivesTheCodec) {
  auto folder = Execute(Initial(), Create(Action::kCreateFolder, kFolder));
  ASSERT_EQ(folder.error, Error::kNone);
  auto tab = Execute(folder.snapshot, Create(Action::kCreateTab, kTab), 2);
  ASSERT_EQ(tab.error, Error::kNone);
  Command icon;
  icon.action = Action::kSetFolderIcon; icon.id = kTab; icon.icon = "\xF0\x9F\x93\x9A";
  EXPECT_EQ(Execute(tab.snapshot, icon, 3).error, Error::kInvalid);
  icon.id = kFolder;
  auto set = Execute(tab.snapshot, icon, 3);
  ASSERT_EQ(set.error, Error::kNone);
  auto decoded = DecodeSnapshot(EncodeSnapshot(set.snapshot), set.snapshot.profile_id);
  ASSERT_TRUE(decoded.snapshot);
  EXPECT_EQ(decoded.snapshot->entries.at(kFolder).icon, "\xF0\x9F\x93\x9A");
  // A folder without one writes nothing new, so older snapshots read the same.
  EXPECT_FALSE(EncodeSnapshot(tab.snapshot).FindList("entries")->front().GetDict().contains("icon"));
  icon.icon.clear();
  auto cleared = Execute(set.snapshot, icon, 4);
  ASSERT_EQ(cleared.error, Error::kNone);
  EXPECT_TRUE(cleared.snapshot.entries.at(kFolder).icon.empty());
}
TEST(OrganizationModel, SameUrlTabsKeepDistinctIds) {
  auto first = Execute(Initial(), Create(Action::kCreateTab, kTab));
  ASSERT_EQ(first.error, Error::kNone);
  auto second = Execute(first.snapshot, Create(Action::kCreateTab, kOther), 2);
  ASSERT_EQ(second.error, Error::kNone);
  EXPECT_EQ(second.snapshot.entries.size(), 2u);
  EXPECT_EQ(second.snapshot.entries.at(kTab).launch_url,
            second.snapshot.entries.at(kOther).launch_url);
}
TEST(OrganizationModel, GlobalPinCannotArchiveAndCloseOnlyUnloads) {
  auto pin = Execute(Initial(), Create(Action::kCreateTab, kTab, "", PinScope(kSpace)));
  ASSERT_EQ(pin.error, Error::kNone);
  EXPECT_EQ(GetCloseDisposition(pin.snapshot.entries.at(kTab)),
            CloseDisposition::kUnloadView);
  Command close; close.action = Action::kArchive; close.id = kTab;
  EXPECT_EQ(Execute(pin.snapshot, close, 2).error, Error::kProtectedPin);
}
TEST(OrganizationModel, ReparentRejectsCycleAndMovesWholeScope) {
  auto folder = Execute(Initial(), Create(Action::kCreateFolder, kFolder));
  ASSERT_EQ(folder.error, Error::kNone);
  auto nested = Execute(folder.snapshot, Create(Action::kCreateFolder, kOther, kFolder), 2);
  ASSERT_EQ(nested.error, Error::kNone);
  Command move; move.action = Action::kMoveEntry; move.id = kFolder;
  move.parent_id = kOther; move.space_id = kSpace;
  EXPECT_EQ(Execute(nested.snapshot, move, 3).error, Error::kCycle);
  move.parent_id.clear(); move.space_id = PinScope(kSpace);
  auto pinned = Execute(nested.snapshot, move, 3);
  ASSERT_EQ(pinned.error, Error::kNone);
  EXPECT_TRUE(IsPin(pinned.snapshot.entries.at(kOther)));
}
TEST(OrganizationModel, ReplayIsExactAndStaleForeignWritesRefuse) {
  auto command = Create(Action::kCreateTab, kTab);
  Context context{"profile-one", "native-generation", 0, Operation(1)};
  auto first = Apply(Initial(), context, command);
  ASSERT_EQ(first.error, Error::kNone);
  EXPECT_EQ(Apply(first.snapshot, context, command).error, Error::kReplay);
  command.title = "different";
  EXPECT_EQ(Apply(first.snapshot, context, command).error, Error::kOperationConflict);
  context.operation_id = Operation(2);
  EXPECT_EQ(Apply(first.snapshot, context, command).error, Error::kStaleRevision);
  context.profile_id = "profile-two";
  EXPECT_EQ(Apply(first.snapshot, context, command).error, Error::kForeignProfile);
}
TEST(OrganizationModel, RestoreFolderDoesNotRevivePreviouslyArchivedChild) {
  auto folder = Execute(Initial(), Create(Action::kCreateFolder, kFolder));
  auto tab = Execute(folder.snapshot, Create(Action::kCreateTab, kTab, kFolder), 2);
  ASSERT_EQ(tab.error, Error::kNone);
  Command archive; archive.action = Action::kArchive; archive.id = kTab;
  auto child_archived = Execute(tab.snapshot, archive, 3);
  archive.id = kFolder;
  auto parent_archived = Execute(child_archived.snapshot, archive, 4);
  ASSERT_EQ(parent_archived.error, Error::kNone);
  archive.action = Action::kRestore;
  auto restored = Execute(parent_archived.snapshot, archive, 5);
  ASSERT_EQ(restored.error, Error::kNone);
  EXPECT_FALSE(restored.snapshot.entries.at(kFolder).archived);
  EXPECT_TRUE(restored.snapshot.entries.at(kTab).archived);
}
TEST(OrganizationModel, LaunchUrlSurvivesNavigationAndUndoPreservesReplay) {
  const auto initial = Initial();
  auto tab = Execute(initial, Create(Action::kCreateTab, kTab));
  Command navigate; navigate.action = Action::kUpdateTabUrl; navigate.id = kTab;
  navigate.url = "https://example.test/next";
  auto changed = Execute(tab.snapshot, navigate, 2);
  ASSERT_EQ(changed.error, Error::kNone);
  EXPECT_NE(changed.snapshot.entries.at(kTab).launch_url,
            changed.snapshot.entries.at(kTab).current_url);
  auto undo = ApplyUndo(changed.snapshot, tab.snapshot,
      {"profile-one", "native-generation", 2, Operation(3)}, kOther);
  ASSERT_EQ(undo.error, Error::kNone);
  EXPECT_EQ(undo.snapshot.revision, 3u);
  EXPECT_EQ(undo.snapshot.replay.size(), 3u);
  EXPECT_EQ(undo.snapshot.entries.at(kTab).current_url,
            tab.snapshot.entries.at(kTab).current_url);
}
TEST(OrganizationModel, PinningATabKeepsThePageItShows) {
  auto tab = Execute(Initial(), Create(Action::kCreateTab, kTab));
  Command navigate; navigate.action = Action::kUpdateTabUrl; navigate.id = kTab;
  navigate.url = "https://example.test/next";
  auto moved_on = Execute(tab.snapshot, navigate, 2);
  ASSERT_EQ(moved_on.error, Error::kNone);
  Command pin; pin.action = Action::kMoveEntry; pin.id = kTab;
  pin.space_id = PinScope(kSpace);
  // Another Mac's pin brings its own address, so only a local pin takes the page.
  Context remote{"profile-one", "native-generation", moved_on.snapshot.revision,
                 Operation(3), Origin::kRemote};
  auto remote_pin = Apply(moved_on.snapshot, remote, pin);
  ASSERT_EQ(remote_pin.error, Error::kNone);
  EXPECT_EQ(remote_pin.snapshot.entries.at(kTab).launch_url, "https://example.test/same");
  auto pinned = Execute(moved_on.snapshot, pin, 3);
  ASSERT_EQ(pinned.error, Error::kNone);
  EXPECT_EQ(pinned.snapshot.entries.at(kTab).launch_url, navigate.url);
  // Reordering or unpinning leaves the pinned address alone.
  navigate.url = "https://example.test/later";
  auto browsed = Execute(pinned.snapshot, navigate, 4);
  ASSERT_EQ(browsed.error, Error::kNone);
  pin.space_id = kSpace;
  auto unpinned = Execute(browsed.snapshot, pin, 5);
  ASSERT_EQ(unpinned.error, Error::kNone);
  EXPECT_EQ(unpinned.snapshot.entries.at(kTab).launch_url, "https://example.test/next");
}
TEST(OrganizationModel, BatchIsOneRevisionAndRefusesWholeInvalidPlan) {
  const auto initial = Initial();
  Context context{"profile-one", "native-generation", 0, Operation(1)};
  std::vector<Command> plan{Create(Action::kCreateFolder, kFolder),
                            Create(Action::kCreateTab, kTab, kFolder)};
  auto result = ApplyBatch(initial, context, plan);
  ASSERT_EQ(result.error, Error::kNone);
  EXPECT_EQ(result.snapshot.revision, 1u);
  EXPECT_EQ(result.snapshot.replay.size(), 1u);
  EXPECT_EQ(ApplyBatch(result.snapshot, context, plan).error, Error::kReplay);
  plan.back().parent_id = kOther;
  EXPECT_EQ(ApplyBatch(initial, context, plan).error, Error::kMissing);
  EXPECT_TRUE(initial.entries.empty());
  EXPECT_EQ(ApplyBatch(result.snapshot, context, plan).error, Error::kOperationConflict);
}
TEST(OrganizationModel, OverflowAndUnknownSchemaRefuseWithoutMutation) {
  Snapshot snapshot = Initial();
  snapshot.revision = std::numeric_limits<uint64_t>::max();
  EXPECT_EQ(Execute(snapshot, Create(Action::kCreateTab, kTab)).error, Error::kOverflow);
  snapshot = Initial(); snapshot.schema_version = kSchemaVersion + 1;
  EXPECT_EQ(Execute(snapshot, Create(Action::kCreateTab, kTab)).error, Error::kInvalid);
}
TEST(OrganizationModel, InvalidParentAndLastSpaceRemovalRefuse) {
  EXPECT_EQ(Execute(Initial(), Create(Action::kCreateTab, kTab, kOther)).error,
            Error::kMissing);
  Command remove; remove.action = Action::kRemoveEmptySpace; remove.id = kSpace;
  EXPECT_EQ(Execute(Initial(), remove).error, Error::kNotEmpty);
}
TEST(OrganizationModel, DissolveFolderPreservesChildrenOrderAndInheritedRetention) {
  auto folder = Execute(Initial(), Create(Action::kCreateFolder, kFolder));
  auto tab = Execute(folder.snapshot, Create(Action::kCreateTab, kTab, kFolder), 2);
  auto other = Execute(tab.snapshot, Create(Action::kCreateTab, kOther, kFolder), 3);
  ASSERT_EQ(other.error, Error::kNone);
  Command retain; retain.action = Action::kSetKeepInSpace; retain.id = kFolder; retain.value = true;
  auto kept = Execute(other.snapshot, retain, 4);
  ASSERT_EQ(kept.error, Error::kNone);
  EXPECT_TRUE(HasRetention(kept.snapshot, kTab));
  Command dissolve; dissolve.action = Action::kDissolveFolder; dissolve.id = kFolder;
  const auto before = OrderedChildren(kept.snapshot, kSpace, kFolder);
  auto dissolved = Execute(kept.snapshot, dissolve, 5);
  ASSERT_EQ(dissolved.error, Error::kNone);
  EXPECT_FALSE(dissolved.snapshot.entries.contains(kFolder));
  EXPECT_EQ(OrderedChildren(dissolved.snapshot, kSpace, ""), before);
  EXPECT_TRUE(dissolved.snapshot.entries.at(kTab).keep_in_space);
  EXPECT_EQ(GetCloseDisposition(dissolved.snapshot.entries.at(kTab)), CloseDisposition::kUnloadView);
  EXPECT_EQ(dissolved.snapshot.entries.at(kTab).current_url, kept.snapshot.entries.at(kTab).current_url);
}
TEST(OrganizationModel, ActivationIsMonotonicAndUndoDoesNotEraseRecentUse) {
  auto created = Execute(Initial(), Create(Action::kCreateTab, kTab));
  Command activity; activity.action = Action::kMarkTabActive; activity.id = kTab; activity.index = 2000;
  auto active = Execute(created.snapshot, activity, 2);
  ASSERT_EQ(active.error, Error::kNone);
  activity.index = 1000;
  auto clock_rollback = Execute(active.snapshot, activity, 3);
  ASSERT_EQ(clock_rollback.error, Error::kNone);
  EXPECT_EQ(clock_rollback.snapshot.entries.at(kTab).last_active_unix_ms, 2000u);
  auto undo = ApplyUndo(clock_rollback.snapshot, created.snapshot,
      {"profile-one", "native-generation", 3, Operation(4)}, kOther);
  ASSERT_EQ(undo.error, Error::kNone);
  EXPECT_EQ(undo.snapshot.entries.at(kTab).last_active_unix_ms, 2000u);
  EXPECT_FALSE(Initial().cleanup_enabled);
  Command policy; policy.action = Action::kSetCleanupPolicy; policy.value = true;
  EXPECT_EQ(Execute(Initial(), policy).error, Error::kInvalid);
  policy.index = 30;
  EXPECT_TRUE(Execute(Initial(), policy).snapshot.cleanup_enabled);
}
TEST(OrganizationModel, CleanupScopeIsExplicitBoundedAndReplayedExactly) {
  auto snapshot = Initial();
  snapshot.spaces.emplace(kOther, Space{kOther, "Work", "", 1});
  Command policy; policy.action = Action::kSetCleanupPolicy;
  policy.value = true; policy.index = 30;
  const auto legacy_fingerprint = Fingerprint(policy);
  policy.space_ids = std::vector<std::string>{kSpace};
  auto scoped = Execute(snapshot, policy);
  ASSERT_EQ(scoped.error, Error::kNone);
  EXPECT_TRUE(scoped.delta.sections_changed);
  EXPECT_TRUE(CleanupIncludesSpace(scoped.snapshot, kSpace));
  EXPECT_FALSE(CleanupIncludesSpace(scoped.snapshot, kOther));
  EXPECT_FALSE(CleanupIncludesSpace(scoped.snapshot, ""));
  const Context original{snapshot.profile_id, "native-generation", 0, Operation(1)};
  EXPECT_EQ(Apply(scoped.snapshot, original, policy).error, Error::kReplay);
  policy.space_ids = std::vector<std::string>{kOther};
  EXPECT_EQ(Apply(scoped.snapshot, original, policy).error, Error::kOperationConflict);
  policy.space_ids.reset();
  EXPECT_EQ(Fingerprint(policy), legacy_fingerprint);
  auto all = Execute(scoped.snapshot, policy, 2);
  ASSERT_EQ(all.error, Error::kNone);
  EXPECT_TRUE(CleanupIncludesSpace(all.snapshot, kOther));
  EXPECT_TRUE(all.delta.sections_changed);
  policy.space_ids = std::vector<std::string>{};
  EXPECT_EQ(Execute(snapshot, policy).error, Error::kInvalid);
  policy.space_ids = std::vector<std::string>{kSpace, kSpace};
  EXPECT_EQ(Execute(snapshot, policy).error, Error::kInvalid);
  policy.space_ids = std::vector<std::string>{kFolder};
  EXPECT_EQ(Execute(snapshot, policy).error, Error::kMissing);
  policy.space_ids = std::vector<std::string>(kMaxSpaces + 1, kSpace);
  EXPECT_EQ(Execute(snapshot, policy).error, Error::kInvalid);
}
TEST(OrganizationModel, RemovingLastSelectedSpaceDisablesInsteadOfWidening) {
  auto snapshot = Initial();
  snapshot.spaces.emplace(kOther, Space{kOther, "Work", "", 1});
  snapshot.cleanup_enabled = true;
  snapshot.cleanup_space_ids = std::vector<std::string>{kOther};
  Command remove; remove.action = Action::kRemoveEmptySpace; remove.id = kOther;
  auto removed = Execute(snapshot, remove);
  ASSERT_EQ(removed.error, Error::kNone);
  ASSERT_TRUE(removed.snapshot.cleanup_space_ids);
  EXPECT_TRUE(removed.snapshot.cleanup_space_ids->empty());
  EXPECT_FALSE(removed.snapshot.cleanup_enabled);
  EXPECT_FALSE(CleanupIncludesSpace(removed.snapshot, kSpace));
  auto undo = ApplyUndo(removed.snapshot, snapshot,
      {snapshot.profile_id, "native-generation", removed.snapshot.revision, Operation(2)}, kFolder);
  ASSERT_EQ(undo.error, Error::kNone);
  EXPECT_EQ(undo.snapshot.cleanup_space_ids, snapshot.cleanup_space_ids);
  EXPECT_TRUE(undo.snapshot.cleanup_enabled);
}
TEST(OrganizationModel, DeleteSpaceKeepsOpenTabsAndDropsItsArchive) {
  auto snapshot = Initial();
  snapshot.spaces.emplace(kOther, Space{kOther, "Work", "", 1});
  auto open = Execute(snapshot, Create(Action::kCreateTab, kTab, "", kOther));
  ASSERT_EQ(open.error, Error::kNone);
  auto archived = Execute(open.snapshot, Create(Action::kCreateTab, kFolder, "", kOther), 2);
  ASSERT_EQ(archived.error, Error::kNone);
  Command archive; archive.action = Action::kArchive; archive.id = kFolder;
  archived = Execute(archived.snapshot, archive, 3);
  ASSERT_EQ(archived.error, Error::kNone);
  Command remove; remove.action = Action::kDeleteSpace; remove.id = kOther;
  // An open tab must leave first: deleting never closes a page.
  EXPECT_EQ(Execute(archived.snapshot, remove, 4).error, Error::kNotEmpty);
  Command move; move.action = Action::kMoveEntry; move.id = kTab;
  move.space_id = kSpace; move.index = std::numeric_limits<uint64_t>::max();
  auto deleted = ApplyBatch(archived.snapshot,
      {snapshot.profile_id, "native-generation", archived.snapshot.revision, Operation(5)},
      {move, remove});
  ASSERT_EQ(deleted.error, Error::kNone);
  EXPECT_FALSE(deleted.snapshot.spaces.contains(kOther));
  EXPECT_EQ(deleted.snapshot.entries.at(kTab).space_id, kSpace);
  EXPECT_FALSE(deleted.snapshot.entries.contains(kFolder));
  EXPECT_EQ(deleted.snapshot.spaces.at(kSpace).order, 0u);
  EXPECT_EQ(Execute(deleted.snapshot, Command{.action = Action::kDeleteSpace, .id = kSpace}, 6).error,
            Error::kNotEmpty);
}
TEST(OrganizationModel, RetirementPreservesDormantProfileAndReactivates) {
  auto created = Execute(Initial(), Create(Action::kCreateTab, kTab));
  ASSERT_EQ(created.error, Error::kNone);
  auto op = base::DictValue().Set("op", "removeSpace").Set("spaceId", kSpace);
  EXPECT_EQ(TranslateOrganizationSyncOp(created.snapshot, op, {kTab}).error, "LAST_SPACE");
  const auto translated = TranslateOrganizationSyncOp(created.snapshot, op, {kTab}, true);
  ASSERT_TRUE(translated.error.empty());
  ASSERT_EQ(translated.commands.size(), 1u);
  // Deleting it here retires it the same way; the menu closes its pages.
  EXPECT_EQ(Execute(created.snapshot, translated.commands.front(), 2).error, Error::kNone);
  Context context{created.snapshot.profile_id, "native-generation", created.snapshot.revision,
                  Operation(2), Origin::kRemote};
  const auto retired = ApplyBatch(created.snapshot, context, translated.commands);
  ASSERT_EQ(retired.error, Error::kNone);
  EXPECT_TRUE(retired.snapshot.spaces.empty());
  EXPECT_TRUE(retired.snapshot.entries.empty());
  EXPECT_EQ(retired.snapshot.profile_id, created.snapshot.profile_id);
  EXPECT_EQ(retired.delta.origin, Origin::kRemote);
  auto encoded = EncodeSnapshot(retired.snapshot);
  auto decoded = DecodeSnapshot(encoded, created.snapshot.profile_id);
  ASSERT_TRUE(decoded.snapshot);
  EXPECT_EQ(*decoded.snapshot, retired.snapshot);
  encoded.Set("schemaVersion", 3);
  EXPECT_FALSE(DecodeSnapshot(encoded, created.snapshot.profile_id).snapshot);
  auto legacy = EncodeSnapshot(created.snapshot);
  legacy.Set("schemaVersion", 3);
  decoded = DecodeSnapshot(legacy, created.snapshot.profile_id);
  ASSERT_TRUE(decoded.snapshot);
  EXPECT_EQ(decoded.snapshot->schema_version, 4u);
  EXPECT_EQ(decoded.snapshot->entries, created.snapshot.entries);
  Command space; space.action = Action::kCreateSpace; space.id = kOther; space.title = "Returned";
  const auto reactivated = Execute(retired.snapshot, space, 3);
  ASSERT_EQ(reactivated.error, Error::kNone);
  EXPECT_TRUE(reactivated.snapshot.spaces.contains(kOther));
}
TEST(OrganizationModel, CleanupScopeCodecPreservesLegacyAndRejectsUnknownState) {
  auto snapshot = Initial();
  auto legacy = EncodeSnapshot(snapshot);
  EXPECT_FALSE(legacy.FindDict("cleanup")->contains("spaceIds"));
  auto decoded_legacy = DecodeSnapshot(legacy, snapshot.profile_id);
  ASSERT_TRUE(decoded_legacy.snapshot);
  EXPECT_FALSE(decoded_legacy.snapshot->cleanup_space_ids);
  snapshot.cleanup_enabled = true;
  snapshot.cleanup_space_ids = std::vector<std::string>{kSpace};
  auto encoded = EncodeSnapshot(snapshot);
  auto decoded = DecodeSnapshot(encoded, snapshot.profile_id);
  ASSERT_TRUE(decoded.snapshot);
  EXPECT_EQ(*decoded.snapshot, snapshot);
  encoded.FindDict("cleanup")->Set("spaceIds", base::ListValue().Append(kOther));
  EXPECT_FALSE(DecodeSnapshot(encoded, snapshot.profile_id).snapshot);
  encoded = EncodeSnapshot(snapshot);
  encoded.FindDict("cleanup")->Set("futureScope", true);
  EXPECT_FALSE(DecodeSnapshot(encoded, snapshot.profile_id).snapshot);
}
TEST(OrganizationModel, CleanupIntervalIsHoursAndReadsSavedDays) {
  auto snapshot = Initial();
  snapshot.cleanup_inactivity_hours = 12;
  auto encoded = EncodeSnapshot(snapshot);
  auto decoded = DecodeSnapshot(encoded, snapshot.profile_id);
  ASSERT_TRUE(decoded.snapshot);
  EXPECT_EQ(decoded.snapshot->cleanup_inactivity_hours, 12u);
  // A policy saved before hours, in days.
  encoded.FindDict("cleanup")->Remove("inactivityHours");
  encoded.FindDict("cleanup")->Set("inactivityDays", "7");
  decoded = DecodeSnapshot(encoded, snapshot.profile_id);
  ASSERT_TRUE(decoded.snapshot);
  EXPECT_EQ(decoded.snapshot->cleanup_inactivity_hours, 168u);
  Command policy; policy.action = Action::kSetCleanupPolicy; policy.value = true;
  policy.index = kMaxCleanupHours + 1;
  EXPECT_EQ(Execute(snapshot, policy).error, Error::kInvalid);
  policy.index = 24;
  auto set = Execute(snapshot, policy);
  ASSERT_EQ(set.error, Error::kNone);
  EXPECT_EQ(set.snapshot.cleanup_inactivity_hours, 24u);
}
TEST(OrganizationModel, TitleMigrationPreservesUnknownAndManualNames) {
  auto created = Execute(Initial(), Create(Action::kCreateTab, kTab));
  ASSERT_EQ(created.error, Error::kNone);
  auto legacy = EncodeSnapshot(created.snapshot);
  legacy.Set("schemaVersion", 1);
  legacy.FindList("entries")->front().GetDict().Remove("titleMode");
  auto decoded = DecodeSnapshot(legacy, created.snapshot.profile_id);
  ASSERT_TRUE(decoded.snapshot);
  EXPECT_EQ(decoded.snapshot->schema_version, kSchemaVersion);
  EXPECT_EQ(decoded.snapshot->entries.at(kTab).title, "Entry");
  EXPECT_EQ(decoded.snapshot->entries.at(kTab).title_mode, TitleMode::kLegacyPreserved);
  Command title; title.action = Action::kUpdateAutomaticTitle; title.id = kTab;
  title.url = created.snapshot.entries.at(kTab).current_url; title.title = "Page title";
  EXPECT_EQ(Execute(*decoded.snapshot, title, 2).error, Error::kInvalid);
  auto rewritten = EncodeSnapshot(*decoded.snapshot);
  EXPECT_EQ(rewritten.FindInt("schemaVersion"), static_cast<int>(kSchemaVersion));
  EXPECT_EQ(*rewritten.FindList("entries")->front().GetDict().FindString("titleMode"), "legacy-preserved");
  rewritten.FindList("entries")->front().GetDict().Set("titleMode", "unknown-future-mode");
  EXPECT_FALSE(DecodeSnapshot(rewritten, created.snapshot.profile_id).snapshot);
  rewritten = EncodeSnapshot(*decoded.snapshot); rewritten.Set("schemaVersion", static_cast<int>(kSchemaVersion + 1));
  EXPECT_FALSE(DecodeSnapshot(rewritten, created.snapshot.profile_id).snapshot);
  legacy.FindList("entries")->front().GetDict().Set("titleMode", "automatic");
  EXPECT_FALSE(DecodeSnapshot(legacy, created.snapshot.profile_id).snapshot);
}
TEST(OrganizationModel, AutomaticTitleRequiresExactUrlAndManualRenameWins) {
  auto create = Create(Action::kCreateTab, kTab);
  const auto prior_fingerprint = Fingerprint(create);
  create.title_mode = TitleMode::kAutomatic;
  EXPECT_NE(Fingerprint(create), prior_fingerprint);
  auto created = Execute(Initial(), create);
  ASSERT_EQ(created.error, Error::kNone);
  Command title; title.action = Action::kUpdateAutomaticTitle; title.id = kTab;
  title.url = "https://example.test/other"; title.title = "New page title";
  EXPECT_EQ(Execute(created.snapshot, title, 2).error, Error::kInvalid);
  title.url = create.url;
  auto updated = Execute(created.snapshot, title, 2);
  ASSERT_EQ(updated.error, Error::kNone);
  EXPECT_EQ(updated.snapshot.entries.at(kTab).title, "New page title");
  Command rename; rename.action = Action::kRenameEntry; rename.id = kTab;
  rename.title = "My permanent label";
  auto named = Execute(updated.snapshot, rename, 3);
  ASSERT_EQ(named.error, Error::kNone);
  EXPECT_EQ(named.snapshot.entries.at(kTab).title_mode, TitleMode::kManual);
  EXPECT_EQ(Execute(named.snapshot, title, 4).error, Error::kInvalid);
  auto roundtrip = DecodeSnapshot(EncodeSnapshot(named.snapshot), named.snapshot.profile_id);
  ASSERT_TRUE(roundtrip.snapshot);
  EXPECT_EQ(*roundtrip.snapshot, named.snapshot);
  create.title_mode.reset();
  EXPECT_EQ(Fingerprint(create), prior_fingerprint);
}
// First restore on a second Mac, from the daemon's planned ops for the default
// group (fixtures/aux-daemon/organization-first-restore-rejected-ops.json): a
// fresh profile with only its seed Space receives Main (replacing the seed, as
// RemoteApply does on a fresh group), nabeta isolated and Sync Lab, then three
// chained pinned tabs in Sync Lab. Each op commits on its own. Through build
// 475 the pins failed Validate: kInvalid, a tab created without a current URL.
TEST(OrganizationModel, RemoteFirstRestorePinsTabsInNewSpace) {
  const std::array<std::pair<std::string, std::string>, 3> kSpaces = {{
      {"88d8085c-70f8-41c8-ac80-6cd2890d6ade", "Main"},
      {"5ef19c00-794d-4184-b2ed-3f3ef2a4728a", "nabeta isolated"},
      {"2c645cbb-885d-463b-9c71-8e2cc10efd26", "Sync Lab"}}};
  const std::string kLab = kSpaces[2].first;
  const std::array<std::string, 3> kPins = {
      "f803ed8d-9047-4853-b63b-918cebab422c",
      "5a36458e-fb9f-4013-8690-e2e283d61e5a",
      "1209862c-c99e-488d-9c45-cf6a4253e5c5"};
  const std::array<std::string, 3> kUrls = {
      "https://example.com/", "https://example.org/", "https://example.net/"};
  Snapshot snapshot = Initial();
  unsigned op = 1;
  const auto apply = [&](const base::DictValue& sync_op, bool replace_seed = false) {
    auto plan = TranslateOrganizationSyncOp(snapshot, sync_op, {});
    EXPECT_TRUE(plan.error.empty()) << plan.error;
    if (replace_seed) {
      Command remove; remove.action = Action::kDeleteSpace; remove.id = kSpace;
      plan.commands.push_back(std::move(remove));
    }
    auto result = ApplyBatch(snapshot,
        {snapshot.profile_id, "native-generation", snapshot.revision,
         Operation(op++), Origin::kRemote}, plan.commands);
    EXPECT_EQ(result.error, Error::kNone) << ErrorName(result.error);
    if (result.error == Error::kNone) snapshot = std::move(result.snapshot);
  };
  for (size_t i = 0; i < kSpaces.size(); ++i) {
    auto space = base::DictValue().Set("op", "upsertSpace").Set("spaceId", kSpaces[i].first)
        .Set("name", kSpaces[i].second).Set("icon", "").Set("mode", "system");
    space.Set("afterSpaceId", i ? base::Value(kSpaces[i - 1].first) : base::Value());
    apply(space, /*replace_seed=*/i == 0);
  }
  ASSERT_EQ(snapshot.spaces.size(), 3u);
  for (size_t i = 0; i < kPins.size(); ++i) {
    auto entry = base::DictValue().Set("op", "upsertEntry").Set("entryId", kPins[i])
        .Set("spaceId", kLab).Set("kind", "tab").Set("pinned", true)
        .Set("keepInSpace", false).Set("title", "Example Domain")
        .Set("titleMode", "automatic").Set("launchUrl", kUrls[i])
        .Set("parentId", base::Value());
    entry.Set("afterId", i ? base::Value(kPins[i - 1]) : base::Value());
    apply(entry);
  }
  ASSERT_EQ(snapshot.entries.size(), 3u);
  for (size_t i = 0; i < kPins.size(); ++i) {
    const auto& pin = snapshot.entries.at(kPins[i]);
    EXPECT_EQ(pin.space_id, PinScope(kLab));
    EXPECT_EQ(pin.order, i);
    EXPECT_EQ(pin.launch_url, kUrls[i]);
    EXPECT_EQ(pin.current_url, kUrls[i]);
  }
  EXPECT_EQ(Validate(snapshot), Error::kNone);
}
TEST(OrganizationModel, RemoteNewFolderLandsWithItsTitleMode) {
  // A live folder is made this way: a new pinned folder named by hand, and a
  // folder from another Mac comes the same way, pinned or not.
  constexpr char kPinnedFolder[] = "3b0f7a52-6a8e-4c3e-9b3c-2f1d8e5a7c41";
  Snapshot snapshot = Initial();
  unsigned op = 1;
  for (const bool pinned : {true, false}) {
    const std::string id = pinned ? kPinnedFolder : kFolder;
    const auto upsert = base::DictValue().Set("op", "upsertEntry").Set("entryId", id)
        .Set("spaceId", kSpace).Set("kind", "folder").Set("pinned", pinned)
        .Set("keepInSpace", true).Set("title", "My pull requests")
        .Set("titleMode", "manual").Set("parentId", base::Value())
        .Set("afterId", base::Value());
    const auto plan = TranslateOrganizationSyncOp(snapshot, upsert, {});
    ASSERT_TRUE(plan.error.empty()) << plan.error;
    auto result = ApplyBatch(snapshot,
        {snapshot.profile_id, "native-generation", snapshot.revision,
         Operation(op++), Origin::kRemote}, plan.commands);
    ASSERT_EQ(result.error, Error::kNone) << ErrorName(result.error);
    snapshot = std::move(result.snapshot);
    const auto& folder = snapshot.entries.at(id);
    EXPECT_EQ(folder.kind, EntryKind::kFolder);
    EXPECT_EQ(folder.space_id, pinned ? PinScope(kSpace) : std::string(kSpace));
    EXPECT_EQ(folder.title, "My pull requests");
    EXPECT_EQ(folder.title_mode, TitleMode::kManual);
    EXPECT_TRUE(IsSyncedEntry(snapshot, folder));
  }
  EXPECT_EQ(Validate(snapshot), Error::kNone);
}

TEST(OrganizationModel, RemoteArchiveKeepsLivePinAsOrdinaryTab) {
  auto created = Execute(Initial(), Create(Action::kCreateTab, kTab, "", PinScope(kSpace)));
  ASSERT_EQ(created.error, Error::kNone);
  auto plan = TranslateOrganizationSyncOp(created.snapshot,
      base::DictValue().Set("op", "removeEntry").Set("entryId", kTab)
          .Set("action", "archive"), {kTab});
  ASSERT_TRUE(plan.error.empty());
  auto result = ApplyBatch(created.snapshot,
      {created.snapshot.profile_id, "native-generation", created.snapshot.revision,
       Operation(2), Origin::kRemote}, plan.commands);
  ASSERT_EQ(result.error, Error::kNone);
  const auto& tab = result.snapshot.entries.at(kTab);
  EXPECT_FALSE(tab.archived);
  EXPECT_EQ(tab.space_id, kSpace);
  EXPECT_FALSE(IsSyncedEntry(result.snapshot, tab));
  EXPECT_EQ(tab.current_url, created.snapshot.entries.at(kTab).current_url);
}
TEST(OrganizationModel, RemoteFolderRemovalExtractsLiveDescendants) {
  auto folder = Execute(Initial(), Create(Action::kCreateFolder, kFolder));
  ASSERT_EQ(folder.error, Error::kNone);
  auto tab = Execute(folder.snapshot, Create(Action::kCreateTab, kTab, kFolder), 2);
  ASSERT_EQ(tab.error, Error::kNone);
  auto plan = TranslateOrganizationSyncOp(tab.snapshot,
      base::DictValue().Set("op", "removeEntry").Set("entryId", kFolder)
          .Set("action", "archive"), {kTab});
  ASSERT_TRUE(plan.error.empty());
  auto result = ApplyBatch(tab.snapshot,
      {tab.snapshot.profile_id, "native-generation", tab.snapshot.revision,
       Operation(3), Origin::kRemote}, plan.commands);
  ASSERT_EQ(result.error, Error::kNone);
  EXPECT_TRUE(result.snapshot.entries.at(kFolder).archived);
  EXPECT_FALSE(result.snapshot.entries.at(kTab).archived);
  EXPECT_TRUE(result.snapshot.entries.at(kTab).parent_id.empty());
  EXPECT_FALSE(IsSyncedEntry(result.snapshot, result.snapshot.entries.at(kTab)));
}
TEST(OrganizationModel, RemoteRenamePreservesLegacyTitleProvenance) {
  auto created = Execute(Initial(), Create(Action::kCreateTab, kTab));
  ASSERT_EQ(created.error, Error::kNone);
  Command rename;
  rename.action = Action::kRenameEntry;
  rename.id = kTab;
  rename.title = "Remote preserved title";
  rename.title_mode = TitleMode::kLegacyPreserved;
  EXPECT_EQ(Execute(created.snapshot, rename, 2).error, Error::kInvalid);
  auto result = Apply(created.snapshot,
      {created.snapshot.profile_id, "native-generation", created.snapshot.revision,
       Operation(2), Origin::kRemote}, rename);
  ASSERT_EQ(result.error, Error::kNone);
  EXPECT_EQ(result.snapshot.entries.at(kTab).title_mode, TitleMode::kLegacyPreserved);
}
// Ids and operations past the two-digit helpers above.
std::string Numbered(char prefix, uint64_t n) {
  std::string hex = "000000000000";
  for (size_t i = hex.size(); i-- > 0 && n; n >>= 4) hex[i] = "0123456789abcdef"[n & 15];
  return std::string(1, prefix) + "0000000-0000-4000-8000-" + hex;
}
constexpr uint64_t kHour = 60 * 60 * 1000;
constexpr uint64_t kStart = 1'800'000'000'000;  // 2027, any fixed clock.
Context At(const Snapshot& snapshot, uint64_t op, uint64_t now) {
  Context context{snapshot.profile_id, "native-generation", snapshot.revision,
                  Numbered('2', op)};
  context.now_unix_ms = now;
  return context;
}
// `count` open tabs, created in one batch.
Snapshot WithTabs(size_t count) {
  std::vector<Command> commands;
  for (size_t i = 0; i < count; ++i)
    commands.push_back(Create(Action::kCreateTab, Numbered('3', i)));
  auto created = ApplyBatch(Initial(), At(Initial(), 0, 0), commands);
  CHECK(created.error == Error::kNone);
  return created.snapshot;
}
Mutation Archive(const Snapshot& snapshot, const std::string& id, uint64_t op, uint64_t now) {
  Command archive; archive.action = Action::kArchive; archive.id = id;
  return Apply(snapshot, At(snapshot, op, now), archive);
}
size_t ArchivedCount(const Snapshot& snapshot) {
  return static_cast<size_t>(std::ranges::count_if(
      snapshot.entries, [](const auto& item) { return item.second.archived; }));
}
TEST(OrganizationModel, ArchivePruningKeepsNewestFiftyOrTheLastDay) {
  // One tab closed an hour, 70 in all: the newest 50 outnumber the last 24 h.
  auto snapshot = WithTabs(70);
  for (uint64_t i = 0; i < 70; ++i) {
    auto archived = Archive(snapshot, Numbered('3', i), i + 1, kStart + i * kHour);
    ASSERT_EQ(archived.error, Error::kNone);
    EXPECT_EQ(archived.snapshot.entries.at(Numbered('3', i)).last_active_unix_ms, kStart + i * kHour);
    snapshot = std::move(archived.snapshot);
  }
  EXPECT_EQ(ArchivedCount(snapshot), kArchivedKeepRows);
  EXPECT_FALSE(snapshot.entries.contains(Numbered('3', 19)));
  EXPECT_TRUE(snapshot.entries.contains(Numbered('3', 20)));
  EXPECT_EQ(Validate(snapshot), Error::kNone);
  // 70 closed within a day all stay, until the day is over.
  snapshot = WithTabs(70);
  for (uint64_t i = 0; i < 70; ++i)
    snapshot = Archive(snapshot, Numbered('3', i), i + 1, kStart + i * 60'000).snapshot;
  EXPECT_EQ(ArchivedCount(snapshot), 70u);
  EXPECT_EQ(PruneArchived(snapshot, kStart + 23 * kHour), 0u);
  EXPECT_EQ(PruneArchived(snapshot, kStart + 26 * kHour), 20u);
  EXPECT_EQ(ArchivedCount(snapshot), kArchivedKeepRows);
  EXPECT_EQ(Validate(snapshot), Error::kNone);
  // No clock (callers outside the service) prunes nothing.
  EXPECT_EQ(PruneArchived(snapshot, 0), 0u);
}
TEST(OrganizationModel, UndoAndRestoreWorkInsideTheWindow) {
  auto snapshot = WithTabs(2);
  const auto before = snapshot;
  auto closed = Archive(snapshot, Numbered('3', 0), 1, kStart);
  ASSERT_EQ(closed.error, Error::kNone);
  auto undone = ApplyUndo(closed.snapshot, before, At(closed.snapshot, 2, kStart + 1000), kOther);
  ASSERT_EQ(undone.error, Error::kNone);
  EXPECT_FALSE(undone.snapshot.entries.at(Numbered('3', 0)).archived);
  Command restore; restore.action = Action::kRestore; restore.id = Numbered('3', 0);
  auto reopened = Apply(closed.snapshot, At(closed.snapshot, 3, kStart + 2 * kHour), restore);
  ASSERT_EQ(reopened.error, Error::kNone);
  EXPECT_FALSE(reopened.snapshot.entries.at(Numbered('3', 0)).archived);
}
TEST(OrganizationModel, ClearWithHistoryDropsArchivedRowsInRange) {
  auto snapshot = WithTabs(3);
  snapshot = Archive(snapshot, Numbered('3', 0), 1, kStart).snapshot;
  snapshot = Archive(snapshot, Numbered('3', 1), 2, kStart + 2 * kHour).snapshot;
  auto last_hour = ApplyArchiveClear(snapshot, At(snapshot, 3, 0), kStart + kHour,
                                     std::numeric_limits<uint64_t>::max());
  ASSERT_EQ(last_hour.error, Error::kNone);
  EXPECT_TRUE(last_hour.snapshot.entries.contains(Numbered('3', 0)));
  EXPECT_FALSE(last_hour.snapshot.entries.contains(Numbered('3', 1)));
  auto all = ApplyArchiveClear(last_hour.snapshot, At(last_hour.snapshot, 4, 0), 0,
                               std::numeric_limits<uint64_t>::max());
  ASSERT_EQ(all.error, Error::kNone);
  EXPECT_EQ(ArchivedCount(all.snapshot), 0u);
  EXPECT_TRUE(all.snapshot.entries.contains(Numbered('3', 2)));
  EXPECT_EQ(ApplyArchiveClear(all.snapshot, At(all.snapshot, 5, 0), 0,
                              std::numeric_limits<uint64_t>::max()).error, Error::kMissing);
}
TEST(OrganizationModel, FiveThousandArchivedRowsLoadAndPrune) {
  Snapshot snapshot = Initial();
  auto add = [&](const std::string& id, EntryKind kind, std::string parent,
                 uint64_t order, uint64_t op, uint64_t time) {
    Entry entry;
    entry.id = id; entry.kind = kind; entry.space_id = kSpace;
    entry.parent_id = std::move(parent); entry.order = order;
    entry.archived = true; entry.archive_operation_id = Numbered('2', op);
    entry.last_active_unix_ms = time;
    if (kind == EntryKind::kTab) {
      entry.title = "Closed"; entry.launch_url = entry.current_url = "https://example.test/closed";
    }
    snapshot.entries.emplace(id, std::move(entry));
  };
  for (uint64_t i = 0; i < 5000; ++i)
    add(Numbered('3', i), EntryKind::kTab, "", i, i, kStart + i * 1000);
  // A folder with no recorded time holding a child closed recently: the
  // folder goes, so the child can't stay behind.
  add(kFolder, EntryKind::kFolder, "", 5000, 9000, 0);
  add(kTab, EntryKind::kTab, kFolder, 0, 9001, kStart + 4999 * 1000);
  ASSERT_EQ(Validate(snapshot), Error::kNone);
  auto decoded = DecodeSnapshot(EncodeSnapshot(snapshot), snapshot.profile_id);
  ASSERT_TRUE(decoded.snapshot);
  auto& loaded = *decoded.snapshot;
  EXPECT_EQ(ArchivedCount(loaded), 5002u);
  EXPECT_EQ(PruneArchived(loaded, kStart + 72 * kHour), 5002u - kArchivedKeepRows + 1);
  EXPECT_EQ(Validate(loaded), Error::kNone);
  EXPECT_FALSE(loaded.entries.contains(kFolder));
  EXPECT_FALSE(loaded.entries.contains(kTab));
  EXPECT_TRUE(loaded.entries.contains(Numbered('3', 4999)));
  EXPECT_FALSE(loaded.entries.contains(Numbered('3', 4950)));
  EXPECT_TRUE(DecodeSnapshot(EncodeSnapshot(loaded), loaded.profile_id).snapshot);
}
// NC-23: Undo of a close brings that tab back, never rows retention pruned.
TEST(OrganizationModel, UndoOfAnArchiveDoesNotRestorePrunedRows) {
  auto snapshot = WithTabs(52);
  for (uint64_t i = 0; i < 51; ++i)
    snapshot = Archive(snapshot, Numbered('3', i), i + 1, kStart + i * kHour).snapshot;
  ASSERT_FALSE(snapshot.entries.contains(Numbered('3', 0)));
  const auto before = snapshot;
  const uint64_t now = kStart + 51 * kHour;
  auto closed = Archive(before, Numbered('3', 51), 52, now);
  ASSERT_EQ(closed.error, Error::kNone);
  ASSERT_FALSE(closed.snapshot.entries.contains(Numbered('3', 1)));
  auto undone = ApplyUndo(closed.snapshot, before, At(closed.snapshot, 53, now + 1000), kOther);
  ASSERT_EQ(undone.error, Error::kNone);
  EXPECT_FALSE(undone.snapshot.entries.at(Numbered('3', 51)).archived);
  EXPECT_FALSE(undone.snapshot.entries.contains(Numbered('3', 1)));
  EXPECT_EQ(Validate(undone.snapshot), Error::kNone);
}

// SM-38: the persistence machine and the sequences that wedged pins and
// Spaces for a session (NC-04 blocked forever, NC-05 admission never retried).
TEST(OrganizationModel, BookmarkFolderJournalReplaysMoveAndUndo) {
  auto folder = Execute(Initial(), Create(Action::kCreateFolder, kFolder));
  ASSERT_EQ(folder.error, Error::kNone);
  Command child = Create(Action::kCreateTab, kTab);
  child.parent_id = kFolder;
  auto created = Execute(folder.snapshot, child, 2);
  ASSERT_EQ(created.error, Error::kNone);

  const auto context = At(created.snapshot, 3, 0);
  auto moving = PrepareBookmarkFolderMove(created.snapshot, context, kFolder,
                                          kOther, 2);
  ASSERT_EQ(moving.error, Error::kNone);
  ASSERT_TRUE(moving.snapshot.bookmark_folder_move);
  const auto move = *moving.snapshot.bookmark_folder_move;
  EXPECT_EQ(moving.snapshot.entries.at(kFolder).archive_operation_id,
            move.operation_id);
  EXPECT_EQ(moving.snapshot.entries.at(kTab).archive_operation_id,
            move.operation_id);
  EXPECT_EQ(PrepareBookmarkFolderMove(moving.snapshot, context, kFolder,
                                      kOther, 2).error,
            Error::kReplay);

  auto loaded = DecodeSnapshot(EncodeSnapshot(moving.snapshot),
                               created.snapshot.profile_id);
  ASSERT_TRUE(loaded.snapshot) << loaded.error;
  EXPECT_EQ(*loaded.snapshot, moving.snapshot);
  Command early_restore;
  early_restore.action = Action::kRestore;
  early_restore.id = kFolder;
  EXPECT_EQ(Execute(*loaded.snapshot, early_restore, 4).error, Error::kBusy);
  auto ready = FinishBookmarkFolderMove(*loaded.snapshot, At(*loaded.snapshot, 4, 0),
                                        move, true);
  ASSERT_EQ(ready.error, Error::kNone);
  EXPECT_FALSE(ready.snapshot.bookmark_folder_move);
  EXPECT_TRUE(ready.snapshot.entries.at(kFolder).archived);

  auto undoing = PrepareBookmarkFolderUndo(ready.snapshot, At(ready.snapshot, 5, 0),
                                          move, Operation(15));
  ASSERT_EQ(undoing.error, Error::kNone);
  loaded = DecodeSnapshot(EncodeSnapshot(undoing.snapshot),
                          created.snapshot.profile_id);
  ASSERT_TRUE(loaded.snapshot) << loaded.error;
  EXPECT_EQ(*loaded.snapshot, undoing.snapshot);
  const auto undo = *loaded.snapshot->bookmark_folder_move;
  EXPECT_EQ(undo.phase, BookmarkFolderMovePhase::kRemoveCopies);
  auto undone = FinishBookmarkFolderMove(*loaded.snapshot,
                                         At(*loaded.snapshot, 6, 0), undo, true);
  ASSERT_EQ(undone.error, Error::kNone);
  EXPECT_FALSE(undone.snapshot.bookmark_folder_move);
  EXPECT_FALSE(undone.snapshot.entries.at(kFolder).archived);
  EXPECT_FALSE(undone.snapshot.entries.at(kTab).archived);
}

TEST(OrganizationModel, FailedBookmarkFolderMoveCanRetryAfterRename) {
  auto folder = Execute(Initial(), Create(Action::kCreateFolder, kFolder));
  ASSERT_EQ(folder.error, Error::kNone);

  auto stale = At(folder.snapshot, 2, 0);
  --stale.expected_revision;
  EXPECT_EQ(PrepareBookmarkFolderMove(folder.snapshot, stale, kFolder,
                                      kOther, 0).error,
            Error::kStaleRevision);
  auto moving = PrepareBookmarkFolderMove(folder.snapshot,
                                          At(folder.snapshot, 2, 0),
                                          kFolder, kOther, 0);
  ASSERT_EQ(moving.error, Error::kNone);
  ASSERT_TRUE(moving.snapshot.bookmark_folder_move);
  const auto move = *moving.snapshot.bookmark_folder_move;
  auto failed = FinishBookmarkFolderMove(moving.snapshot,
                                          At(moving.snapshot, 3, 0), move,
                                          false);
  ASSERT_EQ(failed.error, Error::kNone);
  EXPECT_FALSE(failed.snapshot.bookmark_folder_move);
  EXPECT_FALSE(failed.snapshot.entries.at(kFolder).archived);

  Command rename;
  rename.action = Action::kRenameEntry;
  rename.id = kFolder;
  rename.title = "Renamed since the first attempt";
  auto renamed = Execute(failed.snapshot, rename, 4);
  ASSERT_EQ(renamed.error, Error::kNone);
  auto retried = PrepareBookmarkFolderMove(renamed.snapshot,
                                           At(renamed.snapshot, 5, 0),
                                           kFolder, kOther, 0);
  ASSERT_EQ(retried.error, Error::kNone);
  EXPECT_NE(retried.snapshot.bookmark_folder_move->operation_id,
            move.operation_id);
}

TEST(OrganizationPersistence, TransitionTableAndReconcile) {
  using P = PersistenceMachine::Phase;
  using E = PersistenceMachine::Event;
  EXPECT_EQ(PersistenceMachine::Next(P::kLoading, E::kLoaded), P::kReady);
  EXPECT_EQ(PersistenceMachine::Next(P::kLoading, E::kAdmissionRefused), P::kAwaitingAdmission);
  EXPECT_EQ(PersistenceMachine::Next(P::kLoading, E::kLoadFailed), P::kFailed);
  EXPECT_EQ(PersistenceMachine::Next(P::kReady, E::kWriteUncertain), P::kBlocked);
  EXPECT_EQ(PersistenceMachine::Next(P::kBlocked, E::kReconcile), P::kLoading);
  EXPECT_EQ(PersistenceMachine::Next(P::kAwaitingAdmission, E::kReconcile), P::kLoading);
  EXPECT_EQ(PersistenceMachine::Next(P::kFailed, E::kReconcile), P::kLoading);
  EXPECT_EQ(PersistenceMachine::Next(P::kBlocked, E::kShutdown), P::kShutdown);
  EXPECT_FALSE(PersistenceMachine::Next(P::kBlocked, E::kLoaded));
  EXPECT_FALSE(PersistenceMachine::Next(P::kReady, E::kLoaded));
  EXPECT_FALSE(PersistenceMachine::Next(P::kFailed, E::kWriteUncertain));
  EXPECT_FALSE(PersistenceMachine::Next(P::kShutdown, E::kReconcile));
  PersistenceMachine machine;
  for (auto event : {E::kAdmissionRefused, E::kReconcile, E::kLoaded, E::kWriteUncertain,
                     E::kReconcile, E::kLoaded})
    EXPECT_TRUE(machine.Transition(event));
  EXPECT_EQ(machine.phase(), P::kReady);
}

class OutcomeStorage final : public OrganizationStorage {
 public:
  explicit OutcomeStorage(WriteOutcome outcome) : outcome_(outcome) {}
  bool IsCurrentOwner(std::string_view, std::string_view) const override { return true; }
  void Commit(std::unique_ptr<Snapshot> snapshot, std::string profile_id,
              std::string generation, uint64_t,
              uint64_t new_revision, base::OnceCallback<void(WriteReceipt)> done) override {
    std::move(done).Run({outcome_, std::move(profile_id), std::move(generation),
                         new_revision, outcome_ == WriteOutcome::kCommitted
                                           ? std::move(snapshot) : nullptr});
  }

 private:
  const WriteOutcome outcome_;
};

// An uncertain write blocks the model and says so through its settled
// signal, which is what the profile service reconciles on.
TEST(OrganizationPersistence, UncertainWriteBlocksAndSettles) {
  OrganizationService service(Initial(), "native-generation",
                              std::make_unique<OutcomeStorage>(WriteOutcome::kUncertain));
  int settled = 0;
  auto subscription = service.ObserveSettled(base::BindLambdaForTesting([&] { ++settled; }));
  std::optional<CommitResult> result;
  service.Execute({"profile-one", "native-generation", 0, Operation(1)},
                  Create(Action::kCreateTab, kTab),
                  base::BindLambdaForTesting([&](CommitResult value) { result = value; }));
  ASSERT_TRUE(result);
  EXPECT_EQ(result->error, Error::kStorageUncertain);
  EXPECT_TRUE(service.blocked());
  EXPECT_FALSE(service.pending());
  EXPECT_EQ(settled, 1);
  // A refused write established nothing was written: it does not block.
  OrganizationService refused(Initial(), "native-generation",
                              std::make_unique<OutcomeStorage>(WriteOutcome::kRefused));
  refused.Execute({"profile-one", "native-generation", 0, Operation(2)},
                  Create(Action::kCreateTab, kTab),
                  base::BindLambdaForTesting([&](CommitResult value) { result = value; }));
  EXPECT_EQ(result->error, Error::kStorageRefused);
  EXPECT_FALSE(refused.blocked());
}

class DeferredStorage final : public OrganizationStorage {
 public:
  bool IsCurrentOwner(std::string_view, std::string_view) const override {
    return true;
  }

  void Commit(std::unique_ptr<Snapshot> snapshot, std::string profile_id,
              std::string generation, uint64_t, uint64_t new_revision,
              base::OnceCallback<void(WriteReceipt)> done) override {
    CHECK(!done_);
    proposed_ = {WriteOutcome::kCommitted, std::move(profile_id),
                 std::move(generation), new_revision, std::move(snapshot)};
    done_ = std::move(done);
  }

  void Complete(WriteOutcome outcome) {
    CHECK(done_);
    proposed_.outcome = outcome;
    if (outcome != WriteOutcome::kCommitted) {
      proposed_.committed.reset();
    }
    std::move(done_).Run(std::move(proposed_));
  }

 private:
  WriteReceipt proposed_;
  base::OnceCallback<void(WriteReceipt)> done_;
};

TEST(OrganizationPersistence, PendingSnapshotStaysHiddenAndUndoSurvivesRefusal) {
  auto storage = std::make_unique<DeferredStorage>();
  auto* deferred = storage.get();
  OrganizationService service(Initial(), "native-generation", std::move(storage));
  const Snapshot& current = service.snapshot();
  std::optional<CommitResult> result;
  const auto execute = [&](unsigned operation, Command command) {
    result.reset();
    service.Execute({"profile-one", "native-generation", current.revision,
                     Operation(operation)},
                    std::move(command),
                    base::BindLambdaForTesting(
                        [&](CommitResult value) { result = std::move(value); }));
    EXPECT_TRUE(service.pending());
    EXPECT_FALSE(result);
  };

  execute(1, Create(Action::kCreateTab, kTab));
  EXPECT_FALSE(current.entries.contains(kTab));
  deferred->Complete(WriteOutcome::kCommitted);
  ASSERT_TRUE(result);
  ASSERT_EQ(result->error, Error::kNone);
  ASSERT_TRUE(current.entries.contains(kTab));
  ASSERT_FALSE(result->undo_token.empty());
  const std::string undo = result->undo_token;
  const std::string title = current.entries.at(kTab).title;

  Command rename;
  rename.action = Action::kRenameEntry;
  rename.id = kTab;
  rename.title = "Rejected name";
  execute(2, std::move(rename));
  EXPECT_EQ(current.entries.at(kTab).title, title);
  deferred->Complete(WriteOutcome::kRefused);
  ASSERT_TRUE(result);
  EXPECT_EQ(result->error, Error::kStorageRefused);
  EXPECT_EQ(current.entries.at(kTab).title, title);
  EXPECT_EQ(service.LastUndoToken(), undo);

  result.reset();
  service.Undo({"profile-one", "native-generation", current.revision,
                Operation(3)},
               undo, base::BindLambdaForTesting(
                         [&](CommitResult value) { result = std::move(value); }));
  EXPECT_TRUE(service.pending());
  EXPECT_TRUE(current.entries.contains(kTab));
  deferred->Complete(WriteOutcome::kCommitted);
  ASSERT_TRUE(result);
  EXPECT_EQ(result->error, Error::kNone);
  EXPECT_FALSE(current.entries.contains(kTab));
}

TEST(OrganizationPersistence, TabMetadataSharesOneWriteAndPreservesUndo) {
  auto tab = Create(Action::kCreateTab, kTab);
  tab.title_mode = TitleMode::kAutomatic;
  auto created = Execute(Initial(), std::move(tab));
  ASSERT_EQ(created.error, Error::kNone);
  auto storage = std::make_unique<DeferredStorage>();
  auto* deferred = storage.get();
  OrganizationService service(std::move(created.snapshot), "native-generation",
                              std::move(storage));
  const auto& snapshot = service.snapshot();
  std::optional<CommitResult> result;
  const auto reply = [&] {
    result.reset();
    return base::BindLambdaForTesting(
        [&](CommitResult value) { result = std::move(value); });
  };
  const auto context = [&](unsigned operation) {
    return Context{snapshot.profile_id, "native-generation", snapshot.revision,
                   Operation(operation)};
  };

  Command keep;
  keep.action = Action::kSetKeepInSpace;
  keep.id = kTab;
  keep.value = true;
  service.Execute(context(2), std::move(keep), reply());
  deferred->Complete(WriteOutcome::kCommitted);
  ASSERT_TRUE(result);
  ASSERT_EQ(result->error, Error::kNone);
  const auto undo = result->undo_token;
  ASSERT_FALSE(undo.empty());
  const auto prior_revision = snapshot.revision;
  const auto previous_activity = snapshot.entries.at(kTab).last_active_unix_ms;

  Command title;
  title.action = Action::kUpdateAutomaticTitle;
  title.id = kTab;
  title.url = snapshot.entries.at(kTab).current_url;
  title.title = "Current document title";
  Command activity;
  activity.action = Action::kMarkTabActive;
  activity.id = kTab;
  activity.index = previous_activity + 1;

  service.RecordTabMetadata(context(3), {title, activity}, reply());
  ASSERT_TRUE(service.pending());
  EXPECT_FALSE(result);
  EXPECT_EQ(snapshot.entries.at(kTab).title, "Entry");
  EXPECT_EQ(snapshot.entries.at(kTab).last_active_unix_ms, previous_activity);
  deferred->Complete(WriteOutcome::kCommitted);
  ASSERT_TRUE(result);
  ASSERT_EQ(result->error, Error::kNone);
  EXPECT_EQ(snapshot.revision, prior_revision + 1);
  EXPECT_EQ(snapshot.entries.at(kTab).title, title.title);
  EXPECT_EQ(snapshot.entries.at(kTab).last_active_unix_ms, activity.index);
  EXPECT_EQ(result->undo_token, undo);

  service.Undo(context(4), undo, reply());
  ASSERT_TRUE(service.pending());
  deferred->Complete(WriteOutcome::kCommitted);
  ASSERT_TRUE(result);
  ASSERT_EQ(result->error, Error::kNone);
  EXPECT_FALSE(snapshot.entries.at(kTab).keep_in_space);
  EXPECT_EQ(snapshot.entries.at(kTab).title, title.title);
  EXPECT_EQ(snapshot.entries.at(kTab).last_active_unix_ms, activity.index);
}

// NCR-8: storage that refuses before writing does not block the model, so
// the model counts the refusals for the profile service to reload on.
class ScriptedStorage final : public OrganizationStorage {
 public:
  explicit ScriptedStorage(std::vector<WriteOutcome> outcomes) : outcomes_(std::move(outcomes)) {}
  bool IsCurrentOwner(std::string_view, std::string_view) const override { return true; }
  void Commit(std::unique_ptr<Snapshot> snapshot, std::string profile_id,
              std::string generation, uint64_t,
              uint64_t new_revision, base::OnceCallback<void(WriteReceipt)> done) override {
    const auto outcome = outcomes_.at(next_++);
    std::move(done).Run({outcome, std::move(profile_id), std::move(generation),
                         new_revision, outcome == WriteOutcome::kCommitted
                                           ? std::move(snapshot) : nullptr});
  }

 private:
  const std::vector<WriteOutcome> outcomes_;
  size_t next_ = 0;
};
TEST(OrganizationPersistence, ConsecutiveRefusalsAreCountedUntilAWriteLands) {
  OrganizationService service(Initial(), "native-generation",
      std::make_unique<ScriptedStorage>(std::vector<WriteOutcome>{
          WriteOutcome::kRefused, WriteOutcome::kRefused, WriteOutcome::kCommitted,
          WriteOutcome::kRefused}));
  const auto write = [&](unsigned op, const char* id) {
    std::optional<CommitResult> result;
    service.Execute({"profile-one", "native-generation", service.snapshot().revision, Operation(op)},
                    Create(Action::kCreateTab, id),
                    base::BindLambdaForTesting([&](CommitResult value) { result = value; }));
    return result->error;
  };
  EXPECT_EQ(service.consecutive_storage_refusals(), 0);
  EXPECT_EQ(write(1, kTab), Error::kStorageRefused);
  EXPECT_EQ(service.consecutive_storage_refusals(), 1);
  EXPECT_LT(service.consecutive_storage_refusals(), kRefusedWritesBeforeReload);
  EXPECT_EQ(write(2, kTab), Error::kStorageRefused);
  EXPECT_GE(service.consecutive_storage_refusals(), kRefusedWritesBeforeReload);
  EXPECT_FALSE(service.blocked());
  EXPECT_EQ(write(3, kTab), Error::kNone);
  EXPECT_EQ(service.consecutive_storage_refusals(), 0);
  EXPECT_EQ(write(4, kFolder), Error::kStorageRefused);
  EXPECT_EQ(service.consecutive_storage_refusals(), 1);
}

// NCR-9: a file that cannot be decoded is renamed beside itself, whole.
TEST(OrganizationPersistence, UndecodableFileIsSetAsideWithItsBytes) {
  base::ScopedTempDir folder;
  ASSERT_TRUE(folder.CreateUniqueTempDir());
  const auto path = folder.GetPath().AppendASCII("Aux Organization.json");
  ASSERT_TRUE(base::WriteFile(path, "{ not json"));
  const auto when = base::Time::FromMillisecondsSinceUnixEpoch(1794000000123);
  EXPECT_FALSE(OrganizationFileWasSetAside(path));
  const auto aside = SetAsideUndecodableOrganizationFile(path, when);
  EXPECT_TRUE(OrganizationFileWasSetAside(path));
  EXPECT_EQ(aside.BaseName().value(), "Aux Organization.corrupt-1794000000123.json");
  EXPECT_FALSE(base::PathExists(path));
  std::string kept;
  ASSERT_TRUE(base::ReadFileToString(aside, &kept));
  EXPECT_EQ(kept, "{ not json");
  // A second one in the same millisecond never replaces the first.
  ASSERT_TRUE(base::WriteFile(path, "other"));
  EXPECT_TRUE(SetAsideUndecodableOrganizationFile(path, when).empty());
  EXPECT_TRUE(base::PathExists(path));
  // Nothing to set aside.
  EXPECT_TRUE(SetAsideUndecodableOrganizationFile(
      folder.GetPath().AppendASCII("absent.json"), when).empty());
}

// NCR-9: optional fields a newer build added survive a read and a rewrite by
// this one, on the snapshot, a Space and an entry.
TEST(OrganizationCodec, UnknownOptionalFieldsAreCarriedThrough) {
  auto created = Execute(Initial(), Create(Action::kCreateTab, kTab));
  ASSERT_EQ(created.error, Error::kNone);
  auto encoded = EncodeSnapshot(created.snapshot);
  encoded.Set("futureTop", base::DictValue().Set("a", 1));
  encoded.FindList("spaces")->front().GetDict().Set("futureColor", "teal");
  encoded.FindList("entries")->front().GetDict().Set("futureBadge", base::ListValue().Append(true));
  auto decoded = DecodeSnapshot(encoded, created.snapshot.profile_id);
  ASSERT_TRUE(decoded.snapshot) << decoded.error;
  EXPECT_EQ(decoded.snapshot->entries.at(kTab).unknown.size(), 1u);
  EXPECT_EQ(EncodeSnapshot(*decoded.snapshot), encoded);
  // A change by this build keeps them.
  Command rename; rename.action = Action::kRenameEntry; rename.id = kTab; rename.title = "Renamed";
  auto renamed = Execute(*decoded.snapshot, rename, 2);
  ASSERT_EQ(renamed.error, Error::kNone);
  const auto rewritten = EncodeSnapshot(renamed.snapshot);
  EXPECT_EQ(*rewritten.FindDict("futureTop")->FindInt("a"), 1);
  EXPECT_EQ(*rewritten.FindList("spaces")->front().GetDict().FindString("futureColor"), "teal");
  const auto& row = rewritten.FindList("entries")->front().GetDict();
  EXPECT_EQ(*row.FindString("title"), "Renamed");
  EXPECT_TRUE(row.FindList("futureBadge")->front().GetBool());
}

// A profile started again after its file was set aside keeps its mark through
// the codec and every later change, for sync to read.
TEST(OrganizationCodec, ResetIdSurvivesTheCodecAndLaterChanges) {
  auto snapshot = Initial();
  EXPECT_FALSE(EncodeSnapshot(snapshot).contains("resetId"));
  snapshot.reset_id = Operation(7);
  auto changed = Execute(snapshot, Create(Action::kCreateTab, kTab));
  ASSERT_EQ(changed.error, Error::kNone);
  auto encoded = EncodeSnapshot(changed.snapshot);
  auto decoded = DecodeSnapshot(encoded, snapshot.profile_id);
  ASSERT_TRUE(decoded.snapshot) << decoded.error;
  EXPECT_EQ(decoded.snapshot->reset_id, Operation(7));
  encoded.Set("resetId", "not-an-id");
  EXPECT_FALSE(DecodeSnapshot(encoded, snapshot.profile_id).snapshot);
}

// NCR-9: what is set aside and what is left alone.
TEST(OrganizationCodec, DamageIsToldFromANewerBuildsFile) {
  const auto snapshot = Initial();
  auto newer = EncodeSnapshot(snapshot);
  newer.Set("schemaVersion", static_cast<int>(kSchemaVersion) + 1);
  auto result = DecodeSnapshot(newer, snapshot.profile_id);
  EXPECT_FALSE(result.snapshot);
  EXPECT_TRUE(result.not_damaged);
  result = DecodeSnapshot(EncodeSnapshot(snapshot), "another-profile");
  EXPECT_FALSE(result.snapshot);
  EXPECT_TRUE(result.not_damaged);
  auto many = EncodeSnapshot(snapshot);
  for (size_t i = 0; i <= kMaxUnknownFields; ++i) many.Set("future" + std::to_string(i), true);
  result = DecodeSnapshot(many, snapshot.profile_id);
  EXPECT_FALSE(result.snapshot);
  EXPECT_TRUE(result.not_damaged);
  auto damaged = EncodeSnapshot(snapshot);
  damaged.Remove("revision");
  result = DecodeSnapshot(damaged, snapshot.profile_id);
  EXPECT_FALSE(result.snapshot);
  EXPECT_FALSE(result.not_damaged);
  damaged = EncodeSnapshot(snapshot);
  damaged.FindList("spaces")->front().GetDict().Set("order", "7");
  result = DecodeSnapshot(damaged, snapshot.profile_id);
  EXPECT_FALSE(result.snapshot);
  EXPECT_FALSE(result.not_damaged);
}

// NCR-19: removing a Space with more open records than a batch holds
// commands is still one small batch.
TEST(OrganizationModel, RemoteSpaceRemovalMovesAnyNumberOfRecords) {
  auto snapshot = Initial();
  snapshot.spaces.emplace(kOther, Space{kOther, "Other", "", 1});
  const auto id = [](unsigned n) {
    std::string text = std::to_string(n);
    return "20000000-0000-4000-8000-" + std::string(12 - text.size(), '0') + text;
  };
  const unsigned count = 700;
  for (unsigned i = 0; i < count; ++i) {
    Entry entry;
    entry.id = id(i + 1); entry.space_id = kOther; entry.title = "T";
    entry.launch_url = entry.current_url = "https://example.test/";
    // Not in id order, so the move has to follow `order`.
    entry.order = count - 1 - i;
    snapshot.entries.emplace(entry.id, entry);
  }
  // A folder with a child, an archived top-level row, a pin, and a tab
  // already in the Space that takes them.
  Entry folder; folder.id = kFolder; folder.kind = EntryKind::kFolder; folder.space_id = kOther;
  folder.title = "F"; folder.title_mode = TitleMode::kManual; folder.order = count;
  snapshot.entries.emplace(kFolder, folder);
  Entry child; child.id = kTab; child.space_id = kOther; child.parent_id = kFolder;
  child.launch_url = child.current_url = "https://example.test/child";
  snapshot.entries.emplace(kTab, child);
  Entry archived; archived.id = id(9001); archived.space_id = kOther; archived.archived = true;
  archived.archive_operation_id = Operation(90);
  archived.launch_url = archived.current_url = "https://example.test/closed";
  snapshot.entries.emplace(archived.id, archived);
  Entry pin; pin.id = id(9002); pin.space_id = PinScope(kOther);
  pin.launch_url = pin.current_url = "https://example.test/pin";
  snapshot.entries.emplace(pin.id, pin);
  Entry resident; resident.id = id(9003); resident.space_id = kSpace;
  resident.launch_url = resident.current_url = "https://example.test/here";
  snapshot.entries.emplace(resident.id, resident);
  ASSERT_EQ(Validate(snapshot), Error::kNone);

  auto op = base::DictValue().Set("op", "removeSpace").Set("spaceId", kOther);
  const auto translated = TranslateOrganizationSyncOp(snapshot, op, {});
  ASSERT_TRUE(translated.error.empty());
  ASSERT_EQ(translated.commands.size(), 2u);
  EXPECT_EQ(translated.commands.front().action, Action::kMoveSpaceEntries);
  Context context{snapshot.profile_id, "native-generation", snapshot.revision, Operation(1),
                  Origin::kRemote};
  const auto removed = ApplyBatch(snapshot, context, translated.commands);
  ASSERT_EQ(removed.error, Error::kNone);
  EXPECT_FALSE(removed.snapshot.spaces.contains(kOther));
  const auto moved = OrderedChildren(removed.snapshot, kSpace, "");
  ASSERT_EQ(moved.size(), count + 2u);
  EXPECT_EQ(moved.front(), resident.id);
  EXPECT_EQ(moved[1], id(count));
  EXPECT_EQ(moved[count], id(1));
  EXPECT_EQ(moved.back(), kFolder);
  EXPECT_EQ(removed.snapshot.entries.at(kTab).space_id, kSpace);
  EXPECT_EQ(removed.snapshot.entries.at(kTab).parent_id, kFolder);
  EXPECT_FALSE(removed.snapshot.entries.contains(archived.id));
  EXPECT_EQ(removed.snapshot.entries.at(pin.id).space_id, PinScope(kSpace));

  // The same result as one move per record gives, where that still fits.
  auto small = snapshot;
  for (unsigned i = 100; i < count; ++i) small.entries.erase(id(i + 1));
  uint64_t dense = 0;
  for (const auto& entry_id : OrderedChildren(small, kOther, ""))
    small.entries.at(entry_id).order = dense++;
  ASSERT_EQ(Validate(small), Error::kNone);
  std::vector<Command> each;
  for (const auto& entry_id : OrderedChildren(small, kOther, "")) {
    Command move; move.action = Action::kMoveEntry; move.id = entry_id;
    move.space_id = kSpace; move.index = std::numeric_limits<uint64_t>::max();
    each.push_back(move);
  }
  Command remove; remove.action = Action::kDeleteSpace; remove.id = kOther;
  each.push_back(remove);
  const auto one_by_one = ApplyBatch(small, context, each);
  ASSERT_EQ(one_by_one.error, Error::kNone);
  const auto at_once = ApplyBatch(small, context,
      TranslateOrganizationSyncOp(small, op, {}).commands);
  ASSERT_EQ(at_once.error, Error::kNone);
  EXPECT_EQ(at_once.snapshot.entries, one_by_one.snapshot.entries);
  EXPECT_EQ(at_once.snapshot.spaces, one_by_one.snapshot.spaces);

  Command self; self.action = Action::kMoveSpaceEntries; self.id = kOther; self.space_id = kOther;
  EXPECT_EQ(Execute(snapshot, self).error, Error::kInvalid);
  self.id = id(9999);
  EXPECT_EQ(Execute(snapshot, self).error, Error::kMissing);
}

// NCR-20: a batch validates its result once; a state that is only wrong in
// the middle no longer refuses it, and a wrong result still does.
TEST(OrganizationModel, BatchValidatesItsResult) {
  auto created = Execute(Initial(), Create(Action::kCreateTab, kTab));
  ASSERT_EQ(created.error, Error::kNone);
  Command blank; blank.action = Action::kRenameSpace; blank.id = kSpace; blank.title = "";
  Command named = blank; named.title = "Named";
  Context context{created.snapshot.profile_id, "native-generation", created.snapshot.revision,
                  Operation(2)};
  EXPECT_EQ(ApplyBatch(created.snapshot, context, {blank}).error, Error::kInvalid);
  const auto fixed = ApplyBatch(created.snapshot, context, {blank, named});
  ASSERT_EQ(fixed.error, Error::kNone);
  EXPECT_EQ(fixed.snapshot.spaces.at(kSpace).name, "Named");
  EXPECT_EQ(fixed.snapshot.revision, created.snapshot.revision + 1);
}

TEST(OrganizationModel, MetadataFastPathMatchesFullValidateAndDiffAtScale) {
  Snapshot base = Initial();
  base.spaces.emplace(kOther, Space{kOther, "Work", "", 1});
  std::vector<std::string> folders;
  std::vector<std::string> tabs;
  uint64_t top_order = 0;
  for (unsigned f = 0; f < 10; ++f) {
    Entry folder;
    folder.id = Numbered('4', f + 1);
    folder.kind = EntryKind::kFolder;
    folder.space_id = f < 5 ? kSpace : kOther;
    folder.title = "Folder " + std::to_string(f);
    folder.title_mode = TitleMode::kManual;
    folder.order = f < 5 ? top_order++ : (f - 5);
    base.entries.emplace(folder.id, folder);
    folders.push_back(folder.id);
  }
  uint64_t main_root_order = 5;
  uint64_t pin_order = 0;
  for (unsigned i = 0; i < 490; ++i) {
    Entry tab;
    tab.id = Numbered('5', i + 1);
    tab.kind = EntryKind::kTab;
    if (i < 20) {
      tab.space_id = PinScope(kSpace);
      tab.order = pin_order++;
    } else if (i < 220) {
      const unsigned folder_idx = (i - 20) % 10;
      tab.space_id = folder_idx < 5 ? kSpace : kOther;
      tab.parent_id = folders[folder_idx];
      tab.order = (i - 20) / 10;
    } else {
      tab.space_id = kSpace;
      tab.order = main_root_order++;
    }
    tab.title = "Tab " + std::to_string(i);
    tab.launch_url = tab.current_url = "https://example.test/" + std::to_string(i);
    tab.title_mode = i % 3 == 0 ? TitleMode::kAutomatic
                   : i % 3 == 1 ? TitleMode::kManual
                                : TitleMode::kLegacyPreserved;
    tab.last_active_unix_ms = 5000 + i;
    base.entries.emplace(tab.id, tab);
    tabs.push_back(tab.id);
  }
  ASSERT_EQ(base.entries.size(), 500u);
  ASSERT_EQ(Validate(base), Error::kNone);

  auto full_diff = [](const Snapshot& before, const Snapshot& after,
                      const std::string& op, Origin origin) {
    Delta expected{before.revision, after.revision, op, {}, {}, false};
    for (const auto& [id, space] : before.spaces) {
      auto it = after.spaces.find(id);
      if (it == after.spaces.end() || it->second != space)
        expected.changed_spaces.push_back(id);
    }
    for (const auto& [id, space] : after.spaces) {
      if (!before.spaces.contains(id)) expected.changed_spaces.push_back(id);
    }
    for (const auto& [id, entry] : before.entries) {
      auto it = after.entries.find(id);
      if (it == after.entries.end() || it->second != entry)
        expected.changed_entries.push_back(id);
    }
    for (const auto& [id, entry] : after.entries) {
      if (!before.entries.contains(id)) expected.changed_entries.push_back(id);
    }
    expected.sections_changed =
        before.bookmarks_collapsed != after.bookmarks_collapsed ||
        before.pins_collapsed != after.pins_collapsed ||
        before.cleanup_enabled != after.cleanup_enabled ||
        before.cleanup_inactivity_hours != after.cleanup_inactivity_hours ||
        before.cleanup_space_ids != after.cleanup_space_ids;
    expected.activity_only = expected.changed_spaces.empty() &&
        !expected.sections_changed && !expected.changed_entries.empty() &&
        std::ranges::all_of(expected.changed_entries, [&](const std::string& id) {
          Entry same = after.entries.at(id);
          same.last_active_unix_ms = before.entries.at(id).last_active_unix_ms;
          return same == before.entries.at(id);
        });
    expected.origin = origin;
    return expected;
  };
  auto check_delta = [](const Delta& a, const Delta& b) {
    EXPECT_EQ(a.from_revision, b.from_revision);
    EXPECT_EQ(a.to_revision, b.to_revision);
    EXPECT_EQ(a.operation_id, b.operation_id);
    EXPECT_EQ(a.changed_spaces, b.changed_spaces);
    EXPECT_EQ(a.changed_entries, b.changed_entries);
    EXPECT_EQ(a.sections_changed, b.sections_changed);
    EXPECT_EQ(a.activity_only, b.activity_only);
    EXPECT_EQ(a.origin, b.origin);
  };

  // Pairwise differential checks: single command and batch, Apply vs ApplyValidated,
  // and full Validate + full diff on every resulting snapshot.
  unsigned op = 100;
  auto verify_batch = [&](const Snapshot& current, Origin origin,
                          const std::vector<Command>& cmds,
                          Error expected_error, bool expected_activity_only) {
    Context ctx{current.profile_id, "native-generation", current.revision,
                Numbered('6', op++), origin};
    Mutation via_apply = cmds.size() == 1 ? Apply(current, ctx, cmds[0])
                                          : ApplyBatch(current, ctx, cmds);
    Mutation via_validated = cmds.size() == 1
                                 ? ApplyValidated(current, ctx, cmds[0])
                                 : ApplyBatchValidated(current, ctx, cmds);
    EXPECT_EQ(via_apply.error, expected_error);
    EXPECT_EQ(via_validated.error, expected_error);
    if (expected_error != Error::kNone) return current;
    EXPECT_EQ(via_apply.snapshot, via_validated.snapshot);
    check_delta(via_apply.delta, via_validated.delta);
    EXPECT_EQ(Validate(via_apply.snapshot), Error::kNone);
    // Append a no-op non-metadata command (kSetBookmarksCollapsed with same value)
    // to force the full Validate+Difference path and assert exact parity of
    // snapshot entries/spaces and delta semantics.
    const Delta expected = full_diff(current, via_apply.snapshot,
                                     ctx.operation_id, origin);
    check_delta(via_apply.delta, expected);
    EXPECT_EQ(via_apply.delta.activity_only, expected_activity_only);
    return via_apply.snapshot;
  };

  Snapshot cur = base;
  // 1. kMarkTabActive (activity_only = true)
  Command act; act.action = Action::kMarkTabActive; act.id = tabs[30]; act.index = 900000;
  cur = verify_batch(cur, Origin::kLocal, {act}, Error::kNone, true);

  // 2. Clock rollback kMarkTabActive (no-op: changed_entries empty, activity_only = false)
  Command old_act = act; old_act.index = 100;
  cur = verify_batch(cur, Origin::kLocal, {old_act}, Error::kNone, false);

  // 3. Mixed kMarkTabActive + no-op kUpdateAutomaticTitle (activity_only = true)
  Command same_title; same_title.action = Action::kUpdateAutomaticTitle;
  same_title.id = tabs[30]; same_title.url = cur.entries.at(tabs[30]).current_url;
  same_title.title = cur.entries.at(tabs[30]).title;
  Command act2 = act; act2.id = tabs[33]; act2.index = 900001;
  cur = verify_batch(cur, Origin::kLocal, {same_title, act2}, Error::kNone, true);

  // 4. All 7 in-place metadata actions in one batch (activity_only = false)
  Command upd_title = same_title; upd_title.title = "Fresh page title";
  Command upd_url; upd_url.action = Action::kUpdateTabUrl; upd_url.id = tabs[31];
  upd_url.url = "https://example.test/navigated";
  Command rename; rename.action = Action::kRenameEntry; rename.id = tabs[32];
  rename.title = "User label";
  Command keep; keep.action = Action::kSetKeepInSpace; keep.id = tabs[34]; keep.value = true;
  Command collapse; collapse.action = Action::kSetFolderCollapsed;
  collapse.id = folders[0]; collapse.value = true;
  Command icon; icon.action = Action::kSetFolderIcon;
  icon.id = folders[1]; icon.icon = "\xF0\x9F\x93\x9A";
  Command act3 = act; act3.id = tabs[35]; act3.index = 900002;
  cur = verify_batch(cur, Origin::kLocal,
                     {upd_title, upd_url, rename, keep, collapse, icon, act3},
                     Error::kNone, false);

  // 5. Remote kUpdateTabUrl + kRenameEntry preserving legacy provenance
  Command rem_url; rem_url.action = Action::kUpdateTabUrl; rem_url.id = tabs[36];
  rem_url.url = "https://example.test/remote-launch";
  Command rem_ren; rem_ren.action = Action::kRenameEntry; rem_ren.id = tabs[37];
  rem_ren.title = "Remote name"; rem_ren.title_mode = TitleMode::kLegacyPreserved;
  cur = verify_batch(cur, Origin::kRemote, {rem_url, rem_ren}, Error::kNone, false);

  // 6. Invalid final metadata result still rejected identically (empty URL on tab)
  Command bad_url; bad_url.action = Action::kUpdateTabUrl; bad_url.id = tabs[31]; bad_url.url = "";
  verify_batch(cur, Origin::kLocal, {bad_url}, Error::kInvalid, false);

  // 7. Intermediate invalid metadata fixed later in the same batch succeeds
  Command fix_url = bad_url; fix_url.url = "https://example.test/fixed";
  cur = verify_batch(cur, Origin::kLocal, {bad_url, fix_url}, Error::kNone, false);

  // 8. Pre-existing corruption in `current` is still caught by Apply/ApplyBatch
  Snapshot corrupted = cur;
  corrupted.entries.at(tabs[40]).order = 9999;
  Context bad_ctx{corrupted.profile_id, "native-generation", corrupted.revision,
                  Numbered('6', op++)};
  EXPECT_EQ(Apply(corrupted, bad_ctx, act).error, Error::kInvalid);
  EXPECT_EQ(ApplyBatch(corrupted, bad_ctx, {act}).error, Error::kInvalid);
}
// Tidy counts loose tabs by record. Its eligibility is the
// record alone: every loose tab of the Space counts, whatever its page is
// doing; a folder's tab, a pin, an archived tab, another Space's tab, a folder
// and a record whose shared address change is not shown yet do not.
TEST(OrganizationModel, TidyFilesEveryLooseTabOfTheSpace) {
  Snapshot snapshot = Initial();
  const std::string other_space = "00000000-0000-4000-8000-0000000000ff";
  snapshot.spaces.emplace(other_space, Space{other_space, "Other", "", 1});
  const auto add = [&](std::string id, EntryKind kind, std::string space,
                       std::string parent = "", bool archived = false) {
    Entry entry;
    entry.id = id; entry.kind = kind; entry.space_id = std::move(space);
    entry.parent_id = std::move(parent); entry.archived = archived;
    entry.current_url = "https://example.test/" + id;
    snapshot.entries.emplace(std::move(id), std::move(entry));
  };
  std::vector<std::string> loose;
  for (int i = 0; i < 5; ++i) {
    loose.push_back("loose-" + base::NumberToString(i));
    add(loose.back(), EntryKind::kTab, kSpace);
  }
  // A tab the person keeps in the Space is still loose: retention is about
  // archiving, and filing keeps it in the Space.
  snapshot.entries.at(loose[4]).keep_in_space = true;
  add(kFolder, EntryKind::kFolder, kSpace);
  add("filed", EntryKind::kTab, kSpace, kFolder);
  add("pin", EntryKind::kTab, PinScope(kSpace));
  add("archived", EntryKind::kTab, kSpace, "", true);
  add("elsewhere", EntryKind::kTab, other_space);

  size_t fileable = 0;
  for (const auto& [id, entry] : snapshot.entries)
    if (IsTidyFileable(snapshot, id, kSpace, false)) ++fileable;
  EXPECT_EQ(fileable, loose.size());
  for (const auto& id : loose) EXPECT_TRUE(IsTidyFileable(snapshot, id, kSpace, false)) << id;
  for (const char* id : {kFolder, "filed", "pin", "archived", "elsewhere", "missing"})
    EXPECT_FALSE(IsTidyFileable(snapshot, id, kSpace, false)) << id;
  EXPECT_TRUE(IsTidyFileable(snapshot, "elsewhere", other_space, false));
  EXPECT_FALSE(IsTidyFileable(snapshot, loose[0], kSpace, true));
}

TEST(OrganizationModel, EvictSpaceRemovesEntriesAndPinsWithoutRehoming) {
  Snapshot base = Initial();
  const std::string work = "00000000-0000-4000-8000-000000000102";
  const std::string side = "00000000-0000-4000-8000-000000000103";
  const std::string work_pin = "00000000-0000-4000-8000-000000000201";
  const std::string work_folder = "00000000-0000-4000-8000-000000000202";
  const std::string work_tab = "00000000-0000-4000-8000-000000000203";
  const std::string work_archived = "00000000-0000-4000-8000-000000000204";
  const std::string personal_pin = "00000000-0000-4000-8000-000000000205";
  const std::string side_tab = "00000000-0000-4000-8000-000000000206";

  // Single-Space eviction must fail with kNotEmpty.
  {
    Command evict_only;
    evict_only.action = Action::kEvictSpace;
    evict_only.id = kSpace;
    Context ctx{base.profile_id, "gen", base.revision,
                "00000000-0000-4000-8000-000000000301"};
    EXPECT_EQ(Apply(base, ctx, evict_only).error, Error::kNotEmpty);
  }

  // Create Work and Side Spaces, populate pins, folders, tabs, archived tab,
  // and include Work in cleanup_space_ids.
  auto make_space = [](std::string id, std::string title) {
    Command c;
    c.action = Action::kCreateSpace;
    c.id = std::move(id);
    c.title = std::move(title);
    return c;
  };
  auto make_tab = [](std::string id, std::string space, std::string parent,
                     std::string url) {
    Command c;
    c.action = Action::kCreateTab;
    c.id = std::move(id);
    c.space_id = std::move(space);
    c.parent_id = std::move(parent);
    c.title = "Tab";
    c.url = std::move(url);
    return c;
  };
  Command mk_folder;
  mk_folder.action = Action::kCreateFolder;
  mk_folder.id = work_folder;
  mk_folder.space_id = work;
  mk_folder.title = "Work Folder";

  Command archive_work;
  archive_work.action = Action::kArchive;
  archive_work.id = work_archived;

  Command cleanup;
  cleanup.action = Action::kSetCleanupPolicy;
  cleanup.value = true;
  cleanup.index = 24;
  cleanup.space_ids = std::vector<std::string>{kSpace, work};

  const auto setup = ApplyBatch(
      base,
      Context{base.profile_id, "gen", base.revision,
              "00000000-0000-4000-8000-000000000302"},
      {make_space(work, "Work"), make_space(side, "Side"),
       make_tab(work_pin, PinScope(work), "", "https://work.example/pin"),
       mk_folder,
       make_tab(work_tab, work, work_folder, "https://work.example/tab"),
       make_tab(work_archived, work, "", "https://work.example/old"),
       archive_work,
       make_tab(personal_pin, PinScope(kSpace), "", "https://home.example/pin"),
       make_tab(side_tab, side, "", "https://side.example/tab"),
       cleanup});
  ASSERT_EQ(setup.error, Error::kNone);

  // Missing Space fails with kMissing.
  {
    Command missing;
    missing.action = Action::kEvictSpace;
    missing.id = "00000000-0000-4000-8000-000000009999";
    Context ctx{setup.snapshot.profile_id, "gen", setup.snapshot.revision,
                "00000000-0000-4000-8000-000000000303"};
    EXPECT_EQ(Apply(setup.snapshot, ctx, missing).error, Error::kMissing);
  }

  // Evict Work: removes Work + all its pins/folders/tabs/archived rows without
  // rehoming pins into Personal or Side, normalizes Space orders, and strips
  // Work from cleanup_space_ids.
  Command evict;
  evict.action = Action::kEvictSpace;
  evict.id = work;
  const Context evict_ctx{setup.snapshot.profile_id, "gen",
                          setup.snapshot.revision,
                          "00000000-0000-4000-8000-000000000304"};
  const auto evicted = Apply(setup.snapshot, evict_ctx, evict);
  ASSERT_EQ(evicted.error, Error::kNone);
  EXPECT_EQ(Validate(evicted.snapshot), Error::kNone);
  EXPECT_FALSE(evicted.snapshot.spaces.contains(work));
  ASSERT_EQ(evicted.snapshot.spaces.size(), 2u);
  EXPECT_EQ(evicted.snapshot.spaces.at(kSpace).order, 0u);
  EXPECT_EQ(evicted.snapshot.spaces.at(side).order, 1u);
  EXPECT_FALSE(evicted.snapshot.entries.contains(work_pin));
  EXPECT_FALSE(evicted.snapshot.entries.contains(work_folder));
  EXPECT_FALSE(evicted.snapshot.entries.contains(work_tab));
  EXPECT_FALSE(evicted.snapshot.entries.contains(work_archived));
  EXPECT_TRUE(evicted.snapshot.entries.contains(personal_pin));
  EXPECT_TRUE(evicted.snapshot.entries.contains(side_tab));
  EXPECT_EQ(evicted.snapshot.entries.at(personal_pin).space_id, PinScope(kSpace));
  ASSERT_TRUE(evicted.snapshot.cleanup_space_ids.has_value());
  EXPECT_EQ(*evicted.snapshot.cleanup_space_ids, std::vector<std::string>{kSpace});

  // Replay returns kReplay; Undo cleanly restores Work and all its entries/pins.
  EXPECT_EQ(Apply(evicted.snapshot, evict_ctx, evict).error, Error::kReplay);
  const auto undone = ApplyUndo(
      evicted.snapshot, setup.snapshot,
      Context{evicted.snapshot.profile_id, "gen", evicted.snapshot.revision,
              "00000000-0000-4000-8000-000000000305"},
      evict_ctx.operation_id);
  ASSERT_EQ(undone.error, Error::kNone);
  EXPECT_EQ(Validate(undone.snapshot), Error::kNone);
  EXPECT_TRUE(undone.snapshot.spaces.contains(work));
  EXPECT_TRUE(undone.snapshot.entries.contains(work_pin));
  EXPECT_EQ(undone.snapshot.entries.at(work_pin).space_id, PinScope(work));
  EXPECT_TRUE(undone.snapshot.entries.contains(work_folder));
  EXPECT_TRUE(undone.snapshot.entries.contains(work_tab));
}

TEST(OrganizationModelTest, CreateFolderInEmptySpaceCommitsCleanly) {
  Snapshot base = Initial();
  constexpr char kEmptySpace[] = "00000000-0000-4000-8000-000000000401";
  constexpr char kEmptyFolder[] = "00000000-0000-4000-8000-000000000402";
  Command make_space;
  make_space.action = Action::kCreateSpace;
  make_space.id = kEmptySpace;
  make_space.title = "Empty";
  const auto with_space = Execute(base, make_space, 1);
  ASSERT_EQ(with_space.error, Error::kNone);

  Command mk_folder;
  mk_folder.action = Action::kCreateFolder;
  mk_folder.id = kEmptyFolder;
  mk_folder.space_id = kEmptySpace;
  mk_folder.title = "New Folder";
  const auto with_folder = Execute(with_space.snapshot, mk_folder, 2);
  ASSERT_EQ(with_folder.error, Error::kNone);
  EXPECT_EQ(Validate(with_folder.snapshot), Error::kNone);
  ASSERT_TRUE(with_folder.snapshot.entries.contains(kEmptyFolder));
  EXPECT_EQ(with_folder.snapshot.entries.at(kEmptyFolder).kind,
            EntryKind::kFolder);
  EXPECT_EQ(with_folder.snapshot.entries.at(kEmptyFolder).space_id,
            kEmptySpace);
}

TEST(OrganizationModelTest, ImportFolderTreePreservesHierarchyIconsOpenStateAndSync) {
  Snapshot base = Initial();
  constexpr char kExistingA[] = "00000000-0000-4000-8000-000000000501";
  constexpr char kExistingB[] = "00000000-0000-4000-8000-000000000502";
  constexpr char kRootFolder[] = "00000000-0000-4000-8000-000000000503";
  constexpr char kTab1[] = "00000000-0000-4000-8000-000000000504";
  constexpr char kSubFolder[] = "00000000-0000-4000-8000-000000000505";
  constexpr char kSubTab[] = "00000000-0000-4000-8000-000000000506";
  constexpr char kEmptySub[] = "00000000-0000-4000-8000-000000000507";

  auto existing_a = Create(Action::kCreateTab, kExistingA);
  existing_a.index = 0;
  auto existing_b = Create(Action::kCreateTab, kExistingB);
  existing_b.index = 1;
  const auto setup = ApplyBatch(
      base,
      Context{base.profile_id, "gen", base.revision,
              "00000000-0000-4000-8000-000000000510"},
      {std::move(existing_a), std::move(existing_b)});
  ASSERT_EQ(setup.error, Error::kNone);

  // Import between ExistingA (0) and ExistingB (1): root collapsed, nested sub
  // expanded with custom icon, plus an empty nested folder.
  std::vector<ImportedNode> nodes = {
      {kRootFolder, EntryKind::kFolder, 0, "Dev", "", "glyph:code", true},
      {kTab1, EntryKind::kTab, 0, "Docs", "https://docs.example.test/", "", false},
      {kSubFolder, EntryKind::kFolder, 0, "API", "", "\xF0\x9F\x9A\x80", false},
      {kSubTab, EntryKind::kTab, 2, "Ref", "https://api.example.test/ref", "", false},
      {kEmptySub, EntryKind::kFolder, 0, "Empty", "", "", true},
  };
  const Context import_ctx{setup.snapshot.profile_id, "gen",
                           setup.snapshot.revision,
                           "00000000-0000-4000-8000-000000000511"};
  const auto imported = ApplyImportFolderTree(setup.snapshot, import_ctx,
                                              kSpace, "", /*destination_index=*/1,
                                              nodes);
  ASSERT_EQ(imported.error, Error::kNone);
  EXPECT_EQ(Validate(imported.snapshot), Error::kNone);

  // Top-level order: ExistingA, Dev, ExistingB.
  EXPECT_EQ(OrderedChildren(imported.snapshot, kSpace, ""),
            (std::vector<std::string>{kExistingA, kRootFolder, kExistingB}));
  EXPECT_EQ(OrderedChildren(imported.snapshot, kSpace, kRootFolder),
            (std::vector<std::string>{kTab1, kSubFolder, kEmptySub}));
  EXPECT_EQ(OrderedChildren(imported.snapshot, kSpace, kSubFolder),
            (std::vector<std::string>{kSubTab}));
  EXPECT_TRUE(OrderedChildren(imported.snapshot, kSpace, kEmptySub).empty());

  const auto& root = imported.snapshot.entries.at(kRootFolder);
  EXPECT_EQ(root.title, "Dev");
  EXPECT_EQ(root.icon, "glyph:code");
  EXPECT_TRUE(root.collapsed);
  EXPECT_EQ(root.title_mode, TitleMode::kLegacyPreserved);

  const auto& sub = imported.snapshot.entries.at(kSubFolder);
  EXPECT_EQ(sub.icon, "\xF0\x9F\x9A\x80");
  EXPECT_FALSE(sub.collapsed);

  const auto& tab = imported.snapshot.entries.at(kSubTab);
  EXPECT_EQ(tab.launch_url, "https://api.example.test/ref");
  EXPECT_EQ(tab.current_url, "https://api.example.test/ref");
  EXPECT_EQ(tab.title_mode, TitleMode::kLegacyPreserved);

  // Sync consistency: every imported folder and tab inside it is synced.
  for (const char* id : {kRootFolder, kTab1, kSubFolder, kSubTab, kEmptySub}) {
    EXPECT_TRUE(IsSyncedEntry(imported.snapshot, imported.snapshot.entries.at(id)))
        << id;
  }

  // Replay idempotency & JSON persistence round-trip (schema stays v4).
  EXPECT_EQ(ApplyImportFolderTree(imported.snapshot, import_ctx, kSpace, "", 1,
                                  nodes)
                .error,
            Error::kReplay);
  const auto decoded = DecodeSnapshot(EncodeSnapshot(imported.snapshot),
                                      imported.snapshot.profile_id);
  ASSERT_TRUE(decoded.snapshot.has_value());
  EXPECT_EQ(*decoded.snapshot, imported.snapshot);

  // Dropping into an existing folder nests cleanly.
  constexpr char kNestedImport[] = "00000000-0000-4000-8000-000000000508";
  const Context nest_ctx{imported.snapshot.profile_id, "gen",
                         imported.snapshot.revision,
                         "00000000-0000-4000-8000-000000000512"};
  const auto nested = ApplyImportFolderTree(
      imported.snapshot, nest_ctx, kSpace, kRootFolder, 0,
      {{kNestedImport, EntryKind::kFolder, 0, "Nested", "", "", false}});
  ASSERT_EQ(nested.error, Error::kNone);
  EXPECT_EQ(OrderedChildren(nested.snapshot, kSpace, kRootFolder).front(),
            kNestedImport);
}

TEST(OrganizationModelTest, ImportFolderTreeAllowsLargeFoldersAndValidatesBounds) {
  Snapshot base = Initial();
  // > 512 nodes must succeed (no artificial batch cap).
  std::vector<ImportedNode> large;
  large.push_back({"00000000-0000-4000-8000-000000000600", EntryKind::kFolder,
                   0, "Huge", "", "", true});
  for (int i = 1; i <= 600; ++i) {
    large.push_back({Numbered('7', i), EntryKind::kTab, 0,
                     "Item " + base::NumberToString(i),
                     "https://example.test/" + base::NumberToString(i), "",
                     false});
  }
  const auto imported = ApplyImportFolderTree(
      base, Context{base.profile_id, "gen", base.revision, Operation(50)},
      kSpace, "", 0, large);
  ASSERT_EQ(imported.error, Error::kNone);
  EXPECT_EQ(imported.snapshot.entries.size(), 601u);

  // Pin scope, remote origin, empty node list, and non-folder root are rejected.
  EXPECT_EQ(ApplyImportFolderTree(
                base, Context{base.profile_id, "gen", base.revision, Operation(51)},
                PinScope(kSpace), "", 0, large)
                .error,
            Error::kInvalid);
  Context remote{base.profile_id, "gen", base.revision, Operation(52)};
  remote.origin = Origin::kRemote;
  EXPECT_EQ(ApplyImportFolderTree(base, remote, kSpace, "", 0, large).error,
            Error::kInvalid);
  EXPECT_EQ(ApplyImportFolderTree(
                base, Context{base.profile_id, "gen", base.revision, Operation(53)},
                kSpace, "", 0, {})
                .error,
            Error::kInvalid);
  // Multi-node import whose root is a tab (tabs cannot parent children) fails,
  // while a single-tab import (for single bookmark URLs) succeeds cleanly.
  EXPECT_EQ(ApplyImportFolderTree(
                base, Context{base.profile_id, "gen", base.revision, Operation(54)},
                kSpace, "", 0,
                {{Numbered('8', 1), EntryKind::kTab, 0, "Tab",
                  "https://example.test/", "", false},
                 {Numbered('8', 2), EntryKind::kTab, 0, "Child",
                  "https://child.example.test/", "", false}})
                .error,
            Error::kInvalid);
  const auto single_tab = ApplyImportFolderTree(
      base, Context{base.profile_id, "gen", base.revision, Operation(56)},
      kSpace, "", 0,
      {{Numbered('8', 1), EntryKind::kTab, 0, "Bookmark URL",
        "https://bookmark.example.test/", "", false}});
  ASSERT_EQ(single_tab.error, Error::kNone);
  EXPECT_EQ(Validate(single_tab.snapshot), Error::kNone);
  ASSERT_TRUE(single_tab.snapshot.entries.contains(Numbered('8', 1)));
  EXPECT_EQ(single_tab.snapshot.entries.at(Numbered('8', 1)).kind,
            EntryKind::kTab);
  EXPECT_EQ(single_tab.snapshot.entries.at(Numbered('8', 1)).current_url,
            "https://bookmark.example.test/");
  EXPECT_FALSE(IsSyncedEntry(single_tab.snapshot,
                             single_tab.snapshot.entries.at(Numbered('8', 1))));

  // A single tab imported into a Tabs folder IS synced (matches product contract).
  const auto folder_setup = ApplyImportFolderTree(
      base, Context{base.profile_id, "gen", base.revision, Operation(57)},
      kSpace, "", 0,
      {{Numbered('8', 3), EntryKind::kFolder, 0, "Work", "", "", false}});
  ASSERT_EQ(folder_setup.error, Error::kNone);
  const auto tab_in_folder = ApplyImportFolderTree(
      folder_setup.snapshot,
      Context{folder_setup.snapshot.profile_id, "gen",
              folder_setup.snapshot.revision, Operation(58)},
      kSpace, Numbered('8', 3), 0,
      {{Numbered('8', 4), EntryKind::kTab, 0, "Nested URL",
        "https://nested.example.test/", "", false}});
  ASSERT_EQ(tab_in_folder.error, Error::kNone);
  EXPECT_TRUE(IsSyncedEntry(
      tab_in_folder.snapshot,
      tab_in_folder.snapshot.entries.at(Numbered('8', 4))));

  // Exceeding kMaxDepth returns kDepth.
  std::vector<ImportedNode> deep;
  for (size_t i = 0; i <= kMaxDepth; ++i) {
    deep.push_back({Numbered('9', static_cast<int>(i + 1)), EntryKind::kFolder,
                    i == 0 ? 0 : i - 1, "D", "", "", false});
  }
  EXPECT_EQ(ApplyImportFolderTree(
                base, Context{base.profile_id, "gen", base.revision, Operation(55)},
                kSpace, "", 0, deep)
                .error,
            Error::kDepth);
}

TEST(OrganizationPersistence, ServiceImportFolderTreeAndCoordinatedUndo) {
  OrganizationService service(
      Initial(), "native-generation",
      std::make_unique<OutcomeStorage>(WriteOutcome::kCommitted));

  // Invalid URL in imported tab is rejected before commit.
  std::optional<CommitResult> bad_result;
  service.ExecuteImportFolderTree(
      {"profile-one", "native-generation", 0, Operation(60)}, kSpace, "", 0,
      {{"00000000-0000-4000-8000-000000000701", EntryKind::kFolder, 0, "Dev",
        "", "", false},
       {"00000000-0000-4000-8000-000000000702", EntryKind::kTab, 0, "Bad",
        "not a valid url", "", false}},
      /*track_bookmark_import_undo=*/true,
      base::BindLambdaForTesting([&](CommitResult r) { bad_result = r; }));
  ASSERT_TRUE(bad_result);
  EXPECT_EQ(bad_result->error, Error::kInvalid);
  EXPECT_EQ(service.snapshot().revision, 0u);

  // Valid import commits and routes Undo through the bookmark import undo handler.
  const std::string import_op = Operation(61);
  std::string undo_called_op;
  service.SetBookmarkFolderImportUndoHandler(base::BindLambdaForTesting(
      [&](Context ctx, std::string token, std::string op_id,
          OrganizationService::Reply reply) {
        undo_called_op = op_id;
        service.FinishBookmarkImportUndo(std::move(ctx), std::move(token),
                                         std::move(reply));
      }));

  std::optional<CommitResult> ok_result;
  service.ExecuteImportFolderTree(
      {"profile-one", "native-generation", 0, import_op}, kSpace, "", 0,
      {{"00000000-0000-4000-8000-000000000701", EntryKind::kFolder, 0, "Dev",
        "", "glyph:folder", true},
       {"00000000-0000-4000-8000-000000000702", EntryKind::kTab, 0, "GH",
        "https://github.com/", "", false}},
      /*track_bookmark_import_undo=*/true,
      base::BindLambdaForTesting([&](CommitResult r) { ok_result = r; }));
  ASSERT_TRUE(ok_result);
  ASSERT_EQ(ok_result->error, Error::kNone);
  EXPECT_FALSE(ok_result->undo_token.empty());
  EXPECT_EQ(service.LastUndoToken(), ok_result->undo_token);
  EXPECT_EQ(service.snapshot().entries.size(), 2u);

  std::optional<CommitResult> undo_result;
  service.Undo({"profile-one", "native-generation", service.snapshot().revision,
                Operation(62)},
               ok_result->undo_token,
               base::BindLambdaForTesting([&](CommitResult r) {
                 undo_result = r;
               }));
  ASSERT_TRUE(undo_result);
  EXPECT_EQ(undo_result->error, Error::kNone);
  EXPECT_EQ(undo_called_op, import_op);
  EXPECT_TRUE(service.snapshot().entries.empty());
}
}  // namespace
}  // namespace aux::organization
