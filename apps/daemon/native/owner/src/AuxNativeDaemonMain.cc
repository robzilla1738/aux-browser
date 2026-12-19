// Inactive executable successor. The packaged entry's first refusal is intact.
// a14: records how long each native startup stage takes, and the pulse and
// authority threads drain an autorelease pool per call.
// a16: exits when the browser goes away before Node starts.
// a24: a recorded process that another user's process replaced has exited.
#include "AuxNativeEndpointDelivery.h"
#include "AuxReadyPulse.h"
#include "AuxStateHome.h"
#include "AuxRecordedProcessExit.h"
#include "AuxTaskDescendantObserver.h"
#include "AuxInheritedCrashRegistration.h"
#include "AuxSealedOuterBrowserParent.h"
#include "AuxNativeParentConnectionBridge.h"
#include "AuxFreshColdBootstrapNativeBridge.h"
#include "AuxNativeNodeRunner.h"
#include <CoreFoundation/CoreFoundation.h>
#include <mach-o/dyld.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>
#include <pthread/qos.h>
#include <atomic>
#include <chrono>
#include <optional>
#include <condition_variable>
#include <ctime>
#include <cstdio>
#include <cstring>
#include <climits>
#include <cstdlib>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <libproc.h>
#include <pwd.h>
#include <sys/proc.h>
#include <signal.h>
#include <cerrno>
#include <vector>
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP) && AUX_BROWSER_ONLY_NATIVE_STARTUP
// This private inline touches Environment's actual native immediate queue.
// Match the linked node_base target, not libnode's snapshot-only target.
#if !defined(HAVE_INSPECTOR) || HAVE_INSPECTOR != 1
#error "Aux ordinary shutdown requires the linked node_base Environment layout"
#endif
#include "compile_cache.h"
#include "env-inl.h"
#endif

// These threads are plain std::threads with no run loop, so nothing drains an
// autorelease pool on them. The Swift they call autoreleases Foundation objects
// (JSON, trust evaluation), so each call owns a pool.
extern "C" void* objc_autoreleasePoolPush(void);
extern "C" void objc_autoreleasePoolPop(void*);
class ScopedAutoreleasePool final {
 public:
  ScopedAutoreleasePool() : pool_(objc_autoreleasePoolPush()) {}
  ~ScopedAutoreleasePool() { objc_autoreleasePoolPop(pool_); }
  ScopedAutoreleasePool(const ScopedAutoreleasePool&) = delete;
  ScopedAutoreleasePool& operator=(const ScopedAutoreleasePool&) = delete;
 private:
  void* const pool_;
};

// Native-only actual Swift provider C ABI, not exported to JavaScript.
extern "C" void AuxReleasePreparedFreshRuntimeProvider(uint64_t);
extern "C" int32_t AuxClosePreparedFreshRuntimeCreation(uint64_t);
// Root's strictly sealed embedded-daemon policy/image producer; no caller path.
extern "C" int32_t AuxPrepareSealedNativeDaemonImages(void);
// Native-only hardened compile-cache directory at ~/Library/Caches/dev.aux.daemon-compile-cache/<buildKey>
// (strictly outside browser startup root ~/Library/Caches/Aux); never reads env vars or weakens startup.
extern "C" int32_t AuxCopyNativeDaemonCompileCacheDir(const void* entry_bytes,
                                                      uintptr_t entry_length,
                                                      char** out_path);

namespace {
constexpr uint32_t kPeerTimeoutMs = 2000;
// Reserved before home publication, observed by AuxNativeParentColdLaunch.cc
// only from the original waitable daemon child.
constexpr int kPolicyDowngradeExit = 79;
// The browser treats the home as stale after 10 s without a pulse; three pulses
// still land in each window, at a third of the Swift revalidation cost.
constexpr auto kPulseInterval = std::chrono::seconds(3);
// After peer loss the supplied shutdown closes its servers, but a remaining
// handle (an fs.watch FSEvents source) keeps the loop alive indefinitely, and
// the next launch is refused while this process lives. Bound it with the
// existing fatal Stop.
constexpr auto kPeerLossDeadline = std::chrono::seconds(10);
std::mutex peer_loss_mutex;
std::condition_variable peer_loss_wake;
bool event_loop_returned = false;
std::thread peer_loss_deadline;
// Both deadlines run from the first observed peer loss, so a browser crash
// ends this process about kPeerLossDeadline later, not twice that.
std::optional<std::chrono::steady_clock::time_point> peer_lost_at;
std::chrono::steady_clock::time_point NotePeerLoss() {
  std::lock_guard<std::mutex> lock(peer_loss_mutex);
  if (!peer_lost_at) peer_lost_at = std::chrono::steady_clock::now();
  return *peer_lost_at;
}
// Called only from the pulse and authority threads, which main joins before
// joining the deadline thread.
void ArmPeerLossDeadline(node::Environment* environment) {
  const auto lost = NotePeerLoss();
  std::lock_guard<std::mutex> lock(peer_loss_mutex);
  if (event_loop_returned || peer_loss_deadline.joinable()) return;
  peer_loss_deadline = std::thread([environment, lost] {
    std::unique_lock<std::mutex> wait(peer_loss_mutex);
    // Main sets the flag under this lock before any teardown, so Stop
    // never reaches a released environment.
    if (!peer_loss_wake.wait_until(wait, lost + kPeerLossDeadline, [] { return event_loop_returned; }))
      node::Stop(environment);
  });
}
void EndPeerLossDeadline() {
  {
    std::lock_guard<std::mutex> lock(peer_loss_mutex);
    event_loop_returned = true;
  }
  peer_loss_wake.notify_all();
}
// Peer loss still records a native failure. Give only the existing, actually
// registered SIGTERM listener the opportunity to drain its physical producers.
// No listener/exception retains the fatal Stop behavior; no timeout is clean.
void RequestPeerLossShutdown(node::Environment* environment) {
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP) && AUX_BROWSER_ONLY_NATIVE_STARTUP
  environment->SetImmediateThreadsafe([](node::Environment* actual) {
    if (!actual->can_call_into_js()) {
      node::Stop(actual);
      return;
    }
    auto* isolate = actual->isolate();
    v8::HandleScope handles(isolate);
    v8::Context::Scope context_scope(actual->context());
    v8::TryCatch caught(isolate);
    v8::Local<v8::Value> args[] = {
        v8::String::NewFromUtf8Literal(isolate, "SIGTERM")};
    v8::Local<v8::Value> emitted;
    // EventEmitter.emit is true only if a real listener was invoked. The
    // supplied listener synchronously starts its idempotent shutdown routine.
    if (!node::MakeCallback(isolate, actual->process_object(), "emit", 1, args,
                            {0, 0}).ToLocal(&emitted) || !emitted->IsTrue()) {
      node::Stop(actual);
    }
  });
  ArmPeerLossDeadline(environment);
#else
  node::Stop(environment);
#endif
}

// Startup stage timings, one line per launch, overwritten each time. Finite
// stage names and milliseconds only: no paths, keys or status payloads.
// Written on every exit path too (R8): a refusal names its stage, and a browser
// that gave up still finds how far this process got.
class StageClock {
 public:
  void Mark(const char* stage) {
    std::lock_guard<std::mutex> lock(mutex_);
    MarkLocked(stage);
  }
  // `stage` is always a source literal.
  void WriteRefusal(const char* stage) {
    std::lock_guard<std::mutex> lock(mutex_);
    MarkLocked("at-refusal");
    line_ += std::string(" refused=") + stage;
    WriteLocked();
  }
  void Write() {
    std::lock_guard<std::mutex> lock(mutex_);
    WriteLocked();
  }
 private:
  void MarkLocked(const char* stage) {
    const auto now = std::chrono::steady_clock::now();
    const auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(now - last_).count();
    last_ = now;
    line_ += std::string(line_.empty() ? "" : " ") + stage + "=" + std::to_string(ms);
  }
  void WriteLocked() const {
    // The release daemon's environment has no HOME; take it from the account record.
    const auto home = aux::native::StateHome();
    if (!home) return;
    const std::string folder = *home + "/Library/Logs/Aux";
    const std::string file = folder + "/daemon-startup.log";
    const std::string temp = file + ".tmp";
    const int fd = open(temp.c_str(), O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC | O_NOFOLLOW, 0600);
    if (fd < 0) return;
    const std::string text = line_ + "\n";
    const bool wrote = write(fd, text.data(), text.size()) == static_cast<ssize_t>(text.size());
    close(fd);
    if (!wrote || rename(temp.c_str(), file.c_str()) != 0) unlink(temp.c_str());
  }
  std::mutex mutex_;
  std::chrono::steady_clock::time_point last_ = std::chrono::steady_clock::now();
  std::string line_;
};
// The launch's clock once it exists; refusals before it have nothing to time.
std::atomic<StageClock*> g_stage_clock{nullptr};

// Bounded non-secret lifecycle trail in ~/Library/Logs/Aux/daemon-lifecycle.log
// so an interrupted update/exit is distinguishable from state corruption.
void WriteDaemonLifecycleEvent(const char* event, const char* stage = nullptr,
                               int status = 0, int exit_code = 0) {
  const auto home = aux::native::StateHome();
  if (!home) return;
  const std::string folder = *home + "/Library/Logs/Aux";
  (void)mkdir(folder.c_str(), 0700);
  const std::string file = folder + "/daemon-lifecycle.log";
  const int fd = open(file.c_str(), O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (fd < 0) return;
  struct stat st{};
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_uid != geteuid()) {
    close(fd);
    return;
  }
  if (st.st_size > 65536) {
    (void)ftruncate(fd, 0);
  }
  const time_t now = time(nullptr);
  tm utc{};
  gmtime_r(&now, &utc);
  char stamp[32]{};
  strftime(stamp, sizeof(stamp), "%Y-%m-%dT%H:%M:%SZ", &utc);
  std::string line = std::string(stamp) + " pid=" + std::to_string(getpid()) +
                     " event=" + event;
  if (stage) {
    line += std::string(" stage=") + stage + " status=" + std::to_string(status);
  }
  if (stage || exit_code != 0 || strcmp(event, "shutdown-clean") == 0) {
    line += " exit=" + std::to_string(exit_code);
  }
  line += "\n";
  (void)!write(fd, line.data(), line.size());
  close(fd);
}

int Refuse(const char* stage, int status, int exit_code) {
  // Stage is always a source literal. Never print paths, policy or payloads.
  fprintf(stderr, "Aux native daemon refused at %s (status %d).\n", stage, status);
  if (auto* clock = g_stage_clock.load()) clock->WriteRefusal(stage);
  WriteDaemonLifecycleEvent("refused", stage, status, exit_code);
  return exit_code;
}

// Before Node runs, the pulse and authority threads that notice a lost browser
// don't exist yet. A stage that blocks (a macOS privacy check holding an
// open(2), for one) outlived a browser that gave up at its startup limit, and
// the next launch was refused while this process lived. Leave as a crash
// would; the next launch recovers the same way it does after peer loss.
class StartupParentWatch final {
 public:
  explicit StartupParentWatch(pid_t browser)
      : worker_([this, browser] {
          std::unique_lock<std::mutex> lock(mutex_);
          while (!wake_.wait_for(lock, std::chrono::milliseconds(250), [this] { return done_; })) {
            if (getppid() != browser) {
              Refuse("startup-parent-loss", -1, 75);
              _exit(75);
            }
          }
        }) {}
  ~StartupParentWatch() { Stop(); }
  void Stop() {
    {
      std::lock_guard<std::mutex> lock(mutex_);
      done_ = true;
    }
    wake_.notify_all();
    if (worker_.joinable()) worker_.join();
  }
 private:
  std::mutex mutex_;
  std::condition_variable wake_;
  bool done_ = false;
  std::thread worker_;
};

// Closes `handle`, retrying while the close reports it still settling (1), for
// at most ten seconds. Exit must never wait forever on a close that can't
// finish (NC-31).
bool CloseWithin(int32_t (*close)(uint64_t), uint64_t handle) {
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(10);
  int32_t closed = close(handle);
  while (closed == 1 && std::chrono::steady_clock::now() < deadline) {
    std::this_thread::sleep_for(std::chrono::milliseconds(250));
    closed = close(handle);
  }
  return closed == 0;
}

struct NativeLifetime {
  const pid_t process = getpid();
  uint64_t parent = 0;
  uint64_t service = 0;
  uint64_t provider = 0;
  int home_fd = -1;
  ~NativeLifetime() {
    if (getpid() != process) return; // Never touch inherited native registries.
    if (parent) {
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP) && AUX_BROWSER_ONLY_NATIVE_STARTUP
      // A browser-startup grant is NOT an ES CLEAN receipt. Keep its exact
      // registry-owned graph until physical process exit if still pending.
      if (AuxClosePreparedDaemonAuthorityServer(parent) != 0) return;
#else
      if (!CloseWithin(&AuxClosePreparedDaemonAuthorityServer, parent)) return;
#endif
    }
    if (provider) {
      // Pending (1) settles; an error (2, negative) never does (NC-31). Either
      // way, an open creation keeps its graph until physical process exit.
      if (!CloseWithin(&AuxClosePreparedFreshRuntimeCreation, provider)) return;
      AuxReleasePreparedFreshRuntimeProvider(provider);
    }
    if (service) AuxReleaseAuthenticatedFreshColdBootstrap(service);
    if (parent) AuxReleaseNativeParentConnection(parent);
    if (home_fd >= 0) close(home_fd);
  }
};

// Only from the actual ready service FD. Environment strings select no owner.
bool InstallReadyHomeEnvironment(NativeLifetime& lifetime) {
  int32_t descriptor = -1;
  if (AuxCopyAuthenticatedFreshColdHomeDescriptor(lifetime.service, &descriptor) != 0 ||
      descriptor < 0) return false;
  lifetime.home_fd = descriptor;
  struct stat before{}, current{};
  char path[PATH_MAX]{};
  if (fstat(descriptor, &before) != 0 || !S_ISDIR(before.st_mode) ||
      before.st_uid != geteuid() || (before.st_mode & 07777) != 0700 ||
      fcntl(descriptor, F_GETPATH, path) != 0 || path[0] != '/' ||
      lstat(path, &current) != 0 || current.st_dev != before.st_dev ||
      current.st_ino != before.st_ino) return false;
  const std::string runtime = std::string(path) + "/runtime";
  return setenv("AUX_HOME", path, 1) == 0 &&
         setenv("AUX_AGENT_RUNTIME_DIR", runtime.c_str(), 1) == 0;
}

std::string FilePath(const char* resource_url) {
  auto url = CFURLCreateWithBytes(kCFAllocatorDefault,
      reinterpret_cast<const UInt8*>(resource_url), strlen(resource_url),
      kCFStringEncodingUTF8, nullptr);
  if (!url) return {};
  UInt8 buffer[PATH_MAX]{};
  const bool valid = CFURLGetFileSystemRepresentation(url, true, buffer, sizeof(buffer));
  CFRelease(url);
  return valid ? reinterpret_cast<const char*>(buffer) : std::string();
}

// The native server is available before JS and owns its real backend through
// thread exit and actual close. No health result or JS value publishes it.
class AuthorityLoop final {
 public:
  explicit AuthorityLoop(NativeLifetime& lifetime) : lifetime_(lifetime) {
    worker_ = std::thread([this] {
      while (!stop_.load()) {
        const auto status = [this] {
          ScopedAutoreleasePool pool;
          return AuxServicePreparedDaemonAuthorityServer(lifetime_.parent, kPeerTimeoutMs);
        }();
        if (stop_.load()) return;
        if (status == 0 || status == 1) continue;
        node::Environment* environment = nullptr;
        {
          std::lock_guard<std::mutex> lock(mutex_);
          if (stop_.load()) return;
          failure_.store(status);
          environment = environment_;
        }
        // Main joins this thread before freeing setup; no lock crosses Stop.
        if (environment) RequestPeerLossShutdown(environment);
        return;
      }
    });
  }
  ~AuthorityLoop() { StopAndDrain(); }
  int32_t failure() const { return failure_.load(); }
  void RequestStop() {
    std::lock_guard<std::mutex> lock(mutex_);
    stop_.store(true);
  }
  void AttachActualEnvironment(node::Environment* environment) {
    {
      std::lock_guard<std::mutex> lock(mutex_);
      environment_ = environment;
    }
    if (failure_.load() != 0) node::Stop(environment);
  }
  void StopAndDrain() {
    RequestStop();
    // Close native admission before waiting; no timeout is successful drain.
    auto status = AuxClosePreparedDaemonAuthorityServer(lifetime_.parent);
    if (worker_.joinable()) worker_.join();
#if !defined(AUX_BROWSER_ONLY_NATIVE_STARTUP) || !AUX_BROWSER_ONLY_NATIVE_STARTUP
    // Bounded (NC-31): an unsettled server stays open until process exit.
    if (status == 1) CloseWithin(&AuxClosePreparedDaemonAuthorityServer, lifetime_.parent);
#else
    // Own server work has physically joined. Pending browser grant state
    // remains in the native registry; this branch never emits CLEAN or
    // claims all-browser-writer drain. NativeLifetime retains it to exit.
    (void)status;
#endif
    std::lock_guard<std::mutex> lock(mutex_);
    environment_ = nullptr;
  }
 private:
  NativeLifetime& lifetime_;
  std::atomic<bool> stop_{false};
  std::atomic<int32_t> failure_{0};
  std::mutex mutex_;
  node::Environment* environment_ = nullptr;
  std::thread worker_;
};

}  // namespace

// Private native observations for the ordinary-only root record. No source,
// path, Profile, rights or caller-selected current process is accepted.
extern "C" int32_t AuxCopyOrdinaryBrowserParentLifetime(
    int32_t* pid, uint64_t* seconds, uint64_t* microseconds) {
  if (!pid || !seconds || !microseconds) return -1;
  *pid = -1; *seconds = 0; *microseconds = 0;
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP) && AUX_BROWSER_ONLY_NATIVE_STARTUP
  const pid_t parent = getppid();
  proc_bsdinfo first{}, second{};
  if (parent <= 1 ||
      proc_pidinfo(parent, PROC_PIDTBSDINFO, 0, &first, sizeof(first)) != sizeof(first) ||
      first.pbi_pid != static_cast<uint32_t>(parent) || first.pbi_uid != geteuid() ||
      !first.pbi_start_tvsec || first.pbi_start_tvusec >= 1'000'000 ||
      getppid() != parent ||
      proc_pidinfo(parent, PROC_PIDTBSDINFO, 0, &second, sizeof(second)) != sizeof(second) ||
      second.pbi_start_tvsec != first.pbi_start_tvsec ||
      second.pbi_start_tvusec != first.pbi_start_tvusec || getppid() != parent) return -1;
  *pid = parent; *seconds = first.pbi_start_tvsec; *microseconds = first.pbi_start_tvusec;
  return 0;
#else
  return -1;
#endif
}
extern "C" int32_t AuxOrdinaryPriorBrowserHasExited(
    int32_t pid, uint64_t seconds, uint64_t microseconds) {
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP) && AUX_BROWSER_ONLY_NATIVE_STARTUP
  return AuxRecordedProcessHasExited(pid, seconds, microseconds);
#else
  return -1;
#endif
}

int main(int argc, char** argv) {
  // No argument carries policy, source bytes, provider or a selected home.
  if (argc != 1 || !argv || !argv[0]) return Refuse("arguments", -1, 64);
  // The launching browser; a different parent later means it is gone.
  const pid_t browser = getppid();
  const int crash_registration = AuxCaptureInheritedCrashRegistration();
  if (crash_registration != 0)
    return Refuse("inherited-crash-registration", crash_registration, 78);
#if !defined(AUX_BROWSER_ONLY_NATIVE_STARTUP) || !AUX_BROWSER_ONLY_NATIVE_STARTUP
  // Supervised mode still requires actual descendant admission before user code.
  const int descendants = aux::descendants::InitializeAtFreshDaemonEntry();
  if (descendants != 0) return Refuse("task-supervision", descendants, 78);
#endif
  // Browser-only mode never initializes ES and cannot launch supervised work.
  // Parent, sealed image, fresh installation and selected-home checks below
  // remain mandatory. No environment or argv value can enable task rights.
  // A background launch is still user-requested startup. Restore normal QoS
  // once native initialization finishes; do not promote background Node work.
  pthread_set_qos_class_self_np(QOS_CLASS_USER_INITIATED, 0);
  StartupParentWatch startup_watch(browser);
  // Static, so the startup watch's thread can never reach a destroyed clock.
  static StageClock clock;
  g_stage_clock.store(&clock);
  NativeLifetime lifetime;
  const mach_port_t endpoint = AuxTakeNativeParentEndpointForBootstrap();
  if (endpoint == MACH_PORT_NULL) return Refuse("rendezvous", -1, 78);
  // Endpoint ownership is transferred on every path, including preload failure.
  const auto images_status = AuxPrepareSealedNativeDaemonImages();
  if (images_status != 0) {
    mach_port_deallocate(mach_task_self(), endpoint);
    return Refuse("images", images_status, 78);
  }
  clock.Mark("images");
  const auto parent_status = AuxCreateSealedOuterBrowserParentConnection(endpoint, &lifetime.parent);
  if (parent_status != 0 || !lifetime.parent) return Refuse("parent", parent_status, 78);
  clock.Mark("parent");
  const auto bootstrap_status = AuxCreateAuthenticatedFreshColdBootstrap(lifetime.parent, &lifetime.service);
  if (bootstrap_status == AUX_FRESH_BOOTSTRAP_POLICY_DOWNGRADE)
    return Refuse("policy-downgrade", bootstrap_status, kPolicyDowngradeExit);
  if (bootstrap_status != 0 || !lifetime.service) return Refuse("bootstrap", bootstrap_status, 78);
  clock.Mark("bootstrap");
  for (;;) {
    const auto phase = AuxAdvanceAuthenticatedFreshColdBootstrap(lifetime.service,
                                                               &lifetime.provider);
    if (phase == 0 && lifetime.provider) break;
    if (phase == AUX_FRESH_BOOTSTRAP_POLICY_DOWNGRADE)
      return Refuse("policy-downgrade", phase, kPolicyDowngradeExit);
    // Advance again only for actual synchronous progress. Ambiguous/Add-lost,
    // busy/blocked/guard-stopped results are never converted to fresh retries.
    if (phase != 1) return Refuse("readiness", phase, 75);
  }
  clock.Mark("readiness");
  if (!InstallReadyHomeEnvironment(lifetime)) return Refuse("ready-home", -1, 78);
  const auto export_status = AuxSendAuthenticatedFreshColdHome(lifetime.parent, lifetime.service,
                                                             kPeerTimeoutMs);
  if (export_status != 0) return Refuse("home-export", export_status, 75);
  clock.Mark("home-export");
  const auto authority_status = AuxStartPreparedDaemonAuthorityServer(
      lifetime.parent, lifetime.provider, kPeerTimeoutMs);
  if (authority_status != 0) return Refuse("authority-registration", authority_status, 75);
  clock.Mark("authority");
  AuthorityLoop authority(lifetime);

  void* source = nullptr;
  uintptr_t source_length = 0;
  char* resource_url = nullptr;
  const auto entry_status = AuxCopySealedNativeDaemonEntry(&source, &source_length, &resource_url);
  if (entry_status != 0 || !source || !source_length || !resource_url) {
    free(source);
    free(resource_url);
    return Refuse("entry", entry_status, 78);
  }
  // ModuleData stores borrowed string_views. Keep both native buffers
  // alive through LoadEnvironment, the event loop and environment teardown.
  const std::unique_ptr<void, decltype(&free)> entry_source(source, &free);
  const std::unique_ptr<char, decltype(&free)> entry_resource_url(resource_url, &free);
  node::ModuleData entry;
  entry.set_source({static_cast<const char*>(entry_source.get()), source_length});
  entry.set_format(node::ModuleFormat::kModule);
  entry.set_resource_name(entry_resource_url.get());
  const auto script_path = FilePath(entry_resource_url.get());
  if (script_path.empty()) return Refuse("entry-url", -1, 78);
  clock.Mark("entry");

  // Preserve supplied Node signal/default OpenSSL/stdio behavior and the exact
  // daemon launch flags. NODE_OPTIONS cannot inject code into this native path.
  // Cap V8 young-generation semi-space at 4 MiB (M3D: -12.6 MB post-RPC
  // phys_footprint with faster RPC p50; 2 MiB regressed RPC latency).
  if (authority.failure()) return Refuse("authority-server", authority.failure(), 75);
  auto initialized = node::InitializeOncePerProcess(
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP) && AUX_BROWSER_ONLY_NATIVE_STARTUP
      {argv[0], "--disable-sigusr1", "--use-system-ca", "--no-addons",
       "--max-semi-space-size=4", script_path},
#else
      {argv[0], "--disable-sigusr1", "--use-system-ca",
       "--max-semi-space-size=4", script_path},
#endif
      {node::ProcessInitializationFlags::kDisableNodeOptionsEnv});
  if (initialized->early_return()) {
    const int result = initialized->exit_code();
    authority.StopAndDrain();
    node::TearDownOncePerProcess();
    return Refuse("Node-process", result, result);
  }
  // Use Node 26.5.0's already-linked built-in startup snapshot (node_snapshot.o)
  // so every launch skips InitializePrimordials and RunBootstrapping(). Declare
  // strictly before `setup` so it outlives setup.reset() and TearDownOncePerProcess().
  auto snapshot = node::EmbedderSnapshotData::BuiltinSnapshotData();
  if (!snapshot) {
    authority.StopAndDrain();
    node::TearDownOncePerProcess();
    return Refuse("Node-snapshot", 1, 1);
  }
  std::vector<std::string> errors;
  auto setup = node::CommonEnvironmentSetup::CreateFromSnapshot(
      initialized->platform(), &errors, snapshot.get(),
      initialized->args(), initialized->exec_args());
  if (!setup) {
    authority.StopAndDrain();
    node::TearDownOncePerProcess();
    return Refuse("Node-environment", 1, 1);
  }
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP) && AUX_BROWSER_ONLY_NATIVE_STARTUP
  // Enable V8 on-disk compile cache directly on this Environment without
  // touching environ (so spawned child processes never inherit NODE_COMPILE_CACHE).
  // Any directory-hardening failure skips caching gracefully without refusing startup.
  {
    char* compile_cache_raw = nullptr;
    if (AuxCopyNativeDaemonCompileCacheDir(entry_source.get(), source_length,
                                           &compile_cache_raw) == 0 &&
        compile_cache_raw != nullptr) {
      const std::unique_ptr<char, decltype(&free)> compile_cache_dir(
          compile_cache_raw, &free);
      auto* isolate = setup->isolate();
      v8::Locker locker(isolate);
      v8::Isolate::Scope isolate_scope(isolate);
      v8::HandleScope handle_scope(isolate);
      v8::Context::Scope context_scope(setup->context());
      const auto cache_result = setup->env()->EnableCompileCache(
          compile_cache_dir.get(), node::EnableOption::DEFAULT);
      if (cache_result.status == node::CompileCacheEnableStatus::ENABLED &&
          setup->env()->compile_cache_handler() != nullptr) {
        const std::string tag_dir(setup->env()->compile_cache_handler()->cache_dir());
        const int tag_fd = open(tag_dir.c_str(),
                                O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
        if (tag_fd >= 0) {
          (void)fchmod(tag_fd, 0700);
          close(tag_fd);
        }
      }
    }
  }
#endif
  clock.Mark("node");
  pthread_set_qos_class_self_np(QOS_CLASS_DEFAULT, 0);
  clock.Write();
  WriteDaemonLifecycleEvent("native-ready");
  authority.AttachActualEnvironment(setup->env());
  auto host = std::make_shared<AuxDevelopmentWorkerHost>(lifetime.provider, setup->env());
  AuxNativeEnvironmentPreload preload(host, setup->env());
  // This thread authenticates/re-exports only the actual ready service. A v1
  // heartbeat is never substituted for current provider/home readiness.
  AuxReadyPulseLoop pulse(
      kPulseInterval,
      [&lifetime] {
        ScopedAutoreleasePool pool;
        return AuxSendAuthenticatedFreshColdHome(lifetime.parent, lifetime.service,
                                                 kPeerTimeoutMs);
      },
      [env = setup->env()](int32_t status) {
        fprintf(stderr, "Aux ready pulse refused: status %d\n", status);
        // Setup remains alive until this thread and actual native work join.
        RequestPeerLossShutdown(env);
      },
      [&lifetime] {
        ScopedAutoreleasePool pool;
        (void)AuxNotifyNativeParentHttpReady(lifetime.parent, kPeerTimeoutMs);
      });
  host->SetHttpReadyNotifier([&pulse] { pulse.SignalHttpReady(); });
  startup_watch.Stop();
  const auto result = RunAuxNativeNodeEnvironment(*setup, entry, preload, [&] {
    host->SetHttpReadyNotifier({});
    EndPeerLossDeadline();
    pulse.RequestStop();
    authority.RequestStop();
  });
  host->SetHttpReadyNotifier({});
  EndPeerLossDeadline();
  pulse.StopAndJoin();
  authority.StopAndDrain();
  if (peer_loss_deadline.joinable()) peer_loss_deadline.join();
  // Retain every actual object while drain is unresolved; no V8 disposal from
  // a timeout, missing callback or an untracked image. No readmission/reset.
  auto drain = result.native_drain;
  if (pulse.failed() || authority.failure()) NotePeerLoss();
  while (drain != AuxDevelopmentWorkerDrain::drained) {
    // Browser grant retirement stays pending until a browser peer proves
    // teardown, which a lost peer never does. The pulse and authority threads
    // have stopped, so watch the browser itself: once it is gone, this process
    // is reparented. End it without disposal or a clean claim; the next launch
    // recovers it.
    if (getppid() != browser) NotePeerLoss();
    const auto lost = [] {
      std::lock_guard<std::mutex> lock(peer_loss_mutex);
      return peer_lost_at;
    }();
    if (lost && std::chrono::steady_clock::now() - *lost >= kPeerLossDeadline) {
      Refuse("parent-loss-drain", static_cast<int>(drain), 75);
      _exit(75);
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(250));
    drain = preload.CloseAndDrain();
  }
  const auto disposition = AuxClassifyDaemonExit(
      authority.failure(), pulse.failed(), result.entry_loaded, result.exit_code);
  if (disposition.stage) {
    Refuse(disposition.stage, disposition.status, disposition.exit_code);
  } else {
    WriteDaemonLifecycleEvent(disposition.event, nullptr, 0, disposition.exit_code);
  }
  setup.reset();
  node::TearDownOncePerProcess();
  return disposition.exit_code;
}

// Actual stopped direct child of the authenticated browser parent only.
extern "C" int32_t AuxNativeHostCopyStoppedBrowserChildLifetime(
    int32_t pid,uint64_t* seconds,uint64_t* microseconds) {
  if(!seconds||!microseconds)return -1;
  *seconds=0;*microseconds=0;
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP) && AUX_BROWSER_ONLY_NATIVE_STARTUP
  int32_t parent=-1;uint64_t parent_seconds=0,parent_micros=0;
  if(AuxCopyOrdinaryBrowserParentLifetime(&parent,&parent_seconds,&parent_micros)!=0)return -1;
  proc_bsdinfo first{},second{};
  if(pid<=1||proc_pidinfo(pid,PROC_PIDTBSDINFO,0,&first,sizeof(first))!=sizeof(first)||
      proc_pidinfo(pid,PROC_PIDTBSDINFO,0,&second,sizeof(second))!=sizeof(second)||
      first.pbi_pid!=uint32_t(pid)||second.pbi_pid!=first.pbi_pid||
      first.pbi_ppid!=uint32_t(parent)||second.pbi_ppid!=first.pbi_ppid||
      first.pbi_status!=SSTOP||second.pbi_status!=SSTOP||!first.pbi_start_tvsec||
      first.pbi_start_tvusec>=1'000'000||second.pbi_start_tvsec!=first.pbi_start_tvsec||
      second.pbi_start_tvusec!=first.pbi_start_tvusec||getppid()!=parent)return -1;
  int32_t checked=-1;uint64_t checked_seconds=0,checked_micros=0;
  if(AuxCopyOrdinaryBrowserParentLifetime(&checked,&checked_seconds,&checked_micros)!=0||
      checked!=parent||checked_seconds!=parent_seconds||checked_micros!=parent_micros)return -1;
  *seconds=first.pbi_start_tvsec;*microseconds=first.pbi_start_tvusec;return 0;
#else
  return -1;
#endif
}
