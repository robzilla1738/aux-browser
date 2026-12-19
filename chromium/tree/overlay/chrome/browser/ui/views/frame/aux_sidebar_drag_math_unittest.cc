// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_sidebar_drag_math.h"

#include "testing/gtest/include/gtest/gtest.h"

namespace aux::drag_math {
namespace {

TEST(AuxSidebarDragMathTest, FolderFoldClipsOnlyTheBoundaryRow) {
  // Include every reversal point, both row gaps, and an active last row.
  for (int height : {26, 32, 38}) {
    const int pitch = height + 2;
    for (int edge = 4 * pitch; edge >= 0; --edge) {
      int partial = 0;
      for (int i = 0; i < 4; ++i) {
        const int top = i * pitch + 2;
        const auto shown = RevealFolderRow(top, height, edge);
        const auto previous = RevealFolderRow(top, height, edge + 1);
        EXPECT_LE(shown.opacity, previous.opacity);
        EXPECT_LE(shown.height, previous.height);
        EXPECT_LE(previous.height - shown.height, 1);
        if (edge <= top) {
          EXPECT_EQ(shown.height, 0);
          EXPECT_EQ(shown.opacity, 0.f);
        } else if (edge >= top + height) {
          EXPECT_EQ(shown.height, height);
          EXPECT_EQ(shown.opacity, 1.f);
        } else {
          ++partial;
          EXPECT_EQ(top + shown.height, edge);
          EXPECT_GE(shown.opacity, 0.f);
          EXPECT_LE(shown.opacity, 1.f);
        }
      }
      EXPECT_LE(partial, 1);
    }
  }
}

// A sidebar 240 wide: pins 60..100, Bookmarks 110..210, the hairline and the
// address row between it and Tabs, Tabs 270..600.
Sections Sidebar() {
  return {gfx::Rect(6, 60, 228, 40), gfx::Rect(0, 110, 240, 100), gfx::Rect(0, 270, 240, 330)};
}

TEST(AuxSidebarDragMathTest, EveryPointOverTheSidebarHasAList) {
  const Sections sections = Sidebar();
  for (int y = 0; y < 700; ++y)
    EXPECT_NE(SectionAt(sections, {120, y}, Section::kNone), Section::kNone) << y;
}

TEST(AuxSidebarDragMathTest, ListsOwnTheirRectsAndHalfTheGapBesideThem) {
  const Sections sections = Sidebar();
  EXPECT_EQ(SectionAt(sections, {120, 10}, Section::kNone), Section::kPins);
  EXPECT_EQ(SectionAt(sections, {120, 80}, Section::kNone), Section::kPins);
  // Pins end at 100 and Bookmarks start at 110: the line is at 105.
  EXPECT_EQ(SectionAt(sections, {120, 104}, Section::kNone), Section::kPins);
  EXPECT_EQ(SectionAt(sections, {120, 105}, Section::kNone), Section::kBookmarks);
  // The address row lies between 210 and 270: the line is at 240.
  EXPECT_EQ(SectionAt(sections, {120, 239}, Section::kNone), Section::kBookmarks);
  EXPECT_EQ(SectionAt(sections, {120, 240}, Section::kNone), Section::kTabs);
  EXPECT_EQ(SectionAt(sections, {120, 650}, Section::kNone), Section::kTabs);
}

TEST(AuxSidebarDragMathTest, TheListItIsOverKeepsItPastTheLine) {
  const Sections sections = Sidebar();
  // Coming down from Bookmarks, Tabs takes over only past 240 + 6.
  EXPECT_EQ(SectionAt(sections, {120, 245}, Section::kBookmarks), Section::kBookmarks);
  EXPECT_EQ(SectionAt(sections, {120, 246}, Section::kBookmarks), Section::kTabs);
  // Coming up from Tabs, Bookmarks takes over only above 240 - 6.
  EXPECT_EQ(SectionAt(sections, {120, 234}, Section::kTabs), Section::kTabs);
  EXPECT_EQ(SectionAt(sections, {120, 233}, Section::kTabs), Section::kBookmarks);
  // A list the pointer has left for good says nothing about the line it is at.
  EXPECT_EQ(SectionAt(sections, {120, 239}, Section::kPins), Section::kBookmarks);
}

TEST(AuxSidebarDragMathTest, MissingListsLeaveNoHole) {
  Sections sections = Sidebar();
  sections.pins = gfx::Rect();
  EXPECT_EQ(SectionAt(sections, {120, 10}, Section::kNone), Section::kBookmarks);
  sections.bookmarks = gfx::Rect();
  EXPECT_EQ(SectionAt(sections, {120, 10}, Section::kNone), Section::kTabs);
  // A list that is no longer there keeps nothing.
  EXPECT_EQ(SectionAt(sections, {120, 10}, Section::kBookmarks), Section::kTabs);
  sections.tabs = gfx::Rect();
  EXPECT_EQ(SectionAt(sections, {120, 10}, Section::kTabs), Section::kNone);
}

TEST(AuxSidebarDragMathTest, BesideTheSidebarIsNoList) {
  const Sections sections = Sidebar();
  EXPECT_EQ(SectionAt(sections, {-1, 300}, Section::kTabs), Section::kNone);
  EXPECT_EQ(SectionAt(sections, {240, 300}, Section::kTabs), Section::kNone);
  EXPECT_EQ(SectionAt(sections, {239, 300}, Section::kNone), Section::kTabs);
}

TEST(AuxSidebarDragMathTest, AClosedFoldersRowHasThreeZones) {
  // A 32 point row at 100: edges of 9 points.
  EXPECT_EQ(FolderZoneAt(100, 32, 100, false), FolderZone::kBefore);
  EXPECT_EQ(FolderZoneAt(100, 32, 108, false), FolderZone::kBefore);
  EXPECT_EQ(FolderZoneAt(100, 32, 109, false), FolderZone::kInto);
  EXPECT_EQ(FolderZoneAt(100, 32, 122, false), FolderZone::kInto);
  EXPECT_EQ(FolderZoneAt(100, 32, 123, false), FolderZone::kAfter);
  EXPECT_EQ(FolderZoneAt(100, 32, 131, false), FolderZone::kAfter);
}

TEST(AuxSidebarDragMathTest, AnOpenFolderTakesEverythingBelowItsTopEdge) {
  EXPECT_EQ(FolderZoneAt(100, 32, 108, true), FolderZone::kBefore);
  EXPECT_EQ(FolderZoneAt(100, 32, 109, true), FolderZone::kInto);
  EXPECT_EQ(FolderZoneAt(100, 32, 131, true), FolderZone::kInto);
}

TEST(AuxSidebarDragMathTest, ARowLandsInTheSlotTheGapShowed) {
  // Dropped where it was.
  EXPECT_EQ(LandingSlot(2, 2), 2);
  EXPECT_EQ(LandingSlot(2, 3), 2);
  // Down: the rows between close up, so it lands one slot short of the gap.
  EXPECT_EQ(LandingSlot(2, 5), 4);
  // Up: it takes the gap's own slot.
  EXPECT_EQ(LandingSlot(2, 0), 0);
  EXPECT_EQ(LandingSlot(0, 1), 0);
}

TEST(AuxSidebarDragMathTest, TheCardStartsWhereItRestsAndKeepsItsHold) {
  const gfx::Rect row(6, 300, 228, 32);
  const gfx::Rect limits(-16, 0, 272, 700);
  const gfx::Point press(100, 310);
  const Grab grab = GrabAt(row, press);
  // No jump as the drag begins.
  EXPECT_EQ(CarriedBounds(press, grab, row.size(), limits), row);
  // It moves with the pointer, one for one.
  EXPECT_EQ(CarriedBounds({107, 250}, grab, row.size(), limits), gfx::Rect(13, 240, 228, 32));
  // Turned into a 54 point tile, it is still under the pointer at the same hold.
  const gfx::Rect tile = CarriedBounds({107, 250}, grab, {54, 40}, limits);
  EXPECT_TRUE(tile.Contains(gfx::Point(107, 250)));
  EXPECT_NEAR(GrabAt(tile, {107, 250}).x, grab.x, 0.02);
}

TEST(AuxSidebarDragMathTest, TheCardStaysInsideItsLimits) {
  const gfx::Rect limits(-16, 0, 272, 700);
  const Grab grab{0.5, 0.5};
  EXPECT_EQ(CarriedBounds({900, -50}, grab, {228, 32}, limits), gfx::Rect(28, 0, 228, 32));
  EXPECT_EQ(CarriedBounds({-900, 5000}, grab, {228, 32}, limits), gfx::Rect(-16, 668, 228, 32));
  // A card wider than its limits keeps its leading edge.
  EXPECT_EQ(CarriedBounds({0, 100}, grab, {400, 32}, limits).x(), -16);
  EXPECT_EQ(GrabAt(gfx::Rect(), {5, 5}).x, 0.5);
}

TEST(AuxSidebarDragMathTest, TheSpringLandsOnceAndBarelyOvershoots) {
  EXPECT_EQ(SettleSpring(0), 0);
  EXPECT_EQ(SettleSpring(1), 1);
  EXPECT_EQ(SettleSpring(2), 1);
  double highest = 0, previous = 0;
  bool passed = false;
  for (int step = 1; step < 240; ++step) {
    const double value = SettleSpring(step / 240.);
    // It only moves forward until it has passed the slot.
    if (!passed) EXPECT_GE(value, previous) << step;
    passed |= value >= 1;
    highest = std::max(highest, value);
    previous = value;
  }
  EXPECT_TRUE(passed);
  EXPECT_GT(highest, 1.0);
  EXPECT_LT(highest, 1.03);
  // At rest by the end: nothing left to snap.
  EXPECT_NEAR(previous, 1, 0.005);
  // Most of the way there in the first third.
  EXPECT_GT(SettleSpring(1 / 3.), 0.6);
}

using Span = std::pair<size_t, size_t>;

// Tabs: a tab, Folder A (open) holding a tab, Folder B (open) holding a tab,
// and a last tab in A; then Folder C (closed, showing the tab you're on inside
// it), and a last top-level tab.
std::vector<RowShape> Tree() {
  return {{0, false}, {0, true},  {1, false}, {1, true}, {2, false},
          {1, false}, {0, true},  {1, false}, {0, false}};
}

TEST(AuxSidebarDragMathTest, AFolderGroupRunsToItsLastDeeperRow) {
  const auto rows = Tree();
  EXPECT_EQ(FolderGroup(rows, 1), Span(1, 6));
  EXPECT_EQ(FolderGroup(rows, 3), Span(3, 5));
  // A closed folder's group holds the tab you're on inside it.
  EXPECT_EQ(FolderGroup(rows, 6), Span(6, 8));
  // An empty or closed folder is a group of its own row.
  EXPECT_EQ(FolderGroup({{0, true}, {0, false}}, 0), Span(0, 1));
  EXPECT_EQ(FolderGroup({{0, true}}, 0), Span(0, 1));
}

TEST(AuxSidebarDragMathTest, TheGroupIsTheInnermostFolderAroundTheRow) {
  const auto rows = Tree();
  // A folder's own row is its group's.
  EXPECT_EQ(GroupFolderAt(rows, 1), 1u);
  EXPECT_EQ(GroupFolderAt(rows, 3), 3u);
  // Contents belong to the innermost folder holding them, past nested ones.
  EXPECT_EQ(GroupFolderAt(rows, 2), 1u);
  EXPECT_EQ(GroupFolderAt(rows, 4), 3u);
  EXPECT_EQ(GroupFolderAt(rows, 5), 1u);
  EXPECT_EQ(GroupFolderAt(rows, 7), 6u);
  // Top-level tabs have none, before or after a folder.
  EXPECT_EQ(GroupFolderAt(rows, 0), std::nullopt);
  EXPECT_EQ(GroupFolderAt(rows, 8), std::nullopt);
  EXPECT_EQ(GroupFolderAt(rows, 9), std::nullopt);
  EXPECT_EQ(GroupFolderAt({}, 0), std::nullopt);
}

TEST(AuxSidebarDragMathTest, AFillOverTheGroupReadsAsTheSameFillAlone) {
  // Nothing beneath: the fill as it is.
  EXPECT_EQ(FillAlphaOver(0x14, 0), 0x14);
  EXPECT_EQ(FillAlphaOver(0, 0), 0);
  // Hover, chosen and pressed over the group composite to their own alpha.
  for (const uint8_t total : {0x14, 0x1f, 0x26}) {
    for (const uint8_t beneath : {0x05, 0x0a, 0x10}) {
      const double own = FillAlphaOver(total, beneath) / 255.0;
      const double under = beneath / 255.0;
      EXPECT_NEAR(255 * (under + own * (1 - under)), total, 0.75)
          << int{total} << " over " << int{beneath};
      // Always lighter than the fill alone, never more.
      EXPECT_LT(FillAlphaOver(total, beneath), total);
    }
  }
  // A group already as strong as the fill leaves the row nothing to add.
  EXPECT_EQ(FillAlphaOver(0x0a, 0x0a), 0);
  EXPECT_EQ(FillAlphaOver(0x05, 0x0a), 0);
}

TEST(AuxSidebarDragMathTest, FillOverAFadingGroupReadsTheSameOnAndOffIt) {
  const auto over = [](uint8_t top, uint8_t under) {
    return 255 * (under / 255.0 + top / 255.0 * (1 - under / 255.0));
  };
  // Every strength the group (kSidebarGroupAlpha, 0x0a) passes through as it
  // fades in or out, and a little past it.
  for (int beneath = 0; beneath <= 0x10; ++beneath) {
    for (const uint8_t total : {0x14, 0x1f, 0x26}) {
      const GroupFill fill = FillOverGroup(total, beneath);
      // On the group.
      EXPECT_NEAR(over(fill.on, beneath), total, 0.75) << int{total} << " over " << beneath;
      // Past its edge, where the row's two layers make up the whole.
      EXPECT_NEAR(over(fill.off, fill.on), total, 0.75) << int{total} << " past " << beneath;
    }
  }
  // No group: the whole fill, and nothing past an edge there isn't.
  EXPECT_EQ(FillOverGroup(0x14, 0).on, 0x14);
  EXPECT_EQ(FillOverGroup(0x14, 0).off, 0);
}

TEST(AuxSidebarDragMathTest, PreservedScrollOffsetHoldsHeaderWhenVisible) {
  // Header is visible at y=200 inside a 500px viewport scrolled to y=120.
  // Expanding from 32px to 432px (many agent tabs) must NOT jump scroll_y.
  EXPECT_EQ(PreservedScrollOffsetAfterHeightChange(
                /*scroll_y=*/120, /*viewport_height=*/500,
                /*old_content_height=*/800, /*section_top=*/200,
                /*old_section_height=*/32, /*new_section_height=*/432),
            120);
  // Collapsing back from 432px to 32px keeps scroll_y=120 pinned under pointer.
  EXPECT_EQ(PreservedScrollOffsetAfterHeightChange(
                /*scroll_y=*/120, /*viewport_height=*/500,
                /*old_content_height=*/1200, /*section_top=*/200,
                /*old_section_height=*/432, /*new_section_height=*/32),
            120);
}

TEST(AuxSidebarDragMathTest,
     PreservedScrollOffsetStaysAtZeroWhenSectionAppearsAtTop) {
  // When the sidebar is unscrolled (scroll_y == 0) and Agent Tabs first appear
  // at section_top == 0 (old_section_height == 0 -> 140), scroll must stay at 0
  // so the newly appearing header remains visible instead of scrolling past it.
  EXPECT_EQ(PreservedScrollOffsetAfterHeightChange(
                /*scroll_y=*/0, /*viewport_height=*/500,
                /*old_content_height=*/800, /*section_top=*/0,
                /*old_section_height=*/0, /*new_section_height=*/140),
            0);
}

TEST(AuxSidebarDragMathTest, PreservedScrollOffsetShiftsWhenSectionAboveView) {
  // Section [0, 432) is completely above scroll_y=600. Collapsing by 400px
  // shifts scroll_y by -400 so visible rows stay fixed.
  EXPECT_EQ(PreservedScrollOffsetAfterHeightChange(
                /*scroll_y=*/600, /*viewport_height=*/500,
                /*old_content_height=*/1600, /*section_top=*/0,
                /*old_section_height=*/432, /*new_section_height=*/32),
            200);
  // Expanding section above viewport shifts scroll_y down by +400.
  EXPECT_EQ(PreservedScrollOffsetAfterHeightChange(
                /*scroll_y=*/200, /*viewport_height=*/500,
                /*old_content_height=*/1200, /*section_top=*/0,
                /*old_section_height=*/32, /*new_section_height=*/432),
            600);
}

TEST(AuxSidebarDragMathTest, PreservedScrollOffsetAnchorsToHeaderWhenScrolledInside) {
  // User scrolled deep into 30 agent tabs (section [300, 1500), scroll_y=900).
  // Collapsing to 32px anchors cleanly at section_top=300 (or max_scroll).
  EXPECT_EQ(PreservedScrollOffsetAfterHeightChange(
                /*scroll_y=*/900, /*viewport_height=*/500,
                /*old_content_height=*/2200, /*section_top=*/300,
                /*old_section_height=*/1200, /*new_section_height=*/32),
            300);
  // When collapsing shrinks total content shorter than viewport, clamp to 0.
  EXPECT_EQ(PreservedScrollOffsetAfterHeightChange(
                /*scroll_y=*/900, /*viewport_height=*/500,
                /*old_content_height=*/1500, /*section_top=*/300,
                /*old_section_height=*/1200, /*new_section_height=*/32),
            0);
}

TEST(AuxSidebarDragMathTest, BookmarkFolderDragRoutesBookmarksAndTabsOnly) {
  // Bookmark folders clear sections.pins (matching Tab Folder -> Bookmarks):
  // dragging upward never selects Pins, and dragging across the divider enters
  // Tabs cleanly with hysteresis.
  Sections sections = Sidebar();
  sections.pins = gfx::Rect();
  EXPECT_EQ(SectionAt(sections, {120, 10}, Section::kBookmarks),
            Section::kBookmarks);
  EXPECT_EQ(SectionAt(sections, {120, 80}, Section::kBookmarks),
            Section::kBookmarks);
  EXPECT_EQ(SectionAt(sections, {120, 245}, Section::kBookmarks),
            Section::kBookmarks);
  EXPECT_EQ(SectionAt(sections, {120, 246}, Section::kBookmarks),
            Section::kTabs);
  EXPECT_EQ(SectionAt(sections, {120, 400}, Section::kTabs), Section::kTabs);
  EXPECT_EQ(SectionAt(sections, {120, 234}, Section::kTabs), Section::kTabs);
  EXPECT_EQ(SectionAt(sections, {120, 233}, Section::kTabs),
            Section::kBookmarks);
  // Outside sidebar horizontally returns kNone.
  EXPECT_EQ(SectionAt(sections, {260, 400}, Section::kTabs), Section::kNone);
}

}  // namespace
}  // namespace aux::drag_math
