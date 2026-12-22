// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_RENDERER_HOST_AUX_PULL_TRACKER_H_
#define CHROME_BROWSER_RENDERER_HOST_AUX_PULL_TRACKER_H_

#include "base/time/time.h"
#include "ui/gfx/geometry/vector2d_f.h"

namespace blink {
class WebGestureEvent;
}
namespace ui {
struct DidOverscrollParams;
}

namespace aux {

// Follows one two-finger gesture and decides whether it pulls the page down to
// refresh it. The fingers give the distance; the renderer says whether the page
// was at its top and left the scroll to the browser, so a page that scrolls,
// calls preventDefault() or sets overscroll-behavior keeps its gesture.
class PullTracker {
 public:
  // Scroll points of pull that arm a refresh. The page's rubber band moves one
  // point for every kStretch of them.
  static constexpr float kThreshold = 300;
  static constexpr float kStretch = 20;
  // An armed pull stays armed until it is let back up past here, so a finger
  // resting on the threshold doesn't flicker.
  static constexpr float kDisarm = 240;
  // A pull shows once the rubber band starts to give.
  static constexpr float kStart = 12;
  // A flick at the top of a page covers the distance too, but in less time.
  static constexpr base::TimeDelta kMinimumTime = base::Milliseconds(250);

  enum class State { kIdle, kPending, kPulling, kArmed };

  // Two fingers came down and moved.
  void Begin();
  // They moved by `delta`, positive when the content moves right and down.
  void Move(const gfx::Vector2dF& delta, base::TimeTicks now);
  // The renderer's answers, which arrive between moves.
  void OnGestureAck(const blink::WebGestureEvent& event, bool consumed);
  void OnOverscroll(const ui::DidOverscrollParams& params);
  // The fingers lifted. True when that refreshes the page.
  bool End();
  // Something else owns the rest of the gesture.
  void Cancel() { state_ = State::kIdle; }

  State state() const { return state_; }
  bool pulling() const {
    return state_ == State::kPulling || state_ == State::kArmed;
  }
  // How far the pull has come: 1 at the threshold, more past it.
  float progress() const;

 private:
  void Update();

  State state_ = State::kIdle;
  gfx::Vector2dF total_;
  base::TimeTicks started_;
  base::TimeTicks now_;
  // This gesture's scroll began in the renderer.
  bool scroll_began_ = false;
  // Its first scroll moved nothing: the page was already at its top.
  bool first_scroll_unused_ = false;
  bool overscrolled_top_ = false;
};

}  // namespace aux

#endif  // CHROME_BROWSER_RENDERER_HOST_AUX_PULL_TRACKER_H_
