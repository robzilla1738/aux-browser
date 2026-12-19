// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_WINDOW_SWAP_MACHINE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_WINDOW_SWAP_MACHINE_H_

#include <cstddef>
#include <cstdint>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <vector>

namespace aux {
// The swaps of one window frame (SM-45). An isolated Space is its own profile
// with its own window, and to the person the frame is still one window: the
// shown window hands its place to the target's, and is put away. One swap runs
// at a time; the latest target wins.
//
// Only one swap can run at a time. Requests for the active target join it.
// A different target can replace the active swap before anything is visible.
// Once visible, a new target waits for the current swap to finish.
// A newer request replaces the waiting target. Each step belongs to one
// attempt. Ignore results from older attempts and process timeouts as
// events. See chromium/NOTICES.md for MIT attribution.
//
// Pure: the owner runs the effects and reports back with events.
class WindowSwapMachine {
 public:
  enum class Phase {
    kIdle,
    // Finding the target's window, loading its profile or opening one.
    kResolving,
    // A window opened for this swap, invisible, waits out its startup frame.
    kSettling,
    // The target, ordered behind the shown window, draws its first frame.
    kPresenting,
    // From full screen: the target takes a full screen of its own. This shows,
    // so a newer request waits for it rather than replacing it.
    kEnteringFullScreen,
    // The target takes the shown window's place.
    kTakingOver,
  };
  enum class EventType {
    kRequested,         // `target`, `waiter`.
    kResolved,          // `attempt`; `shown` or `opened` describe the window.
    kResolveFailed,     // `attempt`.
    kSettled,           // `attempt`.
    kEnteringFullScreen,// `attempt`: Present took the full-screen path.
    kPresented,         // `attempt`: drawn, or in its own full screen.
    kTimedOut,          // `attempt`: the draw or full-screen wait ran out.
    kTookOver,          // `attempt`.
    kLost,              // `attempt`: the source or target window went.
    kFrameClosed,       // The frame's shown window is closing.
  };
  struct Event {
    EventType type = EventType::kRequested;
    uint64_t attempt = 0;
    std::string target;
    int waiter = 0;
    // kResolved: the target is the window already shown.
    bool shown = false;
    // kResolved: the window was opened for this swap and hasn't settled.
    bool opened = false;
  };
  enum class EffectType {
    kResolve,   // `attempt`, `target`.
    kSettle,    // `attempt`.
    kPresent,   // `attempt`.
    kTakeOver,  // `attempt`: with the frame's shown window as it is now.
    // `attempt`'s window, if it was readied, goes back to being put away:
    // visible again to AppKit, out of sight, its own animation restored.
    kPutAway,
    kFinish,    // `waiters`, `success`.
  };
  struct Effect {
    EffectType type = EffectType::kFinish;
    uint64_t attempt = 0;
    std::string target;
    std::vector<int> waiters;
    bool success = false;
    bool operator==(const Effect&) const = default;
  };

  WindowSwapMachine();
  ~WindowSwapMachine();
  WindowSwapMachine(const WindowSwapMachine&) = delete;
  WindowSwapMachine& operator=(const WindowSwapMachine&) = delete;

  // Illegal moves leave the state as it was and return no effects.
  std::vector<Effect> Transition(const Event& event);

  Phase phase() const { return phase_; }
  uint64_t attempt() const { return attempt_; }
  const std::string& target() const { return target_; }
  // The target of the one swap waiting to run next, if any.
  std::optional<std::string> queued() const;

 private:
  struct Queued {
    std::string target;
    std::vector<int> waiters;
  };
  void Start(std::string target, std::vector<int> waiters, std::vector<Effect>& effects);
  // The swap in flight ended; the queued one starts.
  void End(bool success, std::vector<Effect>& effects);
  void Queue(const Event& event, std::vector<Effect>& effects);

  Phase phase_ = Phase::kIdle;
  uint64_t attempt_ = 0;
  std::string target_;
  std::vector<int> waiters_;
  std::optional<Queued> queued_;
  bool closed_ = false;
};

// Frame geometry and Space membership kept in Local State across Quit so
// restored put-away Space windows go back behind their shown window even when
// a restored window's bounds shifted (fullscreen, display change, or stale
// session bounds). Pure so the matching rules test without AppKit.
struct FrameRect {
  int x = 0;
  int y = 0;
  int width = 0;
  int height = 0;
  bool empty() const { return width <= 0 || height <= 0; }
  bool operator==(const FrameRect&) const = default;
};

struct RecordedFrame {
  std::string shown;
  std::vector<std::string> put_away;
  FrameRect rect;
  bool full_screen = false;
  bool operator==(const RecordedFrame&) const = default;
};

struct StartupProfilePlan {
  std::vector<std::string> eager;
  std::vector<std::string> deferred;
  bool operator==(const StartupProfilePlan&) const = default;
};

struct StartupRestoreFrame {
  // `put_away` contains only eager profiles that RestoredFrames must hold and
  // hide behind `shown`; deferred profiles are never held if opened early.
  RecordedFrame eager;
  std::vector<std::string> deferred_put_away;
  bool operator==(const StartupRestoreFrame&) const = default;
};

struct RestoredWindowCandidate {
  uint64_t id = 0;
  std::string space;
  FrameRect rect;
  bool held = false;
};

// Whether a newly created window of `space` at `rect` should be held unseen
// until its frame's shown window is ready to take it behind.
bool ShouldHoldRestoredWindow(const std::vector<RecordedFrame>& frames,
                              std::string_view space,
                              const FrameRect& rect);

// Best unclaimed candidate matching `frames[frame_index].shown`, or nullopt.
std::optional<uint64_t> MatchRestoredShownWindow(
    const std::vector<RecordedFrame>& frames,
    size_t frame_index,
    const std::vector<RestoredWindowCandidate>& candidates,
    const std::set<uint64_t>& claimed);

// Best unclaimed candidate matching put-away `space` of `frames[frame_index]`,
// excluding `shown_id`, or nullopt.
std::optional<uint64_t> MatchRestoredPutAwayWindow(
    const std::vector<RecordedFrame>& frames,
    size_t frame_index,
    std::string_view space,
    const std::vector<RestoredWindowCandidate>& candidates,
    const std::set<uint64_t>& claimed,
    uint64_t shown_id);

// Orders startup profile folder names so `last_used` launches first, followed
// by any other frame's shown Space, then put-away Spaces, keeping relative
// order within each tier.
std::vector<size_t> OrderStartupProfileIndices(
    const std::vector<std::string>& profile_names,
    std::string_view last_used,
    const std::vector<RecordedFrame>& frames);

// Splits `last_active_profiles` into eager startup profiles and deferred
// put-away isolated Spaces. Never defers `last_used`, "Default", any frame's
// `shown` Space, any profile outside `frames[*].put_away`, or any profile in
// `eager_background_profiles`. Never leaves `eager` empty when inputs exist.
StartupProfilePlan ComputeStartupProfilePlan(
    const std::vector<std::string>& last_active_profiles,
    std::string_view last_used,
    const std::vector<RecordedFrame>& frames,
    const std::set<std::string>& eager_background_profiles,
    bool background_profiles_recorded = true);

// Partitions each recorded frame's `put_away` Spaces into eager profiles (held
// and hidden by RestoredFrames) and deferred profiles (attached to `shown` as
// unloaded put-away Spaces once `shown` appears).
std::vector<StartupRestoreFrame> SplitRestoredFramesForStartup(
    const std::vector<RecordedFrame>& frames,
    const std::set<std::string>& deferred_profiles);

// Appends still-deferred put-away profile names to `live_active_profiles` for
// `prefs::kProfilesLastActive`, preserving order without duplicates.
std::vector<std::string> MergeActiveProfilesWithDeferred(
    const std::vector<std::string>& live_active_profiles,
    const std::vector<std::string>& deferred_profiles);

// Refreshes the persisted set of profiles with active background work:
//  - loaded profiles with a known bool replace their entry;
//  - loaded profiles still initializing (`std::nullopt`) keep their prior flag;
//  - unloaded deferred profiles keep their prior flag;
//  - profiles that are neither loaded nor deferred are dropped.
std::set<std::string> UpdateBackgroundWorkProfiles(
    const std::set<std::string>& previous_background_profiles,
    const std::map<std::string, std::optional<bool>>& loaded_background_status,
    const std::set<std::string>& deferred_profiles);
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_WINDOW_SWAP_MACHINE_H_
