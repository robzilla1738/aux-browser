// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_chats_model.h"

#include <set>
#include <string>
#include <vector>

#include "base/strings/stringprintf.h"
#include "base/time/time.h"
#include "chrome/browser/ui/views/frame/aux_library_model.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {
ChatStatus StatusOfRow(const std::string& fields) {
  const auto rows = ParseChatsResponse(
      base::StringPrintf(R"({"recents":[{"id":"c",%s}]})", fields.c_str()), u"Untitled");
  EXPECT_TRUE(rows && rows->size() == 1u);
  return rows && !rows->empty() ? rows->front().status : ChatStatus::kIdle;
}

// The daemon's derived state wins over the raw status it was derived from.
TEST(AuxChatsModelTest, ReadsStateWhenPresent) {
  EXPECT_EQ(StatusOfRow(R"("state":"approval","status":"running")"), ChatStatus::kAwaitingApproval);
  EXPECT_EQ(StatusOfRow(R"("state":"answer")"), ChatStatus::kAwaitingAnswer);
  EXPECT_EQ(StatusOfRow(R"("state":"failed")"), ChatStatus::kError);
  EXPECT_EQ(StatusOfRow(R"("state":"limited")"), ChatStatus::kLimited);
  EXPECT_EQ(StatusOfRow(R"("state":"working")"), ChatStatus::kRunning);
  EXPECT_EQ(StatusOfRow(R"("state":"waiting")"), ChatStatus::kAwaitingInboxEvents);
  EXPECT_EQ(StatusOfRow(R"("state":"done")"), ChatStatus::kFinishedUnread);
}

// T3-02: a chat the user stopped is idle, never Needs you.
TEST(AuxChatsModelTest, StoppedChatIsIdleUnderState) {
  EXPECT_EQ(StatusOfRow(R"("state":"idle","status":"interrupted")"), ChatStatus::kIdle);
  EXPECT_FALSE(NeedsYou(StatusOfRow(R"("state":"idle","status":"aborted")")));
}

// An older daemon sends no state: its status maps as before, and an unknown
// state is treated as absent.
TEST(AuxChatsModelTest, FallsBackToStatus) {
  EXPECT_EQ(StatusOfRow(R"("status":"running")"), ChatStatus::kRunning);
  EXPECT_EQ(StatusOfRow(R"("status":"interrupted")"), ChatStatus::kError);
  EXPECT_EQ(StatusOfRow(R"("state":"later","status":"awaiting-answer")"), ChatStatus::kAwaitingAnswer);
}

TEST(AuxChatsModelTest, AgentReadsStateToo) {
  const auto agent = ParseAgentIdentity(R"({"agent":{"state":"working","status":"idle"}})");
  ASSERT_TRUE(agent);
  EXPECT_EQ(agent->status, ChatStatus::kRunning);
}

TEST(AuxChatsModelTest, AgentNamesTheTabsItWorksIn) {
  const auto agent = ParseAgentIdentity(R"({"agent":{"workingTargets":["T1",7,"T2","T1"]}})");
  ASSERT_TRUE(agent);
  EXPECT_EQ(agent->working_targets, (std::set<std::string>{"T1", "T2"}));
  EXPECT_TRUE(ParseAgentIdentity(R"({"agent":{}})")->working_targets.empty());
}

TEST(AuxChatsModelTest, ChatsFeedRevision) {
  const auto unchanged = ParseFeedRevision(R"({"unchanged":true,"revision":1731000000000})");
  ASSERT_TRUE(unchanged);
  EXPECT_TRUE(unchanged->unchanged);
  EXPECT_EQ(unchanged->revision, 1731000000000);
  const auto whole = ParseFeedRevision(R"({"revision":12,"recents":[]})");
  ASSERT_TRUE(whole);
  EXPECT_FALSE(whole->unchanged);
  EXPECT_EQ(whole->revision, 12);
  EXPECT_FALSE(ParseFeedRevision(R"({"unchanged":true})"));
}

// A limited chat needs the user, and says when its allowance resets.
TEST(AuxChatsModelTest, LimitedRowReadsItsReset) {
  const auto rows = ParseChatsResponse(
      R"({"recents":[{"id":"c","state":"limited","resetAt":"2026-11-08T20:15:00.000Z"}]})", u"U");
  ASSERT_TRUE(rows && rows->size() == 1u);
  EXPECT_TRUE(NeedsYou(rows->front().status));
  base::Time expected;
  ASSERT_TRUE(base::Time::FromUTCString("2026-11-08 20:15:00", &expected));
  EXPECT_EQ(rows->front().reset_at, expected);
  EXPECT_FALSE(ParseIsoTime("2026-11-08T20:15:00"));
  EXPECT_FALSE(ParseIsoTime("2026-13-08T20:15:00Z"));
  EXPECT_EQ(ParseIsoTime("2026-11-08T20:15:00.5Z"), expected + base::Milliseconds(500));
}

TEST(AuxChatsModelTest, FeedsCarryNeedsYou) {
  const auto whole = ParseFeedRevision(R"({"revision":3,"needsYou":2,"recents":[]})");
  ASSERT_TRUE(whole);
  EXPECT_EQ(whole->needs_you, 2);
  const auto unchanged = ParseFeedRevision(R"({"unchanged":true,"revision":3})");
  ASSERT_TRUE(unchanged);
  EXPECT_FALSE(unchanged->needs_you);
  const auto library = ParseLibraryFeed(R"({"revision":4,"needsYou":1})", u"U");
  ASSERT_TRUE(library);
  EXPECT_EQ(library->needs_you, 1);
}

TEST(AuxChatsModelTest, SearchRowsCarryTheirSnippet) {
  const auto rows = ParseSearchResponse(
      R"({"chats":[{"id":"c","title":"T","match":{"turnId":"t","role":"user","snippet":"…the bug"}}]})",
      u"U");
  ASSERT_TRUE(rows && rows->size() == 1u);
  EXPECT_EQ(rows->front().match_snippet, u"…the bug");
  EXPECT_EQ(rows->front().match_turn, "t");
  EXPECT_EQ(rows->front().match_role, "user");
  const auto numeric = ParseSearchResponse(
      R"({"chats":[{"id":"a","match":{"turnId":83,"role":"assistant","snippet":"…"}}]})", u"U");
  ASSERT_TRUE(numeric && numeric->size() == 1u);
  EXPECT_EQ(numeric->front().match_turn, "83");
  EXPECT_FALSE(ParseSearchResponse("not json", u"U"));
}

TEST(AuxLibraryHomeTest, CrowdedAccountSeparatesWorkflowFromHistoryAndPins) {
  Library library;
  for (int project = 0; project < 30; ++project) {
    LibraryProject folder{.id = std::to_string(project)};
    for (int n = 0; n < 10; ++n) {
      const int index = project * 10 + n;
      LibraryChat row{.chat = {.id = std::to_string(index)}, .project_id = folder.id,
                      .updated_at = 1000};
      if (index < 4) row.chat.status = ChatStatus::kRunning;
      if (index == 4) row.chat.status = ChatStatus::kAwaitingApproval;
      if (index == 100 || index == 200) {
        row.chat.pinned = true;
        library.pinned.push_back(row);
      } else {
        folder.chats.push_back(row);
      }
    }
    library.projects.push_back(std::move(folder));
  }
  const std::vector<std::string> opened{"missing", "4", "55", "17", "11", "21"};
  const std::vector<std::string> pinned{"missing", "27", "13"};
  auto home = [&](HomeInventory inventory) {
    return BuildLibraryHome(library, ArrangeActivity(library, {}, 2000), opened, pinned, inventory);
  };
  const auto initial = home(HomeInventory::kLanding);
  ASSERT_EQ(LibraryChats(library).size(), 300u);
  ASSERT_EQ(initial.decision_count, 1u);
  EXPECT_EQ(initial.decisions.front().chat.id, "4");
  ASSERT_EQ(initial.active.size(), 4u);
  EXPECT_EQ(initial.recent.size(), 4u);
  EXPECT_TRUE(initial.settled.empty());
  EXPECT_TRUE(initial.snoozed.empty());
  EXPECT_EQ(initial.pin_count, 4u);
  EXPECT_EQ(initial.pins, (std::vector<HomePin>{{"100", false}, {"27", true}, {"200", false}}));
  EXPECT_EQ(home(HomeInventory::kAllPins).pins.size(), 4u);
  // Two children finish and another requests input; none of these opens a chat.
  auto& children = library.projects.front().chats;
  children[0].chat.status = ChatStatus::kFinishedUnread;
  children[1].chat.status = ChatStatus::kFinishedUnread;
  children[2].chat.status = ChatStatus::kAwaitingAnswer;
  children[3].chat.status = ChatStatus::kError;
  auto changed = home(HomeInventory::kLanding);
  EXPECT_TRUE(changed.active.empty());
  EXPECT_EQ(changed.recent.size(), 7u);
  EXPECT_EQ(changed.decision_count, 2u);
  EXPECT_EQ(changed.decisions.size(), 2u);
  EXPECT_EQ(home(HomeInventory::kAllDecisions).decisions.size(), 2u);
  library.pinned[0].chat.status = ChatStatus::kRunning;
  library.pinned[1].chat.status = ChatStatus::kAwaitingApproval;
  const auto busy_pins = home(HomeInventory::kLanding);
  ASSERT_EQ(busy_pins.active.size(), 1u);
  EXPECT_EQ(busy_pins.active[0].chat.id, "100");
  EXPECT_EQ(busy_pins.decision_count, 3u);
  EXPECT_EQ(busy_pins.pins, (std::vector<HomePin>{{"27", true}, {"13", true}}));
  EXPECT_EQ(busy_pins.pin_count, 2u);
  EXPECT_EQ(home(HomeInventory::kAllPins).pins.size(), 4u);
}

TEST(AuxLibraryHomeTest, IncludesSupplementalRowsOutsideProjectPreview) {
  Library library;
  LibraryProject project{.id = "large"};
  for (int i = 0; i < 50; ++i)
    project.chats.push_back({.chat = {.id = std::to_string(i)}, .project_id = "large"});
  project.more = true;
  library.projects.push_back(std::move(project));
  library.activity_chats.push_back({
      .chat = {.id = "older", .status = ChatStatus::kAwaitingAnswer}, .project_id = "large"});
  library.activity_chats.push_back({
      .chat = {.id = "opened", .status = ChatStatus::kLimited}, .project_id = "large"});
  const auto home = BuildLibraryHome(library, ArrangeActivity(library, {}, 2000), {}, {}, HomeInventory::kLanding);
  ASSERT_EQ(home.decisions.size(), 1u);
  EXPECT_EQ(home.decisions.front().chat.id, "older");
  ASSERT_EQ(home.recent.size(), 1u);
  EXPECT_EQ(home.recent.front().chat.id, "opened");
}

TEST(AuxLibraryHomeTest, HonoursSettlementSnoozeAndNewRequests) {
  Library library{.loose = {
      {.chat = {.id = "quiet"}, .updated_at = 100},
      {.chat = {.id = "snoozed", .status = ChatStatus::kAwaitingAnswer},
       .pending_request_at = 10, .pending_request_id = "one"},
      {.chat = {.id = "wake", .status = ChatStatus::kAwaitingApproval}},
      {.chat = {.id = "continuing"}, .updated_at = 100}}};
  const std::map<std::string, LibraryDisposition> dispositions{
      {"quiet", {.settled_at = 110, .activity_at_settle = 100}},
      {"snoozed", {.snoozed_at = 120, .snoozed_until = 300, .snoozed_request_id = "one"}},
      {"wake", {.snoozed_at = 120, .snoozed_until = 300}}};
  const auto activity = ArrangeActivity(library, dispositions, 200, {}, {"continuing"});
  const auto home = BuildLibraryHome(library, activity, {"quiet", "snoozed"}, {}, HomeInventory::kLanding);
  ASSERT_EQ(home.settled.size(), 1u);
  EXPECT_EQ(home.settled[0].chat.id, "quiet");
  ASSERT_EQ(home.snoozed.size(), 1u);
  EXPECT_EQ(home.snoozed[0].chat.id, "snoozed");
  ASSERT_EQ(home.decisions.size(), 1u);
  EXPECT_EQ(home.decisions[0].chat.id, "wake");
  ASSERT_EQ(home.active.size(), 1u);
  EXPECT_EQ(home.active[0].chat.id, "continuing");
  EXPECT_TRUE(home.recent.empty());
}

// Undoing an archive restores the pinned state of the chat.
TEST(AuxChatsModelTest, UndoPlans) {
  using Steps = std::vector<ChatUndoStep>;
  EXPECT_EQ(PlanChatUndo(ChatChange::kArchive, false, {}), (Steps{{"unarchive"}}));
  EXPECT_EQ(PlanChatUndo(ChatChange::kArchive, true, {}), (Steps{{"unarchive"}, {"pin"}}));
  EXPECT_EQ(PlanChatUndo(ChatChange::kUnpin, true, {}), (Steps{{"pin"}}));
  EXPECT_EQ(PlanChatUndo(ChatChange::kMoveToProject, false, "p"), (Steps{{"move-to-project", "p"}}));
  EXPECT_EQ(PlanChatUndo(ChatChange::kMoveToProject, false, {}), (Steps{{"move-to-project", ""}}));
}

TEST(AuxChatsModelTest, SettleUndoTakesTheRangeBackInOneStep) {
  using Steps = std::vector<ChatUndoStep>;
  EXPECT_EQ(PlanChatUndo(ChatChange::kSettle, false, {}, {"a", "b"}),
            (Steps{{.action = "unsettle", .chat_ids = {"a", "b"}}}));
  EXPECT_TRUE(PlanChatUndo(ChatChange::kSettle, false, {}, {}).empty());
}

// The feeds' inbox: its status, since when, and Waiting only for work.
TEST(AuxChatsInboxTest, ParsesTheFeedsInbox) {
  const auto rows = ParseChatsResponse(R"({"recents":[
      {"id":"w","state":"waiting","inbox":{"status":"working","since":1700000000000,"waiting":true}},
      {"id":"p","inbox":{"status":"plan","since":5,"waiting":true}},
      {"id":"odd","inbox":{"status":"thinking","since":5}},
      {"id":"bad","inbox":{"status":"failed","since":-4}},
      {"id":"none"}]})", u"Untitled");
  ASSERT_TRUE(rows && rows->size() == 5u);
  EXPECT_EQ((*rows)[0].inbox, (ChatInbox{.status = InboxStatus::kWorking,
                                         .since = 1700000000000, .waiting = true}));
  EXPECT_EQ((*rows)[1].inbox, (ChatInbox{.status = InboxStatus::kPlan, .since = 5}));
  EXPECT_FALSE((*rows)[2].inbox);
  EXPECT_EQ((*rows)[3].inbox, (ChatInbox{.status = InboxStatus::kFailed}));
  EXPECT_FALSE((*rows)[4].inbox);
}

// An older daemon sends no inbox: the pill reads the chat's state, untimed.
TEST(AuxChatsInboxTest, OlderDaemonReadsTheState) {
  auto of = [](ChatStatus status) { return InboxOf(Chat{.id = "c", .status = status}); };
  EXPECT_EQ(of(ChatStatus::kAwaitingApproval), (ChatInbox{.status = InboxStatus::kApproval}));
  EXPECT_EQ(of(ChatStatus::kAwaitingAnswer), (ChatInbox{.status = InboxStatus::kQuestion}));
  EXPECT_EQ(of(ChatStatus::kRunning), (ChatInbox{.status = InboxStatus::kWorking}));
  EXPECT_EQ(of(ChatStatus::kAwaitingInboxEvents),
            (ChatInbox{.status = InboxStatus::kWorking, .waiting = true}));
  EXPECT_EQ(of(ChatStatus::kLimited), (ChatInbox{.status = InboxStatus::kFailed}));
  EXPECT_EQ(of(ChatStatus::kFinishedUnread), (ChatInbox{.status = InboxStatus::kDone}));
  EXPECT_FALSE(of(ChatStatus::kIdle));
  Chat told{.id = "c", .status = ChatStatus::kRunning, .inbox = ChatInbox{.status = InboxStatus::kPlan}};
  EXPECT_EQ(InboxOf(told), (ChatInbox{.status = InboxStatus::kPlan}));
}

// Approval, Question, Working, Waiting, Failed, Plan ready, Done; the first
// four count up.
TEST(AuxChatsInboxTest, PillPriorityAndClock) {
  const std::vector<ChatInbox> order{
      {.status = InboxStatus::kApproval}, {.status = InboxStatus::kQuestion},
      {.status = InboxStatus::kWorking}, {.status = InboxStatus::kWorking, .waiting = true},
      {.status = InboxStatus::kFailed}, {.status = InboxStatus::kPlan}, {.status = InboxStatus::kDone}};
  for (size_t index = 1; index < order.size(); ++index)
    EXPECT_LT(InboxRank(order[index - 1]), InboxRank(order[index])) << index;
  for (size_t index = 0; index < order.size(); ++index)
    EXPECT_EQ(InboxTimed(order[index]), index < 4) << index;
  EXPECT_EQ(SplitInboxElapsed(134'999), (InboxClock{.minutes = 2, .seconds = 14}));
  EXPECT_EQ(SplitInboxElapsed(3'723'000), (InboxClock{.hours = 1, .minutes = 2, .seconds = 3}));
  EXPECT_EQ(SplitInboxElapsed(-5), InboxClock());
}

// The daemon's settled mark and shelves: Working, then Needs you, in its order.
TEST(AuxLibraryInboxTest, ShelvesOrderHomeAndSettledIsTheDaemons) {
  auto feed = ParseLibraryFeed(R"({
    "revision":3,
    "loose":{"chats":[
      {"id":"old-run","state":"working","lastUserAt":1,"activeAt":9},
      {"id":"new-run","state":"working","lastUserAt":5,"activeAt":9},
      {"id":"asks","state":"answer","activeAt":4},
      {"id":"approves","state":"approval","activeAt":2},
      {"id":"done","state":"done","activeAt":8},
      {"id":"quiet","activeAt":7,"settled":true}]},
    "shelves":{"working":["new-run","old-run",""],"needsYou":["approves","asks","done","gone"]}
  })", u"Untitled");
  ASSERT_TRUE(feed && feed->library);
  const auto& library = *feed->library;
  ASSERT_TRUE(library.shelves);
  EXPECT_EQ(library.shelves->working, (std::vector<std::string>{"new-run", "old-run"}));
  EXPECT_EQ(library.shelves->needs_you, (std::vector<std::string>{"approves", "asks", "done", "gone"}));
  const auto activity = ArrangeActivity(library, {}, 10);
  const auto home = BuildLibraryHome(library, activity, {}, {}, HomeInventory::kAllDecisions);
  auto ids = [](const std::vector<LibraryChat>& rows) {
    std::vector<std::string> result;
    for (const auto& row : rows) result.push_back(row.chat.id);
    return result;
  };
  EXPECT_EQ(ids(home.active), (std::vector<std::string>{"new-run", "old-run"}));
  EXPECT_EQ(ids(home.decisions), (std::vector<std::string>{"approves", "asks", "done"}));
  EXPECT_EQ(ids(home.settled), (std::vector<std::string>{"quiet"}));
  const auto older = ParseLibraryFeed(R"({"revision":1,"loose":{"chats":[]}})", u"U");
  ASSERT_TRUE(older && older->library);
  EXPECT_FALSE(older->library->shelves);
}

TEST(AuxLibraryFeedTest, WholeLibraryCarriesItsRevision) {
  const auto feed = ParseLibraryFeed(
      R"({"revision":7,"pinned":[{"id":"p","state":"done"}],"loose":{"chats":[]}})", u"Untitled");
  ASSERT_TRUE(feed && feed->library);
  EXPECT_EQ(feed->revision, 7);
  ASSERT_EQ(feed->library->pinned.size(), 1u);
  EXPECT_EQ(feed->library->pinned[0].chat.status, ChatStatus::kFinishedUnread);
}

TEST(AuxLibraryFeedTest, UnchangedHasNoLibrary) {
  const auto feed = ParseLibraryFeed(R"({"unchanged":true,"revision":7})", u"Untitled");
  ASSERT_TRUE(feed);
  EXPECT_FALSE(feed->library);
  EXPECT_EQ(feed->revision, 7);
}

TEST(AuxLibraryFeedTest, UnchangedWithoutRevisionIsFailure) {
  EXPECT_FALSE(ParseLibraryFeed(R"({"unchanged":true})", u"Untitled"));
  EXPECT_FALSE(ParseLibraryFeed("not json", u"Untitled"));
}

TEST(AuxLibraryFeedTest, OlderDaemonHasNoRevision) {
  const auto feed = ParseLibraryFeed(R"({"pinned":[]})", u"Untitled");
  ASSERT_TRUE(feed && feed->library);
  EXPECT_FALSE(feed->revision);
  for (const char* revision : {"-1", "1.5", "\"3\""}) {
    const auto odd = ParseLibraryFeed(base::StringPrintf(R"({"revision":%s})", revision), u"U");
    ASSERT_TRUE(odd && odd->library) << revision;
    EXPECT_FALSE(odd->revision) << revision;
  }
}

TEST(AuxLibraryActivityTest, DeadlineAndManualPlacementFollowRealActivity) {
  constexpr int64_t start = 50'000;
  const int64_t week = base::Days(7).InMilliseconds();
  LibraryChat chat{.chat = {.id = "c"}, .updated_at = start, .completed_at = start + 300};
  auto placement = ClassifyLibraryChat(chat, {}, start + week);
  EXPECT_EQ(placement.shelf, LibraryShelf::kRecent);
  EXPECT_EQ(placement.sort_at, start + 300);
  EXPECT_EQ(placement.next_change_at, start + 300 + week);
  EXPECT_EQ(ClassifyLibraryChat(chat, {}, placement.next_change_at).shelf, LibraryShelf::kSettled);
  LibraryDisposition settled{.settled_at = start + 800, .activity_at_settle = start + 300};
  EXPECT_EQ(ClassifyLibraryChat(chat, settled, start + 801).sort_at, start + 800);
  chat.last_user_at = start + 301;
  EXPECT_EQ(ClassifyLibraryChat(chat, settled, start + 801).shelf, LibraryShelf::kRecent);
  LibraryDisposition resumed{.resumed_at = start + 1000};
  EXPECT_EQ(ClassifyLibraryChat(chat, resumed, start + 3 * week).shelf, LibraryShelf::kRecent);
  chat.chat.status = ChatStatus::kAwaitingAnswer;
  EXPECT_EQ(ClassifyLibraryChat(chat, {}, start + 3 * week).shelf, LibraryShelf::kRecent);
  chat.chat.status = ChatStatus::kIdle;
  chat.has_background_work = true;
  EXPECT_EQ(ClassifyLibraryChat(chat, settled, start + week).shelf, LibraryShelf::kActive);
  EXPECT_FALSE(CanSettleLibraryChat(chat));
}

TEST(AuxLibraryActivityTest, SnoozeSleepsThroughCompletionButWakesForFreshAttention) {
  LibraryChat chat{.chat = {.id = "c", .status = ChatStatus::kRunning}, .updated_at = 100};
  LibraryDisposition snooze{.snoozed_at = 200, .snoozed_until = 500, .snoozed_request_id = "a"};
  EXPECT_TRUE(CanSnoozeLibraryChat(chat));
  chat.chat.status = ChatStatus::kFinishedUnread;
  chat.completed_at = 220;
  auto sleeping = ClassifyLibraryChat(chat, snooze, 300);
  EXPECT_EQ(sleeping.shelf, LibraryShelf::kSnoozed);
  EXPECT_EQ(sleeping.next_change_at, 500);
  EXPECT_EQ(ClassifyLibraryChat(chat, snooze, 500).sort_at, 500);
  chat.chat.status = ChatStatus::kAwaitingAnswer;
  chat.pending_request_id = "a";
  EXPECT_EQ(ClassifyLibraryChat(chat, snooze, 300).shelf, LibraryShelf::kSnoozed);
  chat.pending_request_id = "b";
  EXPECT_EQ(ClassifyLibraryChat(chat, snooze, 300).shelf, LibraryShelf::kRecent);
  chat.chat.status = ChatStatus::kAwaitingApproval;
  EXPECT_FALSE(CanSnoozeLibraryChat(chat));
  EXPECT_EQ(ClassifyLibraryChat(chat, snooze, 300).shelf, LibraryShelf::kRecent);
  chat.chat.status = ChatStatus::kError;
  EXPECT_EQ(ClassifyLibraryChat(chat, snooze, 300).shelf, LibraryShelf::kRecent);
  chat.completed_at = 190;
  EXPECT_EQ(ClassifyLibraryChat(chat, snooze, 300).shelf, LibraryShelf::kSnoozed);
}

TEST(AuxLibraryActivityTest, WholeFeedOrdersEachShelfAndFiltersOverflow) {
  auto feed = ParseLibraryFeed(R"({
    "revision":8,"nextActivityOffset":200,"pinned":[{"id":"p","activeAt":3}],
    "projects":[{"id":"project","name":"Project","chats":[{"id":"a","activeAt":7}]}],
    "loose":{"chats":[{"id":"z","activeAt":1},{"id":"w","activeAt":4,"state":"working","lastUserAt":3}]},
    "activityChats":[{"id":"a","activeAt":7},{"id":"return","activeAt":2,"completedAt":8},
      {"id":"hold","activeAt":4,"lastUserAt":3},{"id":"s1","activeAt":2},{"id":"s2","activeAt":4},
      {"id":"older","title":"Find this","projectId":"project","pendingRequestId":"r",
       "pendingRequestAt":4,"hasBackgroundWork":true}]
  })", u"Untitled");
  ASSERT_TRUE(feed && feed->library);
  EXPECT_EQ(feed->next_activity_offset, 200);
  const auto& library = *feed->library;
  auto shelves = ArrangeActivity(library, {{"s1", {.snoozed_at=8, .snoozed_until=30}},
                                          {"s2", {.snoozed_at=8, .snoozed_until=20}}},
                                  10, {{"z", 9}}, {"hold"});
  auto ids = [](const std::vector<LibraryChat>& rows) {
    std::vector<std::string> result;
    for (const auto& row : rows) result.push_back(row.chat.id);
    return result;
  };
  EXPECT_EQ(ids(shelves.pinned), (std::vector<std::string>{"p"}));
  EXPECT_EQ(ids(shelves.recent), (std::vector<std::string>{"z", "return", "a"}));
  EXPECT_EQ(ids(shelves.active), (std::vector<std::string>{"hold", "w", "older"}));
  EXPECT_EQ(ids(shelves.snoozed), (std::vector<std::string>{"s2", "s1"}));
  EXPECT_EQ(shelves.next_change_at, 20);
  auto found = FilterLibrary(library, u"find");
  ASSERT_EQ(found.projects.size(), 1u);
  EXPECT_EQ(ids(found.projects.front().chats), (std::vector<std::string>{"older"}));
  ASSERT_EQ(found.activity_chats.size(), 1u);
  EXPECT_EQ(found.activity_chats.front().pending_request_id, "r");
  EXPECT_EQ(found.activity_chats.front().pending_request_at, 4);
  EXPECT_TRUE(found.activity_chats.front().has_background_work);
}

TEST(AuxLibraryActivityTest, WorkingGraceCancelsOnContinuationAndReturnsOnlyOnce) {
  Library library;
  library.loose.push_back({.chat = {.id = "work", .status = ChatStatus::kRunning}, .updated_at = 900});
  auto& chat = library.loose.front();
  LibraryReturnTracker tracker;
  tracker.Observe(library, {}, 1000);
  chat.chat.status = ChatStatus::kIdle;
  chat.completed_at = 1100;
  tracker.Observe(library, {}, 1100);
  EXPECT_TRUE(tracker.holding_working().contains("work"));
  EXPECT_EQ(tracker.next_change_at(), 3100);
  tracker.Observe(library, {}, 3099);
  EXPECT_TRUE(tracker.returned_at().empty());
  chat.chat.status = ChatStatus::kRunning;
  tracker.Observe(library, {}, 3100);
  EXPECT_EQ(tracker.next_change_at(), 0);
  EXPECT_TRUE(tracker.holding_working().empty());
  chat.chat.status = ChatStatus::kFinishedUnread;
  chat.completed_at = 3200;
  tracker.Observe(library, {}, 3200);
  tracker.Observe(library, {}, 5200);
  ASSERT_EQ(tracker.returned_at().at("work"), 5200);
  tracker.Observe(library, {}, 6200);
  EXPECT_EQ(tracker.returned_at().at("work"), 5200);
  EXPECT_TRUE(tracker.holding_working().empty());
  EXPECT_EQ(tracker.next_change_at(), 0);
  tracker.Observe({}, {}, 6300);
  EXPECT_TRUE(tracker.returned_at().empty());
}

TEST(AuxLibraryActivityTest, ActionableStaleOrExplicitTransitionsSkipTheWorkingGrace) {
  Library library;
  for (auto id : {"question", "old", "moved", "snoozed"})
    library.loose.push_back({.chat = {.id = id, .status = ChatStatus::kRunning}, .updated_at = 10});
  LibraryReturnTracker tracker;
  tracker.Observe(library, {}, 100000);
  for (auto& chat : library.loose) chat.chat.status = ChatStatus::kIdle;
  library.loose[0].chat.status = ChatStatus::kAwaitingAnswer;
  library.loose[1].completed_at = 40001;
  tracker.Observe(library, {{"moved", {.resumed_at = 100001}},
                            {"snoozed", {.snoozed_at = 100000, .snoozed_until = 200000}}},
                  100001);
  EXPECT_TRUE(tracker.holding_working().empty());
  EXPECT_EQ(tracker.returned_at().size(), 2u);
  EXPECT_EQ(tracker.returned_at().at("question"), 100001);
  EXPECT_EQ(tracker.returned_at().at("old"), 100001);
  EXPECT_EQ(tracker.next_change_at(), 0);
}

TEST(AuxLibraryFeedTest, ZeroInitialActivityOffsetContinuesAtFirstSupplementalRow) {
  const auto feed = ParseLibraryFeed(R"({"revision":1,"nextActivityOffset":0})", u"Untitled");
  ASSERT_TRUE(feed);
  EXPECT_EQ(feed->next_activity_offset, 0);
  EXPECT_FALSE(ParseLibraryFeed(R"({"revision":1,"nextActivityOffset":-1})", u"Untitled"));
}

TEST(AuxLibraryStandardTest, DatesIncludeEveryChatOnceAtItsLastActivity) {
  const auto today = base::Time::Now().LocalMidnight() + base::Hours(12);
  const auto at = today.InMillisecondsSinceUnixEpoch();
  const auto yesterday = (today - base::Days(1)).InMillisecondsSinceUnixEpoch();
  Library library;
  library.pinned.push_back({.chat = {.id = "pin"}, .updated_at = yesterday});
  library.projects.push_back({.id = "p", .chats = {
      {.chat = {.id = "project"}, .project_id = "p", .updated_at = yesterday, .completed_at = at}}});
  library.loose.push_back({.chat = {.id = "loose"}, .updated_at = yesterday});
  library.activity_chats.push_back(library.pinned.front());
  library.activity_chats.push_back({.chat = {.id = "overflow"}, .updated_at = yesterday,
                                    .last_user_at = at - 100});
  const auto dates = GroupByDate(library, today);
  ASSERT_EQ(dates.size(), 2u);
  EXPECT_EQ(DateGroupKey(dates[0]), "today");
  ASSERT_EQ(dates[0].chats.size(), 2u);
  EXPECT_EQ(dates[0].chats[0].chat.id, "project");
  EXPECT_EQ(dates[0].chats[1].chat.id, "overflow");
  EXPECT_EQ(DateGroupKey(dates[1]), "yesterday");
  ASSERT_EQ(dates[1].chats.size(), 2u);
  EXPECT_EQ(dates[1].chats[0].chat.id, "loose");
  EXPECT_EQ(dates[1].chats[1].chat.id, "pin");
}

TEST(AuxLibraryStandardTest, ProjectOrderAndMembershipAreIndependentOfFeedPreviews) {
  auto feed = ParseLibraryFeed(R"({
    "pinned":[{"id":"pin","projectId":"z","activeAt":10}],
    "projects":[{"id":"z","name":"Zeta","more":true,"chats":[{"id":"child","activeAt":1}]},
                {"id":"a","name":"Alpha"},{"id":"b","name":"alpha"}],
    "loose":{"chats":[{"id":"loose","activeAt":99}]},
    "activityChats":[{"id":"older","projectId":"z","activeAt":1,"completedAt":20}]
  })", u"Untitled");
  ASSERT_TRUE(feed && feed->library);
  const Library& library = *feed->library;
  const auto defaults = StandardProjectOrder(library, {});
  EXPECT_EQ(defaults, (std::vector<std::string>{"a", "b", "z"}));
  const auto saved = StandardProjectOrder(library, {"missing", "b", "b", "z"});
  EXPECT_EQ(saved, (std::vector<std::string>{"b", "z", "a"}));
  const auto folders = ProjectFolders(library, library, saved, false, false);
  ASSERT_EQ(folders.size(), 3u);
  EXPECT_TRUE(folders[0].chats.empty());
  EXPECT_EQ(folders[1].id, "z");
  EXPECT_FALSE(folders[1].more);
  ASSERT_EQ(folders[1].chats.size(), 3u);
  EXPECT_EQ(folders[1].chats[0].chat.id, "older");
  EXPECT_EQ(folders[1].chats[1].chat.id, "pin");
  EXPECT_EQ(folders[1].chats[2].chat.id, "child");
  EXPECT_EQ(ProjectFolders(library, library, defaults, false, true).front().id, "z");
  Library search;
  search.projects.push_back({.id = "b"});
  search.pinned = library.pinned;
  const auto results = ProjectFolders(search, library, defaults, true, false);
  ASSERT_EQ(results.size(), 2u);
  EXPECT_EQ(results[0].id, "b");
  EXPECT_EQ(results[1].chats.front().chat.id, "pin");
}
}  // namespace
}  // namespace aux
