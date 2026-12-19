// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/organization/organization_sync_inbox.h"
#include "base/check.h"
#include "base/files/scoped_temp_dir.h"
int main() {
  namespace org = aux::organization;
  base::ScopedTempDir directory;
  CHECK(directory.CreateUniqueTempDir());
  const auto path = directory.GetPath().AppendASCII("Aux Organization Sync Inbox.json");
  auto inbox = org::ReadOrganizationSyncInbox(path);
  CHECK(inbox);
  base::ListValue ops;
  auto operation = [](const char* object, const char* receipt) {
    return base::DictValue().Set("object", object).Set("receipt", receipt)
        .Set("op", base::DictValue().Set("op", "upsertEntry"));
  };
  org::CoalesceOrganizationSyncOperation(ops, operation("parent", "first"));
  org::CoalesceOrganizationSyncOperation(ops, operation("child", "second"));
  auto changed = operation("parent", "newest");
  changed.FindDict("op")->Set("title", "Edited");
  org::CoalesceOrganizationSyncOperation(ops, std::move(changed));
  CHECK_EQ(ops.size(), 2u);
  CHECK_EQ(*ops.front().GetDict().FindString("receipt"), "newest");
  inbox->FindDict("groups")->Set("Profile 2", base::DictValue().Set("binding", "synthetic:7").Set("ops", std::move(ops)));
  CHECK(org::WriteOrganizationSyncInbox(path, *inbox));
  CHECK_EQ(*org::ReadOrganizationSyncInbox(path), *inbox);
  // A failed replacement must leave the acknowledged file unchanged.
  CHECK(!org::WriteOrganizationSyncInbox(directory.GetPath().AppendASCII("missing").AppendASCII("inbox"), *inbox));
  CHECK_EQ(*org::ReadOrganizationSyncInbox(path), *inbox);
  // Both transfer halves survive one disk replacement, including unloaded groups.
  auto transfer = [](const char* target_receipt) {
    base::ListValue packets;
    packets.Append(base::DictValue().Set("group", "Profile 2").Set("object", "entryId:moving")
        .Set("receipt", "source-removal").Set("op", base::DictValue().Set("op", "removeEntry").Set("entryId", "moving").Set("action", "archive")));
    packets.Append(base::DictValue().Set("group", "Profile 3").Set("object", "entryId:moving")
        .Set("receipt", target_receipt).Set("transferPrepared", true)
        .Set("op", base::DictValue().Set("op", "upsertEntry").Set("entryId", "moving")));
    return packets;
  };
  CHECK(org::StageOrganizationSyncEntryTransfer(*inbox, "synthetic:7", transfer("target-upsert"), 1));
  CHECK(org::WriteOrganizationSyncInbox(path, *inbox));
  auto restored = org::ReadOrganizationSyncInbox(path);
  CHECK(restored);
  const auto* target_ops = restored->FindDict("groups")->FindDict("Profile 3")->FindList("ops");
  CHECK_EQ(target_ops->size(), 1u);
  CHECK(target_ops->front().GetDict().FindBool("transferPrepared") == true);
  CHECK_EQ(restored->FindDict("groups")->FindDict("Profile 2")->FindList("ops")->size(), 3u);
  CHECK(org::StageOrganizationSyncEntryTransfer(*restored, "synthetic:7", transfer("retry"), 2));
  CHECK_EQ(*target_ops->front().GetDict().FindString("receipt"), "target-upsert");
  auto updated = transfer("newest-target");
  updated.back().GetDict().FindDict("op")->Set("title", "Updated");
  CHECK(org::StageOrganizationSyncEntryTransfer(*restored, "synthetic:7", std::move(updated), 3));
  CHECK_EQ(*restored->FindDict("groups")->FindDict("Profile 3")->FindList("ops")->front().GetDict().FindString("receipt"), "newest-target");
  // Both a second full sync and recovery after a restart can offer an
  // unprepared copy. Neither may erase the prepared transfer or advance
  // the local generation past a newer user edit.
  auto retry = operation("parent", "initial");
  retry.Set("session", "before");
  retry.Set("localGeneration", 5.0);
  base::ListValue repeated;
  org::CoalesceOrganizationSyncOperation(repeated, std::move(retry));
  auto prepared = operation("parent", "prepared");
  prepared.Set("transferPrepared", true);
  org::CoalesceOrganizationSyncOperation(repeated, std::move(prepared));
  auto again = operation("parent", "again");
  again.Set("session", "after");
  again.Set("localGeneration", 9.0);
  org::CoalesceOrganizationSyncOperation(repeated, std::move(again));
  CHECK_EQ(repeated.size(), 1u);
  const auto& retained = repeated.front().GetDict();
  CHECK_EQ(*retained.FindString("receipt"), "initial");
  CHECK_EQ(*retained.FindString("session"), "before");
  CHECK_EQ(retained.FindDouble("localGeneration").value(), 5.0);
  CHECK(retained.FindBool("transferPrepared") == true);
  // A foreign target is refused before even the earlier source packet is staged.
  restored->FindDict("groups")->FindDict("Profile 3")->Set("binding", "foreign:8");
  const auto foreign = restored->Clone();
  CHECK(!org::StageOrganizationSyncEntryTransfer(*restored, "synthetic:7", transfer("must-not-stage"), 3));
  CHECK_EQ(*restored, foreign);
  CHECK_EQ(*org::ReadOrganizationSyncInbox(path), *inbox);
  CHECK(base::WriteFile(path, "{broken"));
  CHECK(!org::ReadOrganizationSyncInbox(path));
  CHECK(base::WriteFile(path, R"({"version":1,"groups":{"Profile 2":{"binding":"synthetic:7","ops":[null]}}})"));
  CHECK(!org::ReadOrganizationSyncInbox(path));
  return 0;
}
