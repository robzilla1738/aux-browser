// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_agent_session_tabs_model.h"

#include <set>
#include <utility>
#include "base/json/json_reader.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"

namespace aux {
AgentSessionTabsModel::AgentSessionTabsModel() = default;
AgentSessionTabsModel::~AgentSessionTabsModel() = default;

base::DictValue AgentSessionTabsModel::LineageInput(
    int account_id, std::span<const std::string> target_ids) {
  base::ListValue targets;
  for (const auto& id : target_ids) targets.Append(id);
  return base::DictValue().Set("accountId", account_id)
      .Set("targetIds", std::move(targets));
}

std::optional<AgentSessionTabsModel::Lineage>
AgentSessionTabsModel::ParseLineage(std::string_view response) {
  auto envelope = base::JSONReader::ReadDict(response, base::JSON_PARSE_RFC);
  const auto* data = envelope ? envelope->FindDictByDottedPath("result.data") : nullptr;
  const auto* targets = data ? data->FindDict("targets") : nullptr;
  const auto* sessions = data ? data->FindList("sessions") : nullptr;
  if (!targets || !sessions) return std::nullopt;
  Lineage lineage;
  for (const auto [target_id, value] : *targets) {
    const auto* target = value.GetIfDict();
    const auto* session_id = target ? target->FindString("sessionId") : nullptr;
    if (!session_id) continue;
    const auto* source = target->FindString("source");
    lineage.targets.insert_or_assign(target_id, Target{*session_id,
        source && *source == "computer-use", target->FindBool("owned").value_or(false)});
  }
  for (const auto& value : *sessions) {
    const auto* row = value.GetIfDict();
    const auto* id = row ? row->FindString("id") : nullptr;
    if (!id || id->empty()) continue;
    Session session;
    if (const auto* parent = row->FindString("parentId"))
      session.parent_id = *parent;
    if (const auto* trigger = row->FindDict("trigger")) {
      const auto* type = trigger->FindString("type");
      const auto* source = trigger->FindString("source");
      const auto* client = trigger->FindString("client");
      session.user_cli = type && *type == "user" &&
          ((source && *source == "cli") || (client && *client == "cli"));
      if (const auto* controller = trigger->FindString("controller"))
        session.controller = *controller;
    }
    lineage.sessions.try_emplace(*id, std::move(session));
  }
  return lineage;
}

void AgentSessionTabsModel::Replace(Sessions sessions, Targets targets) {
  sessions_ = std::move(sessions);
  targets_ = std::move(targets);
}
void AgentSessionTabsModel::Clear() {
  sessions_.clear();
  targets_.clear();
}
std::optional<std::string> AgentSessionTabsModel::RootForTarget(
    std::string_view target_id) const {
  auto target = targets_.find(target_id);
  if (target == targets_.end()) return std::nullopt;
  std::string session = target->second.session_id;
  std::set<std::string> visited;
  while (!session.empty() && visited.insert(session).second) {
    const auto found = sessions_.find(session);
    if (found == sessions_.end()) return std::nullopt;
    // Every tab the agent opened for a chat nests under that chat's root: its
    // script tool's tabs were left in the ordinary list beside the group, where
    // the agent kept working in them.
    if (found->second.user_cli ||
        ((target->second.computer_use || target->second.owned) &&
         found->second.parent_id.empty()))
      return session;
    session = found->second.parent_id;
  }
  return std::nullopt;
}
std::optional<std::string> AgentSessionTabsModel::ControllerForTarget(
    std::string_view target_id) const {
  const auto root = RootForTarget(target_id);
  if (!root) return std::nullopt;
  return sessions_.find(*root)->second.controller;
}
std::string AgentSessionTabsModel::ControllerFromGroupTitle(
    std::u16string_view title) {
  std::string cleaned =
      base::UTF16ToUTF8(base::TrimWhitespace(title, base::TRIM_ALL));
  if (base::EndsWith(cleaned, " tabs", base::CompareCase::INSENSITIVE_ASCII)) {
    cleaned.resize(cleaned.size() - 5);
    cleaned = std::string(base::TrimWhitespaceASCII(cleaned, base::TRIM_TRAILING));
  }
  if (cleaned.empty() || base::EqualsCaseInsensitiveASCII(cleaned, "agent") ||
      base::EqualsCaseInsensitiveASCII(cleaned, "tabs")) {
    return std::string();
  }
  return cleaned;
}
}  // namespace aux
