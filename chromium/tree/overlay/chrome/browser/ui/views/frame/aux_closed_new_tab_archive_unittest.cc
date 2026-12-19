// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
// A normal quit closes every window through the message loop, so the
// organization reconcile still runs after the tabs are gone. It used to archive
// each New Tab row then, and the relaunch restored those tabs without a row.

#include "chrome/browser/ui/views/frame/aux_closed_new_tab_archive.h"

#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {

// Window A holds New Tab row "a", window B holds New Tab row "b".
std::vector<std::string> Rows() { return {"a", "b"}; }

// Also the cancelled quit: a page in B refused to unload, so A is gone for good.
TEST(AuxClosedNewTabArchive, ClosingOneWindowArchivesItsNewTab) {
  EXPECT_EQ(ClosedNewTabToArchive(Rows(), {"b"}, false), "a");
}

TEST(AuxClosedNewTabArchive, NewTabOpenInAnotherWindowStays) {
  EXPECT_EQ(ClosedNewTabToArchive(Rows(), {"a", "b"}, false), std::nullopt);
}

TEST(AuxClosedNewTabArchive, QuitKeepsNewTabsAsEachWindowCloses) {
  // A closes first while B is still open, then B closes.
  EXPECT_EQ(ClosedNewTabToArchive(Rows(), {"b"}, true), std::nullopt);
  EXPECT_EQ(ClosedNewTabToArchive(Rows(), {}, true), std::nullopt);
}

}  // namespace
}  // namespace aux
