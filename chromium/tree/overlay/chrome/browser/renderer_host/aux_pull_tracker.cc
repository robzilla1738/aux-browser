// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/renderer_host/aux_pull_tracker.h"

#include <algorithm>
#include <cmath>

#include "third_party/blink/public/common/input/web_gesture_event.h"
#include "ui/events/blink/did_overscroll_params.h"

namespace aux {

void PullTracker::Begin() {
  *this = PullTracker();
  state_ = State::kPending;
}

void PullTracker::Move(const gfx::Vector2dF& delta, base::TimeTicks now) {
  if (state_ == State::kIdle) {
    return;
  }
  if (started_.is_null()) {
    started_ = now;
  }
  now_ = now;
  total_ += delta;
  Update();
}

void PullTracker::OnGestureAck(const blink::WebGestureEvent& event,
                               bool consumed) {
  if (state_ != State::kPending) {
    return;
  }
  if (event.GetType() == blink::WebInputEvent::Type::kGestureScrollBegin) {
    scroll_began_ |= !event.data.scroll_begin.synthetic &&
                     event.data.scroll_begin.inertial_phase !=
                         blink::WebGestureEvent::InertialPhaseState::kMomentum;
  } else if (event.GetType() ==
                 blink::WebInputEvent::Type::kGestureScrollUpdate &&
             scroll_began_ && !first_scroll_unused_) {
    if (consumed) {
      Cancel();
      return;
    }
    first_scroll_unused_ = true;
    Update();
  }
}

void PullTracker::OnOverscroll(const ui::DidOverscrollParams& params) {
  // An overscroll of the last gesture's momentum can still be on its way.
  if (state_ != State::kPending || !scroll_began_ ||
      params.source_device != blink::WebGestureDevice::kTouchpad ||
      params.accumulated_overscroll.y() >= 0) {
    return;
  }
  if (params.overscroll_behavior.y != cc::OverscrollBehavior::Type::kAuto) {
    Cancel();
    return;
  }
  overscrolled_top_ = true;
  Update();
}

bool PullTracker::End() {
  const bool refresh = state_ == State::kArmed;
  Cancel();
  return refresh;
}

float PullTracker::progress() const {
  return pulling() ? std::max(0.f, total_.y() / kThreshold) : 0;
}

void PullTracker::Update() {
  if (state_ == State::kPending) {
    const float across = std::abs(total_.x());
    if (across >= kStart && across > std::abs(total_.y())) {
      // Sideways: swiping back or forward, or scrolling the page across.
      Cancel();
    } else if (first_scroll_unused_ && overscrolled_top_ &&
               total_.y() >= kStart && total_.y() >= 2 * across) {
      state_ = State::kPulling;
    }
  }
  if (state_ == State::kPulling && total_.y() >= kThreshold &&
      now_ - started_ >= kMinimumTime) {
    state_ = State::kArmed;
  } else if (state_ == State::kArmed && total_.y() < kDisarm) {
    state_ = State::kPulling;
  }
}

}  // namespace aux
