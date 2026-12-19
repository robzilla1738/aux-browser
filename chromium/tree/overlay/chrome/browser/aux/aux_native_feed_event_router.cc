// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/aux_native_feed_event_router.h"

#include <algorithm>

#include "base/json/json_reader.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/values.h"

namespace aux {
namespace {

constexpr base::TimeDelta kChatsFallbackBase = base::Seconds(1);
constexpr base::TimeDelta kChatsFallbackMax = base::Seconds(15);
constexpr base::TimeDelta kHiddenFallbackBase = base::Seconds(10);
constexpr base::TimeDelta kHiddenFallbackMax = base::Seconds(30);
constexpr base::TimeDelta kTaskFeedFallbackBase = base::Seconds(2);
constexpr base::TimeDelta kTaskFeedFallbackMax = base::Seconds(15);
constexpr base::TimeDelta kSessionTabsFallbackBase = base::Seconds(2);
constexpr base::TimeDelta kSessionTabsFallbackMax = base::Seconds(15);

bool IsUrgentSessionStatus(const base::DictValue* data) {
  if (!data) {
    return false;
  }
  const auto* session = data->FindDict("session");
  if (!session) {
    return false;
  }
  const std::string* status = session->FindString("status");
  if (!status) {
    return false;
  }
  return *status == "suspended" || *status == "running" || *status == "errored";
}

}  // namespace

EventBusFrame::EventBusFrame() = default;
EventBusFrame::EventBusFrame(const EventBusFrame&) = default;
EventBusFrame& EventBusFrame::operator=(const EventBusFrame&) = default;
EventBusFrame::EventBusFrame(EventBusFrame&&) noexcept = default;
EventBusFrame& EventBusFrame::operator=(EventBusFrame&&) noexcept = default;
EventBusFrame::~EventBusFrame() = default;

std::string BuildDaemonEventBusUrl(std::string_view ws_base_url, int account_id) {
  std::string_view base = ws_base_url;
  while (!base.empty() && base.back() == '/') {
    base.remove_suffix(1);
  }
  // Wildcard `session:*` excludes `session:event` on the daemon side
  // (event-socket.ts subscribes), so token streaming never reaches native feeds.
  return base::StrCat({
      base,
      "/ws/event-bus?accountId=",
      base::NumberToString(account_id),
      "&ready=1",
      "&pattern=session%3A*",
      "&pattern=routine%3Achanged",
      "&pattern=project%3A*",
      "&pattern=settings%3Achanged",
      "&pattern=code%3Achanged",
      "&pattern=account%3Aupdated",
  });
}

FeedSignal RouteDaemonEvent(std::string_view event_name, const base::DictValue* data) {
  if (event_name == "session:created" || event_name == "session:deleted" ||
      event_name == "session:status-changed" || event_name == "session:tabs-updated" ||
      event_name == "account:updated") {
    return FeedSignal{.channels = kFeedChannelAll, .immediate = true};
  }
  if (event_name == "session:updated") {
    return FeedSignal{
        .channels = kFeedChannelChats | kFeedChannelLibrary,
        .immediate = IsUrgentSessionStatus(data),
    };
  }
  if (event_name == "routine:changed" || event_name == "settings:changed" ||
      base::StartsWith(event_name, "project:")) {
    return FeedSignal{
        .channels = kFeedChannelChats | kFeedChannelLibrary,
        .immediate = false,
    };
  }
  if (event_name == "code:changed" || event_name == "code:branch-changed") {
    return FeedSignal{
        .channels = kFeedChannelLibrary,
        .immediate = false,
    };
  }
  return FeedSignal{};
}

EventBusFrame ParseEventBusFrame(std::string_view payload) {
  EventBusFrame frame;
  if (payload.size() > kMaxEventBusFrameBytes) {
    frame.kind = EventBusFrame::Kind::kOversize;
    frame.signal = FeedSignal{.channels = kFeedChannelAll, .immediate = true};
    return frame;
  }
  std::optional<base::DictValue> dict =
      base::JSONReader::ReadDict(payload, base::JSON_PARSE_RFC);
  if (!dict) {
    return frame;
  }
  const std::string* op = dict->FindString("op");
  if (!op) {
    return frame;
  }
  if (*op == "ready") {
    frame.kind = EventBusFrame::Kind::kReady;
    return frame;
  }
  if (*op == "ping") {
    frame.kind = EventBusFrame::Kind::kPing;
    return frame;
  }
  if (*op == "event") {
    const std::string* name = dict->FindString("name");
    if (!name || name->empty()) {
      return frame;
    }
    frame.kind = EventBusFrame::Kind::kEvent;
    frame.event_name = *name;
    frame.signal = RouteDaemonEvent(*name, dict->FindDict("data"));
    return frame;
  }
  return frame;
}

base::TimeDelta EventBusReconnectDelay(int attempt) {
  if (attempt <= 0) {
    return base::Milliseconds(500);
  }
  switch (attempt) {
    case 1:
      return base::Seconds(1);
    case 2:
      return base::Seconds(2);
    case 3:
      return base::Seconds(5);
    case 4:
      return base::Seconds(10);
    default:
      return base::Seconds(15);
  }
}

std::optional<base::TimeDelta> NextChatsPollDelay(bool bus_connected,
                                                  bool watching_library,
                                                  bool window_shown,
                                                  int failures) {
  if (bus_connected) {
    if (watching_library && window_shown) {
      return kLibraryBranchReconcileInterval;
    }
    return std::nullopt;
  }
  const int clamped = std::max(0, failures);
  if (!window_shown) {
    return std::min(kHiddenFallbackBase * (1 << std::min(clamped, 2)),
                    kHiddenFallbackMax);
  }
  return std::min(kChatsFallbackBase * (1 << std::min(clamped, 4)),
                  kChatsFallbackMax);
}

std::optional<base::TimeDelta> NextNativeTaskFeedPollDelay(bool bus_connected,
                                                           int failures) {
  if (bus_connected) {
    return std::nullopt;
  }
  const int clamped = std::max(0, failures);
  return std::min(kTaskFeedFallbackBase * (1 << std::min(clamped, 3)),
                  kTaskFeedFallbackMax);
}

std::optional<base::TimeDelta> NextSessionTabsPollDelay(bool bus_connected,
                                                        bool window_shown,
                                                        int failures) {
  if (bus_connected) {
    return std::nullopt;
  }
  const int clamped = std::max(0, failures);
  if (!window_shown) {
    return std::min(kHiddenFallbackBase * (1 << std::min(clamped, 2)),
                    kHiddenFallbackMax);
  }
  return std::min(kSessionTabsFallbackBase * (1 << std::min(clamped, 3)),
                  kSessionTabsFallbackMax);
}

}  // namespace aux
