// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/renderer_host/aux_pull_tracker.h"

#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/blink/public/common/input/web_gesture_event.h"
#include "ui/events/blink/did_overscroll_params.h"

namespace aux {
namespace {

using State = PullTracker::State;
using Behavior = cc::OverscrollBehavior;

class PullTrackerTest : public testing::Test {
 protected:
  void Move(float x, float y, base::TimeDelta after = base::Milliseconds(10)) {
    now_ += after;
    tracker_.Move({x, y}, now_);
  }

  void Ack(blink::WebInputEvent::Type type, bool consumed) {
    tracker_.OnGestureAck(
        blink::WebGestureEvent(type, blink::WebInputEvent::kNoModifiers, now_,
                               blink::WebGestureDevice::kTouchpad),
        consumed);
  }

  void Overscroll(float y, Behavior::Type behavior = Behavior::Type::kAuto) {
    ui::DidOverscrollParams params;
    params.accumulated_overscroll = {0, y};
    params.overscroll_behavior = Behavior(behavior);
    params.source_device = blink::WebGestureDevice::kTouchpad;
    tracker_.OnOverscroll(params);
  }

  // Two fingers pull down by `y` on a page that is at its top.
  void PullAtTop(float y) {
    tracker_.Begin();
    Move(0, y);
    Ack(blink::WebInputEvent::Type::kGestureScrollBegin, false);
    Overscroll(-y);
    Ack(blink::WebInputEvent::Type::kGestureScrollUpdate, false);
  }

  PullTracker tracker_;
  base::TimeTicks now_ = base::TimeTicks() + base::Seconds(1);
};

TEST_F(PullTrackerTest, RefreshesPastTheThreshold) {
  PullAtTop(20);
  EXPECT_EQ(tracker_.state(), State::kPulling);
  Move(0, 130, base::Milliseconds(200));
  EXPECT_FLOAT_EQ(tracker_.progress(), 0.5);
  EXPECT_EQ(tracker_.state(), State::kPulling);
  Move(0, 150, base::Milliseconds(200));
  EXPECT_EQ(tracker_.state(), State::kArmed);
  EXPECT_TRUE(tracker_.End());
  EXPECT_EQ(tracker_.state(), State::kIdle);
  EXPECT_FALSE(tracker_.End());
}

TEST_F(PullTrackerTest, LettingGoEarlyCancels) {
  PullAtTop(20);
  Move(0, 270, base::Seconds(1));
  EXPECT_FALSE(tracker_.End());
}

TEST_F(PullTrackerTest, PushingBackUpDisarms) {
  PullAtTop(20);
  Move(0, 300, base::Seconds(1));
  EXPECT_EQ(tracker_.state(), State::kArmed);
  Move(0, -50);
  EXPECT_EQ(tracker_.state(), State::kArmed);
  Move(0, -50);
  EXPECT_EQ(tracker_.state(), State::kPulling);
  EXPECT_FALSE(tracker_.End());
}

TEST_F(PullTrackerTest, AFlickIsNotAPull) {
  PullAtTop(200);
  Move(0, 300, base::Milliseconds(60));
  EXPECT_EQ(tracker_.state(), State::kPulling);
  EXPECT_FALSE(tracker_.End());
}

TEST_F(PullTrackerTest, AScrollThatReachesTheTopDoesNotPull) {
  tracker_.Begin();
  Move(0, 20);
  Ack(blink::WebInputEvent::Type::kGestureScrollBegin, true);
  Ack(blink::WebInputEvent::Type::kGestureScrollUpdate, true);
  Move(0, 500, base::Seconds(1));
  Overscroll(-400);
  EXPECT_EQ(tracker_.state(), State::kIdle);
}

TEST_F(PullTrackerTest, WaitsForThePage) {
  // preventDefault() on the wheel: the renderer never scrolls.
  tracker_.Begin();
  Move(0, 500, base::Seconds(1));
  EXPECT_EQ(tracker_.state(), State::kPending);
  EXPECT_FALSE(tracker_.End());
}

TEST_F(PullTrackerTest, LeavesOverscrollBehaviorAlone) {
  for (const auto behavior : {Behavior::Type::kNone, Behavior::Type::kContain,
                              Behavior::Type::kChain}) {
    tracker_.Begin();
    Move(0, 20);
    Ack(blink::WebInputEvent::Type::kGestureScrollBegin, false);
    Overscroll(-20, behavior);
    Ack(blink::WebInputEvent::Type::kGestureScrollUpdate, false);
    EXPECT_EQ(tracker_.state(), State::kIdle);
  }
}

TEST_F(PullTrackerTest, LeavesOtherDirectionsAlone) {
  tracker_.Begin();
  Move(40, 10);
  EXPECT_EQ(tracker_.state(), State::kIdle);

  // The bottom of the page.
  tracker_.Begin();
  Move(0, -40);
  Ack(blink::WebInputEvent::Type::kGestureScrollBegin, false);
  Overscroll(40);
  Ack(blink::WebInputEvent::Type::kGestureScrollUpdate, false);
  EXPECT_FALSE(tracker_.pulling());
}

TEST_F(PullTrackerTest, IgnoresTheLastGesturesMomentum) {
  tracker_.Begin();
  Move(0, 40);
  Overscroll(-40);
  Ack(blink::WebInputEvent::Type::kGestureScrollUpdate, false);
  EXPECT_EQ(tracker_.state(), State::kPending);
}

}  // namespace
}  // namespace aux
