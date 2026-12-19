// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_library_swipe.h"

#include <algorithm>
#include <cmath>
#include <numbers>
#include <utility>

#include "base/check.h"
#include "base/logging.h"

namespace aux {
namespace {
using Phase = LibrarySwipe::Phase;
using EventType = LibrarySwipe::EventType;
using EffectType = LibrarySwipe::EffectType;

constexpr double kShown = -1;
constexpr double kWidgets = 1;
constexpr double kHidden = 0;
// At rest within a hundredth of a point of a 280 point column.
constexpr double kRestDistance = 0.00005;
constexpr double kRestSpeed = 0.0002;
// A third of the way carries it over; a flick needs a little travel too.
constexpr double kCommitTravel = 1.0 / 3;
constexpr double kFlickTravel = 0.06;

std::vector<LibrarySwipe::Effect> Illegal(Phase phase, EventType type) {
  DCHECK(false) << "Aux Library swipe: event " << static_cast<int>(type) << " in phase "
                << static_cast<int>(phase);
  static bool logged = false;
  if (!std::exchange(logged, true))
    LOG(ERROR) << "Aux Library swipe: refused event " << static_cast<int>(type) << " in phase "
               << static_cast<int>(phase);
  return {};
}
}  // namespace

void PanelSpring::Step(double seconds) {
  const double x0 = value - target;
  const double v0 = velocity;
  if (x0 == 0 && v0 == 0) return;
  const double t = std::isfinite(seconds) ? std::clamp(seconds, 0.0, 0.1) : 0;
  if (t == 0) return;
  // The exact solution of x'' + 2ζωx' + ω²x = 0 over t, as a 2x2 step.
  const double w = omega, z = zeta;
  const double zw = z * w;
  const double e = std::exp(-zw * t);
  const bool critical = std::abs(z - 1) < 1e-7;
  const double wd = critical ? 0 : w * std::sqrt(std::abs(1 - z * z));
  const double c = critical ? 1 : z < 1 ? std::cos(wd * t) : std::cosh(wd * t);
  const double s = critical ? t : (z < 1 ? std::sin(wd * t) : std::sinh(wd * t)) / wd;
  const double d = e * (c + zw * s) * x0 + e * s * v0;
  const double v = -e * w * w * s * x0 + e * (c - zw * s) * v0;
  if (std::abs(d) < kRestDistance && std::abs(v) < kRestSpeed) {
    value = target;
    velocity = 0;
    return;
  }
  value = target + d;
  velocity = v;
}

bool PanelSpring::Resting() const {
  return std::abs(value - target) < kRestDistance && std::abs(velocity) < kRestSpeed;
}

double PanelFlightSeconds(double width) {
  constexpr double kSeconds = 0.3, kShortest = 0.15, kLongest = 0.3, kReference = 480;
  if (!(width > 0)) return kSeconds;
  return std::clamp(kSeconds * std::sqrt(width / kReference), kShortest, kLongest);
}

double PanelContentsOpacity(double closed) {
  return closed <= 0 ? 1 : std::clamp((1 - closed) / 0.15, 0.0, 1.0);
}

LibrarySwipe::LibrarySwipe(double width) : width_(width) {}
LibrarySwipe::~LibrarySwipe() = default;

double LibrarySwipe::Decide(double velocity) const {
  // Signed coordinates keep the tabs between Library and Widgets. Crossing
  // through the tabs starts measuring travel toward the other side at zero.
  const double side = position_ < 0 ? kShown : kWidgets;
  if (!from_) {
    if (std::abs(velocity) >= kFlickSpeed)
      return velocity * position_ > 0 ? side : kHidden;
    return std::round(position_);
  }
  const double origin = *from_ * position_ > 0 ? *from_ : kHidden;
  const double travel = position_ - origin;
  const bool flick = std::abs(velocity) >= kFlickSpeed &&
                     std::abs(travel) >= kFlickTravel && velocity * travel > 0;
  if (flick || std::abs(travel) >= kCommitTravel)
    return origin == kHidden ? side : kHidden;
  return origin;
}

void LibrarySwipe::Fly(double target, double velocity, std::vector<Effect>& effects) {
  spring_.value = position_;
  spring_.target = target;

  // Critically damped: quick, with no bounce past the column's edge.
  spring_.omega = 2 * std::numbers::pi / PanelFlightSeconds(width_);
  spring_.zeta = 1;
  // Keep the critical spring monotone even on a very fast lift.
  const double limit = (target - position_) * spring_.omega;
  spring_.velocity = std::clamp(velocity, std::min(0., limit), std::max(0., limit));
  if (spring_.Resting()) {
    position_ = target;
    Land(effects);
    return;
  }
  if (phase_ != Phase::kSpringing) effects.push_back({EffectType::kStartFrames});
  phase_ = Phase::kSpringing;
}

void LibrarySwipe::Land(std::vector<Effect>& effects) {
  if (phase_ == Phase::kSpringing) effects.push_back({EffectType::kStopFrames});
  position_ = spring_.target;
  spring_.value = position_;
  spring_.velocity = 0;
  phase_ = position_ == kHidden ? Phase::kHidden : Phase::kShown;
  from_.reset();
  effects.push_back({EffectType::kPlace, position_});
  effects.push_back({EffectType::kLanded, position_, phase_ == Phase::kShown});
}

std::vector<LibrarySwipe::Effect> LibrarySwipe::Transition(const Event& event) {
  std::vector<Effect> effects;
  switch (event.type) {
    case EventType::kBegin:
      if (phase_ == Phase::kTracking) return effects;
      if (phase_ == Phase::kSpringing) {
        // The fingers catch it where it is.
        effects.push_back({EffectType::kStopFrames});
        from_.reset();
      } else {
        const bool shown = phase_ == Phase::kShown;
        effects.push_back({EffectType::kPrepare, position_, shown});
        from_ = position_;
      }
      spring_.target = position_;
      phase_ = Phase::kTracking;
      return effects;
    case EventType::kMove: {
      if (phase_ != Phase::kTracking) return Illegal(phase_, event.type);
      const double lands = Decide(0);
      position_ = std::clamp(position_ + event.value, kShown, kWidgets);
      effects.push_back({EffectType::kPlace, position_});
      if (const double now = Decide(0); now != lands)
        effects.push_back({EffectType::kCommit, position_, now != kHidden});
      return effects;
    }
    case EventType::kRelease:
      if (phase_ != Phase::kTracking) return Illegal(phase_, event.type);
      Fly(Decide(event.value), event.value, effects);
      return effects;
    case EventType::kInterrupt:
      // Only the fingers can be interrupted; a spring already lands by itself.
      if (phase_ != Phase::kTracking) return effects;
      Fly(from_.value_or(std::round(position_)), 0, effects);
      return effects;
    case EventType::kShow:
    case EventType::kHide: {
      const double target = event.type == EventType::kShow ? kShown : kHidden;
      if (phase_ == Phase::kTracking) {
        // A command takes the Library from the fingers: it flies from where
        // they left it, and their later moves and lift count for nothing.
        from_.reset();
        Fly(target, 0, effects);
        return effects;
      }
      if (phase_ == Phase::kSpringing) {
        // Retargeted mid-flight: it turns around from where it is, at its speed.
        spring_.target = target;
        return effects;
      }
      if (position_ == target) return effects;
      effects.push_back({EffectType::kPrepare, position_, phase_ == Phase::kShown});
      Fly(target, 0, effects);
      return effects;
    }
    case EventType::kFrame:
      // A frame already queued when the spring landed counts for nothing.
      if (phase_ != Phase::kSpringing) return effects;
      spring_.Step(event.value);
      position_ = std::clamp(spring_.value, kShown, kWidgets);
      if (spring_.Resting()) {
        Land(effects);
        return effects;
      }
      effects.push_back({EffectType::kPlace, position_});
      return effects;
    case EventType::kSnap:
      if (phase_ == Phase::kTracking) {
        spring_.target = from_.value_or(std::round(position_));
      } else if (phase_ != Phase::kSpringing) {
        return effects;
      }
      Land(effects);
      return effects;
  }
  return effects;
}
bool InSpaceSwipeZone(int y, int height, int switcher_top) {
  return y >= 0 && y < height && y >= std::min(switcher_top, height * 3 / 4);
}

double SpaceSwipePosition(double origin, double travel, int last) {
  const double raw = origin + travel;
  const double edge = std::clamp(raw, 0.0, static_cast<double>(last));
  // Give a little at the ends, without wrapping into an unrelated Space.
  if (raw != edge)
    return edge + 0.26 * (raw - edge) / (1 + std::abs(raw - edge));
  constexpr double turn = 2 * std::numbers::pi;
  return raw - 0.32 * std::sin(turn * raw) / turn;
}

SpacePreview SpaceSwipePreview(double position, int active, int last) {
  const double bounded = std::clamp(position, 0., static_cast<double>(last));
  const int left = static_cast<int>(bounded);
  const int right = std::min(left + 1, last);
  const double t = bounded - left;
  // Ease to zero velocity at each mark. Changing the active Space mid-glide
  // reverses the paint order but keeps the same two weights.
  const double blend = t * t * (3 - 2 * t);
  if (active == right && right != left) return {right, left, 1 - blend};
  return {left, right, blend};
}

double SpaceSwipeOrigin(double position, int last) {
  // Invert the detent curve once on re-grab, including at the rubber edges.
  const double edge = std::clamp(position, 0., static_cast<double>(last));
  const double over = position - edge;
  if (over != 0) return edge + over / std::max(0.001, 0.26 - std::abs(over));
  double raw = position;
  constexpr double turn = 2 * std::numbers::pi;
  for (int i = 0; i < 4; ++i)
    raw -= (SpaceSwipePosition(0, raw, last) - position) /
           (1 - 0.32 * std::cos(turn * raw));
  return raw;
}

int SpaceSwipeTarget(int start, double travel, double speed, int last) {
  // A flick should reach the neighbour even on a short stroke. Never let
  // velocity alone throw the user past the Space under the indicator.
  int step = static_cast<int>(std::round(travel));
  if (!step && std::abs(travel) >= 0.08 && std::abs(speed) >= 1.8 &&
      speed * travel > 0) {
    step = travel > 0 ? 1 : -1;
  }
  return std::clamp(start + step, 0, last);
}

TrackpadStream::Effect TrackpadStream::Step(TrackpadStep step, bool on_sidebar, bool offsets) {
  switch (step) {
    case TrackpadStep::kTouch:
      // A new stream, whatever came before; it's the swipe's to take only here.
      phase_ = on_sidebar ? Phase::kTouched : Phase::kIdle;
      return on_sidebar && offsets ? Effect::kOffer : Effect::kPass;
    case TrackpadStep::kMove:
      switch (phase_) {
        case Phase::kTouched: return Effect::kOffer;
        case Phase::kSwiping: return Effect::kMove;
        case Phase::kCoasting:
          // Moving fingers without a touch first aren't this swipe's.
          phase_ = Phase::kIdle;
          return Effect::kPass;
        case Phase::kIdle: case Phase::kDeclined: return Effect::kPass;
      }
      break;
    case TrackpadStep::kEnd:
      switch (phase_) {
        case Phase::kSwiping:
          // The first end while swiping: the fingers lifted.
          phase_ = Phase::kCoasting;
          return Effect::kRelease;
        case Phase::kCoasting:
          phase_ = Phase::kIdle;
          // The momentum stopped; an end that moves is a wheel's, not the swipe's.
          return offsets ? Effect::kPass : Effect::kSwallow;
        case Phase::kTouched: case Phase::kDeclined:
          phase_ = Phase::kIdle;
          return Effect::kPass;
        case Phase::kIdle:
          // A wheel's lone end.
          return Effect::kPass;
      }
      break;
    case TrackpadStep::kMomentum:
      // AppKit may coalesce the lift into the first momentum event.
      if (phase_ == Phase::kSwiping) {
        phase_ = Phase::kCoasting;
        return Effect::kRelease;
      }
      return phase_ == Phase::kCoasting ? Effect::kSwallow : Effect::kPass;
  }
  return Effect::kPass;
}

void TrackpadStream::Claim() {
  if (phase_ == Phase::kTouched) phase_ = Phase::kSwiping;
}

void TrackpadStream::Decline() {
  if (phase_ != Phase::kIdle) phase_ = Phase::kDeclined;
}
}  // namespace aux
