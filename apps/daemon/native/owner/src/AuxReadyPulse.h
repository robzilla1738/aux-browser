// Periodic parent-readiness pulse and daemon exit classification.
// An in-flight pulse that fails only after Node has started exiting
// (RequestStop) is teardown, not a parent-readiness refusal; a failure observed
// while Node is still live still latches failure and requests peer-loss shutdown.
#ifndef AUX_READY_PULSE_H_
#define AUX_READY_PULSE_H_

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <functional>
#include <mutex>
#include <thread>
#include <utility>

class AuxReadyPulseLoop final {
 public:
  AuxReadyPulseLoop(std::chrono::milliseconds interval,
                    std::function<int32_t()> send_pulse,
                    std::function<void(int32_t)> on_failure,
                    std::function<void()> on_http_ready = {})
      : interval_(interval),
        send_pulse_(std::move(send_pulse)),
        on_failure_(std::move(on_failure)),
        on_http_ready_(std::move(on_http_ready)) {
    worker_ = std::thread([this] { Run(); });
  }
  ~AuxReadyPulseLoop() { StopAndJoin(); }
  AuxReadyPulseLoop(const AuxReadyPulseLoop&) = delete;
  AuxReadyPulseLoop& operator=(const AuxReadyPulseLoop&) = delete;

  bool failed() const { return failed_.load(); }
  int32_t failure_status() const { return failure_status_.load(); }

  // Wakes the background thread once to send the authenticated HTTP-ready hint
  // without blocking the Node event loop. Subsequent calls and calls after
  // RequestStop() are no-ops.
  void SignalHttpReady() {
    {
      std::lock_guard<std::mutex> lock(mutex_);
      if (stop_ || http_ready_signaled_) return;
      http_ready_signaled_ = true;
      http_ready_pending_ = true;
    }
    wake_.notify_all();
  }

  // Marks shutdown in progress without joining so an in-flight pulse that fails
  // after Node exits (parent exit or provider creation close) is ignored as
  // teardown. Never clears a failure already recorded while Node was live.
  void RequestStop() {
    {
      std::lock_guard<std::mutex> lock(mutex_);
      stop_ = true;
    }
    wake_.notify_all();
  }

  void StopAndJoin() {
    RequestStop();
    if (worker_.joinable()) worker_.join();
  }

 private:
  void Run() {
    std::unique_lock<std::mutex> lock(mutex_);
    auto next_pulse = std::chrono::steady_clock::now() + interval_;
    while (!stop_) {
      wake_.wait_until(lock, next_pulse,
                       [this] { return stop_ || http_ready_pending_; });
      if (stop_) break;
      if (http_ready_pending_) {
        http_ready_pending_ = false;
        lock.unlock();
        if (on_http_ready_) on_http_ready_();
        lock.lock();
        continue;
      }
      if (std::chrono::steady_clock::now() < next_pulse) continue;
      lock.unlock();
      const int32_t status = send_pulse_();
      lock.lock();
      if (stop_) break;
      // Timeout (1) is not successful readiness or observed peer loss. Parent
      // expires its own real pulse; next attempt still authenticates same peer.
      if (status != 0 && status != 1) {
        failure_status_.store(status);
        failed_.store(true);
        lock.unlock();
        if (on_failure_) on_failure_(status);
        return;
      }
      next_pulse = std::chrono::steady_clock::now() + interval_;
    }
  }

  const std::chrono::milliseconds interval_;
  const std::function<int32_t()> send_pulse_;
  const std::function<void(int32_t)> on_failure_;
  const std::function<void()> on_http_ready_;
  std::atomic<bool> failed_{false};
  std::atomic<int32_t> failure_status_{0};
  std::mutex mutex_;
  std::condition_variable wake_;
  bool stop_ = false;
  bool http_ready_signaled_ = false;
  bool http_ready_pending_ = false;
  std::thread worker_;
};

struct AuxDaemonExitDisposition {
  const char* event;  // "refused", "shutdown-clean", or "shutdown-exit"
  const char* stage;  // nullptr unless event == "refused"
  int status;
  int exit_code;
};

constexpr AuxDaemonExitDisposition AuxClassifyDaemonExit(
    int32_t authority_failure, bool pulse_failed, bool entry_loaded,
    int node_exit_code) noexcept {
  if (authority_failure != 0)
    return {"refused", "authority-server", authority_failure, 1};
  if (pulse_failed)
    return {"refused", "parent-readiness", -1, 1};
  if (!entry_loaded)
    return {"refused", "Node-entry", node_exit_code, node_exit_code};
  return {node_exit_code == 0 ? "shutdown-clean" : "shutdown-exit",
          nullptr, 0, node_exit_code};
}

#endif  // AUX_READY_PULSE_H_
