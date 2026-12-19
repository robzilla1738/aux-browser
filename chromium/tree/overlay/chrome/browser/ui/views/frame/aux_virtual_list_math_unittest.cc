// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_virtual_list_math.h"

#include <vector>

#include "testing/gtest/include/gtest/gtest.h"

namespace aux::virtual_list_math {
namespace {

constexpr int kRowHeight = 32;
constexpr int kRowGap = 2;
constexpr int kStride = 34;

TEST(AuxVirtualListMathTest, TotalHeightMatchesBoxLayout) {
  EXPECT_EQ(TotalHeight(0, kRowHeight, kRowGap), 0);
  EXPECT_EQ(TotalHeight(1, kRowHeight, kRowGap), 32);
  EXPECT_EQ(TotalHeight(2, kRowHeight, kRowGap), 66);
  EXPECT_EQ(TotalHeight(10, kRowHeight, kRowGap), 338);
  EXPECT_EQ(TotalHeight(500, kRowHeight, kRowGap), 16998);
  EXPECT_EQ(RowBounds(0, 228, kRowHeight, kRowGap), gfx::Rect(0, 0, 228, 32));
  EXPECT_EQ(RowBounds(499, 228, kRowHeight, kRowGap),
            gfx::Rect(0, 499 * kStride, 228, 32));
  EXPECT_EQ(RowBounds(499, 228, kRowHeight, kRowGap).bottom(),
            TotalHeight(500, kRowHeight, kRowGap));
}

TEST(AuxVirtualListMathTest, RowIndexAtYMatchesLinearScanExactly) {
  EXPECT_EQ(RowIndexAtY(0, 0, kRowHeight, kRowGap), -1);
  constexpr size_t kCount = 50;
  for (int y = -20; y <= TotalHeight(kCount, kRowHeight, kRowGap) + 40; ++y) {
    int linear = static_cast<int>(kCount) - 1;
    for (size_t i = 0; i < kCount; ++i) {
      const int bottom = RowTop(i, kRowHeight, kRowGap) + kRowHeight;
      if (y < bottom + kRowGap) {
        linear = static_cast<int>(i);
        break;
      }
    }
    EXPECT_EQ(RowIndexAtY(y, kCount, kRowHeight, kRowGap), linear) << "y=" << y;
  }
}

TEST(AuxVirtualListMathTest, EmptyViewportFallsBackToBoundedInitialWindow) {
  // Unlaid-out startup with 500 tabs materializes only the initial fallback cap.
  EXPECT_EQ(VisibleRange(500, 0, 0, kRowHeight, kRowGap), (Range{0, 40}));
  EXPECT_EQ(VisibleRange(12, 0, 0, kRowHeight, kRowGap), (Range{0, 12}));
  EXPECT_EQ(NextMaterializedRange({}, 500, 0, 0, kRowHeight, kRowGap),
            (Range{0, 40}));
  // When first layout reveals a ~700px top viewport (rows 0..21), the initial
  // [0, 40) window already covers the safe buffer [0, 25) within max_excess
  // -> zero churn on first layout!
  EXPECT_EQ(NextMaterializedRange({0, 40}, 500, 0, 700, kRowHeight, kRowGap),
            (Range{0, 40}));
}

TEST(AuxVirtualListMathTest, ScrollHysteresisEliminatesPerPixelChurn) {
  constexpr size_t kCount = 500;
  constexpr int kViewportHeight = 700;  // ~21 rows visible
  Range current =
      NextMaterializedRange({}, kCount, 0, kViewportHeight, kRowHeight, kRowGap);
  EXPECT_EQ(current, (Range{0, 33}));

  // Small scroll down by 3 rows (~102px): visible [3, 24), safe [0, 28) is
  // still covered by [0, 33) -> exact same range reused (zero churn).
  Range after_small = NextMaterializedRange(
      current, kCount, 102, 102 + kViewportHeight, kRowHeight, kRowGap);
  EXPECT_EQ(after_small, current);

  // Scroll down past the buffer threshold (~340px / 10 rows): slides smoothly
  // to [0, 43) centered around visible [10, 31) with 12-row overscan.
  Range after_slide = NextMaterializedRange(
      current, kCount, 340, 340 + kViewportHeight, kRowHeight, kRowGap);
  EXPECT_EQ(after_slide, (Range{0, 43}));

  // Walk smoothly 1px at a time across 200 rows: verify every visible row is
  // always covered and window updates happen infrequently (< 1 per 200px).
  int transitions = 0;
  Range cursor = current;
  for (int y = 0; y <= 200 * kStride; y += 8) {
    const Range vis =
        VisibleRange(kCount, y, y + kViewportHeight, kRowHeight, kRowGap);
    const Range next = NextMaterializedRange(cursor, kCount, y,
                                             y + kViewportHeight, kRowHeight,
                                             kRowGap);
    EXPECT_TRUE(next.Covers(vis)) << "y=" << y;
    EXPECT_LE(next.size(), 64u) << "y=" << y;
    if (next != cursor) {
      ++transitions;
      cursor = next;
    }
  }
  // 200 rows / ~8-row stride between window slides => ~25 updates over 850 steps.
  EXPECT_GT(transitions, 10);
  EXPECT_LT(transitions, 40);
}

TEST(AuxVirtualListMathTest, ViewportOutsideListKeepsEdgeOverscanReady) {
  // Scrolled above list (into Bookmarks): keeps top overscan ready.
  EXPECT_EQ(NextMaterializedRange({}, 500, -500, -100, kRowHeight, kRowGap),
            (Range{0, 12}));
  // Scrolled past list bottom: keeps bottom overscan ready.
  EXPECT_EQ(NextMaterializedRange({}, 500, 18000, 18700, kRowHeight, kRowGap),
            (Range{488, 500}));
  // List shrinks below previous window (e.g. closing tabs or collapsing folder).
  EXPECT_EQ(NextMaterializedRange({200, 245}, 150, 0, 700, kRowHeight, kRowGap),
            (Range{0, 33}));
  EXPECT_EQ(NextMaterializedRange({0, 40}, 0, 0, 700, kRowHeight, kRowGap),
            (Range{0, 0}));
}

TEST(AuxVirtualListMathTest, GroupInsetFollowsTheFinalDescendantOnly) {
  // Two open folders, one containing an open subfolder. Both groups
  // include the full last highlight and a single five-point bottom inset.
  const std::vector<int> depth = {0, 1, 2, 1, 0, 1, 1};
  RowLayout layout(depth.size(), 34, 3, 5, [&](size_t i) { return depth.at(i) > 0; });
  const std::vector<int> tops = {0, 37, 74, 111, 153, 190, 227, 269};
  for (size_t i = 0; i < depth.size(); ++i) {
    EXPECT_EQ(layout.Bounds(i, 270), gfx::Rect(0, tops[i], 270, 34));
    for (int y = tops[i]; y < tops[i + 1]; ++y)
      EXPECT_EQ(layout.IndexAtY(y), static_cast<int>(i)) << y;
  }
  EXPECT_EQ(layout.Top(4) - 3 - layout.Bounds(3, 270).bottom(), 5);
  EXPECT_EQ(layout.Total() - layout.Bounds(6, 270).bottom(), 5);
  EXPECT_EQ(layout.Top(depth.size()), layout.Total() + 3);
  EXPECT_EQ(layout.Place(-1, 4, true).top, 148);
  EXPECT_EQ(layout.Place(-1, 4, false).top, 153);
  EXPECT_EQ(layout.Place(4, 4, true).top, 148);
}

TEST(AuxVirtualListMathTest, DropPreviewMatchesTheNewOrderAtEveryGroupEdge) {
  // Include single children, adjacent groups, a nested branch, external
  // inserts and moves that keep the index but change group ownership.
  const std::vector<int> depths = {0, 1, 0, 1, 2, 1, 0, 0, 1};
  const int count = static_cast<int>(depths.size());
  RowLayout layout(count, 34, 3, 5, [&](size_t i) { return depths.at(i) > 0; });
  for (int source = -1; source < count; ++source) {
    for (int gap = 0; gap <= count; ++gap) {
      for (bool nested : {false, true}) {
        const auto preview = layout.Place(source, gap, nested);
        int top = 0;
        bool previous = false;
        const auto append = [&](bool child) {
          if (previous && !child) top += 5;
          previous = child;
          top += 37;
          return top - 37;
        };
        for (int i = 0; i <= count; ++i) {
          if (i == gap) EXPECT_EQ(preview.top, append(nested));
          if (i == source || i == count) continue;
          EXPECT_EQ(layout.Top(i) + preview.Shift(i), append(depths.at(i) > 0))
              << "source=" << source << " gap=" << gap << " row=" << i;
        }
      }
    }
  }
}

TEST(AuxVirtualListMathTest, CollapseRemovesTheInsetAndKeepsFullRowHeight) {
  RowLayout closed(2, 34, 3, 5, [](size_t) { return false; });
  RowLayout open(6, 34, 3, 5, [](size_t i) { return i > 0 && i < 5; });
  EXPECT_EQ(open.Total() - closed.Total(), 153);
  EXPECT_EQ(open.Top(5) - closed.Top(1), 153);
  EXPECT_EQ(open.Bounds(4, 270).height(), closed.Bounds(1, 270).height());
  EXPECT_EQ(closed.Total(), 71);
  EXPECT_EQ(closed.IndexAtY(37), 1);
  EXPECT_EQ(RowLayout().Total(), 0);
  EXPECT_EQ(RowLayout().IndexAtY(-1), -1);
}

TEST(AuxVirtualListMathTest, PaddingDoesNotAccumulateScrollOrDragError) {
  RowLayout layout(2000, 34, 3, 5, [](size_t i) { return i % 2 != 0; });
  Range current;
  for (size_t i = 0; i < layout.count(); ++i) {
    const int y = static_cast<int>(i) * 37 + static_cast<int>(i / 2) * 5;
    EXPECT_EQ(layout.IndexAtY(y), static_cast<int>(i));
    current = layout.Window(current, y, y + 740);
    EXPECT_TRUE(current.Contains(i));
    EXPECT_TRUE(current.Contains(std::min(i + 17, layout.count() - 1)));
    EXPECT_LT(current.size(), 80u);
  }
  EXPECT_EQ(layout.Window({}, layout.Total() + 90, layout.Total() + 790),
            (Range{1988, 2000}));
  EXPECT_EQ(layout.Window({}, 0, 0), (Range{0, 40}));
  EXPECT_EQ(layout.Window({}, -400, -100), (Range{0, 12}));
}

TEST(AuxVirtualListMathTest, MaterializedIndicesMergesAndDedupesPinnedRows) {
  // Pinned tab stop (2), dragged source (499), in-range row (105), duplicates,
  // and out-of-bounds index (600) merge cleanly into sorted unique indices.
  const std::vector<size_t> pinned = {499, 2, 105, 2, 600, 0};
  const std::vector<size_t> result =
      MaterializedIndices({100, 108}, 500, pinned);
  const std::vector<size_t> expected = {0,   2,   100, 101, 102, 103,
                                        104, 105, 106, 107, 499};
  EXPECT_EQ(result, expected);
}

}  // namespace
}  // namespace aux::virtual_list_math
