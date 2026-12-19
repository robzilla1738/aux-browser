#include "AuxSelectedStateHome.h"
#include "AuxNativeParentColdLaunch.h"
#include "AuxBrowserPrivateRoots.h"
#include "AuxNativePeerWire.h"
#include "base/files/scoped_file.h"
#include "base/base64.h"
#include "base/functional/bind.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/single_thread_task_runner.h"
#include "base/threading/thread.h"
#include "base/threading/platform_thread.h"
#include "base/time/time.h"
#include <dispatch/dispatch.h>
#include <unistd.h>
#include <libproc.h>
#include <sys/proc.h>
#include <sys/proc_info.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <limits.h>
#include <chrono>
#include <cstdio>
#include <algorithm>
#include <cstdlib>
#include <array>
#include <iterator>
#include <condition_variable>
#include <mutex>
#include <optional>
#include <set>

namespace aux::peer {
namespace {
constexpr auto kMaximumReadyPulseAge = std::chrono::seconds(10);
// The peer service waits this long for a message, the transport's longest
// bound. The daemon's exit, a lost peer and close each wake it at once, so the
// timeout is only a backstop.
constexpr uint32_t kServiceReceiveTimeoutMs = detail::kMaximumTimeoutMs;
// After admission closes, how often the monitor reaps a child still exiting.
constexpr auto kReapInterval = base::Milliseconds(250);
// Status reads are frequent on the UI thread; the background peer monitor
// refreshes the resolved directory path on every 3 s authenticated pulse so
// steady-state 5 s supervisor polls never stall the UI thread on realpath/stat.
constexpr auto kResolvedPathAge = std::chrono::seconds(6);
struct State {
  const pid_t process = getpid();
  std::mutex mutex;
  bool selected_route = false;
  bool closed = false;
  // The current daemon's peer is gone, which is not the browser closing.
  bool peer_lost = false;
  // That daemon has exited and been reaped; a replacement may be launched.
  bool child_lost = false;
  bool relaunch_refused = false;
  bool initializing = false;
  bool monitor_running = false;
  // Counts installed daemons: the first is 1, each replacement adds one.
  uint64_t epoch = 0;
  uint64_t active_reads = 0;
  // Incremented on every authenticated peer message (including authority
  // registration) so startup authorization wakes immediately instead of
  // sleeping a fixed 25 ms retry bucket.
  uint64_t peer_auth_events = 0;
  // Signalled whenever the child's reap, the monitor or a read changes, for
  // WaitForNativeChildReaped(). Waits on `mutex`.
  std::condition_variable changed;
  std::shared_ptr<SelectedNativeHome> selected;
  std::shared_ptr<const BrowserPrivateRoots> admitted_browser_roots;
  uint64_t browser_generation = 0;
  bool browser_attempted = false;
  uint32_t browser_shutdown_phase = 0;
  bool browser_shutdown_uncertain = false;
  std::optional<base::PlatformThreadRef> browser_shutdown_thread;
  std::optional<NativeChildObservation> child_close;
  std::shared_ptr<SelectedNativeHome> resolved_owner;
  base::FilePath resolved_path;
  std::chrono::steady_clock::time_point resolved_at;
  // Optional UI-sequence wakeup hint when the authenticated child reports HTTP ready.
  scoped_refptr<base::SequencedTaskRunner> http_ready_runner;
  base::RepeatingClosure http_ready_callback;
  bool http_ready_signaled_before_observer = false;
  uint64_t http_ready_signaled_epoch = 0;
  // Detached from its starting sequence: the daemon may be installed from a
  // startup thread that ends long before shutdown, and any later close (never
  // the monitor itself) joins it under `mutex`.
  std::unique_ptr<base::Thread> monitor;
  scoped_refptr<base::SingleThreadTaskRunner> monitor_task_runner;
};
State& CurrentState() {
  static auto* state = new State;
  return *state;
}
bool Fresh(const ReadyHomePulse& pulse) {
  auto now = std::chrono::steady_clock::now();
  return pulse.exports && pulse.observed <= now && now - pulse.observed <= kMaximumReadyPulseAge;
}
std::optional<base::FilePath> PhysicalPath(int descriptor) {
  std::array<char, PATH_MAX> path{}, resolved{};
  if (fcntl(descriptor, F_GETPATH, path.data()) != 0) return std::nullopt;
  const auto path_end = std::find(path.begin(), path.end(), '\0');
  if (path_end == path.end() || !realpath(path.data(), resolved.data())) return std::nullopt;
  const auto resolved_end = std::find(resolved.begin(), resolved.end(), '\0');
  if (resolved_end == resolved.end() ||
      !std::equal(path.begin(), path_end, resolved.begin(), resolved_end)) return std::nullopt;
  base::ScopedFD reopened(open(path.data(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC));
  struct stat retained{}, current{};
  if (!reopened.is_valid() || fstat(descriptor, &retained) != 0 || fstat(reopened.get(), &current) != 0 ||
      retained.st_dev != current.st_dev || retained.st_ino != current.st_ino) return std::nullopt;
  return base::FilePath(std::string(path.begin(), path_end));
}
void OnNativeHttpReadySignal() {
  auto& state = CurrentState();
  if (getpid() != state.process) return;
  scoped_refptr<base::SequencedTaskRunner> runner;
  base::RepeatingClosure callback;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if (state.closed || state.browser_shutdown_phase != 0) return;
    if (state.http_ready_runner && state.http_ready_callback) {
      runner = state.http_ready_runner;
      callback = state.http_ready_callback;
    } else if (state.epoch != 0) {
      state.http_ready_signaled_before_observer = true;
      state.http_ready_signaled_epoch = state.epoch;
    }
  }
  if (runner && callback) {
    runner->PostTask(FROM_HERE, std::move(callback));
  }
}
void RefreshResolvedPathOffUiThread(State& state,
                                    const std::shared_ptr<SelectedNativeHome>& selected) {
  base::ScopedFD directory(selected->DuplicateRevalidatedDirectory());
  auto path = directory.is_valid() ? PhysicalPath(directory.get()) : std::nullopt;
  if (!path) return;
  std::lock_guard<std::mutex> lock(state.mutex);
  if (state.selected != selected || state.closed || state.browser_shutdown_phase != 0) return;
  state.resolved_owner = selected;
  state.resolved_path = *path;
  state.resolved_at = std::chrono::steady_clock::now();
}
// Wakes the monitor when the daemon exits, from the kernel's exit event.
dispatch_source_t WatchChildExit(const std::shared_ptr<SelectedNativeHome>& selected) {
  const int pid = selected->InspectOwnedChild().child_pid;
  if (pid <= 1) return nullptr;
  dispatch_source_t source = dispatch_source_create(DISPATCH_SOURCE_TYPE_PROC,
      static_cast<uintptr_t>(pid), DISPATCH_PROC_EXIT,
      dispatch_get_global_queue(QOS_CLASS_UTILITY, 0));
  if (!source) return nullptr;
  dispatch_set_context(source, new std::weak_ptr<SelectedNativeHome>(selected));
  dispatch_source_set_event_handler_f(source, [](void* context) {
    if (auto home = static_cast<std::weak_ptr<SelectedNativeHome>*>(context)->lock())
      home->WakePeerService();
    CurrentState().changed.notify_all();
  });
  dispatch_set_finalizer_f(source, [](void* context) {
    delete static_cast<std::weak_ptr<SelectedNativeHome>*>(context);
  });
  dispatch_resume(source);
  return source;
}
void Monitor(std::shared_ptr<SelectedNativeHome> selected) {
  auto& state = CurrentState();
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if (state.selected != selected) return;
    state.monitor_running = true;
  }
  dispatch_source_t exit_watch = WatchChildExit(selected);
  bool admission_closed = false;
  for (;;) {
    bool closed;
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      if (state.selected != selected) break;
      closed = state.closed || state.peer_lost;
    }
    if (!closed) {
      auto status = selected->ServicePeerOnce(kServiceReceiveTimeoutMs);
      if (status == ExchangeStatus::authenticated) {
        {
          std::lock_guard<std::mutex> lock(state.mutex);
          ++state.peer_auth_events;
        }
        state.changed.notify_all();
        RefreshResolvedPathOffUiThread(state, selected);
        continue;
      }
      if (status == ExchangeStatus::timedOut) continue;
      std::lock_guard<std::mutex> lock(state.mutex);
      state.peer_lost = true;
    }
    // Keep the existing sole child reaper alive after admission closes. Closing
    // a peer is not exit evidence; a still-running child remains retained.
    if (!admission_closed) {
      selected->CloseNativeAdmission();
      admission_closed = true;
    }
    auto child = selected->InspectOwnedChild();
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      state.child_close = child;
      state.changed.notify_all();
      state.child_lost = child.exit_observed_and_reaped && !child.exit_ownership_unknown &&
          !child.wrong_process && !state.closed && !state.browser_shutdown_phase;
    }
    if (child.exit_observed_and_reaped || child.launch_failed ||
        child.exit_ownership_unknown || child.wrong_process) break;
    // This is the existing background monitor, never a UI-thread shutdown wait.
    // The child's exit event ends the wait at once.
    std::unique_lock<std::mutex> lock(state.mutex);
    state.changed.wait_for(lock, std::chrono::microseconds(kReapInterval.InMicroseconds()));
  }
  if (exit_watch) {
    dispatch_source_cancel(exit_watch);
    dispatch_release(exit_watch);
  }
  std::lock_guard<std::mutex> lock(state.mutex);
  state.monitor_running = false;
  state.changed.notify_all();
}
// The peer is gone: the monitor stops serving it now, not at its next timeout.
void MarkPeerLost(State& state, const std::shared_ptr<SelectedNativeHome>& owner) {
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.peer_lost = true;
  }
  if (owner) owner->WakePeerService();
}
SelectedStateHomeObservation ObserveLocked(const State& state) {
  auto route = SelectedStateHomeRoute::unselected;
  if (state.closed) route = SelectedStateHomeRoute::closed;
  else if (state.selected_route) route = SelectedStateHomeRoute::unavailable;
  return {route, state.monitor_running, state.active_reads, state.initializing,
          state.monitor != nullptr, state.child_close};
}
enum class AuthorityOperation { daemonSignature, publicKeys, inboxKeyV2 };
void ClearPayload(DaemonAuthorityReply& reply) {
  for (auto& byte : reply.payload) {
    volatile uint8_t& owned_byte = byte;
    owned_byte = 0;
  }
  reply.payload.clear();
}
DaemonAuthorityReply CallAuthority(AuthorityOperation operation, std::span<const uint8_t> message, bool observe_only = false) {
  auto& state = CurrentState();
  if (getpid() != state.process) return {DaemonAuthorityStatus::wrongProcess, {}};
  std::shared_ptr<SelectedNativeHome> owner;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if ((state.closed || state.browser_shutdown_phase != 0)) return {DaemonAuthorityStatus::closed, {}};
    if (!state.selected_route || state.initializing || !state.selected)
      return {DaemonAuthorityStatus::refused, {}};
    owner = state.selected;
    ++state.active_reads;
  }
  auto finish = +[](State* retained) {
    std::lock_guard<std::mutex> lock(retained->mutex);
    --retained->active_reads; retained->changed.notify_all();
  };
  std::unique_ptr<State, decltype(finish)> active(&state, finish);
  auto before = owner->InspectReadyPulse();
  if (!before || !Fresh(*before)) return {DaemonAuthorityStatus::pending, {}};
  DaemonAuthorityReply reply;
  switch (operation) {
    case AuthorityOperation::daemonSignature: reply = owner->SignDaemonChallenge(message, 2'000, observe_only); break;
    case AuthorityOperation::publicKeys: reply = owner->GetInstallationPublicKeys(2'000); break;
    case AuthorityOperation::inboxKeyV2: reply = owner->GetAgentInboxV2MasterKey(2'000); break;
  }
  if (reply.status == DaemonAuthorityStatus::closed || reply.status == DaemonAuthorityStatus::wrongProcess ||
      reply.status == DaemonAuthorityStatus::cleanupUnresolved) {
    MarkPeerLost(state, owner);
    auto closed = owner->CloseNativeAdmission();
    std::lock_guard<std::mutex> lock(state.mutex);
    state.child_close = closed;
    state.changed.notify_all();
    ClearPayload(reply);
    return reply;
  }
  if (reply.status != DaemonAuthorityStatus::ready) {
    ClearPayload(reply);
    return reply;
  }
  auto after = owner->InspectReadyPulse();
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if ((state.closed || state.browser_shutdown_phase != 0) || state.selected != owner) {
      ClearPayload(reply);
      return {DaemonAuthorityStatus::closed, {}};
    }
    if (!after || !Fresh(*after) || after->generation != before->generation || after->exports < before->exports) {
      ClearPayload(reply);
      return {DaemonAuthorityStatus::pending, {}};
    }
  }
  if (reply.payload.empty() || reply.payload.size() > 8192 ||
      (operation == AuthorityOperation::inboxKeyV2 && reply.payload.size() != 32)) {
    ClearPayload(reply);
    return {DaemonAuthorityStatus::refused, {}};
  }
  // The private response ticket remains unacknowledged until this actual
  // publication fence. The transport revalidates owner/generation at ACK.
  // No mutex crosses that authenticated peer callback.
  const auto accepted = owner->AcceptAuthorityReply(reply, 2'000);
  if (accepted != DaemonAuthorityStatus::ready) {
    ClearPayload(reply);
    return {accepted, {}};
  }
  // Do not discard an acknowledged signature in a second post-ACK fence:
  // the supervisor retains it before its own later publication validation.
  return reply;
}
}  // namespace
bool InstallNativeSelectedStateHome(std::unique_ptr<SelectedNativeHome> selected) {
  auto& state = CurrentState();
  if (getpid() != state.process || !selected) return false;
  auto owner = std::shared_ptr<SelectedNativeHome>(std::move(selected));
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if ((state.closed || state.browser_shutdown_phase != 0) || state.selected_route) return false;
    state.selected_route = true;
    state.initializing = true;
    state.selected = owner;
    ++state.epoch;
  }
  // No mutex crosses Security/resource callbacks or thread initialization.
  RegisterHttpReadyObserver(&OnNativeHttpReadySignal);
  auto pulse = owner->InspectReadyPulse();
  base::ScopedFD directory(owner->DuplicateRevalidatedDirectory());
  auto initial_path = directory.is_valid() ? PhysicalPath(directory.get()) : std::nullopt;
  auto monitor = std::make_unique<base::Thread>("AuxSelectedHomePeer");
  const bool thread_started = pulse && Fresh(*pulse) && initial_path && monitor->Start();
  const bool queued = thread_started && monitor->task_runner()->PostTask(FROM_HERE, base::BindOnce(&Monitor, owner));
  bool installed = false;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.initializing = false;
    if (initial_path && state.selected == owner) {
      state.resolved_owner = owner;
      state.resolved_path = *initial_path;
      state.resolved_at = std::chrono::steady_clock::now();
    }
    if (thread_started) {
      // Even failed/closed initialization retains its actual thread until a
      // later close observes the monitor has left callbacks. This thread may be
      // the early startup waiter, which exits; hand the Thread to that close.
      state.monitor_task_runner = monitor->task_runner();
      monitor->DetachFromSequence();
      state.monitor = std::move(monitor);
    }
    installed = queued && !(state.closed || state.browser_shutdown_phase != 0);
    if (!installed) state.closed = true;
    state.changed.notify_all();
  }
  if (!installed) {
    auto closed = owner->CloseNativeAdmission();
    std::lock_guard<std::mutex> lock(state.mutex);
    state.child_close = closed;
    state.changed.notify_all();
  }
  return installed;
}
bool NativeSelectedChildLost() {
  auto& state = CurrentState();
  if (getpid() != state.process) return false;
  std::lock_guard<std::mutex> lock(state.mutex);
  return state.child_lost && !state.monitor_running && !state.closed &&
      !state.relaunch_refused && !state.browser_shutdown_phase;
}
bool LiveChildWithoutPeer(bool peer_lost, const std::optional<ReadyHomePulse>& pulse,
                          const NativeChildObservation& child, bool stopped,
                          std::chrono::steady_clock::time_point now) {
  if (child.closed || child.wrong_process || child.launch_failed ||
      child.exit_observed_and_reaped || child.exit_ownership_unknown || child.child_pid <= 1 ||
      stopped)
    return false;
  if (peer_lost) return true;
  return pulse && pulse->exports && pulse->observed <= now &&
         now - pulse->observed > kMaximumReadyPulseAge;
}
int NativeSelectedLiveChildWithoutPeer() {
  auto& state = CurrentState();
  if (getpid() != state.process) return 0;
  std::shared_ptr<SelectedNativeHome> owner;
  bool peer_lost = false;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    // The monitor serves the peer, or waits to reap, until the child exits.
    if (!state.selected || !state.monitor_running || state.child_lost || state.initializing ||
        state.closed || state.relaunch_refused || state.browser_shutdown_phase)
      return 0;
    owner = state.selected;
    peer_lost = state.peer_lost;
    ++state.active_reads;
  }
  auto finish = +[](State* retained) {
    std::lock_guard<std::mutex> lock(retained->mutex);
    --retained->active_reads; retained->changed.notify_all();
  };
  std::unique_ptr<State, decltype(finish)> active(&state, finish);
  const auto pulse = owner->InspectReadyPulse();
  const auto child = owner->InspectOwnedChild();
  // Stopped by a signal: its pulse thread is stopped with it. Read by pid while
  // the child is unreaped, so the pid is still its own; a stop that ends
  // between the two reads only defers the decision to the next poll.
  proc_bsdinfo info{};
  const bool stopped = child.child_pid > 1 &&
      proc_pidinfo(child.child_pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) == sizeof(info) &&
      info.pbi_pid == static_cast<uint32_t>(child.child_pid) && info.pbi_status == SSTOP;
  if (!LiveChildWithoutPeer(peer_lost, pulse, child, stopped, std::chrono::steady_clock::now()))
    return 0;
  std::lock_guard<std::mutex> lock(state.mutex);
  if (state.selected != owner || state.closed || state.relaunch_refused ||
      state.browser_shutdown_phase)
    return 0;
  return child.child_pid;
}
void RefuseNativeDaemonRelaunch() {
  auto& state = CurrentState();
  if (getpid() != state.process) return;
  std::lock_guard<std::mutex> lock(state.mutex);
  state.relaunch_refused = true;
}
bool ReplaceNativeSelectedStateHome(std::unique_ptr<SelectedNativeHome> selected) {
  auto& state = CurrentState();
  if (getpid() != state.process || !selected) return false;
  auto owner = std::shared_ptr<SelectedNativeHome>(std::move(selected));
  std::lock_guard<std::mutex> lock(state.mutex);
  if (!state.child_lost || state.monitor_running || state.closed || state.relaunch_refused ||
      state.browser_shutdown_phase || !state.monitor) return false;
  state.selected = owner;
  ++state.epoch;
  state.child_lost = false;
  state.peer_lost = false;
  state.child_close.reset();
  state.resolved_owner.reset();
  state.http_ready_signaled_before_observer = false;
  state.http_ready_signaled_epoch = 0;
  // The replacement has its own generation and grants the roots again.
  state.browser_generation = 0;
  state.browser_attempted = false;
  return state.monitor_task_runner->PostTask(FROM_HERE, base::BindOnce(&Monitor, owner));
}
void DiscardReplacementNativeSelectedStateHome() {
  auto& state = CurrentState();
  if (getpid() != state.process) return;
  std::shared_ptr<SelectedNativeHome> owner;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    owner = state.selected;
  }
  MarkPeerLost(state, owner);
}
bool WaitForNativeChildReaped(base::TimeDelta timeout) {
  auto& state = CurrentState();
  if (getpid() != state.process) return false;
  std::unique_lock<std::mutex> lock(state.mutex);
  // The original child's own reaper has observed and reaped its exit, its
  // monitor has left, and no read still holds the owner: what the shutdown
  // drain's close then confirms. Nothing selected waits for nothing.
  const auto reaped = [&] {
    if (!state.selected) return !state.initializing;
    return state.child_close && state.child_close->exit_observed_and_reaped &&
           !state.child_close->exit_ownership_unknown && !state.monitor_running &&
           !state.initializing && !state.active_reads;
  };
  return state.changed.wait_for(
      lock, std::chrono::microseconds(std::max<int64_t>(0, timeout.InMicroseconds())),
      reaped);
}
void WaitForNativeHomeChange(base::TimeDelta timeout) {
  auto& state = CurrentState();
  if (getpid() != state.process) return;
  std::unique_lock<std::mutex> lock(state.mutex);
  state.changed.wait_for(lock,
      std::chrono::microseconds(std::max<int64_t>(0, timeout.InMicroseconds())));
}
void SetNativeDaemonHttpReadyObserver(base::RepeatingClosure callback) {
  auto& state = CurrentState();
  if (getpid() != state.process) return;
  scoped_refptr<base::SequencedTaskRunner> runner;
  base::RepeatingClosure replay;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if (callback && base::SequencedTaskRunner::HasCurrentDefault()) {
      state.http_ready_runner = base::SequencedTaskRunner::GetCurrentDefault();
      state.http_ready_callback = std::move(callback);
      if (state.http_ready_signaled_before_observer &&
          state.http_ready_signaled_epoch == state.epoch &&
          !state.closed && state.browser_shutdown_phase == 0) {
        state.http_ready_signaled_before_observer = false;
        runner = state.http_ready_runner;
        replay = state.http_ready_callback;
      }
    } else {
      state.http_ready_runner.reset();
      state.http_ready_callback.Reset();
    }
  }
  if (runner && replay) {
    runner->PostTask(FROM_HERE, std::move(replay));
  }
}
uint64_t NativeSelectedStateHomeEpoch() {
  auto& state = CurrentState();
  if (getpid() != state.process) return 0;
  std::lock_guard<std::mutex> lock(state.mutex);
  if (state.closed || state.browser_shutdown_phase || !state.selected_route ||
      state.initializing || !state.selected || state.peer_lost || state.child_lost)
    return 0;
  return state.epoch;
}
SelectedStateHomeResolution ReadNativeSelectedStateHome() {
  auto& state = CurrentState();
  if (getpid() != state.process) return {SelectedStateHomeRoute::wrongProcess, {}};
  std::shared_ptr<SelectedNativeHome> owner;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if ((state.closed || state.browser_shutdown_phase != 0)) return {SelectedStateHomeRoute::closed, {}};
    if (!state.selected_route) return {SelectedStateHomeRoute::unselected, {}};
    if (state.initializing || !state.selected) return {SelectedStateHomeRoute::unavailable, {}};
    owner = state.selected;
    ++state.active_reads;
  }
  auto finish = +[](State* retained) {
    std::lock_guard<std::mutex> lock(retained->mutex);
    --retained->active_reads; retained->changed.notify_all();
  };
  std::unique_ptr<State, decltype(finish)> active(&state, finish);
  auto pulse = owner->InspectReadyPulse();
  if (!pulse || !Fresh(*pulse)) return {SelectedStateHomeRoute::unavailable, {}};
  std::optional<base::FilePath> path;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if (state.resolved_owner == owner &&
        std::chrono::steady_clock::now() - state.resolved_at < kResolvedPathAge) {
      path = state.resolved_path;
    }
  }
  if (!path) {
    base::ScopedFD directory(owner->DuplicateRevalidatedDirectory());
    path = directory.is_valid() ? PhysicalPath(directory.get()) : std::nullopt;
    if (!path) return {SelectedStateHomeRoute::unavailable, {}};
    std::lock_guard<std::mutex> lock(state.mutex);
    state.resolved_owner = owner;
    state.resolved_path = *path;
    state.resolved_at = std::chrono::steady_clock::now();
  }
  auto current = owner->InspectReadyPulse();
  auto child = owner->InspectOwnedChild();
  if (child.closed || child.wrong_process || child.exit_observed_and_reaped ||
      child.exit_ownership_unknown || child.child_pid <= 1) return {SelectedStateHomeRoute::unavailable, {}};
  std::lock_guard<std::mutex> lock(state.mutex);
  if ((state.closed || state.browser_shutdown_phase != 0)) return {SelectedStateHomeRoute::closed, {}};
  if (state.selected != owner || !current || current->generation != pulse->generation ||
      current->exports < pulse->exports || !Fresh(*current)) return {SelectedStateHomeRoute::unavailable, {}};
  return {SelectedStateHomeRoute::current, *path, current->exports, child.child_pid, state.epoch};
}
DaemonAuthorityReply ExchangeNativeSelectedHostFrame(std::span<const uint8_t> frame) {
  auto& state = CurrentState();
  if (getpid() != state.process) return {DaemonAuthorityStatus::wrongProcess, {}};
  if (frame.empty() || frame.size() > 8192) return {};
  std::shared_ptr<SelectedNativeHome> owner;
  std::shared_ptr<const BrowserPrivateRoots> roots;
  uint64_t generation = 0;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if (state.closed || state.browser_shutdown_phase || state.initializing ||
        !state.selected || !state.admitted_browser_roots || !state.browser_generation) return {};
    owner = state.selected; roots = state.admitted_browser_roots;
    generation = state.browser_generation;
    ++state.active_reads;
  }
  auto finish = +[](State* held) { std::lock_guard<std::mutex> lock(held->mutex); --held->active_reads; held->changed.notify_all(); };
  std::unique_ptr<State, decltype(finish)> active(&state, finish);
  auto valid = [&] {
    auto pulse = owner->InspectReadyPulse();
    auto child = owner->InspectOwnedChild();
    if (!pulse || !Fresh(*pulse) || pulse->generation != generation || !roots->Revalidate() ||
        child.closed || child.wrong_process || child.exit_observed_and_reaped ||
        child.exit_ownership_unknown || child.child_pid <= 1) return false;
    std::lock_guard<std::mutex> lock(state.mutex);
    return !state.closed && !state.browser_shutdown_phase && state.selected == owner &&
        state.admitted_browser_roots == roots && state.browser_generation == generation;
  };
  if (!valid()) return {};
  auto reply = owner->ExchangeNativeHostFrame(frame, 2'000);
  if (reply.status != DaemonAuthorityStatus::ready) return reply;
  // A lost holder fence/ACK is unknown, not proof that physical IO did not run.
  if (!valid()) return {};
  auto accepted = owner->AcceptAuthorityReply(reply, 2'000);
  if (accepted != DaemonAuthorityStatus::ready) return {accepted, {}};
  if (!valid()) return {};
  return reply;
}
DaemonAuthorityReply ExchangeNativeSelectedUiCaptureFrame(std::span<const uint8_t> frame) {
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP)
  // This bounded ordinary mode has no migration/privileged drain authority.
  return {DaemonAuthorityStatus::refused, {}};
#else
  auto& state = CurrentState();
  if (getpid() != state.process) return {DaemonAuthorityStatus::wrongProcess, {}};
  if (frame.empty() || frame.size() > 8192) return {};
  std::shared_ptr<SelectedNativeHome> owner;
  std::shared_ptr<const BrowserPrivateRoots> roots;
  uint64_t generation = 0;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if (state.closed || state.browser_shutdown_phase || state.initializing ||
        !state.selected || !state.admitted_browser_roots || !state.browser_generation) return {};
    owner = state.selected; roots = state.admitted_browser_roots;
    generation = state.browser_generation;
    ++state.active_reads;
  }
  auto finish = +[](State* held) { std::lock_guard<std::mutex> lock(held->mutex); --held->active_reads; held->changed.notify_all(); };
  std::unique_ptr<State, decltype(finish)> active(&state, finish);
  auto valid = [&] {
    auto pulse = owner->InspectReadyPulse();
    auto child = owner->InspectOwnedChild();
    if (!pulse || !Fresh(*pulse) || pulse->generation != generation || !roots->Revalidate() ||
        child.closed || child.wrong_process || child.exit_observed_and_reaped ||
        child.exit_ownership_unknown || child.child_pid <= 1) return false;
    std::lock_guard<std::mutex> lock(state.mutex);
    return !state.closed && !state.browser_shutdown_phase && state.selected == owner &&
        state.admitted_browser_roots == roots && state.browser_generation == generation;
  };
  if (!valid()) return {};
  auto reply = owner->ExchangeUiCaptureFrame(frame, 2'000);
  if (reply.status != DaemonAuthorityStatus::ready) return reply;
  // A lost holder fence/ACK is unknown, not proof that physical IO did not run.
  if (!valid()) return {};
  auto accepted = owner->AcceptAuthorityReply(reply, 2'000);
  if (accepted != DaemonAuthorityStatus::ready) return {accepted, {}};
  if (!valid()) return {};
  return reply;
#endif
}

// No caller path, token, FD, generation or readiness flag can mint admission.
bool AuthorizeNativeBrowserStartupBeforeLocalState() {
  auto refused = [](int stage) {
    fprintf(stderr, "Aux browser startup authorization refused at phase %d\n", stage);
    return false;
  };
  auto& state = CurrentState();
  if (getpid() != state.process) return refused(1);
  // A bundle not seen before is walked in full before Local State is read.
  AwaitSealedStrictPass();
  auto roots = CaptureActualChromiumBrowserRoots();
  if (!roots) return refused(2);
  std::shared_ptr<SelectedNativeHome> owner;
  uint64_t admitted_generation = 0;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if ((state.closed || state.browser_shutdown_phase != 0) || state.initializing || !state.selected) return refused(3);
    owner = state.selected;
    admitted_generation = state.browser_generation;
    if (!admitted_generation) {
      if (state.browser_attempted) return refused(4);
      state.browser_attempted = true;
    }
    ++state.active_reads;
  }
  auto finish = +[](State* held) {std::lock_guard<std::mutex> lock(held->mutex);--held->active_reads; held->changed.notify_all();};
  std::unique_ptr<State, decltype(finish)> active(&state, finish);
  auto pulse = owner->InspectReadyPulse();
  if (!pulse || !Fresh(*pulse) || !roots->Revalidate()) return refused(5);
  if (!admitted_generation) {
    const auto deadline = NativeBrowserStartupDeadline();
    auto current_startup = [&] {
      if (deadline.is_null() || base::TimeTicks::Now() >= deadline) return false;
      const auto current = owner->InspectReadyPulse();
      const auto child = owner->InspectOwnedChild();
      if (!current || !Fresh(*current) || current->generation != pulse->generation ||
          current->exports < pulse->exports || !roots->Revalidate() ||
          child.closed || child.wrong_process || child.exit_observed_and_reaped ||
          child.exit_ownership_unknown || child.child_pid <= 1) return false;
      std::lock_guard<std::mutex> lock(state.mutex);
      return !state.closed && !state.browser_shutdown_phase && !state.initializing &&
          state.selected == owner && !state.browser_generation &&
          base::TimeTicks::Now() < deadline;
    };
    auto next_slice = [&]() -> uint32_t {
      // RequestAuthority may send/receive twice when retiring a failed reply.
      // Bound all four transport waits by the remaining original budget.
      const int64_t remaining = (deadline - base::TimeTicks::Now()).InMilliseconds();
      return remaining < 4 ? 0 : static_cast<uint32_t>(std::min<int64_t>(2'000, remaining / 4));
    };
    auto transient = [](DaemonAuthorityStatus status) {
      return status == DaemonAuthorityStatus::timedOut || status == DaemonAuthorityStatus::pending;
    };
    auto read_auth_events = [&]() -> uint64_t {
      std::lock_guard<std::mutex> lock(state.mutex);
      return state.peer_auth_events;
    };
    auto pause_observation = [&](uint64_t observed_events) {
      const auto wait = std::min(base::Milliseconds(25), deadline - base::TimeTicks::Now());
      if (!wait.is_positive()) return;
      std::unique_lock<std::mutex> lock(state.mutex);
      state.changed.wait_for(
          lock, std::chrono::microseconds(wait.InMicroseconds()), [&] {
            return state.peer_auth_events != observed_events || state.closed ||
                   state.browser_shutdown_phase != 0 || state.selected != owner;
          });
    };
    DaemonAuthorityReply reply;
    for (;;) {
      if (!current_startup()) return refused(6);
      const auto slice = next_slice();
      if (!slice) return refused(6);
      const uint64_t before_events = read_auth_events();
      // Same operation/body retains the original native nonce. After any send
      // attempt this observes that request; it never repeats the root grant.
      reply = owner->GetBrowserStartupLease(slice);
      if (!current_startup()) return refused(6);
      if (!transient(reply.status)) break;
      pause_observation(before_events);
    }
    if (reply.status != DaemonAuthorityStatus::ready)
      fprintf(stderr, "Aux browser startup lease status=%d bytes=%zu\n",
              static_cast<int>(reply.status), reply.payload.size());
    if (reply.status != DaemonAuthorityStatus::ready || reply.payload.size() != 72) return refused(6);
    uint64_t generation = 0;
    for (size_t i = 0; i < 8; ++i) generation |= static_cast<uint64_t>(reply.payload[i]) << (8*i);
    if (!generation || generation != pulse->generation) return refused(7);
    for (uint32_t role = 1; role <= 2; ++role) {
      auto digest = roots->PathDigest(role);
      if (!std::equal(digest.begin(), digest.end(), reply.payload.begin()+8+32*(role-1))) return refused(8);
    }
    auto current = owner->InspectReadyPulse();
    if (!current || !Fresh(*current) || current->generation != generation || !roots->Revalidate()) return refused(9);
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      if ((state.closed || state.browser_shutdown_phase != 0) || state.selected != owner) return refused(10);
    }
    for (;;) {
      if (!current_startup()) return refused(11);
      const auto slice = next_slice();
      if (!slice) return refused(11);
      const uint64_t before_events = read_auth_events();
      // Retain this exact ready publication across ACK uncertainty. Repeating
      // its nonce-bound ACK is idempotent; a timeout is never acceptance.
      const auto accepted = owner->AcceptAuthorityReply(reply, slice);
      if (!current_startup()) return refused(11);
      if (accepted == DaemonAuthorityStatus::ready) break;
      if (!transient(accepted)) return refused(11);
      pause_observation(before_events);
    }
#if !defined(AUX_BROWSER_ONLY_NATIVE_STARTUP)
    if (!owner->BindBrowserDescendantScope(generation)) return refused(12);
#endif
    admitted_generation = generation;
  }
  auto child = owner->InspectOwnedChild();
  auto after = owner->InspectReadyPulse();
  if (child.closed || child.wrong_process || child.exit_observed_and_reaped || child.exit_ownership_unknown ||
      !after || !Fresh(*after) || after->generation != admitted_generation || !roots->Revalidate()) return refused(13);
  std::lock_guard<std::mutex> lock(state.mutex);
  if ((state.closed || state.browser_shutdown_phase != 0) || state.selected != owner ||
      (state.admitted_browser_roots && state.admitted_browser_roots != roots)) return refused(14);
  state.admitted_browser_roots = std::move(roots);
  state.browser_generation = admitted_generation;
  return true;
}

std::optional<base::CommandLine> PrepareNativeHostPathWriteRestrictions(
    const base::CommandLine& host) {
  auto& state = CurrentState();
  if (getpid() != state.process || host.GetProgram().empty()) return std::nullopt;
  std::shared_ptr<SelectedNativeHome> owner;
  std::shared_ptr<const BrowserPrivateRoots> roots;
  uint64_t generation = 0;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if (state.closed || state.browser_shutdown_phase || state.initializing ||
        !state.selected || !state.admitted_browser_roots || !state.browser_generation)
      return std::nullopt;
    owner = state.selected;
    roots = state.admitted_browser_roots;
    generation = state.browser_generation;
    ++state.active_reads;
  }
  auto finish = +[](State* held) {std::lock_guard<std::mutex> lock(held->mutex);--held->active_reads; held->changed.notify_all();};
  std::unique_ptr<State, decltype(finish)> active(&state, finish);
  if (!roots->Revalidate()) return std::nullopt;
  base::ScopedFD data(roots->DuplicateRevalidatedRoot(1));
  base::ScopedFD cache(roots->DuplicateRevalidatedRoot(2));
  auto data_path = data.is_valid() ? PhysicalPath(data.get()) : std::nullopt;
  auto cache_path = cache.is_valid() ? PhysicalPath(cache.get()) : std::nullopt;
  if (!data_path || !cache_path || *data_path == base::FilePath("/") ||
      *cache_path == base::FilePath("/")) return std::nullopt;
  // Parameters carry paths as data, never executable policy fragments.
  constexpr char kNativeHostPathRestrictions[] = R"aux((version 1)
(allow default)
(deny file-write* (subpath (param "AUX_DATA_ROOT")) (subpath (param "AUX_CACHE_ROOT")))
(deny file-link (subpath (param "AUX_DATA_ROOT")) (subpath (param "AUX_CACHE_ROOT")))
)aux";
  std::string policy(kNativeHostPathRestrictions);
  base::CommandLine wrapped(base::FilePath("/usr/bin/sandbox-exec"));
  auto parameter = [&](const std::string& key, const base::FilePath& path) {
    wrapped.AppendArg("-D");
    wrapped.AppendArg(key + "=" + path.value());
  };
  parameter("AUX_DATA_ROOT", *data_path);
  parameter("AUX_CACHE_ROOT", *cache_path);
  std::set<base::FilePath> ancestors;
  for (auto path : {*data_path, *cache_path}) {
    for (path = path.DirName(); path != path.DirName(); path = path.DirName())
      ancestors.insert(path);
  }
  size_t index = 0;
  for (const auto& path : ancestors) {
    const std::string key = "AUX_PARENT_" + std::to_string(index++);
    parameter(key, path);
    // Prevent a host from moving an ancestor then writing via the new path.
    policy += "(deny file-write-unlink (literal (param \"" + key + "\")))\n";
  }
  wrapped.AppendArg("-p");
  wrapped.AppendArg(policy);
  wrapped.AppendArg("--");
  wrapped.AppendArgPath(host.GetProgram());
  // GetArgs() excludes switches. Keep every original argv entry after the
  // program, including switches and the literal -- separator, in exact order.
  const auto& original_argv = host.argv();
  for (size_t i = 1; i < original_argv.size(); ++i)
    wrapped.AppendArg(original_argv[i]);
  auto pulse = owner->InspectReadyPulse();
  auto child = owner->InspectOwnedChild();
  if (!pulse || !Fresh(*pulse) || pulse->generation != generation || child.closed ||
      child.wrong_process || child.exit_observed_and_reaped || child.exit_ownership_unknown ||
      !roots->Revalidate()) return std::nullopt;
  std::lock_guard<std::mutex> lock(state.mutex);
  if (state.closed || state.browser_shutdown_phase || state.selected != owner ||
      state.admitted_browser_roots != roots || state.browser_generation != generation)
    return std::nullopt;
  return wrapped;
}
namespace {
void AdvanceNativeBrowserShutdown(uint32_t expected) {
  auto& state = CurrentState();
  if (getpid() != state.process) return;
  std::lock_guard<std::mutex> lock(state.mutex);
  const auto thread = base::PlatformThread::CurrentRef();
  if (expected == 1 && !state.browser_shutdown_thread)
    state.browser_shutdown_thread = thread;
  if (!state.browser_shutdown_thread || *state.browser_shutdown_thread != thread ||
      expected != state.browser_shutdown_phase + 1) {
    state.browser_shutdown_uncertain = true;
    // Even an out-of-order first observation closes future admissions.
    if (!state.browser_shutdown_phase) state.browser_shutdown_phase = 1;
    return;
  }
  state.browser_shutdown_phase = expected;
}
}
void BeginNativeBrowserShutdown() {
  aux::features::CloseNativeFeatureIoAdmission();
  AdvanceNativeBrowserShutdown(1);
}
void ObserveNativeBrowserProfileTeardown() { AdvanceNativeBrowserShutdown(2); }
void ObserveNativeBrowserThreadsDestroyed() { AdvanceNativeBrowserShutdown(3); }
void ObserveNativeBrowserProcessDestroyed() { AdvanceNativeBrowserShutdown(4); }
void ObserveNativeBrowserPostShutdownIO() { AdvanceNativeBrowserShutdown(5); }
void ObserveNativeBrowserPartsDestroyed() { AdvanceNativeBrowserShutdown(6); }
BrowserShutdownObservation InspectNativeBrowserShutdown() {
  auto& state = CurrentState();
  if (getpid() != state.process) return {.wrong_process = true};
  std::lock_guard<std::mutex> lock(state.mutex);
  // Later content/service/file writers are not proven drained.
  return {false, state.browser_shutdown_phase != 0,
          state.browser_shutdown_uncertain, state.browser_shutdown_phase,
          state.browser_generation, state.active_reads, state.monitor_running,
          false, aux::features::InspectNativeFeatureWrites()};
}
SelectedStateHomeObservation InspectNativeSelectedOwnedChildForShutdown() {
  auto& state = CurrentState();
  if (getpid() != state.process) return {SelectedStateHomeRoute::wrongProcess};
  std::shared_ptr<SelectedNativeHome> owner;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if (state.initializing || !state.selected) return ObserveLocked(state);
    owner = state.selected;
    ++state.active_reads;
  }
  // Existing sole original-child wait/birth/reap owner. Never close its peer
  // merely because the authenticated shutdown request has been acknowledged.
  auto child = owner->InspectOwnedChild();
  std::lock_guard<std::mutex> lock(state.mutex);
  --state.active_reads; state.changed.notify_all();
  if (state.selected != owner) {
    state.browser_shutdown_uncertain = true;
    return {SelectedStateHomeRoute::unavailable};
  }
  state.child_close = child;
  state.changed.notify_all();
  return ObserveLocked(state);
}
namespace {
bool SignalNativeSelectedOwnedChild(bool force) {
  auto& state = CurrentState();
  if (getpid() != state.process) return false;
  std::shared_ptr<SelectedNativeHome> owner;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if (state.initializing || !state.selected) return false;
    owner = state.selected;
    ++state.active_reads;
  }
  const bool sent = owner->TerminateOwnedChild(force);
  std::lock_guard<std::mutex> lock(state.mutex);
  --state.active_reads; state.changed.notify_all();
  return sent;
}
}  // namespace
bool TerminateNativeSelectedOwnedChildForShutdown() {
  return SignalNativeSelectedOwnedChild(/*force=*/false);
}
bool EndUnresponsiveNativeSelectedOwnedChild(bool force) {
  return SignalNativeSelectedOwnedChild(force);
}
SelectedStateHomeObservation CloseNativeSelectedStateHome() {
  aux::features::CloseNativeFeatureIoAdmission();
  auto& state = CurrentState();
  if (getpid() != state.process) return {SelectedStateHomeRoute::wrongProcess};
  std::shared_ptr<SelectedNativeHome> owner;
  std::unique_ptr<base::Thread> monitor;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.closed = true;
    state.child_lost = false;
    owner = state.selected;
    // Never wait for a protected/resource callback on this close path. Join
    // only after the monitor has left callbacks, never from the monitor itself.
    // Other calls retain explicit pending thread/initialization observations.
    if (state.monitor && !state.monitor_running && !state.initializing &&
        !state.monitor_task_runner->RunsTasksInCurrentSequence()) {
      monitor = std::move(state.monitor);
      state.monitor_task_runner.reset();
    }
  }
  if (owner) {
    // Ends a peer service wait now; the closed transport refuses what it reads.
    owner->WakePeerService();
    auto closed = owner->CloseNativeAdmission();
    std::lock_guard<std::mutex> lock(state.mutex);
    state.child_close = closed;
    state.changed.notify_all();
  }
  if (monitor) monitor->Stop();
  std::lock_guard<std::mutex> lock(state.mutex);
  return ObserveLocked(state);
}
NativeDaemonSignatureReply ObserveNativeSelectedDaemonChallenge(std::string_view encoded_message, bool observe_only) {
  auto message = base::Base64Decode(encoded_message);
  constexpr char prefix[] = "Aux Daemon Auth v1\0";
  constexpr size_t prefix_size = sizeof(prefix) - 1;
  if (!message || message->size() != prefix_size + 32 ||
      !std::equal(std::begin(prefix), std::prev(std::end(prefix)), message->begin()))
    return {DaemonAuthorityStatus::refused, std::nullopt};
  auto reply = CallAuthority(AuthorityOperation::daemonSignature,
      std::span(*message), observe_only);
  if (reply.status != DaemonAuthorityStatus::ready) return {reply.status, std::nullopt};
  auto signature = base::Base64Encode(reply.payload);
  ClearPayload(reply);
  if (signature.empty() || signature.size() > 8192) return {DaemonAuthorityStatus::refused, std::nullopt};
  return {DaemonAuthorityStatus::ready, std::move(signature)};
}
std::optional<std::string> SignNativeSelectedDaemonChallenge(std::string_view encoded_message) {
  auto reply = ObserveNativeSelectedDaemonChallenge(encoded_message);
  return reply.status == DaemonAuthorityStatus::ready ? std::move(reply.signature) : std::nullopt;
}
std::optional<std::string> GetNativeSelectedInstallationPublicKeys() {
  auto reply = CallAuthority(AuthorityOperation::publicKeys, {});
  if (reply.status != DaemonAuthorityStatus::ready) return std::nullopt;
  std::string json(reply.payload.begin(), reply.payload.end());
  ClearPayload(reply);
  return json;
}
std::optional<std::array<uint8_t, 32>> GetNativeSelectedAgentInboxV2MasterKey() {
  // Another request holding the slot is not a missing key: a notification
  // saved now would otherwise be dropped. Retry within a short bound.
  DaemonAuthorityReply reply;
  auto delay = base::Milliseconds(10);
  for (const auto deadline = base::TimeTicks::Now() + base::Seconds(3);;) {
    reply = CallAuthority(AuthorityOperation::inboxKeyV2, {});
    const bool transient = reply.status == DaemonAuthorityStatus::busy ||
                           reply.status == DaemonAuthorityStatus::pending ||
                           reply.status == DaemonAuthorityStatus::timedOut;
    if (!transient || base::TimeTicks::Now() + delay >= deadline) break;
    base::PlatformThread::Sleep(delay);
    delay = std::min(delay * 2, base::Milliseconds(200));
  }
  if (reply.status != DaemonAuthorityStatus::ready || reply.payload.size() != 32) {
    ClearPayload(reply);
    return std::nullopt;
  }
  std::array<uint8_t, 32> key;
  std::copy(reply.payload.begin(), reply.payload.end(), key.begin());
  ClearPayload(reply);
  return key;
}
}  // namespace aux::peer
