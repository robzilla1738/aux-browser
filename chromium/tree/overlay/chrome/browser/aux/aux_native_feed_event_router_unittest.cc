// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/aux_native_feed_event_router.h"

#include <string>

#include "base/values.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {

TEST(AuxNativeFeedEventRouterTest, BuildUrlIncludesAccountReadyAndExactPatterns) {
  const std::string url = BuildDaemonEventBusUrl("ws://127.0.0.1:21520/", 7);
  EXPECT_EQ(url,
            "ws://127.0.0.1:21520/ws/event-bus?accountId=7&ready=1"
            "&pattern=session%3A*"
            "&pattern=routine%3Achanged"
            "&pattern=project%3A*"
            "&pattern=settings%3Achanged"
            "&pattern=code%3Achanged"
            "&pattern=account%3Aupdated");
  // Must never subscribe explicitly to `session:event` (per-token stream).
  EXPECT_EQ(url.find("session%3Aevent"), std::string::npos);
  EXPECT_EQ(url.find("session:event"), std::string::npos);
}

TEST(AuxNativeFeedEventRouterTest, ParsesReadyAndPingFrames) {
  const EventBusFrame ready = ParseEventBusFrame(R"({"op":"ready"})");
  EXPECT_EQ(ready.kind, EventBusFrame::Kind::kReady);
  EXPECT_EQ(ready.signal.channels, kFeedChannelNone);

  const EventBusFrame ping = ParseEventBusFrame(R"({"op":"ping"})");
  EXPECT_EQ(ping.kind, EventBusFrame::Kind::kPing);
  EXPECT_EQ(ping.signal.channels, kFeedChannelNone);
}

TEST(AuxNativeFeedEventRouterTest, RoutesSessionLifecycleAndTabsImmediately) {
  for (const char* name : {"session:created", "session:deleted",
                           "session:status-changed", "session:tabs-updated",
                           "account:updated"}) {
    const std::string payload =
        std::string(R"({"op":"event","name":")") + name + R"(","data":{"accountId":1}})";
    const EventBusFrame frame = ParseEventBusFrame(payload);
    EXPECT_EQ(frame.kind, EventBusFrame::Kind::kEvent) << name;
    EXPECT_EQ(frame.event_name, name);
    EXPECT_EQ(frame.signal.channels, kFeedChannelAll) << name;
    EXPECT_TRUE(frame.signal.immediate) << name;
  }
}

TEST(AuxNativeFeedEventRouterTest, SessionUpdatedSkipsTabsScanAndCoalescesUnlessUrgent) {
  const EventBusFrame idle_update = ParseEventBusFrame(
      R"({"op":"event","name":"session:updated","data":{"accountId":1,"session":{"id":"s1","status":"idle"}}})");
  EXPECT_EQ(idle_update.kind, EventBusFrame::Kind::kEvent);
  EXPECT_EQ(idle_update.signal.channels, kFeedChannelChats | kFeedChannelLibrary);
  EXPECT_FALSE(idle_update.signal.immediate);

  // Approvals (`suspended`), active runs (`running`), and errors (`errored`)
  // bypass the 50 ms coalescing window for instant UI feedback.
  for (const char* status : {"suspended", "running", "errored"}) {
    const std::string payload =
        std::string(R"({"op":"event","name":"session:updated","data":{"session":{"status":")") +
        status + R"("}}})";
    const EventBusFrame urgent = ParseEventBusFrame(payload);
    EXPECT_EQ(urgent.kind, EventBusFrame::Kind::kEvent) << status;
    EXPECT_EQ(urgent.signal.channels, kFeedChannelChats | kFeedChannelLibrary) << status;
    EXPECT_TRUE(urgent.signal.immediate) << status;
  }
}

TEST(AuxNativeFeedEventRouterTest, RoutesLibraryProjectRoutineSettingsAndIgnoresUnrelated) {
  const EventBusFrame code =
      ParseEventBusFrame(R"({"op":"event","name":"code:changed","data":{"accountId":2}})");
  EXPECT_EQ(code.kind, EventBusFrame::Kind::kEvent);
  EXPECT_EQ(code.signal.channels, kFeedChannelLibrary);
  EXPECT_FALSE(code.signal.immediate);

  const EventBusFrame project =
      ParseEventBusFrame(R"({"op":"event","name":"project:updated","data":{"accountId":2}})");
  EXPECT_EQ(project.signal.channels, kFeedChannelChats | kFeedChannelLibrary);
  EXPECT_FALSE(project.signal.immediate);

  const EventBusFrame routine =
      ParseEventBusFrame(R"({"op":"event","name":"routine:changed","data":{"accountId":2}})");
  EXPECT_EQ(routine.signal.channels, kFeedChannelChats | kFeedChannelLibrary);

  const EventBusFrame settings =
      ParseEventBusFrame(R"({"op":"event","name":"settings:changed","data":{"accountId":2}})");
  EXPECT_EQ(settings.signal.channels, kFeedChannelChats | kFeedChannelLibrary);

  const EventBusFrame unrelated =
      ParseEventBusFrame(R"({"op":"event","name":"session:mac-view","data":{"accountId":2}})");
  EXPECT_EQ(unrelated.kind, EventBusFrame::Kind::kEvent);
  EXPECT_EQ(unrelated.signal.channels, kFeedChannelNone);
}

TEST(AuxNativeFeedEventRouterTest, HandlesMalformedAndOversizeFramesSafely) {
  EXPECT_EQ(ParseEventBusFrame("").kind, EventBusFrame::Kind::kUnknown);
  EXPECT_EQ(ParseEventBusFrame("{not json").kind, EventBusFrame::Kind::kUnknown);
  EXPECT_EQ(ParseEventBusFrame(R"({"op":"event"})").kind, EventBusFrame::Kind::kUnknown);
  EXPECT_EQ(ParseEventBusFrame(R"({"op":"event","name":""})").kind,
            EventBusFrame::Kind::kUnknown);

  std::string huge(kMaxEventBusFrameBytes + 1, ' ');
  const EventBusFrame oversize = ParseEventBusFrame(huge);
  EXPECT_EQ(oversize.kind, EventBusFrame::Kind::kOversize);
  EXPECT_EQ(oversize.signal.channels, kFeedChannelAll);
  EXPECT_TRUE(oversize.signal.immediate);
}

TEST(AuxNativeFeedEventRouterTest, ConnectedModeEliminatesIdleTimers) {
  // Normal sidebar (visible OR hidden) has 0 Hz polling when event bus is live.
  EXPECT_EQ(NextChatsPollDelay(/*bus_connected=*/true, /*watching_library=*/false,
                               /*window_shown=*/true, /*failures=*/0),
            std::nullopt);
  EXPECT_EQ(NextChatsPollDelay(/*bus_connected=*/true, /*watching_library=*/false,
                               /*window_shown=*/false, /*failures=*/0),
            std::nullopt);
  // Put-away Library window also stays at 0 Hz.
  EXPECT_EQ(NextChatsPollDelay(/*bus_connected=*/true, /*watching_library=*/true,
                               /*window_shown=*/false, /*failures=*/0),
            std::nullopt);
  // Only an actively visible Library view runs slow 15 s git branch reconciliation.
  EXPECT_EQ(NextChatsPollDelay(/*bus_connected=*/true, /*watching_library=*/true,
                               /*window_shown=*/true, /*failures=*/0),
            kLibraryBranchReconcileInterval);

  // TaskFeed & SessionTabs stay completely timer-free (0 Hz) while connected.
  EXPECT_EQ(NextNativeTaskFeedPollDelay(/*bus_connected=*/true, 0), std::nullopt);
  EXPECT_EQ(NextSessionTabsPollDelay(/*bus_connected=*/true, true, 0), std::nullopt);
  EXPECT_EQ(NextSessionTabsPollDelay(/*bus_connected=*/true, false, 0), std::nullopt);
}

TEST(AuxNativeFeedEventRouterTest, DisconnectedFallbackBacksOffAndNeverPollsHiddenAt1Hz) {
  // Chats visible fallback: 1s, 2s, 4s, 8s, 15s cap.
  EXPECT_EQ(NextChatsPollDelay(false, false, true, 0), base::Seconds(1));
  EXPECT_EQ(NextChatsPollDelay(false, false, true, 1), base::Seconds(2));
  EXPECT_EQ(NextChatsPollDelay(false, false, true, 2), base::Seconds(4));
  EXPECT_EQ(NextChatsPollDelay(false, false, true, 3), base::Seconds(8));
  EXPECT_EQ(NextChatsPollDelay(false, false, true, 4), base::Seconds(15));
  EXPECT_EQ(NextChatsPollDelay(false, false, true, 20), base::Seconds(15));

  // Chats hidden fallback: 10s, 20s, 30s cap (no 1 Hz hidden tick!).
  EXPECT_EQ(NextChatsPollDelay(false, false, false, 0), base::Seconds(10));
  EXPECT_EQ(NextChatsPollDelay(false, false, false, 1), base::Seconds(20));
  EXPECT_EQ(NextChatsPollDelay(false, false, false, 2), base::Seconds(30));

  // TaskFeed fallback: 2s, 4s, 8s, 15s cap.
  EXPECT_EQ(NextNativeTaskFeedPollDelay(false, 0), base::Seconds(2));
  EXPECT_EQ(NextNativeTaskFeedPollDelay(false, 1), base::Seconds(4));
  EXPECT_EQ(NextNativeTaskFeedPollDelay(false, 2), base::Seconds(8));
  EXPECT_EQ(NextNativeTaskFeedPollDelay(false, 3), base::Seconds(15));

  // SessionTabs fallback: 2s..15s shown, 10s..30s hidden.
  EXPECT_EQ(NextSessionTabsPollDelay(false, true, 0), base::Seconds(2));
  EXPECT_EQ(NextSessionTabsPollDelay(false, true, 3), base::Seconds(15));
  EXPECT_EQ(NextSessionTabsPollDelay(false, false, 0), base::Seconds(10));
  EXPECT_EQ(NextSessionTabsPollDelay(false, false, 2), base::Seconds(30));
}

TEST(AuxNativeFeedEventRouterTest, ReconnectBackoffBoundsAreMonotonic) {
  EXPECT_EQ(EventBusReconnectDelay(0), base::Milliseconds(500));
  EXPECT_EQ(EventBusReconnectDelay(1), base::Seconds(1));
  EXPECT_EQ(EventBusReconnectDelay(2), base::Seconds(2));
  EXPECT_EQ(EventBusReconnectDelay(3), base::Seconds(5));
  EXPECT_EQ(EventBusReconnectDelay(4), base::Seconds(10));
  EXPECT_EQ(EventBusReconnectDelay(5), base::Seconds(15));
  EXPECT_EQ(EventBusReconnectDelay(99), base::Seconds(15));
}

}  // namespace
}  // namespace aux
