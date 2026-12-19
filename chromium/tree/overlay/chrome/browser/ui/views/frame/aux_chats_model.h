// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CHATS_MODEL_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CHATS_MODEL_H_

#include <cstdint>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <vector>

#include "base/time/time.h"
#include "base/values.h"

namespace aux {
// The badges use the numeric values of each chat state.
enum class ChatStatus {
  kIdle = 0, kRunning = 1, kFinishedUnread = 2, kAwaitingApproval = 3,
  kAwaitingAnswer = 4, kAwaitingInboxEvents = 5, kError = 6,
  // The CLI hit its usage limit; `Chat::reset_at` says when it resets, if known.
  kLimited = 7,
};
struct ChatAction {
  std::string id;
  std::u16string label;
  bool primary = false;
  bool operator==(const ChatAction&) const = default;
};
struct ChatPopover {
  std::string id;
  std::string kind;
  std::u16string title;
  std::u16string body;
  std::vector<ChatAction> actions;
  bool operator==(const ChatPopover&) const = default;
};
// What a chat asks of the person, in the status pill's priority order (the
// feeds' `inbox`, chatInbox.mjs; after T3 Code's resolveThreadStatusPill, MIT,
// apps/web/src/components/Sidebar.logic.ts). Plan: plan mode finished with a
// plan ready to build.
enum class InboxStatus { kApproval, kQuestion, kWorking, kFailed, kPlan, kDone };
struct ChatInbox {
  InboxStatus status = InboxStatus::kDone;
  // Since when, in Unix milliseconds: when it asked, started or ended; 0 unknown.
  int64_t since = 0;
  // kWorking: an idle chat still waiting on background work, shown "Waiting".
  bool waiting = false;
  bool operator==(const ChatInbox&) const = default;
};
// An inbox entry from `value`'s `status`, `since` and `waiting`; nullopt for a
// missing or unknown status.
std::optional<ChatInbox> ParseChatInbox(const base::DictValue& value);
// The pill's rank, lowest first: Approval, Question, Working, Waiting, Failed,
// Plan ready, Done.
int InboxRank(const ChatInbox& inbox);
// Whether the pill counts up: Approval, Question, Working and Waiting.
bool InboxTimed(const ChatInbox& inbox);
// Time since `since`, split for the pill's "2m 14s": hours, minutes, seconds.
struct InboxClock {
  int64_t hours = 0;
  int minutes = 0;
  int seconds = 0;
  bool operator==(const InboxClock&) const = default;
};
InboxClock SplitInboxElapsed(int64_t elapsed_ms);
struct Chat {
  std::string id;
  std::u16string title;
  ChatStatus status = ChatStatus::kIdle;
  bool pinned = false;
  bool can_pin = true;
  // A second line in the Library: a coding chat's branch.
  std::u16string detail;
  // kLimited: when the CLI's allowance resets, if it said.
  std::optional<base::Time> reset_at;
  // A Library message match and its transcript destination.
  std::string match_turn;
  std::string match_role;
  std::u16string match_snippet;
  std::optional<ChatPopover> popover;
  // What a running or waiting chat is doing (the chats feed's `activity`):
  // "approval", "answer", "browsing" (with the site), "project" (with its
  // name) or "working"; empty otherwise.
  std::string activity;
  std::u16string activity_detail;
  // The feeds' `inbox`; an older daemon sends none (InboxOf reads the state).
  std::optional<ChatInbox> inbox;
  bool operator==(const Chat&) const = default;
};
// The chat's inbox entry: the daemon's, else one read from its state (an older
// daemon), without a time; nullopt when it asks nothing.
std::optional<ChatInbox> InboxOf(const Chat& chat);
// The account's Agent from the same feed: its name, home thread state and
// avatar revision. An older daemon omits it; the default is the plain Aux agent.
struct AgentIdentity {
  std::u16string name = u"Aux";
  std::string home_session_id;
  ChatStatus status = ChatStatus::kIdle;
  // Empty: no custom avatar, so the Aux mark stands in.
  std::string avatar_revision;
  // The DevTools targets of the tabs that chats running now hold.
  std::set<std::string> working_targets;
  bool operator==(const AgentIdentity&) const = default;
};
// One feed row; nullopt without an id. `untitled` stands in for an empty title.
std::optional<Chat> ParseChat(const base::DictValue& row, const std::u16string& untitled);
// Pinned chats come before recents. Keep the first occurrence of each ID.
// Invalid JSON/top-level dictionary is failure, not a successful empty feed.
// The source permits absent lists and skips malformed rows/actions individually.
std::optional<std::vector<Chat>> ParseChatsResponse(std::string_view json,
                                                    const std::u16string& untitled);
// Invalid JSON is failure; an absent or malformed "agent" is the default agent.
std::optional<AgentIdentity> ParseAgentIdentity(std::string_view json);
// A feed asked with `since=<revision>` answers {unchanged: true, revision}
// when nothing changed since then; an older daemon sends no revision.
struct FeedRevision {
  std::optional<int64_t> revision;
  bool unchanged = false;
  // How many chats need the user (approval, answer, limited, failed), for the
  // Dock badge. An unchanged reply and an older daemon leave it out.
  std::optional<int> needs_you;
};
// Invalid JSON, or "unchanged" without a revision, is failure.
std::optional<FeedRevision> ParseFeedRevision(const base::DictValue& response);
std::optional<FeedRevision> ParseFeedRevision(std::string_view json);
// An ISO 8601 UTC time as JavaScript writes it: 2026-11-08T20:15:00.000Z.
std::optional<base::Time> ParseIsoTime(std::string_view text);
// The Library's full-text search: each hit's Library row, with its match.
// Invalid JSON is failure.
std::optional<std::vector<Chat>> ParseSearchResponse(std::string_view json,
                                                     const std::u16string& untitled);

// A change to a chat the Library can take back, and the actions that reverse
// it. After T3 Code's planThreadUndo (MIT,
// packages/client-runtime/src/state/threadUndo.ts).
enum class ChatChange { kArchive, kUnpin, kMoveToProject, kSettle };
struct ChatUndoStep {
  // A chat action on the native feed's route: "unarchive", "pin", or
  // "move-to-project" into `project_id` (empty: out of any Project); or
  // "unsettle", the settle route with `settled: false` for `chat_ids`.
  std::string action;
  std::string project_id;
  std::vector<std::string> chat_ids;
  bool operator==(const ChatUndoStep&) const = default;
};
// `pinned` and `project_id` are the chat's before the change; for kSettle,
// `settled` are the chats the settle changed.
std::vector<ChatUndoStep> PlanChatUndo(ChatChange change, bool pinned,
                                       const std::string& project_id,
                                       const std::vector<std::string>& settled = {});
struct ChatUndo {
  std::string chat_id;
  int message = 0;  // What was done, an IDS_ string.
  std::vector<ChatUndoStep> steps;
};
}  // namespace aux
#endif
