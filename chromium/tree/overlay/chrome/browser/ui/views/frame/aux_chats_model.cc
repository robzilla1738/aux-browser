// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_chats_model.h"

#include <algorithm>
#include <set>
#include <utility>

#include "base/json/json_reader.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"

namespace aux {
namespace {
// The daemon's derived `state` (owner: the Daemon lane's chat-state contract),
// which already ranks approval over answer over failed over working and clears
// failed and done once seen. A user's Stop is idle there, not failed.
std::optional<ChatStatus> ParseState(const std::string* state) {
  if (!state) return std::nullopt;
  if (*state == "approval") return ChatStatus::kAwaitingApproval;
  if (*state == "answer") return ChatStatus::kAwaitingAnswer;
  if (*state == "limited") return ChatStatus::kLimited;
  if (*state == "failed") return ChatStatus::kError;
  if (*state == "working") return ChatStatus::kRunning;
  if (*state == "waiting") return ChatStatus::kAwaitingInboxEvents;
  if (*state == "done") return ChatStatus::kFinishedUnread;
  if (*state == "idle") return ChatStatus::kIdle;
  return std::nullopt;
}
// An older daemon's raw run status, mapped as before the state contract.
ChatStatus ParseStatus(const std::string* status) {
  if (!status) return ChatStatus::kIdle;
  if (*status == "running") return ChatStatus::kRunning;
  if (*status == "completed" || *status == "finished-unread")
    return ChatStatus::kFinishedUnread;
  if (*status == "awaiting-approval") return ChatStatus::kAwaitingApproval;
  if (*status == "awaiting-answer") return ChatStatus::kAwaitingAnswer;
  if (*status == "awaiting-for-inbox-events") return ChatStatus::kAwaitingInboxEvents;
  if (*status == "error" || *status == "errored" || *status == "aborted" ||
      *status == "interrupted") return ChatStatus::kError;
  return ChatStatus::kIdle;
}
ChatStatus StatusOf(const base::DictValue& row) {
  return ParseState(row.FindString("state")).value_or(ParseStatus(row.FindString("status")));
}
std::u16string Text(const base::DictValue& value, const char* key) {
  const auto* text = value.FindString(key);
  return text ? base::UTF8ToUTF16(*text) : std::u16string();
}
std::optional<ChatPopover> ParsePopover(const base::DictValue* value) {
  if (!value) return std::nullopt;
  const auto* id = value->FindString("id");
  if (!id || id->empty()) return std::nullopt;
  ChatPopover result;
  result.id = *id;
  if (const auto* kind = value->FindString("kind")) result.kind = *kind;
  result.title = Text(*value, "title");
  result.body = Text(*value, "body");
  if (const auto* actions = value->FindList("actions")) {
    for (const auto& action : *actions) {
      const auto* row = action.GetIfDict();
      if (!row) continue;
      const auto* action_id = row->FindString("id");
      const auto* label = row->FindString("label");
      if (!action_id || action_id->empty() || !label || label->empty()) continue;
      result.actions.push_back({*action_id, base::UTF8ToUTF16(*label),
                               row->FindBool("primary").value_or(false)});
    }
  }
  return result;
}
}  // namespace
std::optional<ChatInbox> ParseChatInbox(const base::DictValue& value) {
  const auto* status = value.FindString("status");
  if (!status) return std::nullopt;
  ChatInbox inbox;
  if (*status == "approval") inbox.status = InboxStatus::kApproval;
  else if (*status == "question") inbox.status = InboxStatus::kQuestion;
  else if (*status == "working") inbox.status = InboxStatus::kWorking;
  else if (*status == "failed") inbox.status = InboxStatus::kFailed;
  else if (*status == "plan") inbox.status = InboxStatus::kPlan;
  else if (*status == "done") inbox.status = InboxStatus::kDone;
  else return std::nullopt;
  // JavaScript Date's valid positive range.
  const double since = value.FindDouble("since").value_or(0);
  inbox.since = since > 0 && since <= 8.64e15 ? static_cast<int64_t>(since) : 0;
  inbox.waiting = inbox.status == InboxStatus::kWorking && value.FindBool("waiting").value_or(false);
  return inbox;
}
std::optional<ChatInbox> InboxOf(const Chat& chat) {
  if (chat.inbox) return chat.inbox;
  switch (chat.status) {
    case ChatStatus::kAwaitingApproval: return ChatInbox{.status = InboxStatus::kApproval};
    case ChatStatus::kAwaitingAnswer: return ChatInbox{.status = InboxStatus::kQuestion};
    case ChatStatus::kRunning: return ChatInbox{.status = InboxStatus::kWorking};
    case ChatStatus::kAwaitingInboxEvents:
      return ChatInbox{.status = InboxStatus::kWorking, .waiting = true};
    case ChatStatus::kError: case ChatStatus::kLimited: return ChatInbox{.status = InboxStatus::kFailed};
    case ChatStatus::kFinishedUnread: return ChatInbox{.status = InboxStatus::kDone};
    case ChatStatus::kIdle: return std::nullopt;
  }
  return std::nullopt;
}
int InboxRank(const ChatInbox& inbox) {
  switch (inbox.status) {
    case InboxStatus::kApproval: return 0;
    case InboxStatus::kQuestion: return 1;
    case InboxStatus::kWorking: return inbox.waiting ? 3 : 2;
    case InboxStatus::kFailed: return 4;
    case InboxStatus::kPlan: return 5;
    case InboxStatus::kDone: return 6;
  }
  return 6;
}
bool InboxTimed(const ChatInbox& inbox) {
  return inbox.status == InboxStatus::kApproval || inbox.status == InboxStatus::kQuestion ||
         inbox.status == InboxStatus::kWorking;
}
InboxClock SplitInboxElapsed(int64_t elapsed_ms) {
  const int64_t seconds = std::max<int64_t>(0, elapsed_ms) / 1000;
  return {.hours = seconds / 3600, .minutes = static_cast<int>(seconds / 60 % 60),
          .seconds = static_cast<int>(seconds % 60)};
}
std::optional<Chat> ParseChat(const base::DictValue& row, const std::u16string& untitled) {
  const auto* id = row.FindString("id");
  if (!id || id->empty()) return std::nullopt;
  Chat chat;
  chat.id = *id;
  const auto* title = row.FindString("title");
  chat.title = title && !title->empty() ? base::UTF8ToUTF16(*title) : untitled;
  chat.status = StatusOf(row);
  chat.pinned = row.FindBool("pinned").value_or(false);
  chat.can_pin = row.FindBool("canPin").value_or(true);
  if (const auto* detail = row.FindString("detail")) chat.detail = base::UTF8ToUTF16(*detail);
  if (const auto* reset = row.FindString("resetAt"); reset && chat.status == ChatStatus::kLimited)
    chat.reset_at = ParseIsoTime(*reset);
  if (const auto* match = row.FindDict("match")) {
    const auto* role = match->FindString("role");
    if (role && (*role == "user" || *role == "assistant")) {
      if (const auto* turn = match->FindString("turnId")) chat.match_turn = *turn;
      else if (auto number = match->FindInt("turnId")) chat.match_turn = base::NumberToString(*number);
      chat.match_role = *role;
    }
    if (const auto* snippet = match->FindString("snippet")) chat.match_snippet = base::UTF8ToUTF16(*snippet);
  }
  chat.popover = ParsePopover(row.FindDict("popover"));
  if (const auto* activity = row.FindDict("activity")) {
    if (const auto* kind = activity->FindString("kind")) chat.activity = *kind;
    if (const auto* detail = activity->FindString("detail")) chat.activity_detail = base::UTF8ToUTF16(*detail);
  }
  if (const auto* inbox = row.FindDict("inbox")) chat.inbox = ParseChatInbox(*inbox);
  return chat;
}
std::optional<std::vector<Chat>> ParseChatsResponse(std::string_view json,
                                                    const std::u16string& untitled) {
  auto response = base::JSONReader::ReadDict(json, base::JSON_PARSE_RFC);
  if (!response) return std::nullopt;
  std::vector<Chat> result;
  std::set<std::string> ids;
  for (const char* key : {"pinned", "recents"}) {
    const auto* rows = response->FindList(key);
    if (!rows) continue;
    for (const auto& value : *rows) {
      const auto* row = value.GetIfDict();
      auto chat = row ? ParseChat(*row, untitled) : std::nullopt;
      if (chat && ids.insert(chat->id).second) result.push_back(std::move(*chat));
    }
  }
  return result;
}
std::optional<FeedRevision> ParseFeedRevision(const base::DictValue& response) {
  FeedRevision result;
  // A JSON number; only a whole, non-negative one is a revision.
  if (const auto revision = response.FindDouble("revision");
      revision && *revision >= 0 && *revision <= 9007199254740991.0 &&
      *revision == static_cast<double>(static_cast<int64_t>(*revision)))
    result.revision = static_cast<int64_t>(*revision);
  result.unchanged = response.FindBool("unchanged").value_or(false);
  if (result.unchanged && !result.revision) return std::nullopt;
  if (const auto count = response.FindInt("needsYou"); count && *count >= 0) result.needs_you = count;
  return result;
}
std::optional<base::Time> ParseIsoTime(std::string_view text) {
  // YYYY-MM-DDTHH:MM:SS, optional .fraction, then Z.
  if (text.size() < 20 || text.back() != 'Z' || text[4] != '-' || text[7] != '-' ||
      text[10] != 'T' || text[13] != ':' || text[16] != ':')
    return std::nullopt;
  const auto number = [&](size_t at, size_t length, int& value) {
    return base::StringToInt(text.substr(at, length), &value);
  };
  base::Time::Exploded exploded = {};
  if (!number(0, 4, exploded.year) || !number(5, 2, exploded.month) ||
      !number(8, 2, exploded.day_of_month) || !number(11, 2, exploded.hour) ||
      !number(14, 2, exploded.minute) || !number(17, 2, exploded.second))
    return std::nullopt;
  const std::string_view rest = text.substr(19, text.size() - 20);
  if (!rest.empty()) {
    int fraction = 0;
    if (rest.front() != '.' || rest.size() < 2 || !base::StringToInt(rest.substr(1, std::min<size_t>(3, rest.size() - 1)), &fraction))
      return std::nullopt;
    for (size_t digits = std::min<size_t>(3, rest.size() - 1); digits < 3; ++digits) fraction *= 10;
    exploded.millisecond = fraction;
  }
  base::Time time;
  if (!base::Time::FromUTCExploded(exploded, &time)) return std::nullopt;
  return time;
}
std::optional<std::vector<Chat>> ParseSearchResponse(std::string_view json,
                                                     const std::u16string& untitled) {
  auto response = base::JSONReader::ReadDict(json, base::JSON_PARSE_RFC);
  if (!response) return std::nullopt;
  std::vector<Chat> result;
  if (const auto* rows = response->FindList("chats")) {
    for (const auto& value : *rows) {
      const auto* row = value.GetIfDict();
      if (auto chat = row ? ParseChat(*row, untitled) : std::nullopt) result.push_back(std::move(*chat));
    }
  }
  return result;
}
std::vector<ChatUndoStep> PlanChatUndo(ChatChange change, bool pinned,
                                       const std::string& project_id,
                                       const std::vector<std::string>& settled) {
  switch (change) {
    case ChatChange::kSettle:
      // One request takes the whole range back, as one settled it.
      if (settled.empty()) return {};
      return {{.action = "unsettle", .chat_ids = settled}};
    case ChatChange::kUnpin:
      return {{"pin"}};
    case ChatChange::kMoveToProject:
      return {{"move-to-project", project_id}};
    case ChatChange::kArchive: {
      // A chat comes back from the archive, then to its pin.
      std::vector<ChatUndoStep> steps = {{"unarchive"}};
      if (pinned) steps.push_back({"pin"});
      return steps;
    }
  }
  return {};
}
std::optional<FeedRevision> ParseFeedRevision(std::string_view json) {
  auto response = base::JSONReader::ReadDict(json, base::JSON_PARSE_RFC);
  return response ? ParseFeedRevision(*response) : std::nullopt;
}
std::optional<AgentIdentity> ParseAgentIdentity(std::string_view json) {
  auto response = base::JSONReader::ReadDict(json, base::JSON_PARSE_RFC);
  if (!response) return std::nullopt;
  AgentIdentity result;
  const auto* agent = response->FindDict("agent");
  if (!agent) return result;
  if (const auto* name = agent->FindString("name")) {
    auto trimmed = base::UTF8ToUTF16(base::TrimWhitespaceASCII(*name, base::TRIM_ALL));
    if (!trimmed.empty()) result.name = std::move(trimmed);
  }
  if (const auto* home = agent->FindString("homeSessionId")) result.home_session_id = *home;
  result.status = StatusOf(*agent);
  if (const auto* revision = agent->FindString("avatarRevision")) result.avatar_revision = *revision;
  if (const auto* targets = agent->FindList("workingTargets"))
    for (const auto& target : *targets)
      if (const auto* id = target.GetIfString()) result.working_targets.insert(*id);
  return result;
}
}  // namespace aux
