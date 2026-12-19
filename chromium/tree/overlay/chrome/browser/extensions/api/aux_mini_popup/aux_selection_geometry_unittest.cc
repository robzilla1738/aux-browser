// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/extensions/api/aux_mini_popup/aux_selection_geometry.h"

#include "testing/gtest/include/gtest/gtest.h"

namespace extensions::screen_selection {
namespace {

TEST(AuxScreenSelectionTest, MixedScaleAcrossLeftDisplayWithoutOverlap) {
  constexpr gfx::Rect region(-42, 100, 120, 75);
  auto left = CropForDisplay(region, gfx::Rect(-1280, 10, 1280, 720), 1);
  auto right = CropForDisplay(region, gfx::Rect(0, 0, 1512, 982), 2);
  ASSERT_TRUE(left);
  ASSERT_TRUE(right);
  EXPECT_EQ(left->source, gfx::Rect(1238, 90, 42, 75));
  EXPECT_EQ(right->source, gfx::Rect(0, 100, 78, 75));
  EXPECT_EQ(left->pixels, gfx::Size(42, 75));
  EXPECT_EQ(right->pixels, gfx::Size(156, 150));
  EXPECT_EQ(left->destination, gfx::Rect(0, 0, 42, 75));
  EXPECT_EQ(right->destination, gfx::Rect(42, 0, 78, 75));
  EXPECT_FALSE(left->destination.Intersects(right->destination));
}

TEST(AuxScreenSelectionTest, VerticallyOffsetDisplayAndTransparentGap) {
  constexpr gfx::Rect region(50, -60, 120, 100);
  auto above = CropForDisplay(region, gfx::Rect(100, -720, 1280, 720), 2);
  auto below = CropForDisplay(region, gfx::Rect(0, 0, 1512, 982), 2);
  ASSERT_TRUE(above);
  ASSERT_TRUE(below);
  EXPECT_EQ(above->source, gfx::Rect(0, 660, 70, 60));
  EXPECT_EQ(above->destination, gfx::Rect(50, 40, 70, 60));
  EXPECT_EQ(below->destination, gfx::Rect(0, 0, 120, 40));
  EXPECT_FALSE(CropForDisplay(region, gfx::Rect(170, 0, 800, 600), 2));
  EXPECT_FALSE(CropForDisplay(gfx::Rect(), region, 1));
}

TEST(AuxScreenSelectionTest, PageAreaRequiresOneUnoccludedViewport) {
  constexpr gfx::Rect window(-1350, 30, 1300, 760);
  constexpr gfx::Rect viewport(-650, 90, 600, 700);
  constexpr gfx::Rect region(-450, 130, 400, 70);
  EXPECT_EQ(PageArea(region, viewport, window), gfx::Rect(200, 40, 400, 70));
  EXPECT_EQ(PageArea(viewport, viewport, window), gfx::Rect(viewport.size()));
  EXPECT_FALSE(PageArea(gfx::Rect(-651, 130, 20, 80), viewport, window));
  EXPECT_FALSE(PageArea(region, viewport, gfx::Rect(-55, 50, 35, 400)));
  EXPECT_FALSE(PageArea(gfx::Rect(-100, 91, 0, 0), viewport, window));
}

TEST(AuxScreenSelectionTest, PopupFlipsAndClampsInSelectedWorkArea) {
  constexpr gfx::Rect area(-1000, 30, 1000, 800);
  constexpr gfx::Size size(360, 54);
  EXPECT_EQ(AnchoredPopup(gfx::Rect(-400, 50, 100, 100), size, area),
            gfx::Rect(-530, 164, 360, 54));
  EXPECT_EQ(AnchoredPopup(gfx::Rect(-130, 760, 100, 70), size, area),
            gfx::Rect(-360, 692, 360, 54));
  EXPECT_EQ(AnchoredPopup(gfx::Rect(-1000, 30, 250, 800), size, area),
            gfx::Rect(-736, 403, 360, 54));
  EXPECT_EQ(AnchoredPopup(area, gfx::Size(1200, 900), area), area);
}

}  // namespace
}  // namespace extensions::screen_selection
