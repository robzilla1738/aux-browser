// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_AUX_NATIVE_FEED_EVENT_ROUTER_H_
#define CHROME_BROWSER_AUX_AUX_NATIVE_FEED_EVENT_ROUTER_H_

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>

#include "base/time/time.h"

namespace base {
class DictValue;
}  // namespace base

namespace aux {

// Bitmask of native UI feed channels interested in daemon event-bus updates.
enum FeedChannel : uint32_t {
  kFeedChannelNone = 0,
  kFeedChannelChats = 1u << 0,
  kFeedChannelLibrary = 1u << 1,
  kFeedChannelSessionTabs = 1u << 2,
  kFeedChannelAll = kFeedChannelChats | kFeedChannelLibrary | kFeedChannelSessionTabs,
};

struct FeedSignal {
  uint32_t channels = kFeedChannelNone;
  // When true, dispatch immediately rather than waiting for the coalescing window.
  bool immediate = false;

  bool operator==(const FeedSignal&) const = default;
};

struct EventBusFrame {
  enum class Kind {
    kUnknown,
    kReady,
    kPing,
    kEvent,
    kOversize,
  };

  EventBusFrame();
  EventBusFrame(const EventBusFrame&);
  EventBusFrame& operator=(const EventBusFrame&);
  EventBusFrame(EventBusFrame&&) noexcept;
  EventBusFrame& operator=(EventBusFrame&&) noexcept;
  ~EventBusFrame();

  Kind kind = Kind::kUnknown;
  std::string event_name;
  FeedSignal signal;
};

// Maximum incoming WebSocket message size parsed on the native event bus
// (matches daemon event-socket MAX_BUFFERED = 1 MiB). Messages larger than
// this trigger an immediate catch-all refresh rather than silently dropping.
inline constexpr size_t kMaxEventBusFrameBytes = 1024 * 1024;

// Server sends `{"op":"ping"}` every 15 s; 45 s (3 missed pings) detects a
// half-open loopback socket without unnecessary idle timer wakeups.
inline constexpr base::TimeDelta kEventBusPingTimeout = base::Seconds(45);

// Coalescing window for bursty non-urgent events (e.g. rapid `session:updated`
// title/metadata edits); urgent transitions (approvals, status, tabs) fire at 0 ms.
inline constexpr base::TimeDelta kEventBusCoalesceDelay = base::Milliseconds(50);

// Slow branch/PR reconciliation while the Library view is actively open and
// visible (git checkouts outside Aux have no account-scoped bus event).
inline constexpr base::TimeDelta kLibraryBranchReconcileInterval = base::Seconds(15);

// Builds the authenticated daemon `/ws/event-bus` URL for `account_id` with
// the exact native-feed pattern set (excludes `session:event` token streaming).
std::string BuildDaemonEventBusUrl(std::string_view ws_base_url, int account_id);

// Maps a daemon `daemon.bus` event name and optional `data` dictionary to the
// affected native feed channels and dispatch urgency.
FeedSignal RouteDaemonEvent(std::string_view event_name, const base::DictValue* data);

// Parses one UTF-8 WebSocket text frame from `/ws/event-bus`.
EventBusFrame ParseEventBusFrame(std::string_view payload);

// Exponential reconnect backoff for `/ws/event-bus` when disconnected.
base::TimeDelta EventBusReconnectDelay(int attempt);

// Next poll timer delay for `AuxChatsTransport`.
// Returns std::nullopt (0 Hz — no timer armed) when the event bus is connected,
// except for the slow 15 s branch reconciliation while the Library is open and
// visible. When disconnected, falls back to exponential backoff (1..15 s shown,
// 10..30 s hidden — never a 1 Hz hidden-window wakeup loop).
std::optional<base::TimeDelta> NextChatsPollDelay(bool bus_connected,
                                                  bool watching_library,
                                                  bool window_shown,
                                                  int failures);

// Next poll timer delay for `AuxNativeTaskFeed` (only when started).
// Returns std::nullopt (0 Hz) when connected; exponential backoff (2..15 s)
// when disconnected.
std::optional<base::TimeDelta> NextNativeTaskFeedPollDelay(bool bus_connected,
                                                           int failures);

// Next poll timer delay for `AgentSessionTabsSource`.
// Returns std::nullopt (0 Hz) when connected; exponential backoff (2..15 s
// shown, 10..30 s hidden — never a 1 Hz hidden-window wakeup loop) when
// disconnected.
std::optional<base::TimeDelta> NextSessionTabsPollDelay(bool bus_connected,
                                                        bool window_shown,
                                                        int failures);

}  // namespace aux

#endif  // CHROME_BROWSER_AUX_AUX_NATIVE_FEED_EVENT_ROUTER_H_
