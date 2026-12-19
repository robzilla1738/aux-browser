// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#include "chrome/browser/ui/tabs/aux_reopened_tab.h"

#include <limits>

#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {
// NU-01: Recently Closed never carried the sidebar id, so Cmd+Shift+T made a
// new tab in the Space on screen.
TEST(AuxReopenedTabTest, ExtraDataCarriesIdAndPlace) {
  std::map<std::string, std::string> extra;
  WriteReopenedTabExtraData("entry", 3, extra);
  EXPECT_EQ(extra.at(kReopenedTabIdKey), "entry");
  EXPECT_EQ(ReadReopenedTabOrder(extra), 3u);
}

TEST(AuxReopenedTabTest, UnknownPlaceIsLeftOut) {
  std::map<std::string, std::string> extra;
  WriteReopenedTabExtraData("entry", std::nullopt, extra);
  EXPECT_EQ(extra.at(kReopenedTabIdKey), "entry");
  EXPECT_FALSE(extra.contains(kReopenedTabOrderKey));
  EXPECT_EQ(ReadReopenedTabOrder(extra), std::nullopt);
}

TEST(AuxReopenedTabTest, OnlyExactOrdersRead) {
  for (const char* text : {"", "-1", " 2", "02", "x", "18446744073709551616"}) {
    EXPECT_EQ(ReadReopenedTabOrder({{kReopenedTabOrderKey, text}}), std::nullopt) << text;
  }
  EXPECT_EQ(ReadReopenedTabOrder({{kReopenedTabOrderKey, "0"}}), 0u);
}

TEST(AuxReopenedTabTest, PlacesAtItsOrderInItsSpace) {
  EXPECT_EQ(PlaceReopenedTab(2, "work", "work"), (ReopenedTabPlacement{2, false}));
  EXPECT_EQ(PlaceReopenedTab(std::nullopt, "work", "work"),
            (ReopenedTabPlacement{std::numeric_limits<uint64_t>::max(), false}));
}

TEST(AuxReopenedTabTest, AnotherSpaceSwitchesThere) {
  EXPECT_EQ(PlaceReopenedTab(1, "home", "work"), (ReopenedTabPlacement{1, true}));
}
}  // namespace
}  // namespace aux
