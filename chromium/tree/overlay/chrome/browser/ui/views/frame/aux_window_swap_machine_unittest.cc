// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_window_swap_machine.h"

#include "base/test/gtest_util.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {
using Phase = WindowSwapMachine::Phase;
using EventType = WindowSwapMachine::EventType;
using EffectType = WindowSwapMachine::EffectType;
using Effect = WindowSwapMachine::Effect;

WindowSwapMachine::Event Request(const std::string& target, int waiter) {
  return {EventType::kRequested, 0, target, waiter};
}
WindowSwapMachine::Event At(EventType type, uint64_t attempt) {
  return {type, attempt};
}
WindowSwapMachine::Event Resolved(uint64_t attempt, bool opened = false, bool shown = false) {
  WindowSwapMachine::Event event{EventType::kResolved, attempt};
  event.opened = opened;
  event.shown = shown;
  return event;
}
Effect Do(EffectType type, uint64_t attempt, std::string target = {}) {
  return {type, attempt, std::move(target), {}, false};
}
Effect Finish(uint64_t attempt, std::string target, std::vector<int> waiters, bool success) {
  return {EffectType::kFinish, attempt, std::move(target), std::move(waiters), success};
}

TEST(AuxWindowSwapMachineTest, OneSwapRunsThroughToTakeOver) {
  WindowSwapMachine machine;
  EXPECT_EQ(machine.Transition(Request("b", 1)),
            (std::vector{Do(EffectType::kResolve, 1, "b")}));
  EXPECT_EQ(machine.phase(), Phase::kResolving);
  EXPECT_EQ(machine.Transition(Resolved(1)), (std::vector{Do(EffectType::kPresent, 1, "b")}));
  EXPECT_EQ(machine.Transition(At(EventType::kPresented, 1)),
            (std::vector{Do(EffectType::kTakeOver, 1, "b")}));
  EXPECT_EQ(machine.Transition(At(EventType::kTookOver, 1)),
            (std::vector{Finish(1, "b", {1}, true)}));
  EXPECT_EQ(machine.phase(), Phase::kIdle);
}

TEST(AuxWindowSwapMachineTest, OpenedWindowSettlesFirst) {
  WindowSwapMachine machine;
  machine.Transition(Request("b", 1));
  EXPECT_EQ(machine.Transition(Resolved(1, /*opened=*/true)),
            (std::vector{Do(EffectType::kSettle, 1, "b")}));
  EXPECT_EQ(machine.phase(), Phase::kSettling);
  EXPECT_EQ(machine.Transition(At(EventType::kSettled, 1)),
            (std::vector{Do(EffectType::kPresent, 1, "b")}));
}

TEST(AuxWindowSwapMachineTest, ShownTargetFinishesAtOnce) {
  WindowSwapMachine machine;
  machine.Transition(Request("a", 1));
  EXPECT_EQ(machine.Transition(Resolved(1, false, /*shown=*/true)),
            (std::vector{Finish(1, "a", {1}, true)}));
  EXPECT_EQ(machine.phase(), Phase::kIdle);
}

TEST(AuxWindowSwapMachineTest, SameTargetJoins) {
  WindowSwapMachine machine;
  machine.Transition(Request("b", 1));
  EXPECT_TRUE(machine.Transition(Request("b", 2)).empty());
  machine.Transition(Resolved(1));
  machine.Transition(At(EventType::kPresented, 1));
  EXPECT_EQ(machine.Transition(At(EventType::kTookOver, 1)),
            (std::vector{Finish(1, "b", {1, 2}, true)}));
}

// NU-02: two quick isolated switches both swapped from the same source, and
// two windows showed. The newer target replaces one nothing of shows yet.
TEST(AuxWindowSwapMachineTest, NewerTargetReplacesWhileResolving) {
  WindowSwapMachine machine;
  machine.Transition(Request("b", 1));
  EXPECT_EQ(machine.Transition(Request("c", 2)),
            (std::vector{Finish(1, "b", {1}, false), Do(EffectType::kResolve, 2, "c")}));
  // B's window arrives late: stale, and put away again.
  EXPECT_EQ(machine.Transition(Resolved(1, /*opened=*/true)),
            (std::vector{Do(EffectType::kPutAway, 1)}));
  EXPECT_EQ(machine.phase(), Phase::kResolving);
  EXPECT_EQ(machine.target(), "c");
}

TEST(AuxWindowSwapMachineTest, NewerTargetReplacesWhilePresenting) {
  WindowSwapMachine machine;
  machine.Transition(Request("b", 1));
  machine.Transition(Resolved(1));
  EXPECT_EQ(machine.Transition(Request("c", 2)),
            (std::vector{Do(EffectType::kPutAway, 1), Finish(1, "b", {1}, false),
                         Do(EffectType::kResolve, 2, "c")}));
  // B's draw arrives after it was replaced: nothing happens.
  EXPECT_TRUE(machine.Transition(At(EventType::kPresented, 1)).empty());
  EXPECT_EQ(machine.phase(), Phase::kResolving);
}

TEST(AuxWindowSwapMachineTest, FullScreenSwapQueuesLatestTarget) {
  WindowSwapMachine machine;
  machine.Transition(Request("b", 1));
  machine.Transition(Resolved(1));
  EXPECT_TRUE(machine.Transition(At(EventType::kEnteringFullScreen, 1)).empty());
  EXPECT_TRUE(machine.Transition(Request("c", 2)).empty());
  EXPECT_EQ(machine.Transition(Request("d", 3)), (std::vector{Finish(0, "c", {2}, false)}));
  EXPECT_EQ(machine.queued(), "d");
  machine.Transition(At(EventType::kPresented, 1));
  // The source of D's swap is the window B's take-over leaves showing.
  EXPECT_EQ(machine.Transition(At(EventType::kTookOver, 1)),
            (std::vector{Finish(1, "b", {1}, true), Do(EffectType::kResolve, 2, "d")}));
  EXPECT_EQ(machine.queued(), std::nullopt);
}

TEST(AuxWindowSwapMachineTest, BackToShowingTargetDropsQueue) {
  WindowSwapMachine machine;
  machine.Transition(Request("b", 1));
  machine.Transition(Resolved(1));
  machine.Transition(At(EventType::kEnteringFullScreen, 1));
  machine.Transition(Request("c", 2));
  EXPECT_EQ(machine.Transition(Request("b", 3)), (std::vector{Finish(0, "c", {2}, false)}));
  EXPECT_EQ(machine.queued(), std::nullopt);
}

// NU-19: the full-screen swap waited forever for a notification.
TEST(AuxWindowSwapMachineTest, FullScreenTimeoutTakesOver) {
  WindowSwapMachine machine;
  machine.Transition(Request("b", 1));
  machine.Transition(Resolved(1));
  machine.Transition(At(EventType::kEnteringFullScreen, 1));
  EXPECT_EQ(machine.Transition(At(EventType::kTimedOut, 1)),
            (std::vector{Do(EffectType::kTakeOver, 1, "b")}));
  // The late notification counts for nothing.
  EXPECT_TRUE(machine.Transition(At(EventType::kPresented, 1)).empty());
}

// NU-18: a window readied for a swap that then failed stayed invisible.
TEST(AuxWindowSwapMachineTest, LostSwapPutsItsWindowAway) {
  WindowSwapMachine machine;
  machine.Transition(Request("b", 1));
  machine.Transition(Resolved(1, /*opened=*/true));
  EXPECT_EQ(machine.Transition(At(EventType::kLost, 1)),
            (std::vector{Do(EffectType::kPutAway, 1), Finish(1, "b", {1}, false)}));
  EXPECT_EQ(machine.phase(), Phase::kIdle);
}

TEST(AuxWindowSwapMachineTest, FailedResolveFinishesAndRunsQueued) {
  WindowSwapMachine machine;
  machine.Transition(Request("b", 1));
  EXPECT_EQ(machine.Transition(At(EventType::kResolveFailed, 1)),
            (std::vector{Finish(1, "b", {1}, false)}));
  EXPECT_EQ(machine.phase(), Phase::kIdle);
}

TEST(AuxWindowSwapMachineTest, ClosedFramePutsAwayAndRefuses) {
  WindowSwapMachine machine;
  machine.Transition(Request("b", 1));
  machine.Transition(Resolved(1));
  EXPECT_EQ(machine.Transition({EventType::kFrameClosed}),
            (std::vector{Do(EffectType::kPutAway, 1), Finish(1, "b", {1}, false)}));
  EXPECT_EQ(machine.Transition(Request("c", 2)), (std::vector{Finish(0, "c", {2}, false)}));
  // A result still on its way is stale.
  EXPECT_TRUE(machine.Transition(At(EventType::kPresented, 1)).empty());
}

TEST(AuxWindowSwapMachineTest, ClosedWhileResolvingPutsLateWindowAway) {
  WindowSwapMachine machine;
  machine.Transition(Request("b", 1));
  EXPECT_EQ(machine.Transition({EventType::kFrameClosed}),
            (std::vector{Finish(1, "b", {1}, false)}));
  EXPECT_EQ(machine.Transition(Resolved(1, /*opened=*/true)),
            (std::vector{Do(EffectType::kPutAway, 1)}));
}

TEST(AuxWindowSwapMachineTest, RefusesMovesOutOfOrder) {
  WindowSwapMachine machine;
  machine.Transition(Request("b", 1));
  // Settled before anything was opened, or a take-over before it drew.
  EXPECT_DCHECK_DEATH(machine.Transition(At(EventType::kSettled, 1)));
  EXPECT_DCHECK_DEATH(machine.Transition(At(EventType::kTookOver, 1)));
  EXPECT_EQ(machine.phase(), Phase::kResolving);
}

TEST(AuxWindowSwapRestoreTest, HoldsAndMatchesPutAwayWhenBoundsDrifted) {
  const std::vector<RecordedFrame> frames = {
      {"Profile 2", {"Default", "Profile 1"}, {100, 100, 1200, 800}, false},
  };
  // Even if session restore shifts bounds (display change, fullscreen exit,
  // or stale SessionService bounds), put-away Spaces stay held and match.
  const FrameRect drifted{120, 90, 1180, 790};
  EXPECT_TRUE(ShouldHoldRestoredWindow(frames, "Default", drifted));
  EXPECT_TRUE(ShouldHoldRestoredWindow(frames, "Profile 1", drifted));
  EXPECT_FALSE(ShouldHoldRestoredWindow(frames, "Profile 2", drifted));

  const std::vector<RestoredWindowCandidate> candidates = {
      {1, "Profile 2", {104, 100, 1200, 800}, false},
      {2, "Default", drifted, true},
      {3, "Profile 1", {50, 50, 1000, 700}, true},
  };
  std::set<uint64_t> claimed;
  const auto shown = MatchRestoredShownWindow(frames, 0, candidates, claimed);
  ASSERT_EQ(shown, std::optional<uint64_t>(1));
  claimed.insert(*shown);
  EXPECT_EQ(MatchRestoredPutAwayWindow(frames, 0, "Default", candidates,
                                       claimed, *shown),
            std::optional<uint64_t>(2));
  EXPECT_EQ(MatchRestoredPutAwayWindow(frames, 0, "Profile 1", candidates,
                                       claimed, *shown),
            std::optional<uint64_t>(3));
}

TEST(AuxWindowSwapRestoreTest, DisambiguatesMultiFrameSameProfile) {
  // Default is shown in Frame 0 (left) and put away in Frame 1 (right).
  const std::vector<RecordedFrame> frames = {
      {"Default", {"Profile 1"}, {0, 0, 800, 700}, false},
      {"Profile 2", {"Default"}, {900, 0, 800, 700}, false},
  };
  EXPECT_FALSE(ShouldHoldRestoredWindow(frames, "Default", {10, 0, 800, 700}));
  EXPECT_TRUE(ShouldHoldRestoredWindow(frames, "Default", {890, 0, 800, 700}));

  const std::vector<RestoredWindowCandidate> candidates = {
      {10, "Default", {0, 0, 800, 700}, false},
      {11, "Profile 1", {0, 0, 800, 700}, true},
      {20, "Profile 2", {900, 0, 800, 700}, false},
      {21, "Default", {895, 0, 800, 700}, true},
  };
  std::set<uint64_t> claimed;
  const auto shown0 = MatchRestoredShownWindow(frames, 0, candidates, claimed);
  ASSERT_EQ(shown0, std::optional<uint64_t>(10));
  claimed.insert(*shown0);
  const auto put0 = MatchRestoredPutAwayWindow(frames, 0, "Profile 1",
                                               candidates, claimed, *shown0);
  ASSERT_EQ(put0, std::optional<uint64_t>(11));
  claimed.insert(*put0);
  const auto shown1 = MatchRestoredShownWindow(frames, 1, candidates, claimed);
  ASSERT_EQ(shown1, std::optional<uint64_t>(20));
  claimed.insert(*shown1);
  EXPECT_EQ(MatchRestoredPutAwayWindow(frames, 1, "Default", candidates,
                                       claimed, *shown1),
            std::optional<uint64_t>(21));
}

TEST(AuxWindowSwapRestoreTest, OrdersLastUsedAndShownSpacesFirst) {
  const std::vector<RecordedFrame> frames = {
      {"Profile 2", {"Default", "Profile 1"}, {0, 0, 1200, 800}, true},
      {"Profile 3", {"Profile 4"}, {100, 100, 900, 700}, false},
  };
  const std::vector<std::string> profiles = {
      "Default", "Profile 1", "Profile 4", "Profile 3", "Profile 2"};
  EXPECT_EQ(OrderStartupProfileIndices(profiles, "Profile 2", frames),
            (std::vector<size_t>{4, 3, 0, 1, 2}));
}

TEST(AuxWindowSwapDeferralTest, KeepsAllEagerBeforeBackgroundPrefRecorded) {
  const std::vector<RecordedFrame> frames = {
      {.shown = "Default", .put_away = {"Profile 1", "Profile 2"}}};
  // Upgraded 775 homes have recorded frames but have never persisted
  // aux.window_swap.background_profiles yet: keep all last-active profiles
  // eager for the one-time migration launch so real background work is
  // observed before any Space is deferred.
  const StartupProfilePlan plan = ComputeStartupProfilePlan(
      {"Default", "Profile 1", "Profile 2"}, "Default", frames, {},
      /*background_profiles_recorded=*/false);
  EXPECT_EQ(plan.eager, (std::vector<std::string>{"Default", "Profile 1", "Profile 2"}));
  EXPECT_TRUE(plan.deferred.empty());
}

TEST(AuxWindowSwapDeferralTest, DefersIdlePutAwayIsolatedSpacesOnly) {
  const std::vector<RecordedFrame> frames = {
      {"Profile 2", {"Default", "Profile 1", "Profile 3", "Profile 4"},
       {100, 100, 1200, 800}, false},
  };
  const std::vector<std::string> last_active = {
      "Default", "Profile 1", "Profile 2", "Profile 3", "Profile 4"};

  const StartupProfilePlan plan = ComputeStartupProfilePlan(
      last_active, /*last_used=*/"Profile 2", frames,
      /*eager_background_profiles=*/{});
  // Default always loads eagerly (sync authority / shared settings), Profile 2
  // is shown/last_used, and idle isolated put-away Spaces defer.
  EXPECT_EQ(plan.eager, (std::vector<std::string>{"Default", "Profile 2"}));
  EXPECT_EQ(plan.deferred,
            (std::vector<std::string>{"Profile 1", "Profile 3", "Profile 4"}));
}

TEST(AuxWindowSwapDeferralTest, KeepsBackgroundWorkPutAwaySpacesEager) {
  const std::vector<RecordedFrame> frames = {
      {"Default", {"Profile 1", "Profile 2", "Profile 3"},
       {0, 0, 1200, 800}, false},
  };
  const std::vector<std::string> last_active = {
      "Default", "Profile 1", "Profile 2", "Profile 3"};
  // Profile 2 has active background work (e.g., pinned tab, Web Push, Live
  // Folder, or background extension) recorded before Quit.
  const StartupProfilePlan plan = ComputeStartupProfilePlan(
      last_active, /*last_used=*/"Default", frames,
      /*eager_background_profiles=*/{"Profile 2"});
  EXPECT_EQ(plan.eager, (std::vector<std::string>{"Default", "Profile 2"}));
  EXPECT_EQ(plan.deferred, (std::vector<std::string>{"Profile 1", "Profile 3"}));
}

TEST(AuxWindowSwapDeferralTest, NeverDefersProfileShownInAnotherFrame) {
  const std::vector<RecordedFrame> frames = {
      {"Default", {"Profile 1", "Profile 2"}, {0, 0, 800, 700}, false},
      {"Profile 2", {"Profile 3"}, {900, 0, 800, 700}, false},
  };
  const std::vector<std::string> last_active = {
      "Default", "Profile 1", "Profile 2", "Profile 3"};
  const StartupProfilePlan plan = ComputeStartupProfilePlan(
      last_active, /*last_used=*/"Default", frames,
      /*eager_background_profiles=*/{});
  // Profile 2 is put away in Frame 0, but shown in Frame 1 -> must load eager.
  EXPECT_EQ(plan.eager, (std::vector<std::string>{"Default", "Profile 2"}));
  EXPECT_EQ(plan.deferred, (std::vector<std::string>{"Profile 1", "Profile 3"}));
}

TEST(AuxWindowSwapDeferralTest, NoRecordedFramesKeepsAllProfilesEager) {
  const std::vector<std::string> last_active = {"Default", "Profile 1", "Profile 2"};
  const StartupProfilePlan plan = ComputeStartupProfilePlan(
      last_active, /*last_used=*/"Default", /*frames=*/{},
      /*eager_background_profiles=*/{});
  EXPECT_EQ(plan.eager, last_active);
  EXPECT_TRUE(plan.deferred.empty());
}

TEST(AuxWindowSwapDeferralTest, SafetyFloorNeverLeavesEagerListEmpty) {
  // Edge case: recorded shown profile was removed from kProfilesLastActive.
  const std::vector<RecordedFrame> frames = {
      {"Profile 2", {"Profile 1"}, {0, 0, 1200, 800}, false},
  };
  const StartupProfilePlan plan = ComputeStartupProfilePlan(
      {"Profile 1"}, /*last_used=*/"", frames,
      /*eager_background_profiles=*/{});
  EXPECT_EQ(plan.eager, (std::vector<std::string>{"Profile 1"}));
  EXPECT_TRUE(plan.deferred.empty());
}

TEST(AuxWindowSwapDeferralTest, SplitFramesPreventsHoldingDeferredOnEarlyReveal) {
  const std::vector<RecordedFrame> frames = {
      {"Profile 2", {"Default", "Profile 1", "Profile 3"},
       {100, 100, 1200, 800}, false},
      {"Profile 4", {"Profile 5"}, {900, 100, 800, 700}, true},
  };
  const std::set<std::string> deferred = {"Profile 1", "Profile 3", "Profile 5"};
  const auto split = SplitRestoredFramesForStartup(frames, deferred);
  ASSERT_EQ(split.size(), 2u);

  EXPECT_EQ(split[0].eager.shown, "Profile 2");
  EXPECT_EQ(split[0].eager.put_away, (std::vector<std::string>{"Default"}));
  EXPECT_EQ(split[0].deferred_put_away,
            (std::vector<std::string>{"Profile 1", "Profile 3"}));

  EXPECT_EQ(split[1].eager.shown, "Profile 4");
  EXPECT_TRUE(split[1].eager.put_away.empty());
  EXPECT_EQ(split[1].deferred_put_away, (std::vector<std::string>{"Profile 5"}));
  EXPECT_TRUE(split[1].eager.full_screen);

  // RestoredFrames only passes eager frames to ShouldHoldRestoredWindow, so
  // clicking Profile 1 or Profile 5 within 30s of launch will never hide them.
  std::vector<RecordedFrame> eager_frames = {split[0].eager, split[1].eager};
  EXPECT_TRUE(
      ShouldHoldRestoredWindow(eager_frames, "Default", {100, 100, 1200, 800}));
  EXPECT_FALSE(ShouldHoldRestoredWindow(eager_frames, "Profile 1",
                                        {100, 100, 1200, 800}));
  EXPECT_FALSE(ShouldHoldRestoredWindow(eager_frames, "Profile 5",
                                        {900, 100, 800, 700}));
}

TEST(AuxWindowSwapDeferralTest, QuitBeforeRevealPreservesDeferredProfiles) {
  EXPECT_EQ(MergeActiveProfilesWithDeferred(
                {"Profile 2", "Default"},
                {"Profile 1", "Default", "Profile 3", "Profile 1"}),
            (std::vector<std::string>{
                "Profile 2", "Default", "Profile 1", "Profile 3"}));
}

TEST(AuxWindowSwapDeferralTest, BackgroundWorkRefreshPreservesDeferredAndInit) {
  const std::set<std::string> previous = {
      "Profile 1", "Profile 2", "Profile 3", "Profile 4", "Profile 5"};
  // Profile 1 loaded and no longer has background work -> cleared.
  // Profile 2 loaded and still initializing (nullopt) -> preserved.
  // Profile 3 loaded and has background work -> kept.
  // Profile 4 remained deferred (unloaded) -> preserved.
  // Profile 5 neither loaded nor deferred (closed/deleted) -> dropped.
  // Profile 6 newly gained background work -> added.
  const std::map<std::string, std::optional<bool>> loaded = {
      {"Profile 1", false},
      {"Profile 2", std::nullopt},
      {"Profile 3", true},
      {"Profile 6", true},
  };
  const std::set<std::string> deferred = {"Profile 4"};

  EXPECT_EQ(UpdateBackgroundWorkProfiles(previous, loaded, deferred),
            (std::set<std::string>{"Profile 2", "Profile 3", "Profile 4",
                                   "Profile 6"}));
}
}  // namespace
}  // namespace aux
