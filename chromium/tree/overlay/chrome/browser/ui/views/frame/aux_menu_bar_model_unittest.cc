// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_menu_bar_model.h"

#include <string>
#include <string_view>
#include <vector>

#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {
TEST(AuxMenuBarModelTest, ReadsAllSectionsAndTheBadge) {
  const auto feed = ParseMenuBarFeed(R"({"revision":12,"badge":2,
    "needsYou":[
      {"id":"a","title":"Ship it","projectId":"p","project":"Site","status":"approval","since":1000,
       "detail":"Run npm test","popover":{"id":"pop","kind":"permission-approval","title":"Run npm test?",
       "actions":[{"id":"approve","label":"Approve","primary":true},{"id":"deny","label":"Deny"}]}},
      {"id":"sub","title":"","parentId":"a","projectId":null,"status":"question","since":900},
      {"id":"odd","title":"Later","status":"thinking","since":1}],
    "running":[{"id":"r","title":"Build","status":"working","since":500,"waiting":true}],
    "recent":[{"id":"d","title":"Notes","status":"done","since":800}]})",
                                     u"Untitled");
  ASSERT_TRUE(feed);
  EXPECT_EQ(feed->revision, 12);
  EXPECT_FALSE(feed->unchanged);
  EXPECT_EQ(feed->badge, 2);
  ASSERT_EQ(feed->needs_you.size(), 2u);
  const auto& first = feed->needs_you[0];
  EXPECT_EQ(first.chat.id, "a");
  EXPECT_EQ(first.chat.title, u"Ship it");
  EXPECT_EQ(first.chat.detail, u"Run npm test");
  EXPECT_EQ(first.project_id, "p");
  EXPECT_EQ(first.project, u"Site");
  EXPECT_EQ(first.inbox, (ChatInbox{.status = InboxStatus::kApproval, .since = 1000}));
  ASSERT_TRUE(first.chat.popover);
  EXPECT_EQ(first.chat.popover->kind, "permission-approval");
  ASSERT_EQ(first.chat.popover->actions.size(), 2u);
  EXPECT_EQ(first.chat.popover->actions[0].id, "approve");
  EXPECT_TRUE(first.chat.popover->actions[0].primary);
  const auto& sub = feed->needs_you[1];
  EXPECT_EQ(sub.chat.title, u"Untitled");
  EXPECT_EQ(sub.parent_id, "a");
  EXPECT_TRUE(sub.project_id.empty());
  EXPECT_EQ(sub.inbox.status, InboxStatus::kQuestion);
  ASSERT_EQ(feed->running.size(), 1u);
  EXPECT_EQ(feed->running[0].inbox,
            (ChatInbox{.status = InboxStatus::kWorking, .since = 500, .waiting = true}));
  ASSERT_EQ(feed->recent.size(), 1u);
  EXPECT_EQ(feed->recent[0].inbox, (ChatInbox{.status = InboxStatus::kDone, .since = 800}));
}

TEST(AuxMenuBarModelTest, AnUnreadCompletionStaysInRecentUntilItChangesSection) {
  const auto legacy = ParseMenuBarFeed(
      R"({"revision":1,"needsYou":[{"id":"d","title":"Notes","status":"done","since":800}]})", u"U");
  ASSERT_TRUE(legacy);
  EXPECT_TRUE(legacy->needs_you.empty());
  ASSERT_EQ(legacy->recent.size(), 1u);
  const auto& shown = legacy->recent[0];
  const auto next = ParseMenuBarFeed(
      R"({"revision":2,"recent":[{"id":"d","title":"Summary","status":"done","since":800}]})", u"U");
  ASSERT_TRUE(next);
  ASSERT_EQ(next->recent.size(), 1u);
  EXPECT_EQ(SameAsk(*next, shown), &next->recent[0]);
  const auto resumed = ParseMenuBarFeed(
      R"({"revision":3,"running":[{"id":"d","title":"Summary","status":"working","since":900}]})", u"U");
  ASSERT_TRUE(resumed);
  EXPECT_FALSE(SameAsk(*resumed, shown));
  ASSERT_EQ(resumed->running.size(), 1u);
  EXPECT_FALSE(SameAsk(*next, resumed->running[0]));
}

TEST(AuxMenuBarModelTest, UnchangedCarriesOnlyItsRevision) {
  const auto feed = ParseMenuBarFeed(R"({"unchanged":true,"revision":7})", u"U");
  ASSERT_TRUE(feed);
  EXPECT_TRUE(feed->unchanged);
  EXPECT_EQ(feed->revision, 7);
  EXPECT_TRUE(feed->needs_you.empty() && feed->running.empty() && feed->recent.empty());
}

TEST(AuxMenuBarModelTest, NeedsTheDaemonsRevision) {
  EXPECT_FALSE(ParseMenuBarFeed(R"({"needsYou":[],"running":[],"badge":0})", u"U"));
  EXPECT_FALSE(ParseMenuBarFeed(R"({"revision":-1})", u"U"));
  EXPECT_FALSE(ParseMenuBarFeed(R"({"revision":1.5})", u"U"));
  EXPECT_FALSE(ParseMenuBarFeed("not json", u"U"));
  const auto empty = ParseMenuBarFeed(R"({"revision":0,"badge":-3})", u"U");
  ASSERT_TRUE(empty);
  EXPECT_EQ(empty->badge, 0);
}
TEST(AuxMenuBarModelTest, AnOpenMenuKeepsARowOnlyForTheSameAsk) {
  const auto rows = [](std::string_view needs) {
    return ParseMenuBarFeed(std::string(R"({"revision":1,"needsYou":)") + std::string(needs) + "}", u"U")
        .value();
  };
  const auto approval = [](std::string_view chat, std::string_view popover, std::string_view command) {
    return std::string(R"({"id":")") + std::string(chat) + R"(","title":"T","status":"approval","since":1,"detail":")" +
           std::string(command) + R"(","popover":{"id":")" + std::string(popover) +
           R"(","kind":"permission-approval","title":"Run?","actions":[{"id":"approve","label":"Approve"}]}})";
  };
  const auto shown = rows("[" + approval("a", "p1", "npm test") + "]").needs_you[0];
  // Another approval arriving ahead of it, and its own time moving on: updated in place.
  const auto later = rows("[" + approval("b", "p9", "make") + "," + approval("a", "p1", "npm test") + "]");
  const MenuBarRow* same = SameAsk(later, shown);
  ASSERT_TRUE(same);
  EXPECT_EQ(same, &later.needs_you[1]);
  // Answered (gone), or the chat now asking to run something else: withdrawn.
  EXPECT_FALSE(SameAsk(rows("[]"), shown));
  EXPECT_FALSE(SameAsk(rows("[" + approval("a", "p2", "npm test") + "]"), shown));
  EXPECT_FALSE(SameAsk(rows("[" + approval("a", "p1", "rm -rf build") + "]"), shown));
}
}  // namespace
}  // namespace aux
