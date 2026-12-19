// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_live_folder_marks.h"

#include "testing/gtest/include/gtest/gtest.h"

namespace aux::live_folders {
namespace {
// Live folder f1 (entry F1) holds links a and b; live folder f2 (entry F2)
// holds link c inside its subfolder S.
std::string_view Parent(std::string_view id) {
  static const auto* parents = new std::map<std::string, std::string, std::less<>>{
      {"a", "F1"}, {"b", "F1"}, {"S", "F2"}, {"c", "S"}};
  const auto found = parents->find(id);
  return found == parents->end() ? std::string_view()
                                 : std::string_view(found->second);
}

std::vector<Mark> Marks() {
  return {{.id = "f1", .entry_id = "F1", .state = State::kReady, .unread = 2},
          {.id = "f2", .entry_id = "F2", .kind = Kind::kGitHub,
           .state = State::kReady, .unread = 1}};
}

Unread AllUnread() {
  return {{"a", 0}, {"b", 0}, {"c", 0}};
}

// A link opened stays read in every answer until the daemon has it, even
// when telling it failed and the daemon still lists it.
TEST(AuxLiveFolderMarksTest, OpenedLinkStaysReadUntilTheDaemonHasIt) {
  Pending pending;
  pending.opened.insert("a");
  auto marks = Marks();
  auto unread = AllUnread();
  ApplyPending(pending, marks, unread, Parent);
  EXPECT_FALSE(unread.contains("a"));
  EXPECT_TRUE(unread.contains("b"));
  EXPECT_EQ(marks[0].unread, 1);
  // Laid again over what is shown, nothing more goes.
  ApplyPending(pending, marks, unread, Parent);
  EXPECT_EQ(marks[0].unread, 1);
  EXPECT_EQ(unread.size(), 2u);
}

TEST(AuxLiveFolderMarksTest, MarkAllReadClearsLinksAtAnyDepth) {
  Pending pending;
  pending.cleared.insert("f2");
  auto marks = Marks();
  auto unread = AllUnread();
  ApplyPending(pending, marks, unread, Parent);
  EXPECT_FALSE(unread.contains("c"));
  EXPECT_EQ(marks[1].unread, 0);
  EXPECT_EQ(marks[0].unread, 2);
  EXPECT_TRUE(unread.contains("a"));
}

TEST(AuxLiveFolderMarksTest, StoppedFolderLosesItsMarkAndDots) {
  Pending pending;
  pending.stopped.insert("f1");
  auto marks = Marks();
  auto unread = AllUnread();
  ApplyPending(pending, marks, unread, Parent);
  ASSERT_EQ(marks.size(), 1u);
  EXPECT_EQ(marks[0].id, "f2");
  EXPECT_EQ(unread, (Unread{{"c", 0}}));
}

TEST(AuxLiveFolderMarksTest, FolderBeingUpdatedReadsUpdating) {
  Pending pending;
  pending.updating.insert("f2");
  auto marks = Marks();
  auto unread = AllUnread();
  ApplyPending(pending, marks, unread, Parent);
  EXPECT_EQ(marks[0].state, State::kReady);
  EXPECT_EQ(marks[1].state, State::kChecking);
}

// A long Refresh doesn't freeze the marks: answers to reads asked while it
// runs count; only those asked before an action began or was answered don't.
TEST(AuxLiveFolderMarksTest, OnlyReadsAskedBeforeAnActionAreStale) {
  ReadOrder order;
  const uint64_t before = order.Asked();
  order.Acted();
  const uint64_t during = order.Asked();
  EXPECT_FALSE(order.Holds(before));
  EXPECT_TRUE(order.Holds(during));
  order.Acted();
  EXPECT_FALSE(order.Holds(during));
  EXPECT_TRUE(order.Holds(order.Asked()));
}
}  // namespace
}  // namespace aux::live_folders
