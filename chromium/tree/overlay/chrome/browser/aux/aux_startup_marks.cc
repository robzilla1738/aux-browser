// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/aux_startup_marks.h"

#include <array>
#include <atomic>
#include <cmath>

#include "base/strings/string_number_conversions.h"
#include "base/time/time.h"
#include "base/trace_event/trace_event.h"
#include "build/build_config.h"

#if BUILDFLAG(IS_MAC)
#include <os/log.h>
#include <os/signpost.h>
#include <time.h>
#endif

namespace aux {
namespace {

constexpr int64_t kUnrecorded = -1;
constexpr size_t kStageCount = static_cast<size_t>(StartupStage::kCount);

constexpr std::array<std::string_view, kStageCount> kStageNames = {
    "process_start",
    "daemon_spawn",
    "home_export_received",
    "local_state_loaded",
    "profile_ready",
    "extension_ready",
    "window_visible",
    "sidebar_rows_drawn",
    "active_tab_first_paint",
    "daemon_healthy",
    "agent_ready",
};

std::array<std::atomic<int64_t>, kStageCount> g_marks_ns = {{
    kUnrecorded, kUnrecorded, kUnrecorded, kUnrecorded,
    kUnrecorded, kUnrecorded, kUnrecorded, kUnrecorded,
    kUnrecorded, kUnrecorded, kUnrecorded,
}};
std::atomic<bool> g_daemon_authorized{false};
std::atomic<int64_t (*)()> g_clock_override{nullptr};

int64_t NowUptimeNs() {
  if (auto* clock_fn = g_clock_override.load(std::memory_order_acquire)) {
    return clock_fn();
  }
#if BUILDFLAG(IS_MAC)
  return static_cast<int64_t>(clock_gettime_nsec_np(CLOCK_UPTIME_RAW));
#else
  return base::TimeTicks::Now().since_origin().InNanoseconds();
#endif
}

void EmitTraceAndSignpost(StartupStage stage, int64_t uptime_ns) {
#if BUILDFLAG(IS_MAC)
  static const os_log_t signpost_log =
      os_log_create("dev.aux.browser", "startup");
  const bool signpost_on = os_signpost_enabled(signpost_log);
#endif
  // Both `os_signpost_event_emit` and `TRACE_EVENT_INSTANT` require static
  // string literals under `-Werror`.
  switch (stage) {
    case StartupStage::kProcessStart:
      TRACE_EVENT_INSTANT("startup", "AuxStartup.ProcessStart", "uptime_ns", uptime_ns);
#if BUILDFLAG(IS_MAC)
      if (signpost_on) os_signpost_event_emit(signpost_log, OS_SIGNPOST_ID_EXCLUSIVE, "process_start");
#endif
      return;
    case StartupStage::kDaemonSpawn:
      TRACE_EVENT_INSTANT("startup", "AuxStartup.DaemonSpawn", "uptime_ns", uptime_ns);
#if BUILDFLAG(IS_MAC)
      if (signpost_on) os_signpost_event_emit(signpost_log, OS_SIGNPOST_ID_EXCLUSIVE, "daemon_spawn");
#endif
      return;
    case StartupStage::kHomeExportReceived:
      TRACE_EVENT_INSTANT("startup", "AuxStartup.HomeExportReceived", "uptime_ns", uptime_ns);
#if BUILDFLAG(IS_MAC)
      if (signpost_on) os_signpost_event_emit(signpost_log, OS_SIGNPOST_ID_EXCLUSIVE, "home_export_received");
#endif
      return;
    case StartupStage::kLocalStateLoaded:
      TRACE_EVENT_INSTANT("startup", "AuxStartup.LocalStateLoaded", "uptime_ns", uptime_ns);
#if BUILDFLAG(IS_MAC)
      if (signpost_on) os_signpost_event_emit(signpost_log, OS_SIGNPOST_ID_EXCLUSIVE, "local_state_loaded");
#endif
      return;
    case StartupStage::kProfileReady:
      TRACE_EVENT_INSTANT("startup", "AuxStartup.ProfileReady", "uptime_ns", uptime_ns);
#if BUILDFLAG(IS_MAC)
      if (signpost_on) os_signpost_event_emit(signpost_log, OS_SIGNPOST_ID_EXCLUSIVE, "profile_ready");
#endif
      return;
    case StartupStage::kExtensionReady:
      TRACE_EVENT_INSTANT("startup", "AuxStartup.ExtensionReady", "uptime_ns", uptime_ns);
#if BUILDFLAG(IS_MAC)
      if (signpost_on) os_signpost_event_emit(signpost_log, OS_SIGNPOST_ID_EXCLUSIVE, "extension_ready");
#endif
      return;
    case StartupStage::kWindowVisible:
      TRACE_EVENT_INSTANT("startup", "AuxStartup.WindowVisible", "uptime_ns", uptime_ns);
#if BUILDFLAG(IS_MAC)
      if (signpost_on) os_signpost_event_emit(signpost_log, OS_SIGNPOST_ID_EXCLUSIVE, "window_visible");
#endif
      return;
    case StartupStage::kSidebarRowsDrawn:
      TRACE_EVENT_INSTANT("startup", "AuxStartup.SidebarRowsDrawn", "uptime_ns", uptime_ns);
#if BUILDFLAG(IS_MAC)
      if (signpost_on) os_signpost_event_emit(signpost_log, OS_SIGNPOST_ID_EXCLUSIVE, "sidebar_rows_drawn");
#endif
      return;
    case StartupStage::kActiveTabFirstPaint:
      TRACE_EVENT_INSTANT("startup", "AuxStartup.ActiveTabFirstPaint", "uptime_ns", uptime_ns);
#if BUILDFLAG(IS_MAC)
      if (signpost_on) os_signpost_event_emit(signpost_log, OS_SIGNPOST_ID_EXCLUSIVE, "active_tab_first_paint");
#endif
      return;
    case StartupStage::kDaemonHealthy:
      TRACE_EVENT_INSTANT("startup", "AuxStartup.DaemonHealthy", "uptime_ns", uptime_ns);
#if BUILDFLAG(IS_MAC)
      if (signpost_on) os_signpost_event_emit(signpost_log, OS_SIGNPOST_ID_EXCLUSIVE, "daemon_healthy");
#endif
      return;
    case StartupStage::kAgentReady:
      TRACE_EVENT_INSTANT("startup", "AuxStartup.AgentReady", "uptime_ns", uptime_ns);
#if BUILDFLAG(IS_MAC)
      if (signpost_on) os_signpost_event_emit(signpost_log, OS_SIGNPOST_ID_EXCLUSIVE, "agent_ready");
#endif
      return;
    case StartupStage::kCount:
      return;
  }
}

double RoundMs(int64_t delta_ns) {
  const double ms = static_cast<double>(delta_ns) / 1'000'000.0;
  return std::round(ms * 100.0) / 100.0;
}

}  // namespace

std::string_view StartupStageName(StartupStage stage) {
  const size_t index = static_cast<size_t>(stage);
  return index < kStageCount ? kStageNames[index] : std::string_view();
}

bool RecordStartupMark(StartupStage stage) {
  const size_t index = static_cast<size_t>(stage);
  if (index >= kStageCount) return false;
  if (g_marks_ns[index].load(std::memory_order_relaxed) != kUnrecorded) {
    return false;
  }
  const int64_t now_ns = NowUptimeNs();
  int64_t expected = kUnrecorded;
  if (!g_marks_ns[index].compare_exchange_strong(
          expected, now_ns, std::memory_order_seq_cst,
          std::memory_order_relaxed)) {
    return false;
  }
  EmitTraceAndSignpost(stage, now_ns);
  if (stage == StartupStage::kExtensionReady &&
      g_daemon_authorized.load(std::memory_order_seq_cst)) {
    RecordStartupMark(StartupStage::kAgentReady);
  }
  return true;
}

bool HasStartupMark(StartupStage stage) {
  const size_t index = static_cast<size_t>(stage);
  if (index >= kStageCount) return false;
  return g_marks_ns[index].load(std::memory_order_acquire) != kUnrecorded;
}

std::optional<int64_t> GetStartupMarkNs(StartupStage stage) {
  const size_t index = static_cast<size_t>(stage);
  if (index >= kStageCount) return std::nullopt;
  const int64_t value = g_marks_ns[index].load(std::memory_order_acquire);
  if (value == kUnrecorded) return std::nullopt;
  return value;
}

void NoteDaemonAuthorizedForStartup() {
  g_daemon_authorized.store(true, std::memory_order_seq_cst);
  if (g_marks_ns[static_cast<size_t>(StartupStage::kExtensionReady)].load(
          std::memory_order_seq_cst) != kUnrecorded) {
    RecordStartupMark(StartupStage::kAgentReady);
  }
}

base::DictValue StartupMarksToDict() {
  base::DictValue out;
  out.Set("clock", "uptime_raw_ns");
  const auto process_start = GetStartupMarkNs(StartupStage::kProcessStart);
  if (process_start) {
    out.Set("processStartUptimeNs", base::NumberToString(*process_start));
  }
  base::DictValue stages;
  base::DictValue stages_ns;
  for (size_t i = 0; i < kStageCount; ++i) {
    const auto stage = static_cast<StartupStage>(i);
    const auto value = GetStartupMarkNs(stage);
    if (!value) continue;
    const std::string_view name = kStageNames[i];
    stages_ns.Set(name, base::NumberToString(*value));
    if (process_start) {
      stages.Set(name, RoundMs(*value - *process_start));
    }
  }
  out.Set("stages", std::move(stages));
  out.Set("stagesUptimeNs", std::move(stages_ns));
  return out;
}

void ResetStartupMarksForTesting(int64_t (*clock_ns_fn)()) {
  for (auto& slot : g_marks_ns) {
    slot.store(kUnrecorded, std::memory_order_seq_cst);
  }
  g_daemon_authorized.store(false, std::memory_order_seq_cst);
  g_clock_override.store(clock_ns_fn, std::memory_order_release);
}

}  // namespace aux
