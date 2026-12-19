// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_SWIPE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_SWIPE_H_

#include <optional>
#include <vector>

namespace aux {
// A unit-mass damped spring, stepped exactly rather than integrated, so it
// lands the same at any frame rate. The state includes velocity so a change
// of target can continue the current motion.
struct PanelSpring {
  double value = 0;
  double target = 0;
  double velocity = 0;
  double omega = 26;
  double zeta = 1;
  void Step(double seconds);
  bool Resting() const;
};

// The spring a panel travelling `width` points flies on: 0.3 s against a 480
// point panel, scaled by the square root of the distance and kept between
// 0.15 and 0.3 s, with no bounce, so a narrow sidebar doesn't crawl and a wide
// one does not snap. This duration controls the panel flight.
// See chromium/NOTICES.md for MIT attribution.
double PanelFlightSeconds(double width);
// How solid a panel's contents are `closed` of the way through a flight (0
// open, 1 closed): they fade only across the last 15% before closed, so they
// stay solid for most of a close and arrive almost at once on an open.
// See chromium/NOTICES.md for MIT attribution.
double PanelContentsOpacity(double closed);

// The sidebar tracks one position from Library (-1) through the tabs (0)
// to Widgets (+1). The fingers move it and a spring settles it. The
// gesture's own phases end tracking, never a quiet event in between; a
// cancelled gesture goes back where it started; and fingers that catch a
// moving spring take it from where it is, as a command can retarget it.
class LibrarySwipe {
 public:
  enum class Phase { kHidden, kTracking, kSpringing, kShown };
  enum class EventType {
    kBegin,      // Fingers start a horizontal swipe over the sidebar.
    kMove,       // `value`: how far they moved, in positions (toward -1 opens).
    kRelease,    // The fingers lift; `value`: their speed, positions per second.
    kInterrupt,  // The gesture was cancelled, or the window lost it.
    kShow,       // A command or button: open from wherever it is.
    kHide,       // A command, button or Space change: close from wherever it is.
    kFrame,      // `value`: seconds since the last step.
    kSnap,       // Land on the spring's target now: no frames, or no motion.
  };
  struct Event {
    EventType type = EventType::kBegin;
    double value = 0;
  };
  enum class EffectType {
    kPrepare,      // Leaving a rest: the Library comes to the column. `shown`: from shown.
    kPlace,        // `position`.
    kStartFrames,  // A spring flies: step it every frame.
    kStopFrames,
    kLanded,       // At rest; `shown` says which.
    kCommit,       // The fingers crossed the point where lifting them goes the
                   // other way; `shown` says which way it goes now.
  };
  struct Effect {
    EffectType type = EffectType::kPlace;
    double position = 0;
    bool shown = false;
    bool operator==(const Effect&) const = default;
  };

  // `width` is how far the panel travels, which sets the spring's time.
  explicit LibrarySwipe(double width);
  ~LibrarySwipe();
  LibrarySwipe(const LibrarySwipe&) = delete;
  LibrarySwipe& operator=(const LibrarySwipe&) = delete;

  // Illegal moves leave the state as it was and return no effects.
  std::vector<Effect> Transition(const Event& event);
  void SetWidth(double width) { width_ = width; }

  Phase phase() const { return phase_; }
  double position() const { return position_; }
  // Where the spring or the fingers are headed: -1 Library, 0 tabs, 1 Widgets.
  double target() const { return spring_.target; }
  bool moving() const { return phase_ == Phase::kTracking || phase_ == Phase::kSpringing; }

  // A flick at least this fast, in positions per second, goes its way.
  static constexpr double kFlickSpeed = 2.0;

 private:
  void Fly(double target, double velocity, std::vector<Effect>& effects);
  void Land(std::vector<Effect>& effects);
  double Decide(double velocity) const;

  double width_;
  Phase phase_ = Phase::kHidden;
  double position_ = 0;
  // The rest the fingers began from; unset when they caught a moving spring.
  std::optional<double> from_;
  PanelSpring spring_;
};
// When the footer switcher is visible, assign the whole gesture at touch
// down. Include the switcher even when the sidebar is unusually short.
bool InSpaceSwipeZone(int y, int height, int switcher_top);

// The display follows the fingers. Only the landing selects a Space. Distance
// and speed are in Spaces and Spaces per second, in reading order.
double SpaceSwipePosition(double origin, double travel, int last);
double SpaceSwipeOrigin(double position, int last);
int SpaceSwipeTarget(int start, double travel, double speed, int last);

// The live sidebar is already painted. Draw the other neighbour over it,
// or crossfade two neighbours once the gesture passes the first Space.
struct SpacePreview {
  int base;
  int overlay;
  double opacity;
};
SpacePreview SpaceSwipePreview(double position, int active, int last);

// One step of a Mac trackpad stream as ui::ScrollEvent carries it. On the Mac
// scroll_event_phase() is never set (ui/events/event.cc); GetScrollOffsets
// (ui/events/cocoa/events_mac.mm) folds every phase into momentum_phase():
// MAY_BEGIN when the fingers touch down, NONE while they move, END when they
// lift or their momentum stops (and on every phaseless wheel event), and
// INERTIAL_UPDATE for the momentum.
enum class TrackpadStep { kTouch, kMove, kEnd, kMomentum };

// Who owns a trackpad stream over the sidebar. A swipe can start only after
// the fingers touch down there, so a mouse wheel never starts one; once it
// lifts its fingers, the momentum that follows is the swipe's too, so it
// scrolls nothing under the pointer.
class TrackpadStream {
 public:
  enum class Phase {
    kIdle,      // No fingers down here, or a wheel.
    kTouched,   // Fingers down on the sidebar: a horizontal move may start a swipe.
    kSwiping,   // The swipe follows the fingers.
    kDeclined,  // This stream isn't the swipe's (it turned vertical, or was interrupted).
    kCoasting,  // The fingers lifted: the swipe's momentum, until it stops.
  };
  enum class Effect {
    kPass,     // Not the swipe's: the event goes on to what's under it.
    kOffer,    // A move the swipe may claim (Claim) if it starts one.
    kMove,     // A move of the swipe under way.
    kRelease,  // The fingers lifted: the spring takes over.
    kSwallow,  // The swipe's momentum: no one else scrolls with it.
  };
  // `on_sidebar`: the touch is over the sidebar. `offsets`: the event moves.
  Effect Step(TrackpadStep step, bool on_sidebar, bool offsets);
  // The offered move started a swipe.
  void Claim();
  // The stream isn't the swipe's for the rest of it: it turned vertical, or
  // the swipe was interrupted.
  void Decline();
  Phase phase() const { return phase_; }

 private:
  Phase phase_ = Phase::kIdle;
};
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_SWIPE_H_
