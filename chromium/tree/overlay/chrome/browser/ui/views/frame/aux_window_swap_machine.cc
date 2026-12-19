// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_window_swap_machine.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <limits>
#include <utility>

#include "base/check.h"
#include "base/logging.h"

namespace aux {
namespace {
using Phase = WindowSwapMachine::Phase;
using EventType = WindowSwapMachine::EventType;
using EffectType = WindowSwapMachine::EffectType;

bool Carries(EventType type) {
  return type != EventType::kRequested && type != EventType::kFrameClosed;
}

std::vector<WindowSwapMachine::Effect> Illegal(Phase phase, EventType type) {
  DCHECK(false) << "Aux window swap: event " << static_cast<int>(type) << " in phase "
                << static_cast<int>(phase);
  static bool logged = false;
  if (!std::exchange(logged, true))
    LOG(ERROR) << "Aux window swap: refused event " << static_cast<int>(type) << " in phase "
               << static_cast<int>(phase);
  return {};
}
}  // namespace

WindowSwapMachine::WindowSwapMachine() = default;
WindowSwapMachine::~WindowSwapMachine() = default;

std::optional<std::string> WindowSwapMachine::queued() const {
  return queued_ ? std::make_optional(queued_->target) : std::nullopt;
}

void WindowSwapMachine::Start(std::string target, std::vector<int> waiters,
                              std::vector<Effect>& effects) {
  phase_ = Phase::kResolving;
  target_ = std::move(target);
  waiters_ = std::move(waiters);
  effects.push_back({EffectType::kResolve, ++attempt_, target_, {}, false});
}

void WindowSwapMachine::End(bool success, std::vector<Effect>& effects) {
  if (!waiters_.empty())
    effects.push_back({EffectType::kFinish, attempt_, target_, std::exchange(waiters_, {}), success});
  phase_ = Phase::kIdle;
  target_.clear();
  if (auto next = std::exchange(queued_, std::nullopt))
    Start(std::move(next->target), std::move(next->waiters), effects);
}

void WindowSwapMachine::Queue(const Event& event, std::vector<Effect>& effects) {
  if (queued_ && queued_->target == event.target) {
    queued_->waiters.push_back(event.waiter);
    return;
  }
  // The latest target wins: an older queued swap never runs.
  if (queued_)
    effects.push_back({EffectType::kFinish, 0, queued_->target, std::move(queued_->waiters), false});
  queued_ = Queued{event.target, {event.waiter}};
}

std::vector<WindowSwapMachine::Effect> WindowSwapMachine::Transition(const Event& event) {
  std::vector<Effect> effects;
  if (Carries(event.type) && (phase_ == Phase::kIdle || event.attempt != attempt_)) {
    // Stale: the attempt ended or a newer one replaced it. A window it found
    // or readied for its swap is put away again, never left invisible.
    if (event.type == EventType::kResolved && !event.shown)
      effects.push_back({EffectType::kPutAway, event.attempt, {}, {}, false});
    return effects;
  }
  if (event.type == EventType::kFrameClosed) {
    closed_ = true;
    if (phase_ != Phase::kIdle && phase_ != Phase::kResolving)
      effects.push_back({EffectType::kPutAway, attempt_, {}, {}, false});
    if (queued_)
      effects.push_back({EffectType::kFinish, 0, queued_->target, std::move(queued_->waiters), false});
    queued_.reset();
    // A resolve still running reports a stale result, which puts its window away.
    if (!waiters_.empty())
      effects.push_back({EffectType::kFinish, attempt_, target_, std::exchange(waiters_, {}), false});
    phase_ = Phase::kIdle;
    target_.clear();
    return effects;
  }
  if (event.type == EventType::kRequested) {
    if (closed_) {
      effects.push_back({EffectType::kFinish, 0, event.target, {event.waiter}, false});
      return effects;
    }
    switch (phase_) {
      case Phase::kIdle:
        Start(event.target, {event.waiter}, effects);
        return effects;
      case Phase::kResolving:
      case Phase::kSettling:
      case Phase::kPresenting:
        if (event.target == target_) {
          waiters_.push_back(event.waiter);
          return effects;
        }
        // Nothing of this swap shows yet: the newer target replaces it.
        if (phase_ != Phase::kResolving)
          effects.push_back({EffectType::kPutAway, attempt_, {}, {}, false});
        if (!waiters_.empty())
          effects.push_back({EffectType::kFinish, attempt_, target_, std::exchange(waiters_, {}), false});
        Start(event.target, {event.waiter}, effects);
        return effects;
      case Phase::kEnteringFullScreen:
      case Phase::kTakingOver:
        if (event.target != target_) {
          Queue(event, effects);
          return effects;
        }
        // Back to the swap that shows: a queued one would only undo it.
        if (queued_)
          effects.push_back({EffectType::kFinish, 0, queued_->target, std::move(queued_->waiters), false});
        queued_.reset();
        waiters_.push_back(event.waiter);
        return effects;
    }
  }
  switch (event.type) {
    case EventType::kResolved:
      if (phase_ != Phase::kResolving) return Illegal(phase_, event.type);
      if (event.shown) {
        End(true, effects);
      } else if (event.opened) {
        phase_ = Phase::kSettling;
        effects.push_back({EffectType::kSettle, attempt_, target_, {}, false});
      } else {
        phase_ = Phase::kPresenting;
        effects.push_back({EffectType::kPresent, attempt_, target_, {}, false});
      }
      return effects;
    case EventType::kResolveFailed:
      if (phase_ != Phase::kResolving) return Illegal(phase_, event.type);
      End(false, effects);
      return effects;
    case EventType::kSettled:
      if (phase_ != Phase::kSettling) return Illegal(phase_, event.type);
      phase_ = Phase::kPresenting;
      effects.push_back({EffectType::kPresent, attempt_, target_, {}, false});
      return effects;
    case EventType::kEnteringFullScreen:
      if (phase_ != Phase::kPresenting) return Illegal(phase_, event.type);
      phase_ = Phase::kEnteringFullScreen;
      return effects;
    case EventType::kPresented:
    case EventType::kTimedOut:
      // Drawn and its backstop both report; the first one counts.
      if (phase_ == Phase::kTakingOver) return effects;
      if (phase_ != Phase::kPresenting && phase_ != Phase::kEnteringFullScreen)
        return Illegal(phase_, event.type);
      phase_ = Phase::kTakingOver;
      effects.push_back({EffectType::kTakeOver, attempt_, target_, {}, false});
      return effects;
    case EventType::kTookOver:
      if (phase_ != Phase::kTakingOver) return Illegal(phase_, event.type);
      End(true, effects);
      return effects;
    case EventType::kLost:
      if (phase_ == Phase::kIdle) return Illegal(phase_, event.type);
      if (phase_ != Phase::kResolving)
        effects.push_back({EffectType::kPutAway, attempt_, {}, {}, false});
      End(false, effects);
      return effects;
    case EventType::kRequested:
    case EventType::kFrameClosed:
      break;
  }
  return Illegal(phase_, event.type);
}

namespace {
int64_t RectDistance(const FrameRect& a, const FrameRect& b) {
  return std::abs(int64_t{a.x} - b.x) + std::abs(int64_t{a.y} - b.y) +
         std::abs(int64_t{a.width} - b.width) +
         std::abs(int64_t{a.height} - b.height);
}

bool ContainsSpace(const std::vector<std::string>& spaces,
                   std::string_view space) {
  return std::ranges::any_of(
      spaces, [&](const std::string& entry) { return entry == space; });
}

bool IsReservedExactForOtherFrame(const std::vector<RecordedFrame>& frames,
                                  size_t self_index,
                                  const RestoredWindowCandidate& candidate,
                                  bool shown_only) {
  for (size_t i = 0; i < frames.size(); ++i) {
    if (i == self_index || frames[i].rect.empty() ||
        frames[i].rect != candidate.rect) {
      continue;
    }
    if (frames[i].shown == candidate.space ||
        (!shown_only && ContainsSpace(frames[i].put_away, candidate.space))) {
      return true;
    }
  }
  return false;
}
}  // namespace

bool ShouldHoldRestoredWindow(const std::vector<RecordedFrame>& frames,
                              std::string_view space,
                              const FrameRect& rect) {
  bool exact_put_away = false;
  bool exact_shown = false;
  bool has_put_away = false;
  bool has_shown = false;
  int64_t best_put_away = std::numeric_limits<int64_t>::max();
  int64_t best_shown = std::numeric_limits<int64_t>::max();
  for (const RecordedFrame& frame : frames) {
    const int64_t distance =
        frame.rect.empty() ? std::numeric_limits<int64_t>::max() / 2
                           : RectDistance(frame.rect, rect);
    const bool exact = !frame.rect.empty() && frame.rect == rect;
    if (ContainsSpace(frame.put_away, space)) {
      has_put_away = true;
      exact_put_away |= exact;
      best_put_away = std::min(best_put_away, distance);
    }
    if (frame.shown == space) {
      has_shown = true;
      exact_shown |= exact;
      best_shown = std::min(best_shown, distance);
    }
  }
  if (!has_put_away) return false;
  if (exact_put_away && !exact_shown) return true;
  if (exact_shown && !exact_put_away) return false;
  if (!has_shown) return true;
  return best_put_away < best_shown;
}

std::optional<uint64_t> MatchRestoredShownWindow(
    const std::vector<RecordedFrame>& frames,
    size_t frame_index,
    const std::vector<RestoredWindowCandidate>& candidates,
    const std::set<uint64_t>& claimed) {
  if (frame_index >= frames.size()) return std::nullopt;
  const RecordedFrame& frame = frames[frame_index];
  std::optional<uint64_t> best_id;
  bool best_exact = false;
  bool best_unheld = false;
  int64_t best_distance = std::numeric_limits<int64_t>::max();
  for (const RestoredWindowCandidate& candidate : candidates) {
    if (claimed.contains(candidate.id) || candidate.space != frame.shown) {
      continue;
    }
    const bool exact = !frame.rect.empty() && candidate.rect == frame.rect;
    if (!exact &&
        IsReservedExactForOtherFrame(frames, frame_index, candidate,
                                     /*shown_only=*/false)) {
      continue;
    }
    const bool unheld = !candidate.held;
    const int64_t distance =
        frame.rect.empty() ? 0 : RectDistance(candidate.rect, frame.rect);
    const bool better =
        !best_id || (exact != best_exact ? exact
                     : unheld != best_unheld ? unheld
                                             : distance < best_distance);
    if (better) {
      best_id = candidate.id;
      best_exact = exact;
      best_unheld = unheld;
      best_distance = distance;
    }
  }
  return best_id;
}

std::optional<uint64_t> MatchRestoredPutAwayWindow(
    const std::vector<RecordedFrame>& frames,
    size_t frame_index,
    std::string_view space,
    const std::vector<RestoredWindowCandidate>& candidates,
    const std::set<uint64_t>& claimed,
    uint64_t shown_id) {
  if (frame_index >= frames.size()) return std::nullopt;
  const RecordedFrame& frame = frames[frame_index];
  std::optional<uint64_t> best_id;
  bool best_exact = false;
  bool best_held = false;
  int64_t best_distance = std::numeric_limits<int64_t>::max();
  for (const RestoredWindowCandidate& candidate : candidates) {
    if (candidate.id == shown_id || claimed.contains(candidate.id) ||
        candidate.space != space) {
      continue;
    }
    const bool exact = !frame.rect.empty() && candidate.rect == frame.rect;
    if (!exact &&
        IsReservedExactForOtherFrame(frames, frame_index, candidate,
                                     /*shown_only=*/true)) {
      continue;
    }
    const int64_t distance =
        frame.rect.empty() ? 0 : RectDistance(candidate.rect, frame.rect);
    const bool better =
        !best_id || (exact != best_exact ? exact
                     : candidate.held != best_held ? candidate.held
                                                   : distance < best_distance);
    if (better) {
      best_id = candidate.id;
      best_exact = exact;
      best_held = candidate.held;
      best_distance = distance;
    }
  }
  return best_id;
}

std::vector<size_t> OrderStartupProfileIndices(
    const std::vector<std::string>& profile_names,
    std::string_view last_used,
    const std::vector<RecordedFrame>& frames) {
  auto is_shown = [&](std::string_view name) {
    return std::ranges::any_of(
        frames, [&](const RecordedFrame& frame) { return frame.shown == name; });
  };
  std::vector<size_t> order;
  order.reserve(profile_names.size());
  for (int tier = 0; tier < 3; ++tier) {
    for (size_t i = 0; i < profile_names.size(); ++i) {
      const int profile_tier =
          !last_used.empty() && profile_names[i] == last_used ? 0
          : is_shown(profile_names[i])                        ? 1
                                                              : 2;
      if (profile_tier == tier) order.push_back(i);
    }
  }
  return order;
}

StartupProfilePlan ComputeStartupProfilePlan(
    const std::vector<std::string>& last_active_profiles,
    std::string_view last_used,
    const std::vector<RecordedFrame>& frames,
    const std::set<std::string>& eager_background_profiles,
    bool background_profiles_recorded) {
  constexpr std::string_view kDefaultGroup = "Default";
  std::set<std::string> shown_profiles;
  std::set<std::string> put_away_profiles;
  for (const RecordedFrame& frame : frames) {
    if (!frame.shown.empty()) shown_profiles.insert(frame.shown);
    for (const std::string& space : frame.put_away) {
      if (!space.empty()) put_away_profiles.insert(space);
    }
  }

  StartupProfilePlan plan;
  std::vector<std::string> unique_profiles;
  std::set<std::string> seen;
  for (const std::string& name : last_active_profiles) {
    if (name.empty() || !seen.insert(name).second) continue;
    unique_profiles.push_back(name);
    const bool deferrable = background_profiles_recorded &&
                            name != kDefaultGroup && name != last_used &&
                            !shown_profiles.contains(name) &&
                            put_away_profiles.contains(name) &&
                            !eager_background_profiles.contains(name);
    if (deferrable) {
      plan.deferred.push_back(name);
    } else {
      plan.eager.push_back(name);
    }
  }
  // Safety floor: never defer every profile in the session.
  if (plan.eager.empty() && !unique_profiles.empty()) {
    plan.eager = std::move(unique_profiles);
    plan.deferred.clear();
  }
  return plan;
}

std::vector<StartupRestoreFrame> SplitRestoredFramesForStartup(
    const std::vector<RecordedFrame>& frames,
    const std::set<std::string>& deferred_profiles) {
  std::vector<StartupRestoreFrame> result;
  result.reserve(frames.size());
  for (const RecordedFrame& frame : frames) {
    StartupRestoreFrame split;
    split.eager.shown = frame.shown;
    split.eager.rect = frame.rect;
    split.eager.full_screen = frame.full_screen;
    for (const std::string& space : frame.put_away) {
      if (deferred_profiles.contains(space)) {
        split.deferred_put_away.push_back(space);
      } else {
        split.eager.put_away.push_back(space);
      }
    }
    if (!split.eager.put_away.empty() || !split.deferred_put_away.empty()) {
      result.push_back(std::move(split));
    }
  }
  return result;
}

std::vector<std::string> MergeActiveProfilesWithDeferred(
    const std::vector<std::string>& live_active_profiles,
    const std::vector<std::string>& deferred_profiles) {
  std::vector<std::string> merged;
  merged.reserve(live_active_profiles.size() + deferred_profiles.size());
  std::set<std::string> seen;
  auto append_unique = [&](const std::vector<std::string>& names) {
    for (const std::string& name : names) {
      if (!name.empty() && seen.insert(name).second) merged.push_back(name);
    }
  };
  append_unique(live_active_profiles);
  append_unique(deferred_profiles);
  return merged;
}

std::set<std::string> UpdateBackgroundWorkProfiles(
    const std::set<std::string>& previous_background_profiles,
    const std::map<std::string, std::optional<bool>>& loaded_background_status,
    const std::set<std::string>& deferred_profiles) {
  std::set<std::string> updated;
  for (const auto& [name, status] : loaded_background_status) {
    if (name.empty()) continue;
    const bool keep =
        status.has_value() ? *status : previous_background_profiles.contains(name);
    if (keep) updated.insert(name);
  }
  for (const std::string& name : deferred_profiles) {
    if (!name.empty() && !loaded_background_status.contains(name) &&
        previous_background_profiles.contains(name)) {
      updated.insert(name);
    }
  }
  return updated;
}
}  // namespace aux
