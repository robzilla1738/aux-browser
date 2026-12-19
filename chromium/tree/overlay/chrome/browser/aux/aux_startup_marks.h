// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// Lightweight startup milestone instrumentation (`INS`): macOS os_signpost,
// Chromium TRACE_EVENT_INSTANT, and lock-free monotonic timestamps exposed
// read-only via `aux-cli status`.
#ifndef CHROME_BROWSER_AUX_AUX_STARTUP_MARKS_H_
#define CHROME_BROWSER_AUX_AUX_STARTUP_MARKS_H_

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string_view>

#include "base/values.h"

namespace aux {

enum class StartupStage : size_t {
  kProcessStart = 0,
  kDaemonSpawn,
  kHomeExportReceived,
  kLocalStateLoaded,
  kProfileReady,
  kExtensionReady,
  kWindowVisible,
  kSidebarRowsDrawn,
  kActiveTabFirstPaint,
  kDaemonHealthy,
  kAgentReady,
  kCount,
};

// Stable JSON and signpost name for `stage`.
std::string_view StartupStageName(StartupStage stage);

// Records `stage` once (first-write-wins) using the monotonic uptime clock
// (`CLOCK_UPTIME_RAW` on macOS, matching Node's `process.hrtime.bigint()`).
// Emits an `os_signpost` event on macOS and a Chromium `TRACE_EVENT_INSTANT`.
// Returns true if this call recorded the first timestamp for `stage`.
bool RecordStartupMark(StartupStage stage);

// Returns true if `stage` has already been recorded.
bool HasStartupMark(StartupStage stage);

// Returns the recorded monotonic uptime timestamp in nanoseconds, if set.
std::optional<int64_t> GetStartupMarkNs(StartupStage stage);

// Notes that the browser obtained an authorized daemon session token and
// records `kAgentReady` once both `kExtensionReady` and daemon authorization
// have completed.
void NoteDaemonAuthorizedForStartup();

// Serializes all recorded stages for `aux-cli status`.
base::DictValue StartupMarksToDict();

// Test-only reset with optional deterministic monotonic clock in nanoseconds.
void ResetStartupMarksForTesting(int64_t (*clock_ns_fn)() = nullptr);

}  // namespace aux

#endif  // CHROME_BROWSER_AUX_AUX_STARTUP_MARKS_H_
