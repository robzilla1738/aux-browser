// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_library_model.h"

#include <algorithm>
#include <map>
#include <set>
#include <utility>

#include "base/memory/raw_ptr.h"
#include "base/i18n/case_conversion.h"
#include "base/json/json_reader.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/stringprintf.h"
#include "base/strings/utf_string_conversions.h"

namespace aux {
namespace {
int64_t Timestamp(const base::DictValue& row, std::string_view key) {
  const double value = row.FindDouble(key).value_or(0);
  // JavaScript Date's valid positive range; also leaves room for deadline arithmetic.
  return value > 0 && value <= 8.64e15 ? static_cast<int64_t>(value) : 0;
}

bool Working(const LibraryChat& chat) {
  return !NeedsYou(chat.chat.status) &&
         (chat.has_background_work || chat.chat.status == ChatStatus::kRunning ||
          chat.chat.status == ChatStatus::kAwaitingInboxEvents);
}

std::vector<LibraryChat> ParseChats(const base::ListValue* rows, const std::u16string& untitled) {
  std::vector<LibraryChat> result;
  if (!rows) return result;
  for (const auto& value : *rows) {
    const auto* row = value.GetIfDict();
    auto chat = row ? ParseChat(*row, untitled) : std::nullopt;
    if (!chat) continue;
    const auto* project = row->FindString("projectId");
    // When it was last worked in; an older daemon sends only when it last changed.
    const int64_t active = Timestamp(*row, "activeAt");
    const auto* request = row->FindString("pendingRequestId");
    result.push_back({.chat = std::move(*chat),
                      .project_id = project ? *project : std::string(),
                      .updated_at = active ? active : Timestamp(*row, "updatedAt"),
                      .last_user_at = Timestamp(*row, "lastUserAt"),
                      .completed_at = Timestamp(*row, "completedAt"),
                      .pending_request_at = Timestamp(*row, "pendingRequestAt"),
                      .pending_request_id = request ? *request : std::string(),
                      .has_background_work = row->FindBool("hasBackgroundWork").value_or(false),
                      .settled = row->FindBool("settled").value_or(false)});
  }
  return result;
}

int Urgency(ChatStatus status) {
  switch (status) {
    case ChatStatus::kAwaitingApproval: case ChatStatus::kAwaitingAnswer: case ChatStatus::kLimited:
      return static_cast<int>(FolderDot::kAttention);
    case ChatStatus::kError: return static_cast<int>(FolderDot::kFailed);
    case ChatStatus::kFinishedUnread: return static_cast<int>(FolderDot::kUnread);
    case ChatStatus::kRunning: return static_cast<int>(FolderDot::kWorking);
    case ChatStatus::kIdle: case ChatStatus::kAwaitingInboxEvents:
      return static_cast<int>(FolderDot::kNone);
  }
  return static_cast<int>(FolderDot::kNone);
}

std::vector<std::string> Ids(const base::ListValue* list) {
  std::vector<std::string> result;
  if (!list) return result;
  for (const auto& value : *list)
    if (const auto* id = value.GetIfString(); id && !id->empty()) result.push_back(*id);
  return result;
}

void NewestFirst(std::vector<LibraryChat>& chats) {
  std::ranges::sort(chats, [](const LibraryChat& a, const LibraryChat& b) {
    const auto left = LibraryActivityAt(a), right = LibraryActivityAt(b);
    return left != right ? left > right : a.chat.id < b.chat.id;
  });
}
}  // namespace

std::optional<LibraryFeed> ParseLibraryFeed(std::string_view json,
                                            const std::u16string& untitled) {
  auto response = base::JSONReader::ReadDict(json, base::JSON_PARSE_RFC);
  if (!response) return std::nullopt;
  const auto revision = ParseFeedRevision(*response);
  if (!revision) return std::nullopt;
  LibraryFeed feed;
  feed.revision = revision->revision;
  feed.needs_you = revision->needs_you;
  if (revision->unchanged) return feed;
  Library& library = feed.library.emplace();
  feed.next_activity_offset = response->FindInt("nextActivityOffset");
  if (feed.next_activity_offset && *feed.next_activity_offset < 0) return std::nullopt;
  const auto* inventory = response->FindList("activityChats");
  library.has_activity_inventory = inventory != nullptr;
  library.activity_chats = ParseChats(inventory, untitled);
  library.pinned = ParseChats(response->FindList("pinned"), untitled);
  for (auto& pinned : library.pinned) pinned.chat.pinned = true;
  if (const auto* projects = response->FindList("projects")) {
    for (const auto& value : *projects) {
      const auto* row = value.GetIfDict();
      const auto* id = row ? row->FindString("id") : nullptr;
      if (!id || id->empty()) continue;
      LibraryProject project;
      project.id = *id;
      if (const auto* name = row->FindString("name")) project.name = base::UTF8ToUTF16(*name);
      if (const auto* color = row->FindString("color")) project.color = *color;
      project.chats = ParseChats(row->FindList("chats"), untitled);
      for (auto& chat : project.chats) chat.project_id = project.id;
      project.more = row->FindBool("more").value_or(false);
      library.projects.push_back(std::move(project));
    }
  }
  if (const auto* loose = response->FindDict("loose")) {
    library.loose = ParseChats(loose->FindList("chats"), untitled);
    library.loose_more = loose->FindBool("more").value_or(false);
  }
  if (const auto* shelves = response->FindDict("shelves")) {
    library.shelves = LibraryShelves{.working = Ids(shelves->FindList("working")),
                                     .needs_you = Ids(shelves->FindList("needsYou"))};
  }
  return feed;
}

FolderDot FolderDotFor(const std::vector<LibraryChat>& chats) {
  int dot = static_cast<int>(FolderDot::kNone);
  for (const auto& chat : chats) dot = std::max(dot, Urgency(chat.chat.status));
  return static_cast<FolderDot>(dot);
}

bool NeedsYou(ChatStatus status) {
  return status == ChatStatus::kAwaitingApproval || status == ChatStatus::kAwaitingAnswer ||
         status == ChatStatus::kLimited || status == ChatStatus::kError;
}

int64_t LibraryActivityAt(const LibraryChat& chat) {
  return std::max({chat.updated_at, chat.last_user_at, chat.completed_at});
}

bool CanSettleLibraryChat(const LibraryChat& chat) {
  return !chat.chat.pinned && !chat.has_background_work && !Working(chat) &&
         chat.chat.status != ChatStatus::kAwaitingApproval &&
         chat.chat.status != ChatStatus::kAwaitingAnswer;
}

bool CanSnoozeLibraryChat(const LibraryChat& chat) {
  return chat.chat.status != ChatStatus::kAwaitingApproval &&
         (chat.chat.status != ChatStatus::kAwaitingAnswer ||
          chat.pending_request_at > 0 || !chat.pending_request_id.empty());
}

LibraryPlacement ClassifyLibraryChat(const LibraryChat& chat,
                                     const LibraryDisposition& disposition,
                                     int64_t now_ms) {
  const int64_t activity_at = LibraryActivityAt(chat);
  int64_t wake_at = disposition.snoozed_until;
  if (wake_at > now_ms) {
    bool raised_hand = chat.chat.status == ChatStatus::kAwaitingApproval;
    if (chat.chat.status == ChatStatus::kAwaitingAnswer) {
      raised_hand = (!chat.pending_request_id.empty() && !disposition.snoozed_request_id.empty())
          ? chat.pending_request_id != disposition.snoozed_request_id
          : !chat.pending_request_at || chat.pending_request_at > disposition.snoozed_at;
    }
    if (chat.chat.status == ChatStatus::kError || chat.chat.status == ChatStatus::kLimited)
      raised_hand = activity_at > disposition.snoozed_at;
    if (!raised_hand) return {LibraryShelf::kSnoozed, wake_at, wake_at};
    wake_at = std::max(chat.pending_request_at, activity_at);
  }
  const int64_t sort_at = std::max({activity_at, wake_at, disposition.resumed_at,
                                    NeedsYou(chat.chat.status) ? chat.pending_request_at : 0});
  if (chat.chat.pinned) return {LibraryShelf::kPinned, sort_at};
  if (Working(chat))
    return {LibraryShelf::kActive, chat.last_user_at ? chat.last_user_at : chat.updated_at};
  // The daemon's settle is the record; an older local one still holds until
  // the chat's next activity.
  if (chat.settled && CanSettleLibraryChat(chat)) return {LibraryShelf::kSettled, activity_at};
  if (disposition.settled_at && CanSettleLibraryChat(chat) &&
      activity_at <= disposition.activity_at_settle)
    return {LibraryShelf::kSettled, disposition.settled_at};
  // Explicitly resumed work stays Recent until another turn. A timed wake
  // starts a fresh inactivity window. Unknown timestamps never auto-settle.
  if (NeedsYou(chat.chat.status) || !sort_at ||
      (disposition.resumed_at && disposition.resumed_at >= activity_at))
    return {LibraryShelf::kRecent, sort_at};
  const int64_t deadline = sort_at + base::Days(7).InMilliseconds();
  if (now_ms >= deadline) return {LibraryShelf::kSettled, sort_at};
  return {LibraryShelf::kRecent, sort_at, deadline};
}

std::vector<const LibraryChat*> LibraryChats(const Library& library) {
  std::set<std::string_view> seen;
  std::vector<const LibraryChat*> result;
  auto add = [&](const std::vector<LibraryChat>& chats) {
    for (const auto& chat : chats)
      if (seen.insert(chat.chat.id).second) result.push_back(&chat);
  };
  add(library.pinned);
  for (const auto& project : library.projects) add(project.chats);
  add(library.loose);
  add(library.activity_chats);
  return result;
}

LibraryHome BuildLibraryHome(const Library& library, const Activity& activity,
                             const std::vector<std::string>& opened,
                             const std::vector<std::string>& pinned_projects,
                             HomeInventory inventory) {
  LibraryHome home;
  // Activity supplies the wake, settle and run-continuation decisions. A pin
  // stays in the pin collection, but a live or actionable pin leads on Home.
  home.settled = activity.settled;
  home.snoozed = activity.snoozed;
  std::set<std::string_view> occupied_pins;
  for (const auto& row : activity.snoozed)
    if (row.chat.pinned) occupied_pins.insert(row.chat.id);
  const std::set<std::string_view> visited(opened.begin(), opened.end());
  auto recent = [&](const LibraryChat& row) {
    if (NeedsYou(row.chat.status) || row.last_user_at || row.completed_at ||
        visited.contains(row.chat.id) || row.chat.status == ChatStatus::kFinishedUnread)
      home.recent.push_back(row);
  };
  if (library.shelves) {
    // The daemon's inbox orders both shelves; a snoozed or settled chat stays
    // on its own shelf here.
    std::map<std::string_view, const LibraryChat*> awake;
    for (const auto* shelf : {&activity.pinned, &activity.active, &activity.recent})
      for (const auto& row : *shelf) awake.emplace(row.chat.id, &row);
    std::set<std::string_view> placed;
    auto take = [&](const std::vector<std::string>& ids, std::vector<LibraryChat>& into) {
      for (const auto& id : ids) {
        const auto row = awake.find(id);
        if (row == awake.end() || !placed.insert(row->first).second) continue;
        into.push_back(*row->second);
        if (row->second->chat.pinned) occupied_pins.insert(row->first);
      }
    };
    take(library.shelves->working, home.active);
    take(library.shelves->needs_you, home.decisions);
    // Work the daemon doesn't list yet (a run's brief continuation) stays Working.
    for (const auto& row : activity.active)
      if (!placed.contains(row.chat.id)) home.active.push_back(row);
    for (const auto& row : activity.recent)
      if (!placed.contains(row.chat.id)) recent(row);
  } else {
    home.active = activity.active;
    auto decision = [](const LibraryChat& row) {
      return row.chat.status == ChatStatus::kAwaitingApproval ||
             row.chat.status == ChatStatus::kAwaitingAnswer;
    };
    for (const auto& row : activity.pinned) {
      if (decision(row)) home.decisions.push_back(row);
      else if (Working(row)) home.active.push_back(row);
      else continue;
      occupied_pins.insert(row.chat.id);
    }
    for (const auto& row : activity.recent) {
      if (decision(row)) home.decisions.push_back(row);
      else recent(row);
    }
    std::ranges::stable_sort(home.active, std::ranges::greater(), [](const LibraryChat& row) {
      return row.last_user_at ? row.last_user_at : row.updated_at;
    });
    std::ranges::stable_sort(home.decisions, {}, &LibraryChat::pending_request_at);
  }
  home.decision_count = home.decisions.size();
  if (inventory != HomeInventory::kAllDecisions && home.decisions.size() > 2)
    home.decisions.resize(2);

  std::vector<std::string> valid_projects;
  for (const auto& id : pinned_projects)
    if (std::ranges::contains(library.projects, id, &LibraryProject::id))
      valid_projects.push_back(id);
  // Interleave types so both remain reachable when either collection is large.
  for (size_t i = 0; i < std::max(library.pinned.size(), valid_projects.size()); ++i) {
    if (i < library.pinned.size()) home.pins.push_back({library.pinned[i].chat.id, false});
    if (i < valid_projects.size()) home.pins.push_back({valid_projects[i], true});
  }
  if (inventory != HomeInventory::kAllPins) {
    std::erase_if(home.pins, [&](const HomePin& pin) {
      return !pin.project && occupied_pins.contains(pin.id);
    });
  }
  home.pin_count = home.pins.size();
  if (inventory != HomeInventory::kAllPins && home.pins.size() > 3) home.pins.resize(3);
  return home;
}

LibraryReturnTracker::LibraryReturnTracker() = default;
LibraryReturnTracker::~LibraryReturnTracker() = default;

void LibraryReturnTracker::Observe(
    const Library& library, const std::map<std::string, LibraryDisposition>& dispositions,
    int64_t now_ms) {
  holding_working_.clear();
  next_change_at_ = 0;
  std::set<std::string_view> present;
  const LibraryDisposition untouched;
  for (const auto* chat : LibraryChats(library)) {
    const auto& id = chat->chat.id;
    present.insert(id);
    const auto state = dispositions.find(id);
    const auto& disposition = state == dispositions.end() ? untouched : state->second;
    const auto shelf = ClassifyLibraryChat(*chat, disposition, now_ms).shelf;
    if (shelf == LibraryShelf::kActive) {
      working_.insert_or_assign(id, Watch{disposition});
      returned_at_.erase(id);
      continue;
    }
    if (shelf != LibraryShelf::kRecent) {
      working_.erase(id);
      returned_at_.erase(id);
      continue;
    }
    auto watch = working_.find(id);
    if (watch == working_.end()) continue;
    if (watch->second.disposition != disposition) {
      working_.erase(watch);
      continue;
    }
    // A user request is immediately actionable. A client catching up to a
    // minute-old completion also has no reason to wait for a continuation.
    if (NeedsYou(chat->chat.status) ||
        (chat->completed_at && chat->completed_at <= now_ms - base::Minutes(1).InMilliseconds())) {
      returned_at_[id] = now_ms;
      working_.erase(watch);
      continue;
    }
    int64_t& deadline = watch->second.deadline;
    if (!deadline) deadline = now_ms + base::Seconds(2).InMilliseconds();
    if (now_ms >= deadline) {
      returned_at_[id] = deadline;
      working_.erase(watch);
      continue;
    }
    holding_working_.insert(id);
    if (!next_change_at_ || deadline < next_change_at_) next_change_at_ = deadline;
  }
  auto absent = [&](const auto& item) { return !present.contains(item.first); };
  std::erase_if(working_, absent);
  std::erase_if(returned_at_, absent);
}

Activity ArrangeActivity(const Library& library,
                         const std::map<std::string, LibraryDisposition>& dispositions,
                         int64_t now_ms, const std::map<std::string, int64_t>& returned_at,
                         const std::set<std::string>& holding_working) {
  struct Ranked {
    raw_ptr<const LibraryChat> chat;
    LibraryPlacement placement;
  };
  std::vector<Ranked> rows;
  Activity result;
  const LibraryDisposition untouched;
  for (const LibraryChat* chat : LibraryChats(library)) {
    const std::string& id = chat->chat.id;
    const auto state = dispositions.find(id);
    auto placement = ClassifyLibraryChat(*chat,
        state == dispositions.end() ? untouched : state->second, now_ms);
    if (placement.shelf == LibraryShelf::kRecent) {
      if (holding_working.contains(id) && !NeedsYou(chat->chat.status)) {
        placement.shelf = LibraryShelf::kActive;
        placement.sort_at = chat->last_user_at ? chat->last_user_at : chat->updated_at;
      } else if (auto returned = returned_at.find(id); returned != returned_at.end()) {
        placement.sort_at = std::max(placement.sort_at, returned->second);
      }
    }
    const int64_t next = placement.next_change_at;
    if (next && (!result.next_change_at || next < result.next_change_at))
      result.next_change_at = next;
    rows.push_back({chat, placement});
  }
  std::ranges::stable_sort(rows, [](const Ranked& left, const Ranked& right) {
    const auto& a = left.placement;
    const auto& b = right.placement;
    if (a.shelf != b.shelf) return a.shelf < b.shelf;
    if (a.shelf == LibraryShelf::kPinned) return false;  // Keep the daemon's pin order.
    if (a.sort_at == b.sort_at) return left.chat->chat.id < right.chat->chat.id;
    return a.shelf == LibraryShelf::kSnoozed ? a.sort_at < b.sort_at : a.sort_at > b.sort_at;
  });
  for (const auto& row : rows) {
    switch (row.placement.shelf) {
      case LibraryShelf::kPinned: result.pinned.push_back(*row.chat); break;
      case LibraryShelf::kActive: result.active.push_back(*row.chat); break;
      case LibraryShelf::kRecent: result.recent.push_back(*row.chat); break;
      case LibraryShelf::kSnoozed: result.snoozed.push_back(*row.chat); break;
      case LibraryShelf::kSettled: result.settled.push_back(*row.chat); break;
    }
  }
  return result;
}

std::vector<std::string> StandardProjectOrder(const Library& library,
                                               const std::vector<std::string>& saved) {
  std::map<std::string, std::u16string> titles;
  for (const auto& project : library.projects)
    titles.emplace(project.id, base::i18n::ToLower(project.name));
  std::vector<std::string> result;
  for (const auto& id : saved) {
    if (titles.erase(id)) result.push_back(id);
  }
  const size_t first_new = result.size();
  for (const auto& [id, title] : titles) result.push_back(id);
  std::sort(result.begin() + first_new, result.end(), [&titles](const auto& a, const auto& b) {
    const auto& left = titles.at(a);
    const auto& right = titles.at(b);
    return left != right ? left < right : a < b;
  });
  return result;
}

std::vector<LibraryProject> ProjectFolders(const Library& found, const Library& library,
                                           const std::vector<std::string>& order,
                                           bool searching, bool activity_style) {
  std::map<std::string, LibraryProject> folders;
  for (const auto& project : library.projects) {
    folders.emplace(project.id, LibraryProject{.id = project.id, .name = project.name,
        .color = project.color, .more = !library.has_activity_inventory && project.more});
  }
  for (const auto* chat : LibraryChats(found)) {
    auto folder = folders.find(chat->project_id);
    if (folder != folders.end()) folder->second.chats.push_back(*chat);
  }
  std::set<std::string> matched;
  if (searching)
    for (const auto& project : found.projects) matched.insert(project.id);
  std::vector<LibraryProject> result;
  for (const auto& id : order) {
    auto it = folders.find(id);
    if (it == folders.end()) continue;
    auto& folder = it->second;
    if (searching && folder.chats.empty() && !matched.contains(id)) continue;
    NewestFirst(folder.chats);
    result.push_back(std::move(folder));
  }
  if (activity_style) {
    // Title order breaks ties and keeps empty folders together at the end.
    std::ranges::stable_sort(result, std::ranges::greater(), [](const LibraryProject& folder) {
      return folder.chats.empty() ? int64_t{-1} : LibraryActivityAt(folder.chats.front());
    });
  }
  return result;
}

std::vector<DateGroup> GroupByDate(const Library& library, base::Time now) {
  std::vector<LibraryChat> chats;
  for (const auto* chat : LibraryChats(library)) chats.push_back(*chat);
  NewestFirst(chats);
  // The local midnight `days` before today's, through noon so a daylight saving change can't skip a day.
  const base::Time today = now.LocalMidnight();
  auto midnight = [&today](int days) {
    return (today - base::Days(days) + base::Hours(12)).LocalMidnight();
  };
  const base::Time yesterday = midnight(1), week = midnight(7), month = midnight(30);
  base::Time::Exploded current;
  now.LocalExplode(&current);
  std::vector<DateGroup> groups;
  for (auto& chat : chats) {
    const base::Time at = base::Time::FromMillisecondsSinceUnixEpoch(LibraryActivityAt(chat));
    DateGroup key;
    if (at >= today) {
      key.bucket = DateBucket::kToday;
    } else if (at >= yesterday) {
      key.bucket = DateBucket::kYesterday;
    } else if (at >= week) {
      key.bucket = DateBucket::kPrevious7Days;
    } else if (at >= month) {
      key.bucket = DateBucket::kPrevious30Days;
    } else {
      base::Time::Exploded when;
      at.LocalExplode(&when);
      key.year = when.year;
      key.bucket = when.year == current.year ? DateBucket::kMonth : DateBucket::kYear;
      if (key.bucket == DateBucket::kMonth) key.month = when.month;
    }
    if (groups.empty() || groups.back().bucket != key.bucket || groups.back().year != key.year ||
        groups.back().month != key.month) {
      groups.push_back(std::move(key));
    }
    groups.back().chats.push_back(std::move(chat));
  }
  return groups;
}

std::string DateGroupKey(const DateGroup& group) {
  switch (group.bucket) {
    case DateBucket::kToday: return "today";
    case DateBucket::kYesterday: return "yesterday";
    case DateBucket::kPrevious7Days: return "previous-7";
    case DateBucket::kPrevious30Days: return "previous-30";
    case DateBucket::kMonth: return base::StringPrintf("%04d-%02d", group.year, group.month);
    case DateBucket::kYear: return base::NumberToString(group.year);
  }
  return std::string();
}

Library FilterLibrary(const Library& library, std::u16string_view query,
                      bool search_projects, const std::vector<Chat>& message_hits) {
  if (query.empty()) return library;
  const std::u16string needle = base::i18n::ToLower(query);
  auto contains = [&](const std::u16string& title) {
    return base::i18n::ToLower(title).find(needle) != std::u16string::npos;
  };
  std::set<std::string> named_projects;
  std::map<std::string_view, const Chat*> snippets;
  if (search_projects) {
    for (const auto& project : library.projects)
      if (contains(project.name)) named_projects.insert(project.id);
    for (const auto& hit : message_hits) snippets.emplace(hit.id, &hit);
  }
  auto matching = [&](const std::vector<LibraryChat>& chats) {
    std::vector<LibraryChat> result;
    for (const auto& row : chats) {
      if (named_projects.contains(row.project_id) || contains(row.chat.title)) {
        result.push_back(row);
      } else if (auto hit = snippets.find(row.chat.id); hit != snippets.end()) {
        result.push_back(row);
        result.back().chat.match_snippet = hit->second->match_snippet;
        result.back().chat.match_turn = hit->second->match_turn;
        result.back().chat.match_role = hit->second->match_role;
      }
    }
    return result;
  };
  Library result;
  result.pinned = matching(library.pinned);
  result.activity_chats = matching(library.activity_chats);
  result.loose = matching(library.loose);
  std::map<std::string_view, std::vector<LibraryChat>> older;
  for (const auto& chat : result.activity_chats) {
    if (chat.project_id.empty()) result.loose.push_back(chat);
    else older[chat.project_id].push_back(chat);
  }
  for (const auto& project : library.projects) {
    const bool named = named_projects.contains(project.id);
    auto chats = named ? project.chats : matching(project.chats);
    if (auto found = older.find(project.id); found != older.end())
      chats.insert(chats.end(), found->second.begin(), found->second.end());
    if (named || !chats.empty())
      result.projects.push_back({project.id, project.name, project.color, std::move(chats), false});
  }
  return result;
}
}  // namespace aux
