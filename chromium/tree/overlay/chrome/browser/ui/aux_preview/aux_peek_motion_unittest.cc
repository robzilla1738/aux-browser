// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/aux_preview/aux_peek_motion.h"

#include <algorithm>

#include "testing/gtest/include/gtest/gtest.h"

namespace aux::preview {
namespace {
using Kind = PeekFlight::Kind;

// What a flight did, stepped at `hz` until it landed.
struct Trace {
  double seconds = 0;
  double highest = 0;
  double lowest = 1;
  // When the page first showed, and when it was fully in.
  double sheet_shows = -1;
  double sheet_full = -1;
  // How far the panel had come when the page first showed.
  double progress_when_sheet_shows = -1;
  bool landed = false;
};

Trace Fly(PeekFlight flight, double hz) {
  Trace trace;
  for (int frame = 0; frame < 600 && !flight.landed(); ++frame) {
    flight.Step(1 / hz);
    trace.seconds += 1 / hz;
    trace.highest = std::max(trace.highest, flight.progress());
    trace.lowest = std::min(trace.lowest, flight.progress());
    if (trace.sheet_shows < 0 && flight.sheet() > 0) {
      trace.sheet_shows = trace.seconds;
      trace.progress_when_sheet_shows = flight.progress();
    }
    if (trace.sheet_full < 0 && flight.sheet() >= 1) trace.sheet_full = trace.seconds;
  }
  trace.landed = flight.landed();
  return trace;
}

TEST(AuxPeekMotionTest, ShiftIsPeekAndPlainClicksFollowTheSettings) {
  const PeekSettings defaults;
  EXPECT_EQ(ClickPeekFor(true, false, false, defaults), ClickPeek::kShiftClick);
  EXPECT_EQ(ClickPeekFor(false, false, false, defaults), ClickPeek::kOtherSite);
  // Option alone downloads; Command, Control and the rest are Chromium's.
  EXPECT_EQ(ClickPeekFor(false, true, false, defaults), ClickPeek::kNone);
  EXPECT_EQ(ClickPeekFor(true, false, true, defaults), ClickPeek::kNone);
  EXPECT_EQ(ClickPeekFor(false, false, true, defaults), ClickPeek::kNone);

  const PeekSettings off{.shift_click = false, .other_sites = false, .every_link = false};
  EXPECT_EQ(ClickPeekFor(true, false, false, off), ClickPeek::kNone);
  EXPECT_EQ(ClickPeekFor(false, false, false, off), ClickPeek::kNone);

  const PeekSettings every{.shift_click = true, .other_sites = true, .every_link = true};
  EXPECT_EQ(ClickPeekFor(false, false, false, every), ClickPeek::kEveryLink);
  EXPECT_EQ(ClickPeekFor(true, false, false, every), ClickPeek::kShiftClick);
}

TEST(AuxPeekMotionTest, OptionShiftIsGhostWhateverPeeksSettings) {
  const PeekSettings off{.shift_click = false, .other_sites = false, .every_link = false};
  const PeekSettings every{.shift_click = true, .other_sites = true, .every_link = true};
  for (const auto& settings : {PeekSettings(), off, every})
    EXPECT_EQ(ClickPeekFor(true, true, false, settings), ClickPeek::kGhost);
  // Command or Control with them is Chromium's, as with Shift alone.
  EXPECT_EQ(ClickPeekFor(true, true, true, every), ClickPeek::kNone);
}

TEST(AuxPeekMotionTest, SeedIsTheSheetsShapeOnThePressInsideTheCard) {
  const gfx::RectF card(0, 0, 1000, 800);
  const gfx::RectF sheet(50, 40, 900, 720);
  const auto seed = PeekSeedRect(sheet, gfx::PointF(400, 300), card);
  EXPECT_FLOAT_EQ(seed.width(), 900 * kSeedScale);
  EXPECT_FLOAT_EQ(seed.height(), 720 * kSeedScale);
  EXPECT_FLOAT_EQ(seed.CenterPoint().x(), 400);
  EXPECT_FLOAT_EQ(seed.CenterPoint().y(), 300);
  // A press at the card's corner, or outside it (a menu item), stays inside.
  for (const gfx::PointF press : {gfx::PointF(0, 0), gfx::PointF(990, 790), gfx::PointF(-200, 2000)}) {
    const auto clamped = PeekSeedRect(sheet, press, card);
    EXPECT_TRUE(card.Contains(clamped)) << clamped.ToString();
  }
}

TEST(AuxPeekMotionTest, BetweenRunsFromOneRectToTheOther) {
  const gfx::RectF from(10, 20, 30, 40), to(110, 220, 330, 440);
  // Compared as text: this test links without gfx's printers.
  EXPECT_EQ(PeekBetween(from, to, 0).ToString(), from.ToString());
  EXPECT_EQ(PeekBetween(from, to, 1).ToString(), to.ToString());
  EXPECT_EQ(PeekBetween(from, to, 0.5).ToString(), gfx::RectF(60, 120, 180, 240).ToString());
}

TEST(AuxPeekMotionTest, OpenLandsWithoutReversingUnderThePage) {
  for (const double hz : {60.0, 120.0}) {
    const auto trace = Fly(PeekFlight(Kind::kOpen), hz);
    EXPECT_TRUE(trace.landed);
    EXPECT_LE(trace.highest, 1.0);
    // The page waits for the panel to all but arrive, and is in by 0.4 s.
    EXPECT_GE(trace.progress_when_sheet_shows, 0.97);
    EXPECT_GT(trace.sheet_full, 0);
    EXPECT_LT(trace.sheet_full, 0.4);
    EXPECT_LT(trace.seconds, 0.75);
  }
}

TEST(AuxPeekMotionTest, OpenAtRestShowsOnlyThePage) {
  PeekFlight flight(Kind::kOpen);
  EXPECT_FLOAT_EQ(flight.sheet(), 0);
  EXPECT_FLOAT_EQ(flight.scrim(), 0);
  while (!flight.landed()) flight.Step(1.0 / 120);
  EXPECT_FLOAT_EQ(flight.sheet(), 1);
  EXPECT_FLOAT_EQ(flight.scrim(), 1);
  EXPECT_FLOAT_EQ(flight.panel(), 0);
}

TEST(AuxPeekMotionTest, CloseDissolvesThePageFirstAndNeverOvershoots) {
  for (const double hz : {60.0, 120.0}) {
    PeekFlight flight(Kind::kClose, 1, 1);
    EXPECT_FLOAT_EQ(flight.sheet(), 1);
    EXPECT_FLOAT_EQ(flight.panel(), 1);
    double page_gone = -1;
    double seconds = 0;
    while (!flight.landed() && seconds < 2) {
      flight.Step(1 / hz);
      seconds += 1 / hz;
      EXPECT_LE(flight.progress(), 1.0);
      if (page_gone < 0 && flight.sheet() <= 0) page_gone = seconds;
    }
    EXPECT_TRUE(flight.landed());
    EXPECT_GT(page_gone, 0);
    EXPECT_LT(page_gone, 0.12);
    EXPECT_LT(seconds, 0.45);
    EXPECT_FLOAT_EQ(flight.panel(), 0);
    EXPECT_FLOAT_EQ(flight.scrim(), 0);
  }
}

TEST(AuxPeekMotionTest, CloseCaughtMidOpenStartsWhereThingsStand) {
  PeekFlight flight(Kind::kClose, 0, 0.4f);
  EXPECT_FLOAT_EQ(flight.sheet(), 0);
  EXPECT_FLOAT_EQ(flight.scrim(), 0.4f);
  flight.Step(0.05);
  EXPECT_LT(flight.scrim(), 0.4f);
}

TEST(AuxPeekMotionTest, CatchingTheSeedDoesNotFlashOpaque) {
  PeekFlight open(Kind::kOpen);
  open.Step(0.018);
  PeekFlight close(Kind::kClose, open.sheet(), open.scrim(), open.panel());
  EXPECT_FLOAT_EQ(close.panel(), open.panel());
  EXPECT_LT(close.panel(), 0.5f);
}

TEST(AuxPeekMotionTest, ExpandOpensOntoTheCardAndFades) {
  PeekFlight handoff(Kind::kExpand, 0, 1, 0.12f);
  while (!handoff.landed()) {
    auto last = handoff.panel();
    handoff.Step(1.0 / 120);
    EXPECT_LE(handoff.panel(), last);
  }
  const auto trace = Fly(PeekFlight(Kind::kExpand, 1, 1), 120);
  EXPECT_TRUE(trace.landed);
  EXPECT_LE(trace.highest, 1.0);
  EXPECT_LT(trace.seconds, 0.5);
}

TEST(AuxPeekMotionTest, AStalledFlightStillLands) {
  PeekFlight flight(Kind::kOpen);
  // Frames stopped (an occluded window): steps arrive a tenth of a second
  // apart at most, and the flight lands within its limit regardless.
  for (int step = 0; step < 13 && !flight.landed(); ++step) flight.Step(1.0);
  EXPECT_TRUE(flight.landed());
}

}  // namespace
}  // namespace aux::preview
