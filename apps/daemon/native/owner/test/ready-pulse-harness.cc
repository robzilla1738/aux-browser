// Exercises AuxReadyPulseLoop and AuxClassifyDaemonExit (src/AuxReadyPulse.h)
// with deterministic synchronization across real threads.
#include "AuxReadyPulse.h"
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <string>

namespace {

bool SameDisposition(const AuxDaemonExitDisposition& actual, const char* event,
                     const char* stage, int status, int exit_code) {
  const bool stage_ok = (actual.stage == nullptr && stage == nullptr) ||
                        (actual.stage != nullptr && stage != nullptr &&
                         strcmp(actual.stage, stage) == 0);
  return actual.event != nullptr && strcmp(actual.event, event) == 0 &&
         stage_ok && actual.status == status && actual.exit_code == exit_code;
}

bool TestInFlightFailureAfterCleanExit(int32_t return_status) {
  std::mutex gate_mutex;
  std::condition_variable gate_cv;
  bool in_flight = false;
  bool release_pulse = false;
  std::atomic<bool> pulse_finished{false};
  std::atomic<int> failure_calls{0};

  AuxReadyPulseLoop pulse(
      std::chrono::milliseconds(1),
      [&] {
        std::unique_lock<std::mutex> lock(gate_mutex);
        in_flight = true;
        gate_cv.notify_all();
        gate_cv.wait(lock, [&] { return release_pulse; });
        pulse_finished.store(true);
        return return_status;
      },
      [&](int32_t) { failure_calls.fetch_add(1); });

  {
    std::unique_lock<std::mutex> lock(gate_mutex);
    gate_cv.wait(lock, [&] { return in_flight; });
  }
  // Clean Node exit invokes RequestStop() before preload.CloseAndDrain() closes
  // provider creation admission and before StopAndJoin() joins the worker.
  pulse.RequestStop();
  {
    std::lock_guard<std::mutex> lock(gate_mutex);
    release_pulse = true;
  }
  gate_cv.notify_all();
  pulse.StopAndJoin();

  const auto disposition = AuxClassifyDaemonExit(0, pulse.failed(), true, 0);
  return pulse_finished.load() && !pulse.failed() &&
         pulse.failure_status() == 0 && failure_calls.load() == 0 &&
         SameDisposition(disposition, "shutdown-clean", nullptr, 0, 0);
}

bool TestUnexpectedLiveFailureStillRefused(int32_t return_status) {
  std::mutex gate_mutex;
  std::condition_variable gate_cv;
  bool failure_handled = false;
  std::atomic<int> failure_calls{0};
  std::atomic<int32_t> observed_status{0};

  AuxReadyPulseLoop pulse(
      std::chrono::milliseconds(1),
      [return_status] { return return_status; },
      [&](int32_t status) {
        observed_status.store(status);
        failure_calls.fetch_add(1);
        {
          std::lock_guard<std::mutex> lock(gate_mutex);
          failure_handled = true;
        }
        gate_cv.notify_all();
      });

  {
    std::unique_lock<std::mutex> lock(gate_mutex);
    gate_cv.wait(lock, [&] { return failure_handled; });
  }
  // Simulate RequestPeerLossShutdown -> SIGTERM -> clean Node exit (0)
  // calling RequestStop() AFTER live peer loss was already observed.
  pulse.RequestStop();
  pulse.StopAndJoin();

  const auto disposition = AuxClassifyDaemonExit(0, pulse.failed(), true, 0);
  return pulse.failed() && pulse.failure_status() == return_status &&
         observed_status.load() == return_status && failure_calls.load() == 1 &&
         SameDisposition(disposition, "refused", "parent-readiness", -1, 1);
}

bool TestTimeoutRetriesThenCleanShutdown() {
  std::mutex gate_mutex;
  std::condition_variable gate_cv;
  int call_count = 0;
  bool third_in_flight = false;
  bool release_third = false;
  std::atomic<int> failure_calls{0};

  AuxReadyPulseLoop pulse(
      std::chrono::milliseconds(1),
      [&] {
        std::unique_lock<std::mutex> lock(gate_mutex);
        ++call_count;
        if (call_count == 1) return int32_t{1};  // Timeout is retryable.
        if (call_count == 2) return int32_t{0};  // Authenticated.
        third_in_flight = true;
        gate_cv.notify_all();
        gate_cv.wait(lock, [&] { return release_third; });
        return int32_t{-1};  // In-flight failure after RequestStop().
      },
      [&](int32_t) { failure_calls.fetch_add(1); });

  {
    std::unique_lock<std::mutex> lock(gate_mutex);
    gate_cv.wait(lock, [&] { return third_in_flight; });
  }
  pulse.RequestStop();
  {
    std::lock_guard<std::mutex> lock(gate_mutex);
    release_third = true;
  }
  gate_cv.notify_all();
  pulse.StopAndJoin();

  const auto disposition = AuxClassifyDaemonExit(0, pulse.failed(), true, 0);
  return call_count == 3 && !pulse.failed() && failure_calls.load() == 0 &&
         SameDisposition(disposition, "shutdown-clean", nullptr, 0, 0);
}

bool TestStopWhileSleepingNeverPulses() {
  std::atomic<int> pulse_calls{0};
  std::atomic<int> failure_calls{0};

  AuxReadyPulseLoop pulse(
      std::chrono::milliseconds(60'000),
      [&] {
        pulse_calls.fetch_add(1);
        return int32_t{-1};
      },
      [&](int32_t) { failure_calls.fetch_add(1); });

  pulse.StopAndJoin();
  const auto disposition = AuxClassifyDaemonExit(0, pulse.failed(), true, 0);
  return pulse_calls.load() == 0 && !pulse.failed() &&
         failure_calls.load() == 0 &&
         SameDisposition(disposition, "shutdown-clean", nullptr, 0, 0);
}

bool TestHttpReadySignalWakesImmediatelyOnce() {
  std::mutex gate_mutex;
  std::condition_variable gate_cv;
  int ready_calls = 0;
  std::atomic<int> pulse_calls{0};
  std::atomic<int> failure_calls{0};

  AuxReadyPulseLoop pulse(
      std::chrono::milliseconds(60'000),
      [&] {
        pulse_calls.fetch_add(1);
        return int32_t{0};
      },
      [&](int32_t) { failure_calls.fetch_add(1); },
      [&] {
        {
          std::lock_guard<std::mutex> lock(gate_mutex);
          ++ready_calls;
        }
        gate_cv.notify_all();
      });

  pulse.SignalHttpReady();
  pulse.SignalHttpReady();  // Must be strictly one-shot.
  {
    std::unique_lock<std::mutex> lock(gate_mutex);
    if (!gate_cv.wait_for(lock, std::chrono::seconds(2), [&] { return ready_calls >= 1; })) {
      pulse.StopAndJoin();
      return false;
    }
  }
  pulse.StopAndJoin();
  return ready_calls == 1 && pulse_calls.load() == 0 && !pulse.failed() &&
         failure_calls.load() == 0;
}

bool TestExitClassificationMatrix() {
  return SameDisposition(AuxClassifyDaemonExit(-2, true, true, 0),
                         "refused", "authority-server", -2, 1) &&
         SameDisposition(AuxClassifyDaemonExit(0, true, true, 0),
                         "refused", "parent-readiness", -1, 1) &&
         SameDisposition(AuxClassifyDaemonExit(0, false, false, 78),
                         "refused", "Node-entry", 78, 78) &&
         SameDisposition(AuxClassifyDaemonExit(0, false, true, 0),
                         "shutdown-clean", nullptr, 0, 0) &&
         SameDisposition(AuxClassifyDaemonExit(0, false, true, 1),
                         "shutdown-exit", nullptr, 0, 1);
}

}  // namespace

int main() {
  const bool in_flight_refused = TestInFlightFailureAfterCleanExit(-1);
  const bool in_flight_closed = TestInFlightFailureAfterCleanExit(-2);
  const bool live_refused = TestUnexpectedLiveFailureStillRefused(-1);
  const bool live_closed = TestUnexpectedLiveFailureStillRefused(-2);
  const bool timeout_retry = TestTimeoutRetriesThenCleanShutdown();
  const bool stop_sleeping = TestStopWhileSleepingNeverPulses();
  const bool http_ready_once = TestHttpReadySignalWakesImmediatelyOnce();
  const bool matrix = TestExitClassificationMatrix();

  printf(
      "{\"inFlightRefused\":%s,\"inFlightClosed\":%s,\"liveRefused\":%s,"
      "\"liveClosed\":%s,\"timeoutRetry\":%s,\"stopSleeping\":%s,"
      "\"httpReadyOnce\":%s,\"matrix\":%s}\n",
      in_flight_refused ? "true" : "false",
      in_flight_closed ? "true" : "false",
      live_refused ? "true" : "false",
      live_closed ? "true" : "false",
      timeout_retry ? "true" : "false",
      stop_sleeping ? "true" : "false",
      http_ready_once ? "true" : "false",
      matrix ? "true" : "false");
  return (in_flight_refused && in_flight_closed && live_refused &&
          live_closed && timeout_retry && stop_sleeping && http_ready_once &&
          matrix)
             ? 0
             : 1;
}
