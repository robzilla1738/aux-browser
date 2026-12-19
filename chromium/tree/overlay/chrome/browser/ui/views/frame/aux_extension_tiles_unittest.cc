// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_extension_tiles.h"

#include "testing/gtest/include/gtest/gtest.h"

namespace aux::extension_tiles {
namespace {

TEST(AuxExtensionTiles, PinnedComeFirstInTheirOrderThenTheRestByName) {
  EXPECT_EQ(Order({"c", "a"}, {"a", "b", "c", "d"}), (Ids{"c", "a", "b", "d"}));
  // A pin whose extension is gone isn't shown.
  EXPECT_EQ(Order({"x", "b"}, {"a", "b"}), (Ids{"b", "a"}));
}

TEST(AuxExtensionTiles, DroppingAmongThePinnedPinsItThere) {
  EXPECT_EQ(PinnedAfterDrop({"a", "b"}, "d", 0), (Ids{"d", "a", "b"}));
  // Just after the last pin is still among them.
  EXPECT_EQ(PinnedAfterDrop({"a", "b"}, "d", 2), (Ids{"a", "b", "d"}));
  // A pinned tile moves within them.
  EXPECT_EQ(PinnedAfterDrop({"a", "b", "c"}, "a", 2), (Ids{"b", "c", "a"}));
}

TEST(AuxExtensionTiles, DroppingAmongTheRestUnpinsIt) {
  EXPECT_EQ(PinnedAfterDrop({"a", "b"}, "b", 3), (Ids{"a"}));
  EXPECT_EQ(PinnedAfterDrop({"a"}, "d", 4), (Ids{"a"}));
}

TEST(AuxExtensionTiles, TheSlotUnderThePointerSplitsEachGapInHalf) {
  // Six 34-wide tiles with 6 between them.
  EXPECT_EQ(SlotAt(0, 0, 6, 34, 6, 10), 0u);
  EXPECT_EQ(SlotAt(36, 10, 6, 34, 6, 10), 0u);
  EXPECT_EQ(SlotAt(37, 10, 6, 34, 6, 10), 1u);
  EXPECT_EQ(SlotAt(10, 45, 6, 34, 6, 10), 6u);
  // Past the last tile, it is the last.
  EXPECT_EQ(SlotAt(200, 45, 6, 34, 6, 10), 9u);
  EXPECT_EQ(SlotAt(-20, -20, 6, 34, 6, 10), 0u);
}

TEST(AuxExtensionTiles, PinnedStripLayoutFitsAndOverflowsWithoutClipping) {
  EXPECT_EQ(ComputePinnedStripLayout(0, 200, 28, 2),
            (PinnedStripLayout{0, 0}));
  EXPECT_EQ(ComputePinnedStripLayout(1, 28, 28, 2),
            (PinnedStripLayout{1, 0}));
  EXPECT_EQ(ComputePinnedStripLayout(3, 88, 28, 2),
            (PinnedStripLayout{3, 0}));
  EXPECT_EQ(ComputePinnedStripLayout(3, 87, 28, 2),
            (PinnedStripLayout{1, 2}));
  EXPECT_EQ(ComputePinnedStripLayout(3, 58, 28, 2),
            (PinnedStripLayout{1, 2}));
  EXPECT_EQ(ComputePinnedStripLayout(3, 57, 28, 2),
            (PinnedStripLayout{0, 3}));
  EXPECT_EQ(ComputePinnedStripLayout(3, 20, 28, 2),
            (PinnedStripLayout{0, 3}));
  EXPECT_EQ(ComputePinnedStripLayout(1, 27, 28, 2),
            (PinnedStripLayout{0, 1}));

  for (size_t n = 2; n <= 12; ++n) {
    for (int width = 28; width <= 400; ++width) {
      const auto plan = ComputePinnedStripLayout(n, width, 28, 2);
      EXPECT_EQ(plan.visible_count + plan.overflow_count, n);
      EXPECT_NE(plan.overflow_count, 1u);
      const size_t slots = plan.visible_count + (plan.overflow_count > 0 ? 1 : 0);
      const int used_width =
          slots ? static_cast<int>(slots) * 28 + static_cast<int>(slots - 1) * 2
                : 0;
      EXPECT_LE(used_width, width);
    }
  }
}

TEST(AuxExtensionTiles, FilterPinnedIdsExcludesAgentAndDuplicates) {
  EXPECT_EQ(FilterPinnedIds({"b", "agent", "a", "b", "", "c"}, "agent"),
            (Ids{"b", "a", "c"}));
}

}  // namespace
}  // namespace aux::extension_tiles
