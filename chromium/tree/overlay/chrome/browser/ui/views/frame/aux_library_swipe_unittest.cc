// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_library_swipe.h"

#include <algorithm>
#include <cmath>

#include "base/test/gtest_util.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {
using Phase = LibrarySwipe::Phase;
using EventType = LibrarySwipe::EventType;
using EffectType = LibrarySwipe::EffectType;
using Effect = LibrarySwipe::Effect;

bool Has(const std::vector<Effect>& effects, EffectType type) {
  return std::ranges::any_of(effects, [&](const Effect& effect) { return effect.type == type; });
}
std::optional<bool> Landed(const std::vector<Effect>& effects) {
  for (const auto& effect : effects)
    if (effect.type == EffectType::kLanded) return effect.shown;
  return std::nullopt;
}
std::optional<bool> Committed(const std::vector<Effect>& effects) {
  for (const auto& effect : effects)
    if (effect.type == EffectType::kCommit) return effect.shown;
  return std::nullopt;
}
// Steps the spring at 60 frames a second until it lands, or gives up.
std::optional<bool> Settle(LibrarySwipe& swipe) {
  for (int frame = 0; frame < 600; ++frame) {
    if (auto landed = Landed(swipe.Transition({EventType::kFrame, 1.0 / 60}))) return landed;
  }
  return std::nullopt;
}

TEST(AuxLibrarySpringTest, LandsWithinItsFlightAndNeverOvershoots) {
  PanelSpring spring{0, -1, 0, 2 * 3.14159265358979 / PanelFlightSeconds(280), 1};
  double lowest = 0;
  int frames = 0;
  while (!spring.Resting() && frames < 600) {
    spring.Step(1.0 / 60);
    lowest = std::min(lowest, spring.value);
    ++frames;
  }
  EXPECT_TRUE(spring.Resting());
  EXPECT_GE(lowest, -1.0);
  // Critically damped: settled well inside a second.
  EXPECT_LT(frames, 60);
}

TEST(AuxLibrarySpringTest, FlightScalesWithWidth) {
  EXPECT_DOUBLE_EQ(PanelFlightSeconds(480), 0.3);
  EXPECT_DOUBLE_EQ(PanelFlightSeconds(1200), 0.3);
  EXPECT_DOUBLE_EQ(PanelFlightSeconds(40), 0.15);
  EXPECT_LT(PanelFlightSeconds(280), 0.3);
  EXPECT_GT(PanelFlightSeconds(280), 0.15);
}

TEST(AuxLibrarySpringTest, ContentsFadeOnlyNearClosed) {
  EXPECT_DOUBLE_EQ(PanelContentsOpacity(0), 1);
  EXPECT_DOUBLE_EQ(PanelContentsOpacity(0.5), 1);
  EXPECT_NEAR(PanelContentsOpacity(0.925), 0.5, 1e-9);
  EXPECT_DOUBLE_EQ(PanelContentsOpacity(1), 0);
}

TEST(AuxLibrarySwipeTest, SwipeOpensPastAThird) {
  LibrarySwipe swipe(280);
  auto effects = swipe.Transition({EventType::kBegin});
  EXPECT_EQ(effects, (std::vector<Effect>{{EffectType::kPrepare, 0, false}}));
  swipe.Transition({EventType::kMove, -0.4});
  EXPECT_DOUBLE_EQ(swipe.position(), -0.4);
  EXPECT_TRUE(Has(swipe.Transition({EventType::kRelease, 0}), EffectType::kStartFrames));
  EXPECT_EQ(Settle(swipe), true);
  EXPECT_EQ(swipe.phase(), Phase::kShown);
}

TEST(AuxLibrarySwipeTest, CommitPointIsMarkedOnceEachWay) {
  LibrarySwipe swipe(280);
  swipe.Transition({EventType::kBegin});
  EXPECT_EQ(Committed(swipe.Transition({EventType::kMove, -0.2})), std::nullopt);
  EXPECT_EQ(Committed(swipe.Transition({EventType::kMove, -0.2})), true);
  EXPECT_EQ(Committed(swipe.Transition({EventType::kMove, -0.2})), std::nullopt);
  EXPECT_EQ(Committed(swipe.Transition({EventType::kMove, 0.3})), false);
}

TEST(AuxLibrarySwipeTest, ShortSwipeGoesBack) {
  LibrarySwipe swipe(280);
  swipe.Transition({EventType::kBegin});
  swipe.Transition({EventType::kMove, -0.2});
  swipe.Transition({EventType::kRelease, 0});
  EXPECT_EQ(Settle(swipe), false);
  EXPECT_EQ(swipe.phase(), Phase::kHidden);
}

TEST(AuxLibrarySwipeTest, FlickCarriesAShortSwipe) {
  LibrarySwipe swipe(280);
  swipe.Transition({EventType::kBegin});
  swipe.Transition({EventType::kMove, -0.1});
  swipe.Transition({EventType::kRelease, -3});
  EXPECT_EQ(Settle(swipe), true);
}

TEST(AuxLibrarySwipeTest, BothEdgesClampAndReverseWithoutLifting) {
  LibrarySwipe swipe(280);
  swipe.Transition({EventType::kBegin});
  swipe.Transition({EventType::kMove, 2});
  EXPECT_DOUBLE_EQ(swipe.position(), 1);
  swipe.Transition({EventType::kMove, -1.3});
  EXPECT_NEAR(swipe.position(), -0.3, 1e-6);
  swipe.Transition({EventType::kMove, 0.3});
  EXPECT_NEAR(swipe.position(), 0, 1e-6);
  swipe.Transition({EventType::kMove, -2});
  EXPECT_DOUBLE_EQ(swipe.position(), -1);
}

// NU-13: an interrupted swipe left the pager active, holding the hover lock.
TEST(AuxLibrarySwipeTest, InterruptGoesBackAndLands) {
  LibrarySwipe swipe(280);
  swipe.Transition({EventType::kBegin});
  swipe.Transition({EventType::kMove, -0.7});
  swipe.Transition({EventType::kInterrupt});
  EXPECT_EQ(swipe.target(), 0);
  EXPECT_EQ(Settle(swipe), false);
  EXPECT_FALSE(swipe.moving());
}

TEST(AuxLibrarySwipeTest, InterruptAtTheStartLandsAtOnce) {
  LibrarySwipe swipe(280);
  swipe.Transition({EventType::kBegin});
  EXPECT_EQ(Landed(swipe.Transition({EventType::kInterrupt})), false);
}

// NU-14: a reverse swipe mid-spring re-opened the Library.
TEST(AuxLibrarySwipeTest, FingersCatchTheSpringWhereItIs) {
  LibrarySwipe swipe(280);
  swipe.Transition({EventType::kBegin});
  swipe.Transition({EventType::kMove, -0.5});
  swipe.Transition({EventType::kRelease, -1});
  swipe.Transition({EventType::kFrame, 1.0 / 60});
  const double caught = swipe.position();
  EXPECT_LT(caught, -0.5);
  EXPECT_EQ(swipe.Transition({EventType::kBegin}),
            (std::vector<Effect>{{EffectType::kStopFrames}}));
  EXPECT_DOUBLE_EQ(swipe.position(), caught);
  // Swiped back the other way: it closes, though it was opening.
  swipe.Transition({EventType::kMove, 0.4});
  swipe.Transition({EventType::kRelease, 2.5});
  EXPECT_EQ(Settle(swipe), false);
}

TEST(AuxLibrarySwipeTest, CommandRetargetsMidFlight) {
  LibrarySwipe swipe(280);
  EXPECT_TRUE(Has(swipe.Transition({EventType::kShow}), EffectType::kPrepare));
  swipe.Transition({EventType::kFrame, 1.0 / 60});
  EXPECT_TRUE(swipe.Transition({EventType::kHide}).empty());
  EXPECT_EQ(Settle(swipe), false);
  EXPECT_EQ(swipe.phase(), Phase::kHidden);
}

// A command mid-swipe (Create a Space from the keyboard) wins over the
// fingers: their lift past halfway must not land the Library over it.
TEST(AuxLibrarySwipeTest, CommandTakesTheLibraryFromTheFingers) {
  LibrarySwipe swipe(280);
  swipe.Transition({EventType::kBegin});
  swipe.Transition({EventType::kMove, -0.6});
  EXPECT_TRUE(Has(swipe.Transition({EventType::kHide}), EffectType::kStartFrames));
  EXPECT_EQ(swipe.phase(), Phase::kSpringing);
  EXPECT_EQ(swipe.target(), 0);
  EXPECT_DOUBLE_EQ(swipe.position(), -0.6);
  EXPECT_EQ(Settle(swipe), false);
  EXPECT_EQ(swipe.phase(), Phase::kHidden);
}

TEST(AuxLibrarySwipeTest, CommandAtTheStartOfASwipeLandsAtOnce) {
  LibrarySwipe swipe(280);
  swipe.Transition({EventType::kShow});
  swipe.Transition({EventType::kSnap});
  swipe.Transition({EventType::kBegin});
  EXPECT_EQ(Landed(swipe.Transition({EventType::kShow})), true);
  EXPECT_EQ(swipe.phase(), Phase::kShown);
}

TEST(AuxLibrarySwipeTest, ShowWhenShownDoesNothing) {
  LibrarySwipe swipe(280);
  swipe.Transition({EventType::kShow});
  swipe.Transition({EventType::kSnap});
  EXPECT_EQ(swipe.phase(), Phase::kShown);
  EXPECT_TRUE(swipe.Transition({EventType::kShow}).empty());
}

TEST(AuxLibrarySwipeTest, SnapLandsOnTheTarget) {
  LibrarySwipe swipe(280);
  swipe.Transition({EventType::kShow});
  const auto effects = swipe.Transition({EventType::kSnap});
  EXPECT_TRUE(Has(effects, EffectType::kStopFrames));
  EXPECT_EQ(Landed(effects), true);
  EXPECT_DOUBLE_EQ(swipe.position(), -1);
}

TEST(AuxLibrarySwipeTest, LateFramesCountForNothing) {
  LibrarySwipe swipe(280);
  EXPECT_TRUE(swipe.Transition({EventType::kFrame, 1.0 / 60}).empty());
  EXPECT_EQ(swipe.phase(), Phase::kHidden);
}

TEST(AuxLibrarySwipeTest, RefusesMovesWithoutFingers) {
  LibrarySwipe swipe(280);
  EXPECT_DCHECK_DEATH(swipe.Transition({EventType::kMove, -0.5}));
  EXPECT_DCHECK_DEATH(swipe.Transition({EventType::kRelease, 0}));
  EXPECT_EQ(swipe.phase(), Phase::kHidden);
  EXPECT_DOUBLE_EQ(swipe.position(), 0);
}
// The Mac's trackpad streams, as ui::ScrollEvent carries them: only the
// momentum phase says where a stream is (TrackpadStep).
using StreamEffect = TrackpadStream::Effect;
using StreamPhase = TrackpadStream::Phase;

TEST(AuxLibrarySwipeTest, CrossTabsAndCatchReturnFlight) {
  LibrarySwipe swipe(280);
  swipe.Transition({EventType::kShow});
  swipe.Transition({EventType::kSnap});
  swipe.Transition({EventType::kBegin});
  swipe.Transition({EventType::kMove, 1.4});
  swipe.Transition({EventType::kRelease, 30});
  EXPECT_EQ(Settle(swipe), true);
  EXPECT_EQ(swipe.position(), 1);
  swipe.Transition({EventType::kHide});
  swipe.Transition({EventType::kFrame, 0.08});
  swipe.Transition({EventType::kBegin});
  swipe.Transition({EventType::kMove, -0.75 - swipe.position()});
  swipe.Transition({EventType::kRelease, 0});
  EXPECT_EQ(Settle(swipe), true);
  EXPECT_EQ(swipe.position(), -1);
}

TEST(AuxTrackpadStreamTest, FirstDeltaAndCoalescedLift) {
  TrackpadStream stream;
  EXPECT_EQ(stream.Step(TrackpadStep::kTouch, true, true), StreamEffect::kOffer);
  stream.Claim();
  EXPECT_EQ(stream.Step(TrackpadStep::kMove, false, true), StreamEffect::kMove);
  EXPECT_EQ(stream.Step(TrackpadStep::kMomentum, false, true), StreamEffect::kRelease);
  EXPECT_EQ(stream.Step(TrackpadStep::kMomentum, true, true), StreamEffect::kSwallow);
}

TEST(AuxSpaceSwipeTest, CatchGlideWithoutJumpingOrSelectingAnOldTarget) {
  for (int i = -20; i <= 220; ++i) {
    const double position = i / 100.;
    EXPECT_NEAR(SpaceSwipePosition(SpaceSwipeOrigin(position, 2), 0, 2), position, 1e-8);
  }
}

TEST(AuxTrackpadStreamTest, SwipeWithMomentum) {
  TrackpadStream stream;
  EXPECT_EQ(stream.Step(TrackpadStep::kTouch, true, false), StreamEffect::kPass);
  EXPECT_EQ(stream.Step(TrackpadStep::kMove, true, true), StreamEffect::kOffer);
  stream.Claim();
  for (int i = 0; i < 5; ++i)
    EXPECT_EQ(stream.Step(TrackpadStep::kMove, true, true), StreamEffect::kMove);
  // The first end: the fingers lifted.
  EXPECT_EQ(stream.Step(TrackpadStep::kEnd, true, false), StreamEffect::kRelease);
  // The momentum is the swipe's, whatever is under the pointer now.
  for (int i = 0; i < 5; ++i)
    EXPECT_EQ(stream.Step(TrackpadStep::kMomentum, false, true), StreamEffect::kSwallow);
  EXPECT_EQ(stream.Step(TrackpadStep::kEnd, false, false), StreamEffect::kSwallow);
  EXPECT_EQ(stream.phase(), StreamPhase::kIdle);
  // The next stream's momentum belongs to whatever it scrolls.
  EXPECT_EQ(stream.Step(TrackpadStep::kMomentum, true, true), StreamEffect::kPass);
}

TEST(AuxTrackpadStreamTest, MoveUntilClaimed) {
  TrackpadStream stream;
  stream.Step(TrackpadStep::kTouch, true, false);
  // A move the swipe doesn't take (too vertical yet) is offered again.
  EXPECT_EQ(stream.Step(TrackpadStep::kMove, true, true), StreamEffect::kOffer);
  EXPECT_EQ(stream.Step(TrackpadStep::kMove, true, true), StreamEffect::kOffer);
  stream.Claim();
  EXPECT_EQ(stream.Step(TrackpadStep::kMove, true, true), StreamEffect::kMove);
  // Lifted with no momentum, then fingers down again: a new stream.
  EXPECT_EQ(stream.Step(TrackpadStep::kEnd, true, false), StreamEffect::kRelease);
  EXPECT_EQ(stream.Step(TrackpadStep::kTouch, true, false), StreamEffect::kPass);
  EXPECT_EQ(stream.Step(TrackpadStep::kMove, true, true), StreamEffect::kOffer);
}

TEST(AuxTrackpadStreamTest, WheelNeverStarts) {
  TrackpadStream stream;
  // Every wheel tick is a lone end that moves.
  for (int i = 0; i < 5; ++i)
    EXPECT_EQ(stream.Step(TrackpadStep::kEnd, true, true), StreamEffect::kPass);
  EXPECT_EQ(stream.Step(TrackpadStep::kMove, true, true), StreamEffect::kPass);
  EXPECT_EQ(stream.phase(), StreamPhase::kIdle);
}

TEST(AuxTrackpadStreamTest, OnlyATouchOnTheSidebarStarts) {
  TrackpadStream stream;
  stream.Step(TrackpadStep::kTouch, false, false);
  EXPECT_EQ(stream.Step(TrackpadStep::kMove, true, true), StreamEffect::kPass);
}

TEST(AuxTrackpadStreamTest, DeclinedStreamStaysDeclined) {
  TrackpadStream stream;
  stream.Step(TrackpadStep::kTouch, true, false);
  stream.Step(TrackpadStep::kMove, true, true);
  stream.Claim();
  // It turned vertical, or a click interrupted it.
  stream.Decline();
  EXPECT_EQ(stream.Step(TrackpadStep::kMove, true, true), StreamEffect::kPass);
  EXPECT_EQ(stream.Step(TrackpadStep::kEnd, true, false), StreamEffect::kPass);
  EXPECT_EQ(stream.Step(TrackpadStep::kMomentum, true, true), StreamEffect::kPass);
  stream.Step(TrackpadStep::kTouch, true, false);
  EXPECT_EQ(stream.Step(TrackpadStep::kMove, true, true), StreamEffect::kOffer);
}

TEST(AuxTrackpadStreamTest, NewTouchEndsTheMomentum) {
  TrackpadStream stream;
  stream.Step(TrackpadStep::kTouch, true, false);
  stream.Step(TrackpadStep::kMove, true, true);
  stream.Claim();
  stream.Step(TrackpadStep::kEnd, true, false);
  EXPECT_EQ(stream.Step(TrackpadStep::kMomentum, true, true), StreamEffect::kSwallow);
  // Fingers catch the spring mid-momentum: the swipe may take it again.
  EXPECT_EQ(stream.Step(TrackpadStep::kTouch, true, false), StreamEffect::kPass);
  EXPECT_EQ(stream.Step(TrackpadStep::kMove, true, true), StreamEffect::kOffer);
}

TEST(AuxTrackpadStreamTest, WheelAfterASwipeWithoutMomentumScrolls) {
  TrackpadStream stream;
  stream.Step(TrackpadStep::kTouch, true, false);
  stream.Step(TrackpadStep::kMove, true, true);
  stream.Claim();
  stream.Step(TrackpadStep::kEnd, true, false);
  EXPECT_EQ(stream.Step(TrackpadStep::kEnd, true, true), StreamEffect::kPass);
  EXPECT_EQ(stream.phase(), StreamPhase::kIdle);
}
TEST(AuxSpaceSwipeTest, LowerQuarterIncludesTheWholeSwitcher) {
  EXPECT_FALSE(InSpaceSwipeZone(599, 800, 730));
  EXPECT_TRUE(InSpaceSwipeZone(600, 800, 730));
  EXPECT_TRUE(InSpaceSwipeZone(799, 800, 730));
  EXPECT_FALSE(InSpaceSwipeZone(800, 800, 730));
  EXPECT_TRUE(InSpaceSwipeZone(140, 210, 137));
}

TEST(AuxSpaceSwipeTest, OneFlickOneNeighbourAndDeliberateTravelGoesFurther) {
  EXPECT_EQ(SpaceSwipeTarget(0, 0.14, 3, 4), 1);
  EXPECT_EQ(SpaceSwipeTarget(1, 0.04, 6, 4), 1);
  EXPECT_EQ(SpaceSwipeTarget(1, 0.32, 0, 4), 1);
  EXPECT_EQ(SpaceSwipeTarget(1, 0.32, -4, 4), 1);
  EXPECT_EQ(SpaceSwipeTarget(1, 1.1, 9, 4), 2);
  EXPECT_EQ(SpaceSwipeTarget(1, 2.8, 0, 4), 4);
  EXPECT_EQ(SpaceSwipeTarget(3, -0.16, -3, 4), 2);
  EXPECT_EQ(SpaceSwipeTarget(0, -1, -5, 4), 0);
  EXPECT_EQ(SpaceSwipeTarget(4, 1, 5, 4), 4);
}

TEST(AuxSpaceSwipeTest, SameBackdropThroughCommitReversalAndRubberEdges) {
  // Red channel of the three Space backgrounds, including the two from
  // the reported blue-to-teal swipe. The preview never adds accent light.
  const auto shade = [](double position, int active) {
    const auto [base, overlay, opacity] = SpaceSwipePreview(position, active, 2);
    const std::vector<double> colors = {32, 26, 96};
    return std::lerp(colors.at(base), colors.at(overlay), opacity);
  };
  EXPECT_EQ(shade(-0.15, 0), 32);
  EXPECT_EQ(shade(0.5, 0), 29);
  EXPECT_EQ(shade(1, 0), 26);
  EXPECT_EQ(shade(1.5, 0), 61);
  EXPECT_EQ(shade(2.15, 0), 96);
  for (int i = 0; i <= 200; ++i) {
    const double position = i / 100.;
    EXPECT_NEAR(shade(position, 0), shade(position, 1), 1e-8);
    EXPECT_NEAR(shade(position, 1), shade(position, 2), 1e-8);
  }
}

TEST(AuxSpaceSwipeTest, TracksContinuouslyEvenAtTheEnds) {
  double before = SpaceSwipePosition(0, -2, 2);
  EXPECT_GT(before, -0.26);
  for (int i = -199; i <= 400; ++i) {
    const double position = SpaceSwipePosition(0, i / 100., 2);
    EXPECT_GT(position, before);
    EXPECT_LT(position - before, 0.03);
    before = position;
  }
  EXPECT_LT(before, 2.26);
  EXPECT_NEAR(SpaceSwipePosition(2, -0.5, 3), 1.5, 0.001);
}
}  // namespace
}  // namespace aux
