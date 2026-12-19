// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ORGANIZATION_ORGANIZATION_SYNC_INBOX_H_
#define CHROME_BROWSER_AUX_ORGANIZATION_ORGANIZATION_SYNC_INBOX_H_
#include <optional>
#include "base/files/file_util.h"
#include "base/files/important_file_writer.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
namespace aux::organization {
// Call only on a MayBlock sequence. Corruption is an error, never an empty inbox.
inline std::optional<base::DictValue> ReadOrganizationSyncInbox(const base::FilePath& path) {
  if (!base::PathExists(path)) return base::DictValue().Set("version", 1).Set("groups", base::DictValue());
  std::string bytes;
  if (!base::ReadFileToStringWithMaxSize(path, &bytes, 16 * 1024 * 1024)) return std::nullopt;
  auto value = base::JSONReader::ReadDict(bytes, base::JSON_PARSE_RFC);
  if (!value || value->FindInt("version") != 1 || !value->FindDict("groups")) return std::nullopt;
  for (const auto [group, entry] : *value->FindDict("groups")) {
    const auto* row = entry.GetIfDict();
    const auto* ops = row ? row->FindList("ops") : nullptr;
    if (group.empty() || group == "." || group == ".." || group.find_first_of("/\\") != std::string::npos ||
        !row || !row->FindString("binding") || !ops) return std::nullopt;
    for (const auto& item : *ops) {
      const auto* pending = item.GetIfDict();
      const auto* op = pending ? pending->FindDict("op") : nullptr;
      if (!pending || !pending->FindString("object") || !pending->FindString("receipt") || !op || !op->FindString("op")) return std::nullopt;
    }
  }
  return value;
}
inline bool WriteOrganizationSyncInbox(const base::FilePath& path, const base::DictValue& inbox) {
  auto bytes = base::WriteJson(inbox);
  return bytes && bytes->size() <= 16 * 1024 * 1024 && base::ImportantFileWriter::WriteFileAtomically(path, *bytes);
}
inline void CoalesceOrganizationSyncOperation(base::ListValue& ops, base::DictValue pending) {
  const auto& object = *pending.FindString("object");
  for (auto& value : ops) {
    auto& existing = value.GetDict();
    if (*existing.FindString("object") != object) continue;
    // A full sync can offer the same hidden object again. Keep its receipt
    // and the edit baseline from before any intervening local changes.
    const auto* op = existing.FindDict("op");
    const auto* incoming = pending.FindDict("op");
    if (op && incoming && *op == *incoming) {
      if (pending.FindBool("transferPrepared") == true)
        existing.Set("transferPrepared", true);
    } else {
      value = base::Value(std::move(pending));
    }
    return;
  }
  ops.Append(std::move(pending));
}
// Validate every destination's account before changing this in-memory proposal.
// The caller persists the whole proposal in one atomic inbox replacement.
inline bool StageOrganizationSyncEntryTransfer(base::DictValue& inbox,
                                               const std::string& binding,
                                               base::ListValue pending,
                                               double queued_at_ms) {
  auto* groups = inbox.FindDict("groups");
  if (!groups) return false;
  for (const auto& value : pending) {
    const auto& packet = value.GetDict();
    const auto* group = packet.FindString("group");
    if (!group || group->empty()) return false;
    const auto* row = groups->FindDict(*group);
    if ((groups->contains(*group) && !row) ||
        (row && (!row->FindString("binding") || *row->FindString("binding") != binding || !row->FindList("ops"))))
      return false;
  }
  for (auto& value : pending) {
    auto packet = std::move(value).TakeDict();
    const auto group = *packet.FindString("group");
    packet.Remove("group");
    auto* row = groups->FindDict(group);
    if (!row) row = &groups->Set(group, base::DictValue().Set("binding", binding).Set("ops", base::ListValue()))->GetDict();
    CoalesceOrganizationSyncOperation(*row->FindList("ops"), std::move(packet));
    row->Set("queuedAtMs", queued_at_ms);
  }
  return true;
}

}
#endif
