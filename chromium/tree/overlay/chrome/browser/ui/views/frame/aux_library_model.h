// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_MODEL_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_MODEL_H_

#include <cstdint>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <vector>

#include "base/time/time.h"
#include "chrome/browser/ui/views/frame/aux_chats_model.h"

namespace aux {
// A chat as the Library lists it: the row's own Chat, plus what orders and
// groups it. Rows compare only the Chat, so a newer time alone keeps them.
struct LibraryChat {
  Chat chat;
  std::string project_id;  // Empty: in no Project.
  // When it was last worked in (its latest run's start, else its creation),
  // in milliseconds since the epoch.
  int64_t updated_at = 0;
  int64_t last_user_at = 0;
  int64_t completed_at = 0;
  int64_t pending_request_at = 0;
  std::string pending_request_id;
  bool has_background_work = false;
  // The person settled it (the daemon's `settled`); the daemon unsettles it
  // when it runs, asks or fails again.
  bool settled = false;
  bool operator==(const LibraryChat&) const = default;
};
struct LibraryProject {
  std::string id;
  std::u16string name;
  std::string color;  // An agent tag color key: "mono", "red", "sky"…
  std::vector<LibraryChat> chats;  // Unpinned, newest first.
  bool more = false;  // Older chats than these exist.
  bool operator==(const LibraryProject&) const = default;
};
// The daemon's inbox shelves (the feed's `shelves`), chat ids: Working, newest
// start first, and Needs you, approval, question, failed, plan, then done,
// newest first within each. Settled chats are on neither.
struct LibraryShelves {
  std::vector<std::string> working;
  std::vector<std::string> needs_you;
  bool operator==(const LibraryShelves&) const = default;
};
// The daemon's /session/for-chrome/library.
struct Library {
  std::vector<LibraryChat> pinned;
  std::vector<LibraryProject> projects;  // Most recently active first.
  std::vector<LibraryChat> loose;  // In no Project.
  bool loose_more = false;
  std::vector<LibraryChat> activity_chats;  // Outside the bounded Project and loose previews.
  bool has_activity_inventory = false;  // Supplemental rows supplied by a current daemon.
  // Absent from an older daemon, and when both shelves are empty.
  std::optional<LibraryShelves> shelves;
  bool operator==(const Library&) const = default;
};
// A /session/for-chrome/library reply. Asked with `since=<revision>`, the
// daemon answers {unchanged: true, revision} when no row changed since then;
// an older daemon sends no revision and always the whole Library.
struct LibraryFeed {
  std::optional<Library> library;  // Absent when unchanged.
  std::optional<int64_t> revision;
  std::optional<int> next_activity_offset;
  std::optional<int> needs_you;  // FeedRevision::needs_you.
};
// Invalid JSON, or "unchanged" without a revision, is failure; absent lists
// are empty and malformed rows are skipped.
std::optional<LibraryFeed> ParseLibraryFeed(std::string_view json,
                                            const std::u16string& untitled);

// The dot on a closed Project folder: the most urgent state among its chats.
// Show the highest-priority status among the chats in a collapsed folder.
enum class FolderDot { kNone, kWorking, kUnread, kFailed, kAttention };
FolderDot FolderDotFor(const std::vector<LibraryChat>& chats);

// A chat waiting on the user: an approval, an answer, a usage limit, or an
// error to look at (the chat-state contract's NEEDS_YOU).
bool NeedsYou(ChatStatus status);

// Times are Unix milliseconds. Zero means no event. A manually settled chat
// reopens on substantive work after activity_at_settle, even with clock skew.
struct LibraryDisposition {
  int64_t settled_at = 0;
  int64_t activity_at_settle = 0;
  int64_t resumed_at = 0;
  int64_t snoozed_at = 0;
  int64_t snoozed_until = 0;
  std::string snoozed_request_id;
  bool operator==(const LibraryDisposition&) const = default;
};
enum class LibraryShelf { kPinned, kActive, kRecent, kSnoozed, kSettled };
struct LibraryPlacement {
  LibraryShelf shelf;
  int64_t sort_at;
  int64_t next_change_at = 0;  // Wake or automatic settlement deadline.
};

int64_t LibraryActivityAt(const LibraryChat& chat);
bool CanSettleLibraryChat(const LibraryChat& chat);
bool CanSnoozeLibraryChat(const LibraryChat& chat);
LibraryPlacement ClassifyLibraryChat(const LibraryChat& chat,
                                     const LibraryDisposition& disposition,
                                     int64_t now_ms);
std::vector<const LibraryChat*> LibraryChats(const Library& library);

// A brief gap between a run and its continuation keeps the Active row in
// place. A real return to Recent moves the conversation to the top once.
class LibraryReturnTracker {
 public:
  LibraryReturnTracker();
  ~LibraryReturnTracker();
  void Observe(const Library& library,
               const std::map<std::string, LibraryDisposition>& dispositions,
               int64_t now_ms);
  const std::set<std::string>& holding_working() const { return holding_working_; }
  const std::map<std::string, int64_t>& returned_at() const { return returned_at_; }
  int64_t next_change_at() const { return next_change_at_; }

 private:
  struct Watch {
    LibraryDisposition disposition;
    int64_t deadline = 0;
  };
  std::map<std::string, Watch> working_;
  std::map<std::string, int64_t> returned_at_;
  std::set<std::string> holding_working_;
  int64_t next_change_at_ = 0;
};

struct Activity {
  std::vector<LibraryChat> pinned, active, recent, snoozed, settled;
  int64_t next_change_at = 0;
};
Activity ArrangeActivity(const Library& library,
                         const std::map<std::string, LibraryDisposition>& dispositions,
                         int64_t now_ms,
                         const std::map<std::string, int64_t>& returned_at = {},
                         const std::set<std::string>& holding_working = {});

// Home is bounded independently of the size of either full collection. With
// the daemon's shelves, Working leads in their order and Needs you follows in
// theirs; without, Needs you holds approvals and questions, oldest first.
struct HomePin {
  std::string id;
  bool project;
  bool operator==(const HomePin&) const = default;
};
struct LibraryHome {
  std::vector<LibraryChat> decisions;
  std::vector<LibraryChat> active, recent, settled, snoozed;
  std::vector<HomePin> pins;
  size_t decision_count = 0;
  size_t pin_count = 0;
};
enum class HomeInventory { kLanding, kAllDecisions, kAllPins };
LibraryHome BuildLibraryHome(const Library& library, const Activity& activity,
                             const std::vector<std::string>& opened,
                             const std::vector<std::string>& pinned_projects,
                             HomeInventory inventory);

// Chats by when they were last worked in, the way chat apps date their history:
// Today, Yesterday, the previous 7 days, the previous 30 days, then each month
// of this year, newest first, then each earlier year. Local days.
enum class DateBucket { kToday, kYesterday, kPrevious7Days, kPrevious30Days, kMonth, kYear };
struct DateGroup {
  DateBucket bucket = DateBucket::kToday;
  int year = 0;   // kMonth and kYear.
  int month = 0;  // kMonth: 1 to 12.
  std::vector<LibraryChat> chats;  // Newest first.
  bool operator==(const DateGroup&) const = default;
};
std::vector<DateGroup> GroupByDate(const Library& library, base::Time now);
// A saved manual order takes precedence. New folders follow in title order.
std::vector<std::string> StandardProjectOrder(const Library& library,
                                               const std::vector<std::string>& saved);
std::vector<LibraryProject> ProjectFolders(const Library& found, const Library& library,
                                           const std::vector<std::string>& order,
                                           bool searching, bool activity_style);
// A date group's lasting name, for the closed groups: "today", "2026-10", "2025"…
std::string DateGroupKey(const DateGroup& group);

// The chats whose title contains `query`, case-insensitively, and only the
// Projects left with any. An empty query keeps everything.
Library FilterLibrary(const Library& library, std::u16string_view query,
                      bool search_projects = false,
                      const std::vector<Chat>& message_hits = {});
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_MODEL_H_
