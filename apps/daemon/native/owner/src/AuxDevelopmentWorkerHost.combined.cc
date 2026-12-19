#include "AuxDevelopmentWorkerHost.h"
#include "AuxBenignAcl.h"
#include "AuxAccountMemoryHelper.h"
#include "AuxAccountComputerUseHelper.h"
#include "AuxSelectedAccountScope.h"
#include <thread>
#include <chrono>
void AuxRequestAccountComputerUseStopForWorker(const void*) noexcept;
#include "AuxTaskDescendantObserver.h"
#include "AuxWorkerDrain.h"
#include "AuxExecPrivateParent.h"
#include "AuxNativeExecReservation.h"
#include <fcntl.h>
#include <sys/stat.h>
#include <sys/acl.h>
#include <cstdlib>
#include <signal.h>
#include "AuxBrowserRootBridge.h"
#include "AuxStorageRootsBridge.h"
#include <array>
#include <cstring>
#include "AuxNativePtyReservation.h"
#include "AuxAuthenticatedPtyHelper.h"
#include "AuxLoadedPdfLifetime.h"
#include "AuxLoadedUtilityLifetime.h"
#include "aux-owned-napi-adapter.h"
#include "aux-owned-command-dispatcher.h"
#include <node.h>
#include <filesystem>
#include <utility>
#include <mach-o/dyld.h>
#include <uv.h>
#include <unistd.h>
#include <pthread.h>
#include <sys/wait.h>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>
#include <new>
#include <limits>
#include <algorithm>
#include <atomic>
#include <functional>
#include <iterator>
#include <CommonCrypto/CommonDigest.h>
#include <dirent.h>
#include <sys/file.h>
#include <limits.h>
#include <time.h>
#include <stdio.h>
#include <stdexcept>
#include <sys/xattr.h>
#include <string_view>
#include <dns_sd.h>
#include <arpa/inet.h>
#include <dispatch/dispatch.h>
#include "AuxRuntimePublicationBridge.h"


// Provided only by the actual Owner -> retained cold guard/parent root bridge.
// Native finite roles; no JS path, PID, profile selector or FD enters this ABI.
extern "C" int32_t AuxRetainPreparedFreshRuntimeProvider(uint64_t);
extern "C" void AuxReleasePreparedFreshRuntimeProvider(uint64_t);
extern "C" int32_t AuxClosePreparedFreshRuntimeCreation(uint64_t);
extern "C" int32_t AuxCreatePreparedFreshRuntimeOwner(uint64_t, uint64_t*, void**);
extern "C" void AuxReleaseSignedDevelopmentOwner(void*);
extern "C" int32_t AuxCloseDevelopmentOwnerOSAdmission(void*);
extern "C" int32_t AuxCompleteDevelopmentOwnerBrowserCleanShutdown(void*);

namespace {
// Captured at image initialization, not a lazy singleton in a fork child.
// Inspect before any host mutex or V8 API; inherited locks may be held forever.
const pid_t kHostProcess = getpid();
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP) && AUX_BROWSER_ONLY_NATIVE_STARTUP
constexpr bool kBrowserOnlyNativeStartup = true;
#else
constexpr bool kBrowserOnlyNativeStartup = false;
#endif
napi_value RefuseSupervisedTaskBinding(napi_env env, napi_callback_info) {
  napi_throw_error(env, "AUX_SUPERVISED_TASKS_DISABLED",
      "Supervised task execution is disabled in this browser build");
  return nullptr;
}

struct Owner {
  const uint64_t handle;
  void* const retained;
  Owner(uint64_t h, void* r) : handle(h), retained(r) {}
  ~Owner() { AuxReleaseSignedDevelopmentOwner(retained); }
};
struct RuntimeScope;
struct ExecBrowserRoots;
struct Worker;
void CloseChatGPTCredentialLocks(Worker*) noexcept;
AuxDevelopmentWorkerDrain AuxCloseSelectedBuiltinsForWorker(const void*) noexcept;
bool CloseFixedOutputs(Worker*,bool,bool);
struct HostCleanObservation {
  std::mutex mutex;
  bool admission_closed = false;
  bool factory_settled = false;
  bool images_settled = false;
  bool unknown = false;
};
struct Worker {
  const uint64_t generation;
  const pid_t process;
  node::Environment* const environment;
  v8::Isolate* const isolate;
  uv_loop_t* const loop;
  const pthread_t thread;
  std::mutex mutex;
  std::shared_ptr<Owner> owner;
  // Independent from the command owner: environment cleanup may retire that
  // owner before explicit process-PDF host closure.
  std::shared_ptr<AuxLoadedPdfLifetime> pdf;
  std::shared_ptr<AuxLoadedUtilityLifetime> utility;
  // Native producer reservations, never JS identities. A successful spawn
  // establishes only direct-child custody: descendants remain unknown.
  size_t pty_pending = 0;
  size_t pty_direct = 0;
  size_t pty_unknown = 0;
  bool pty_descendants_unknown = false;
  size_t pty_descendant_pending = 0;
  size_t exec_pending = 0;
  size_t exec_direct = 0;
  size_t exec_unknown = 0;
  bool exec_descendants_unknown = false;
  size_t exec_descendant_pending = 0;
  std::shared_ptr<ExecBrowserRoots> provider_roots;
  size_t broker_pending = 0;
  bool broker_untracked = false;
  size_t runtime_scope_pending = 0;
  bool runtime_scope_unknown = false;
  bool ordinary_main_service = false;
  bool broker_closed = false;
  bool terminal = false;
  bool initializing = true;
  bool retiring = false;
  AuxDevelopmentWorkerDrain retirement_failure = AuxDevelopmentWorkerDrain::drained;
  bool pdf_close_requested = false;
  bool pdf_close_unresolved = false;
  bool utility_close_requested = false;
  bool utility_close_unresolved = false;
  bool cleanup_completed = false;
  bool environment_detached = false;
  bool main_loop_returned = false;
  Worker(uint64_t g, node::Environment* e, v8::Isolate* i, uv_loop_t* l)
      : generation(g), process(getpid()), environment(e), isolate(i), loop(l), thread(pthread_self()) {}
  AuxDevelopmentWorkerDrain Close(bool close_process_images = false) noexcept {
    // Inspect before inherited mutexes or runtime APIs, including cleanup calls.
    if (getpid() != process) return AuxDevelopmentWorkerDrain::wrongProcess;
    auto observed = AuxDevelopmentWorkerDrain::drained;
    try {
      return CloseAttempt(close_process_images, observed);
    } catch (...) {
      // Image census/quarantine allocation can fail after admission was closed.
      // Keep the exact Owner in the native registry; neither destructor failure
      // nor retry can reinterpret this interrupted retirement as completion.
      std::lock_guard<std::mutex> lock(mutex);
      terminal = true;
      retiring = false;
      retirement_failure = AuxMergeWorkerDrain(retirement_failure,
          AuxMergeWorkerDrain(observed, AuxDevelopmentWorkerDrain::untracked));
      return retirement_failure;
    }
  }
  AuxDevelopmentWorkerDrain CloseAttempt(bool close_process_images,
                                        AuxDevelopmentWorkerDrain& result) {
    std::shared_ptr<Owner> captured;
    std::shared_ptr<AuxLoadedPdfLifetime> captured_pdf;
    std::shared_ptr<AuxLoadedUtilityLifetime> captured_utility;
    bool close_pdf = false;
    bool close_utility = false;
    {
      std::lock_guard<std::mutex> lock(mutex);
      terminal = true;
      broker_closed = true;
      if (close_process_images) { pdf_close_requested = true; pdf_close_unresolved = true; utility_close_requested = true; utility_close_unresolved = true; }
      close_pdf = pdf_close_requested;
      close_utility = utility_close_requested;
      if (retiring) return AuxMergeWorkerDrain(
          retirement_failure, AuxDevelopmentWorkerDrain::pending);
      if (!owner && initializing) return AuxDevelopmentWorkerDrain::pending;
      captured = owner;
      captured_pdf = pdf;
      captured_utility = utility;
      if (!captured && !captured_pdf && !captured_utility) {
        pdf_close_unresolved = false; // No successfully captured/owned image.
        utility_close_unresolved = false;
        return retirement_failure;
      }
      retiring = true;
    }
    CloseChatGPTCredentialLocks(this);
    const auto memory_drain=AuxMergeWorkerDrain(AuxCloseAccountMemoryProcessesForWorker(this),AuxCloseAccountComputerUseProcessesForWorker(this));
    const auto selected_drain=AuxCloseSelectedBuiltinsForWorker(this);
    // No host/worker lock crosses native retirement, OS drain or owner release.
    // A concurrent/reentrant close observes pending instead of deadlocking.
    int32_t status = captured ? AuxNativeContextRetire(captured->handle) : 0;
    result = memory_drain;
    result = AuxMergeWorkerDrain(result,selected_drain);
    if (status == -2) result = AuxMergeWorkerDrain(result,AuxDevelopmentWorkerDrain::reentrant);
    else if (status == -3) result = AuxMergeWorkerDrain(result,AuxDevelopmentWorkerDrain::untracked);
    else if (status == -4) result = AuxMergeWorkerDrain(result,AuxDevelopmentWorkerDrain::wrongProcess);
    else if (status != 0 && status != -1) result = AuxMergeWorkerDrain(result,AuxDevelopmentWorkerDrain::pending);
    if (captured && (status == 0 || status == -1 || status == -3)) {
      const int32_t os = AuxCloseDevelopmentOwnerOSAdmission(captured->retained);
      if (os == 2) result = AuxMergeWorkerDrain(result, AuxDevelopmentWorkerDrain::untracked);
      else if (os != 0) result = AuxMergeWorkerDrain(result, AuxDevelopmentWorkerDrain::pending);
    }
    // Only explicit host close initiates process-image-wide PDF closure.
    // Per-environment cleanup merely observes an already-started closure and
    // retains the same owner if its PDF image remains pending/untracked.
    auto pdf_status = !captured_pdf ? std::optional<AuxPdfHostDrain>() : close_pdf
        ? std::optional(captured_pdf->CloseAndDrain())
        : captured_pdf->InspectIfClosureStarted();
    if (pdf_status) result = AuxMergeWorkerDrain(result, AuxWorkerDrainFromPdf(*pdf_status));
    auto utility_status = !captured_utility ? std::optional<AuxUtilityHostDrain>() : close_utility
        ? std::optional(captured_utility->CloseAndDrain())
        : captured_utility->InspectIfClosureStarted();
    if (utility_status) result = AuxMergeWorkerDrain(result, AuxWorkerDrainFromUtility(*utility_status));
    if(!CloseFixedOutputs(this,pdf_status==AuxPdfHostDrain::drained||pdf_status==AuxPdfHostDrain::notPresent,
        utility_status==AuxUtilityHostDrain::drained||utility_status==AuxUtilityHostDrain::notPresent))
      result=AuxMergeWorkerDrain(result,AuxDevelopmentWorkerDrain::pending);
    {
      std::lock_guard<std::mutex> lock(mutex);
      retiring = false;
      // Explicit host close may have raced an already-running environment
      // cleanup. That cleanup did not initiate PDF closure; retain the worker
      // until the requested image drain is actually consumed, even if owner
      // was previously retired and the host itself has now been destroyed.
      if (close_pdf && (pdf_status == AuxPdfHostDrain::drained ||
                        pdf_status == AuxPdfHostDrain::notPresent || !captured_pdf))
        pdf_close_unresolved = false;
      if (!close_pdf && pdf_close_requested && result == AuxDevelopmentWorkerDrain::drained)
        result = AuxDevelopmentWorkerDrain::pending;
      if (close_utility && (utility_status == AuxUtilityHostDrain::drained ||
                            utility_status == AuxUtilityHostDrain::notPresent || !captured_utility))
        utility_close_unresolved = false;
      if (!close_utility && utility_close_requested && result == AuxDevelopmentWorkerDrain::drained)
        result = AuxDevelopmentWorkerDrain::pending;
      // PDF/utility drain cannot certify PTY closure. Close admission first,
      // then retain the authenticated Owner through all reservations, including
      // reentrant close during a producer's JS property/conversion callbacks.
      result = AuxMergeWorkerDrain(result, retirement_failure);
      if (pty_unknown || pty_descendants_unknown || exec_unknown || exec_descendants_unknown || broker_untracked || runtime_scope_unknown) {
        result = AuxMergeWorkerDrain(result, AuxDevelopmentWorkerDrain::untracked);
      } else if ((pty_pending || pty_direct || pty_descendant_pending || exec_pending || exec_direct || exec_descendant_pending || broker_pending || runtime_scope_pending) && result == AuxDevelopmentWorkerDrain::drained) {
        result = AuxDevelopmentWorkerDrain::pending;
      }
      if (result == AuxDevelopmentWorkerDrain::drained) {
        // In-flight factory/attachment is not drained, even if the current
        // handle is already retired. Keep ownership until it unwinds.
        if (initializing) result = AuxDevelopmentWorkerDrain::pending;
        else owner.reset(); // captured retains it until after this lock exits.
      }
    }
    return result;
  }
  bool CanContinue() {
    std::lock_guard<std::mutex> lock(mutex);
    return !terminal;
  }

};
struct PtyHelper {
  void* capability = nullptr;
  ~PtyHelper() { if (capability) AuxAuthenticatedPtyHelperRelease(capability); }
};
enum class PtyPhase { pending, direct, unknown, settled, failed };
struct PtyReservation {
  std::shared_ptr<RuntimeScope> runtime_scope;
  aux::descendants::Ticket descendant_cohort;
  bool descendant_counted = false;
  bool descendant_completed = false;
  std::shared_ptr<Worker> worker;
  std::shared_ptr<Owner> owner;
  std::shared_ptr<PtyHelper> helper; // released after native creation or proven failure
  const pid_t process = getpid();
  PtyPhase phase = PtyPhase::pending; // Worker mutex protects mutable state.
  pid_t child = -1;
};
// Browser directories are retained as real native FD capabilities until the
// successful syscall or proven no-child failure. Their names are only policy
// inputs; the actual retained Owner/generation remains the admission authority.
struct ExecBrowserRoots {
  int fds[2] = {-1, -1};
  struct stat identities[2]{};
  uint64_t transport_generation = 0;
  AuxExecNativeDeniedRoots denied{};
  ~ExecBrowserRoots() { for (int fd : fds) if (fd >= 0) close(fd); }
};
struct ExecReservation {
  std::shared_ptr<RuntimeScope> runtime_scope;
  aux::descendants::Ticket descendant_cohort;
  bool descendant_counted = false;
  bool descendant_completed = false;
  // Registry.retained owns every pending/successful/unknown Worker. A failed
  // inert token must not retain drained Worker/PDF/utility state forever.
  // Assigned only before registry publication; every read locks locally.
  std::weak_ptr<Worker> worker;
  std::shared_ptr<Owner> owner;
  std::shared_ptr<ExecBrowserRoots> roots;
  const pid_t process = getpid();
  PtyPhase phase = PtyPhase::pending;
  pid_t child = -1;
  // A provider CLI: no runtime scope, no descendant cohort, its own denied
  // roots. It answers for its process group instead.
  bool provider = false;
};
// Process-local real Environment identities, not serializable credentials.
// Active identities are removed at actual cleanup. Dead Environment addresses
// never identify quarantined ownership, even when Node reuses those addresses.
struct ProcessRegistry {
  std::mutex mutex;
  std::unordered_map<node::Environment*, std::shared_ptr<Worker>> active;
  // Reserved before protected initialization, including active generations.
  std::unordered_map<uint64_t, std::shared_ptr<Worker>> retained;
  // Stable native token addresses are retained as tombstones after failure;
  // neither Environment address reuse nor allocator reuse can redirect a token.
  std::unordered_map<void*, std::shared_ptr<PtyReservation>> pty;
  std::unordered_map<void*, std::shared_ptr<ExecReservation>> exec;
  uint64_t next_generation = 1;
  bool native_shutdown_closed = false;
  std::function<void()> http_ready_notifier;
  bool http_ready_signaled = false;
  std::vector<std::shared_ptr<HostCleanObservation>> hosts;
};
ProcessRegistry& Registry() {
  // Intentional process lifetime: native host objects may outlive a module's
  // C++ static-destructor ordering. Pending custody must not be auto-released
  // by global destruction, and a dead global mutex cannot certify teardown.
  static auto* value = new ProcessRegistry;
  return *value;
}
uint64_t NextGeneration() {
  std::lock_guard<std::mutex> lock(Registry().mutex);
  if (Registry().native_shutdown_closed || Registry().next_generation == std::numeric_limits<uint64_t>::max()) return 0;
  return Registry().next_generation++;
}
void DetachCompletedEnvironment(const std::shared_ptr<Worker>& worker) {
  std::lock_guard<std::mutex> worker_lock(worker->mutex);
  if (!worker->cleanup_completed) return;
  worker->terminal = true; // Detachment cannot reopen producer admission.
  std::lock_guard<std::mutex> lock(Registry().mutex);
  if (!worker->environment_detached) {
    auto entry = Registry().active.find(worker->environment);
    if (entry != Registry().active.end() && entry->second == worker &&
        entry->second->generation == worker->generation) Registry().active.erase(entry);
    worker->environment_detached = true;
  }
  if (worker->retirement_failure == AuxDevelopmentWorkerDrain::drained && !worker->owner && !worker->initializing && !worker->pdf_close_unresolved && !worker->utility_close_unresolved && !worker->pty_pending && !worker->pty_direct && !worker->pty_unknown && !worker->pty_descendants_unknown && !worker->pty_descendant_pending && !worker->exec_pending && !worker->exec_direct && !worker->exec_unknown && !worker->exec_descendants_unknown && !worker->exec_descendant_pending && !worker->broker_pending && !worker->broker_untracked && !worker->runtime_scope_pending && !worker->runtime_scope_unknown) Registry().retained.erase(worker->generation);
}
std::shared_ptr<PtyReservation> LookupPty(void* token) noexcept {
  if (getpid() != kHostProcess) return nullptr;
  std::lock_guard<std::mutex> lock(Registry().mutex);
  auto found = Registry().pty.find(token);
  return found == Registry().pty.end() ? nullptr : found->second;
}
bool CurrentWorker(const Worker& worker) {
  auto* isolate = v8::Isolate::GetCurrent();
  return getpid() == worker.process && pthread_equal(pthread_self(), worker.thread) &&
      isolate == worker.isolate && !isolate->GetCurrentContext().IsEmpty() &&
      node::GetCurrentEnvironment(isolate->GetCurrentContext()) == worker.environment &&
      node::GetCurrentEventLoop(isolate) == worker.loop;
}
struct Observation {
  napi_env expected;
  node::Environment* environment;
  v8::Isolate* isolate;
  pthread_t thread;
  bool matched = false;
};
napi_value ObserveCurrent(napi_env env, napi_callback_info info) {
  size_t argc = 0;
  void* data = nullptr;
  if (napi_get_cb_info(env, info, &argc, nullptr, nullptr, &data) != napi_ok || !data)
    return nullptr;
  auto* observation = static_cast<Observation*>(data);
  auto* isolate = v8::Isolate::GetCurrent();
  observation->matched = env == observation->expected && isolate == observation->isolate &&
      pthread_equal(pthread_self(), observation->thread) &&
      !isolate->GetCurrentContext().IsEmpty() &&
      node::GetCurrentEnvironment(isolate->GetCurrentContext()) == observation->environment;
  napi_value output = nullptr;
  napi_get_undefined(env, &output);
  return output;
}
bool SameRuntimeEnvironment(napi_env env, node::Environment* environment, v8::Isolate* isolate) {
  // A loop can be shared. Also enter a fresh native-only NAPI function owned by
  // this env, and compare the Environment observed by Node INSIDE that callback
  // with the actual native bootstrap context. No JS-visible function or handle
  // is published, and its stack callback data is used only synchronously.
  Observation observation{env, environment, isolate, pthread_self()};
  napi_value function, receiver, result;
  return napi_create_function(env, "auxObserveWorker", NAPI_AUTO_LENGTH,
      ObserveCurrent, &observation, &function) == napi_ok &&
      napi_get_undefined(env, &receiver) == napi_ok &&
      napi_call_function(env, receiver, function, 0, nullptr, &result) == napi_ok &&
      observation.matched && v8::Isolate::GetCurrent() == isolate &&
      node::GetCurrentEnvironment(isolate->GetCurrentContext()) == environment;
}
#include "AuxStorageRootsNapi.inc"
#include "AuxBrokerWritesNapi.inc"
#include "AuxChatGPTCredentialLock.inc"
#include "AuxBrokerAwaitedNapi.inc"
#include "AuxSelectedBuiltinOwner.inc"
#include "AuxFixedBuiltins.inc"
#include "AuxSelectedBrowserFiles.inc"
#include "AuxSelectedFileReader.inc"
#include "AuxSelectedFileWriter.inc"
#include "AuxRuntimeCacheInspection.inc"
#include "AuxRuntimeCachePins.inc"
#include "AuxRuntimeCacheAsync.inc"
#include "AuxRuntimePublication.inc"
#include "AuxRuntimePublicationNapi.inc"
#include "AuxStandardCleanSettlement.inc"
#include "AuxRuntimeCoordination.inc"

// Exact native reservation owns the observer ticket and the original runtime
// lease. The observer's private callback fires only after a real complete cohort
// fence AND the original direct reaper; no JS-provided PID/proof enters here.
template <class Reservation>
aux::descendants::Ticket ReserveDescendantCohort(
    const std::shared_ptr<Worker>& worker,
    const std::shared_ptr<Reservation>& reservation, bool pty) {
  std::weak_ptr<Worker> weak_worker = worker;
  std::weak_ptr<Reservation> weak_reservation = reservation;
  return aux::descendants::Reserve(worker->generation,
      [weak_worker, weak_reservation, pty] {
        auto owner = weak_worker.lock();
        auto item = weak_reservation.lock();
        if (!owner || !item || getpid() != kHostProcess) return;
        std::shared_ptr<RuntimeScope> runtime;
        bool closed = false;
        {
          std::lock_guard<std::mutex> lock(owner->mutex);
          if (item->descendant_completed) return;
          item->descendant_completed = true;
          if (item->descendant_counted) {
            auto& pending = pty ? owner->pty_descendant_pending
                                : owner->exec_descendant_pending;
            if (!pending) {
              if (pty) owner->pty_descendants_unknown = true;
              else owner->exec_descendants_unknown = true;
              return;
            }
            --pending;
            runtime = item->runtime_scope;
          }
          closed = owner->terminal;
        }
        if (runtime) RuntimeChildCohortSettled(runtime);
        if (closed) owner->Close();
        DetachCompletedEnvironment(owner);
      });
}

napi_value CaptureExecPrivateParent(napi_env env, napi_callback_info info) {
  if (kBrowserOnlyNativeStartup) return RefuseSupervisedTaskBinding(env, info);
  if (getpid() != kHostProcess) return nullptr;
  auto refuse = [env]() -> napi_value {
    napi_throw_error(env, "AUX_EXEC_PRIVATE_PARENT_UNAVAILABLE", "Authenticated private-state owner is unavailable");
    return nullptr;
  };
  try {
    size_t argc = 1;
    napi_value unused;
    if (napi_get_cb_info(env, info, &argc, &unused, nullptr, nullptr) != napi_ok || argc != 0)
      return refuse(); // No caller path, owner selector, PID or approval flag.
    auto* isolate = v8::Isolate::GetCurrent();
    if (!isolate || isolate->GetCurrentContext().IsEmpty()) return refuse();
    auto* environment = node::GetCurrentEnvironment(isolate->GetCurrentContext());
    std::shared_ptr<Worker> worker;
    {
      std::lock_guard<std::mutex> lock(Registry().mutex);
      auto found = Registry().active.find(environment);
      if (found != Registry().active.end()) worker = found->second;
    }
    if (!worker || !SameRuntimeEnvironment(env, environment, isolate)) return refuse();
    std::shared_ptr<Owner> owner;
    {
      std::lock_guard<std::mutex> lock(worker->mutex);
      if (CurrentWorker(*worker) && !worker->terminal && !worker->initializing &&
          !worker->environment_detached) owner = worker->owner;
    }
    if (!owner) return refuse();
    std::array<char, 4096> parent{};
    uint32_t count = 0;
    // Both native ownership and the actual signed policy are revalidated.
    // Neither host lock crosses Swift/Security/file-identity inspection.
    if (AuxNativeContextValidateCurrentAuthority(owner->handle) != 0 ||
        AuxCopyAuthenticatedExecPrivateParent(parent.data(), parent.size(), &count) != 0 ||
        count < 2 || count > parent.size() || parent.front() != '/' ||
        parent[count - 1] != '\0' || std::memchr(parent.data(), '\0', count - 1) ||
        AuxNativeContextValidateCurrentAuthority(owner->handle) != 0) return refuse();
    bool current;
    {
      std::lock_guard<std::mutex> lock(worker->mutex);
      current = CurrentWorker(*worker) && !worker->terminal && !worker->initializing &&
          !worker->environment_detached && worker->owner == owner;
    }
    if (!current) return refuse();
    napi_value output, format, path;
    if (napi_create_object(env, &output) != napi_ok ||
        napi_create_string_utf8(env, "aux.native.exec-private-parent.v1", NAPI_AUTO_LENGTH, &format) != napi_ok ||
        napi_create_string_utf8(env, parent.data(), count - 1, &path) != napi_ok) return refuse();
    const napi_property_descriptor fields[] = {
      {"format", nullptr, nullptr, nullptr, nullptr, format, napi_enumerable, nullptr},
      {"privateParent", nullptr, nullptr, nullptr, nullptr, path, napi_enumerable, nullptr}
    };
    if (napi_define_properties(env, output, 2, fields) != napi_ok || napi_object_freeze(env, output) != napi_ok)
      return refuse();
    return output;
  } catch (...) { return refuse(); }
}
void ReleaseAdapterOwner(void* value) {
  delete static_cast<std::shared_ptr<Owner>*>(value);
}
void Cleanup(void* value) {
  auto* retained = static_cast<std::shared_ptr<Worker>*>(value);
  auto worker = *retained;
  worker->Close();
  {
    std::lock_guard<std::mutex> lock(worker->mutex);
    worker->cleanup_completed = true;
  }
  // If async custody is still pending/unknown, the process registry deliberately
  // retains this exact owner after env teardown. Never release it as "drained".
  DetachCompletedEnvironment(worker);
  delete retained;
}
class Initialization {
 public:
  explicit Initialization(std::shared_ptr<Worker> value) : worker(std::move(value)) {}
  ~Initialization() { if (!completed) Complete(false); }
  bool Complete(bool success) {
    bool closed;
    {
      std::lock_guard<std::mutex> lock(worker->mutex);
      worker->initializing = false;
      if (!success) worker->terminal = true;
      closed = worker->terminal;
      completed = true;
    }
    if (closed) worker->Close();
    DetachCompletedEnvironment(worker);
    return closed;
  }
 private:
  std::shared_ptr<Worker> worker;
  bool completed = false;
};

}

#include "AuxMemoryMainOwner.inc"
#include "AuxComputerUseMainOwner.inc"

extern "C" __attribute__((visibility("hidden"))) int32_t AuxDevelopmentOwnerCleanSettlementStatus(void* owner) noexcept {
  return ObserveOwnerCleanSettlement(owner);
}
extern "C" __attribute__((visibility("hidden"))) void AuxObserveDevelopmentMainLoopReturned() noexcept {
  ObserveMainLoopReturned();
}

// These are native producer entry points only. In particular they are not
// properties on the owned NAPI dispatcher and accept no JS routing authority.
extern "C" void* AuxNativePtyBeginCurrent(void) noexcept {
  if (kBrowserOnlyNativeStartup) return nullptr; // Before helper/owner/reservation.
  if (getpid() != kHostProcess) return nullptr;
  std::shared_ptr<PtyReservation> reservation;
  try {
    auto* isolate = v8::Isolate::GetCurrent();
    if (!isolate || isolate->GetCurrentContext().IsEmpty()) return nullptr;
    auto* environment = node::GetCurrentEnvironment(isolate->GetCurrentContext());
    std::shared_ptr<Worker> worker;
    {
      std::lock_guard<std::mutex> lock(Registry().mutex);
      auto found = Registry().active.find(environment);
      if (found == Registry().active.end()) return nullptr;
      worker = found->second;
    }
    // Allocate before counting admission, before external validation or JS.
    reservation = std::make_shared<PtyReservation>();
    auto helper = std::make_shared<PtyHelper>();
    {
      std::lock_guard<std::mutex> lock(worker->mutex);
      if (!CurrentWorker(*worker) || worker->terminal || worker->initializing ||
          worker->environment_detached || !worker->owner ||
          worker->pty_pending == std::numeric_limits<size_t>::max()) return nullptr;
      reservation->worker = worker;
      reservation->owner = worker->owner;
      std::lock_guard<std::mutex> registry_lock(Registry().mutex);
      if (!Registry().pty.emplace(reservation.get(), reservation).second) return nullptr;
      ++worker->pty_pending;
    }
    // Genuine pending ownership spans all Security/Swift calls. Neither host
    // lock crosses validation, and a concurrent Close cannot release Owner.
    auto owner = reservation->owner;
    const bool authenticated = AuxNativeContextValidateCurrentAuthority(owner->handle) == 0 &&
        AuxCaptureAuthenticatedPtyHelper(&helper->capability) == 0 && helper->capability &&
        AuxNativeContextValidateCurrentAuthority(owner->handle) == 0;
    bool bound = false;
    if (authenticated) {
      std::lock_guard<std::mutex> lock(worker->mutex);
      bound = CurrentWorker(*worker) && !worker->terminal && !worker->initializing &&
          !worker->environment_detached && worker->owner == owner &&
          reservation->phase == PtyPhase::pending;
      if (bound) reservation->helper = helper;
    }
    if (!bound) { AuxNativePtySpawnFailed(reservation.get()); return nullptr; }
    reservation->runtime_scope = ReserveRuntimeChild(worker, owner);
    if (!reservation->runtime_scope) { AuxNativePtySpawnFailed(reservation.get()); return nullptr; }
    reservation->descendant_cohort = ReserveDescendantCohort(worker, reservation, true);
    if (!reservation->descendant_cohort) { AuxNativePtySpawnFailed(reservation.get()); return nullptr; }
    return reservation.get();
  } catch (...) {
    // Only Begin can allocate, before any child exists. An inserted pending
    // reservation must unwind its genuine count even if later preparation fails.
    if (reservation) AuxNativePtySpawnFailed(reservation.get());
    return nullptr;
  }
}
namespace {
struct PendingPty {
  std::shared_ptr<PtyReservation> reservation;
  std::shared_ptr<Worker> worker;
  std::shared_ptr<Owner> owner;
  std::shared_ptr<PtyHelper> helper;
};
PendingPty CapturePendingPty(void* token) noexcept {
  auto reservation = LookupPty(token);
  if (!reservation || getpid() != reservation->process) return {};
  auto worker = reservation->worker;
  if (!worker) return {};
  std::lock_guard<std::mutex> lock(worker->mutex);
  if (reservation->phase != PtyPhase::pending || !CurrentWorker(*worker) ||
      worker->terminal || worker->initializing || worker->environment_detached ||
      worker->owner != reservation->owner || !reservation->helper) return {};
  return {reservation, worker, reservation->owner, reservation->helper};
}
bool StillPendingPty(const PendingPty& pending) noexcept {
  auto& worker = *pending.worker;
  std::lock_guard<std::mutex> lock(worker.mutex);
  return pending.reservation->phase == PtyPhase::pending && CurrentWorker(worker) &&
      !worker.terminal && !worker.initializing && !worker.environment_detached &&
      worker.owner == pending.owner && pending.reservation->helper == pending.helper;
}
} // namespace
extern "C" int32_t AuxNativePtyCanSpawn(void* token) noexcept {
  if (getpid() != kHostProcess) return 0;
  auto pending = CapturePendingPty(token);
  if (!pending.owner) return 0;
  // Actual signed helper + root-owned namespace are revalidated immediately
  // before each syscall, bracketed by exact authenticated Owner authority.
  return aux::descendants::MaySpawn(pending.reservation->descendant_cohort) &&
      AuxNativeContextValidateCurrentAuthority(pending.owner->handle) == 0 &&
      AuxAuthenticatedPtyHelperRevalidate(pending.helper->capability) == 0 &&
      AuxNativeContextValidateCurrentAuthority(pending.owner->handle) == 0 &&
      StillPendingPty(pending);
}
extern "C" int32_t AuxNativePtyCopyHelperPath(void* token, char* output,
    uint32_t capacity, uint32_t* bytes_including_nul) noexcept {
  if (getpid() != kHostProcess) return -1;
  if (!output || !bytes_including_nul || !capacity || capacity > 4096) return -1;
  output[0] = '\0';
  *bytes_including_nul = 0;
  auto pending = CapturePendingPty(token);
  if (!pending.owner) return -1;
  const bool valid = AuxNativeContextValidateCurrentAuthority(pending.owner->handle) == 0 &&
      AuxAuthenticatedPtyHelperCopyPath(pending.helper->capability, output, capacity,
                                      bytes_including_nul) == 0 &&
      *bytes_including_nul > 1 && *bytes_including_nul <= capacity &&
      output[*bytes_including_nul - 1] == '\0' &&
      AuxNativeContextValidateCurrentAuthority(pending.owner->handle) == 0 &&
      StillPendingPty(pending);
  if (!valid) { output[0] = '\0'; *bytes_including_nul = 0; return -1; }
  return 0;
}
extern "C" void AuxNativePtySpawnFailed(void* token) noexcept {
  if (getpid() != kHostProcess) return;
  auto reservation = LookupPty(token);
  if (!reservation || getpid() != reservation->process) return;
  auto worker = reservation->worker;
  if (!worker) return;
  bool closed;
  std::shared_ptr<Owner> released_owner;
  std::shared_ptr<PtyHelper> released_helper;
  {
    std::lock_guard<std::mutex> lock(worker->mutex);
    // Native producer may report after reentrant Close, but only on its real
    // creator thread. Cleanup itself never cancels another pending producer.
    if (!pthread_equal(pthread_self(), worker->thread) ||
        reservation->phase != PtyPhase::pending) return;
    reservation->phase = PtyPhase::failed;
    --worker->pty_pending;
    closed = worker->terminal;
    released_owner = std::move(reservation->owner);
    released_helper = std::move(reservation->helper);
    // Keep Worker pointer stable in the tombstone for racing API lookups;
    // release only the duplicate Owner retain outside the worker lock.
  }
  aux::descendants::DidFailBeforeChild(reservation->descendant_cohort);
  RuntimeChildFailed(reservation->runtime_scope);
  reservation->runtime_scope.reset();
  // Close never releases ownership while the pending count is nonzero. Revisit
  // its actual owner after the failed creation unwinds, without faking drain.
  if (closed) worker->Close();
  DetachCompletedEnvironment(worker);
}
extern "C" void AuxNativePtyChildCreated(void* token, int64_t child) noexcept {
  if (getpid() != kHostProcess) return;
  auto reservation = LookupPty(token);
  if (!reservation || getpid() != reservation->process) return;
  auto worker = reservation->worker;
  if (!worker) return;
  std::shared_ptr<PtyHelper> released_helper;
  {
    std::lock_guard<std::mutex> lock(worker->mutex);
    if (!pthread_equal(pthread_self(), worker->thread) ||
        reservation->phase != PtyPhase::pending) return;
    --worker->pty_pending;
    ++worker->pty_descendant_pending;
    reservation->descendant_counted = true;
    aux::descendants::DidCreate(reservation->descendant_cohort, child);
    RuntimeChildCreatedLocked(reservation->runtime_scope);
    // Success is recorded before releasing helper-validation descriptors. There
    // is no post-spawn validation that could reinterpret an actual child as failure.
    released_helper = std::move(reservation->helper);
    if (child <= 0 || child > std::numeric_limits<pid_t>::max()) {
      reservation->phase = PtyPhase::unknown;
      ++worker->pty_unknown;
      return;
    }
    reservation->child = static_cast<pid_t>(child);
    reservation->phase = PtyPhase::direct;
    ++worker->pty_direct;
  }
  // Last helper retain closes only validation FDs. Child/Owner custody remains.
}
extern "C" void AuxNativePtyDirectWaitResult(void* token, int64_t result,
                                             int32_t status) noexcept {
  if (getpid() != kHostProcess) return;
  auto reservation = LookupPty(token);
  if (!reservation || getpid() != reservation->process) return;
  auto worker = reservation->worker;
  if (!worker) return;
  std::lock_guard<std::mutex> lock(worker->mutex);
  if (reservation->phase != PtyPhase::direct) return;
  --worker->pty_direct;
  if (result == reservation->child && (WIFEXITED(status) || WIFSIGNALED(status))) {
    reservation->phase = PtyPhase::settled;
  } else {
    reservation->phase = PtyPhase::unknown;
    ++worker->pty_unknown;
  }
  aux::descendants::DidObserveOriginalReap(reservation->descendant_cohort,
      reservation->phase == PtyPhase::settled);
  // A direct reap alone cannot settle the retained descendant cohort.
}


namespace {
std::shared_ptr<ExecReservation> LookupExec(void* token) noexcept {
  if (getpid() != kHostProcess) return nullptr;
  std::lock_guard<std::mutex> lock(Registry().mutex);
  auto found = Registry().exec.find(token);
  return found == Registry().exec.end() ? nullptr : found->second;
}
struct PendingExecCapture {
  std::shared_ptr<ExecReservation> reservation;
  std::shared_ptr<Worker> worker;
  std::shared_ptr<Owner> owner;
  std::shared_ptr<ExecBrowserRoots> roots;
};
PendingExecCapture CapturePendingExec(void* token) noexcept {
  auto reservation = LookupExec(token);
  if (!reservation || getpid() != reservation->process) return {};
  auto worker = reservation->worker.lock();
  if (!worker) return {};
  std::lock_guard<std::mutex> lock(worker->mutex);
  if (reservation->phase != PtyPhase::pending || !CurrentWorker(*worker) ||
      worker->terminal || worker->initializing || worker->environment_detached ||
      !reservation->owner || worker->owner != reservation->owner) return {};
  return {reservation, worker, reservation->owner, reservation->roots};
}
bool StillPendingExec(const PendingExecCapture& pending) noexcept {
  auto& worker = *pending.worker;
  std::lock_guard<std::mutex> lock(worker.mutex);
  return pending.reservation->phase == PtyPhase::pending && CurrentWorker(worker) &&
      !worker.terminal && !worker.initializing && !worker.environment_detached &&
      worker.owner == pending.owner && pending.reservation->roots == pending.roots;
}
bool ReadExecRoot(int fd, char* path, struct stat* identity) noexcept {
  if (fd < 0 || fcntl(fd, F_SETFD, FD_CLOEXEC) != 0 ||
      fstat(fd, identity) != 0 || !S_ISDIR(identity->st_mode) ||
      fcntl(fd, F_GETPATH, path) != 0 || path[0] != '/' ||
      !std::memchr(path, '\0', AUX_EXEC_DENIED_PATH_CAPACITY) || path[1] == '\0') return false;
  char resolved[AUX_EXEC_DENIED_PATH_CAPACITY]{};
  struct stat named{};
  // Reject deleted/renamed/symlink-substituted names, not just a plausible FD.
  return realpath(path, resolved) && std::strcmp(path, resolved) == 0 &&
      stat(resolved, &named) == 0 && named.st_dev == identity->st_dev &&
      named.st_ino == identity->st_ino && S_ISDIR(named.st_mode);
}
std::shared_ptr<ExecBrowserRoots> CaptureExecRoots(const std::shared_ptr<Owner>& owner, bool provider) {
  auto roots = std::make_shared<ExecBrowserRoots>();
  uint32_t parent_bytes = 0;
  // Browser-only policy has no exec parent. A provider CLI is denied the
  // control root, which holds the daemon's keys, and the Tasks root beside it.
  if (AuxNativeContextValidateCurrentAuthority(owner->handle) != 0 ||
      (provider ? AuxCopyAuthenticatedMemoryControlParent(roots->denied.paths[0],
                      AUX_EXEC_DENIED_PATH_CAPACITY, &parent_bytes)
                : AuxCopyAuthenticatedExecPrivateParent(roots->denied.paths[0],
                      AUX_EXEC_DENIED_PATH_CAPACITY, &parent_bytes)) != 0 ||
      parent_bytes < 2 || parent_bytes > AUX_EXEC_DENIED_PATH_CAPACITY ||
      roots->denied.paths[0][0] != '/' ||
      roots->denied.paths[0][parent_bytes - 1] != '\0' ||
      std::memchr(roots->denied.paths[0], '\0', parent_bytes - 1)) return {};
  for (uint32_t index = 0; index != 2; ++index) {
    uint64_t generation = 0;
    int32_t fd = -1;
    // role1=whole user-data, role2=Chromium-derived external cache. The Owner's
    // actual native dispatcher/retained parent chooses both; caller argv does not.
    const int32_t result = AuxNativeContextCopyBrowserRoot(owner->handle,
        index + 1, &generation, &fd);
    roots->fds[index] = fd;
    if (result != 0 || !generation ||
        (index && generation != roots->transport_generation) ||
        !ReadExecRoot(fd, roots->denied.paths[index + 1], &roots->identities[index])) return {};
    roots->transport_generation = generation;
  }
  roots->denied.version = 1;
  roots->denied.count = 3;
  if (provider) {
    constexpr char kControl[] = "/Control", kTasks[] = "/Tasks";
    const std::string_view control(roots->denied.paths[0]);
    if (!control.ends_with(kControl)) return {};
    std::string tasks(control.substr(0, control.size() - std::strlen(kControl)));
    tasks += kTasks;
    std::memcpy(roots->denied.paths[3], tasks.c_str(), tasks.size() + 1);
    roots->denied.count = 4;
    // The Tasks root is where a daemon chat works (its folder, skills, memory,
    // attachments): a chat command's own policy decides it, as it does every
    // other folder of the person's. A provider CLI and any other child stay
    // denied it. Control, the profile and its cache stay denied to every child.
    roots->denied.chat_decides = 1u << 3;
  }
  if (AuxNativeContextValidateCurrentAuthority(owner->handle) != 0) return {};
  return roots;
}
// The authenticated capture is a full storage guard and a parent round trip on
// Node's main thread, and detection alone is a dozen spawns. One capture stands
// for this Owner while its held descriptors still name the same directories.
std::shared_ptr<ExecBrowserRoots> ProviderExecRoots(const std::shared_ptr<Worker>& worker,
                                                    const std::shared_ptr<Owner>& owner) {
  std::shared_ptr<ExecBrowserRoots> held;
  {
    std::lock_guard<std::mutex> lock(worker->mutex);
    held = worker->provider_roots;
  }
  if (held) {
    bool current = true;
    for (unsigned index = 0; current && index != 2; ++index) {
      char path[AUX_EXEC_DENIED_PATH_CAPACITY]{};
      struct stat identity{};
      current = ReadExecRoot(held->fds[index], path, &identity) &&
          !std::strcmp(path, held->denied.paths[index + 1]) &&
          identity.st_dev == held->identities[index].st_dev &&
          identity.st_ino == held->identities[index].st_ino;
    }
    if (current) return held;
  }
  auto roots = CaptureExecRoots(owner, true);
  if (roots) {
    std::lock_guard<std::mutex> lock(worker->mutex);
    worker->provider_roots = roots;
  }
  return roots;
}
bool SameExecRoots(const ExecBrowserRoots& left, const ExecBrowserRoots& right) noexcept {
  if (left.transport_generation != right.transport_generation ||
      std::memcmp(&left.denied, &right.denied, sizeof(left.denied))) return false;
  for (unsigned index = 0; index != 2; ++index)
    if (left.identities[index].st_dev != right.identities[index].st_dev ||
        left.identities[index].st_ino != right.identities[index].st_ino) return false;
  return true;
}
void* BeginExecReservation(bool provider) noexcept {
  if (getpid() != kHostProcess) return nullptr;
  std::shared_ptr<ExecReservation> reservation;
  try {
    auto* isolate = v8::Isolate::GetCurrent();
    if (!isolate || isolate->GetCurrentContext().IsEmpty()) return nullptr;
    auto* environment = node::GetCurrentEnvironment(isolate->GetCurrentContext());
    std::shared_ptr<Worker> worker;
    {
      std::lock_guard<std::mutex> lock(Registry().mutex);
      auto found = Registry().active.find(environment);
      if (found == Registry().active.end()) return nullptr;
      worker = found->second;
    }
    reservation = std::make_shared<ExecReservation>();
    {
      std::lock_guard<std::mutex> lock(worker->mutex);
      if (!CurrentWorker(*worker) || worker->terminal || worker->initializing ||
          worker->environment_detached || !worker->owner ||
          (provider && !worker->ordinary_main_service) ||
          worker->exec_pending == std::numeric_limits<size_t>::max()) return nullptr;
      reservation->worker = worker;
      reservation->owner = worker->owner;
      reservation->provider = provider;
      std::lock_guard<std::mutex> registry_lock(Registry().mutex);
      if (!Registry().exec.emplace(reservation.get(), reservation).second) return nullptr;
      ++worker->exec_pending;
    }
    auto pending = CapturePendingExec(reservation.get());
    if (!pending.owner || AuxNativeContextValidateCurrentAuthority(pending.owner->handle) != 0 ||
        !StillPendingExec(pending)) { AuxNativeExecSpawnFailed(reservation.get()); return nullptr; }
    if (provider) return reservation.get();
    reservation->runtime_scope = ReserveRuntimeChild(worker, reservation->owner);
    if (!reservation->runtime_scope) { AuxNativeExecSpawnFailed(reservation.get()); return nullptr; }
    reservation->descendant_cohort = ReserveDescendantCohort(worker, reservation, false);
    if (!reservation->descendant_cohort) { AuxNativeExecSpawnFailed(reservation.get()); return nullptr; }
    return reservation.get();
  } catch (...) {
    if (reservation) AuxNativeExecSpawnFailed(reservation.get());
    return nullptr;
  }
}
} // namespace
extern "C" void* AuxNativeExecBeginCurrent(void) noexcept {
  if (kBrowserOnlyNativeStartup) return nullptr; // Before any child/ticket admission.
  return BeginExecReservation(false);
}
// The only spawn a browser-only daemon admits: ProcessWrap, on the embedding
// main Environment, for the fixed shape AuxExecProviderOptionsAllowed checks.
extern "C" void* AuxNativeProviderExecBeginCurrent(void) noexcept {
  return BeginExecReservation(true);
}
extern "C" int32_t AuxNativeExecCopyDeniedRoots(void* token, AuxExecNativeDeniedRoots* output) noexcept {
  if (getpid() != kHostProcess || !output) return -1;
  *output = {};
  try {
    auto pending = CapturePendingExec(token);
    if (!pending.owner) return -1;
    auto roots = pending.reservation->provider
        ? ProviderExecRoots(pending.worker, pending.owner)
        : CaptureExecRoots(pending.owner, false);
    if (!roots || !StillPendingExec(pending)) return -1;
    if (pending.roots && !SameExecRoots(*pending.roots, *roots)) return -1;
    {
      std::lock_guard<std::mutex> lock(pending.worker->mutex);
      if (!CurrentWorker(*pending.worker) || pending.worker->terminal ||
          pending.worker->owner != pending.owner || pending.reservation->phase != PtyPhase::pending ||
          pending.reservation->roots != pending.roots) return -1;
      if (!pending.roots) pending.reservation->roots = roots;
    }
    *output = roots->denied;
    return 0;
  } catch (...) { return -1; }
}
extern "C" int32_t AuxNativeExecCanSpawn(void* token) noexcept {
  if (getpid() != kHostProcess) return 0;
  try {
    auto pending = CapturePendingExec(token);
    if (!pending.owner || !pending.roots) return 0;
    const bool provider = pending.reservation->provider;
    auto current_roots = provider ? ProviderExecRoots(pending.worker, pending.owner)
                                  : CaptureExecRoots(pending.owner, false);
    return (provider || aux::descendants::MaySpawn(pending.reservation->descendant_cohort)) &&
        current_roots && SameExecRoots(*pending.roots, *current_roots) &&
        (provider || AuxNativeContextValidateCurrentAuthority(pending.owner->handle) == 0) &&
        StillPendingExec(pending);
  } catch (...) { return 0; }
}
namespace {
thread_local void* active_exec_spawn = nullptr;
thread_local bool active_exec_child_created = false;
}
extern "C" int32_t AuxNativeExecEnterUvSpawn(void* token) noexcept {
  if (getpid() != kHostProcess || active_exec_spawn || !AuxNativeExecCanSpawn(token)) return -1;
  active_exec_spawn = token;
  active_exec_child_created = false;
  return 0;
}
extern "C" int32_t AuxNativeExecUvCanSpawn(void) noexcept {
  return getpid() == kHostProcess && active_exec_spawn && !active_exec_child_created &&
      AuxNativeExecCanSpawn(active_exec_spawn);
}
extern "C" void AuxNativeExecUvChildCreated(int64_t actual_child) noexcept {
  if (getpid() != kHostProcess || !active_exec_spawn || active_exec_child_created) return;
  // Actual C producer just returned successful posix_spawn. Mark the scope
  // created even if child metadata itself is invalid: cancellation is forbidden.
  AuxNativeExecChildCreated(active_exec_spawn, actual_child);
  active_exec_child_created = true;
}
extern "C" int32_t AuxNativeExecLeaveUvSpawn(void) noexcept {
  if (getpid() != kHostProcess || !active_exec_spawn) return -1;
  const bool created = active_exec_child_created;
  active_exec_spawn = nullptr;
  active_exec_child_created = false;
  return created ? 1 : 0;
}
extern "C" void AuxNativeExecSpawnFailed(void* token) noexcept {
  if (getpid() != kHostProcess) return;
  auto reservation = LookupExec(token);
  if (!reservation || getpid() != reservation->process) return;
  auto worker = reservation->worker.lock();
  if (!worker) return;
  std::shared_ptr<Owner> released_owner;
  std::shared_ptr<ExecBrowserRoots> released_roots;
  bool closed = false;
  {
    std::lock_guard<std::mutex> lock(worker->mutex);
    if (!pthread_equal(pthread_self(), worker->thread) || reservation->phase != PtyPhase::pending) return;
    --worker->exec_pending;
    reservation->phase = PtyPhase::failed;
    released_owner = std::move(reservation->owner);
    released_roots = std::move(reservation->roots);
    closed = worker->terminal;
  }
  if (!reservation->provider) {
    aux::descendants::DidFailBeforeChild(reservation->descendant_cohort);
    RuntimeChildFailed(reservation->runtime_scope);
    reservation->runtime_scope.reset();
  }
  if (closed) worker->Close();
  DetachCompletedEnvironment(worker);
}
extern "C" void AuxNativeExecChildCreated(void* token, int64_t child) noexcept {
  if (getpid() != kHostProcess) return;
  auto reservation = LookupExec(token);
  if (!reservation || getpid() != reservation->process) return;
  auto worker = reservation->worker.lock();
  if (!worker) return;
  std::shared_ptr<ExecBrowserRoots> released_roots;
  {
    std::lock_guard<std::mutex> lock(worker->mutex);
    if (!pthread_equal(pthread_self(), worker->thread) || reservation->phase != PtyPhase::pending) return;
    --worker->exec_pending;
    if (!reservation->provider) {
      ++worker->exec_descendant_pending;
      reservation->descendant_counted = true;
      aux::descendants::DidCreate(reservation->descendant_cohort, child);
      RuntimeChildCreatedLocked(reservation->runtime_scope);
    }
    released_roots = std::move(reservation->roots);
    if (child <= 0 || child > std::numeric_limits<pid_t>::max()) {
      reservation->phase = PtyPhase::unknown;
      ++worker->exec_unknown;
      return;
    }
    reservation->child = static_cast<pid_t>(child);
    reservation->phase = PtyPhase::direct;
    ++worker->exec_direct;
  }
}
extern "C" void AuxNativeExecDirectExitObserved(void* token, int64_t child,
    int64_t exit_status, int32_t term_signal) noexcept {
  if (getpid() != kHostProcess) return;
  auto reservation = LookupExec(token);
  if (!reservation || getpid() != reservation->process) return;
  auto worker = reservation->worker.lock();
  if (!worker) return;
  std::lock_guard<std::mutex> lock(worker->mutex);
  // libuv's sole matching terminal wait calls this before JS. Creator thread
  // and actual handle PID must match; no current V8 context is required here.
  if (!pthread_equal(pthread_self(), worker->thread) || reservation->phase != PtyPhase::direct) return;
  --worker->exec_direct;
  if (child == reservation->child && exit_status >= 0 && term_signal >= 0 &&
      term_signal < NSIG && !(exit_status && term_signal)) reservation->phase = PtyPhase::settled;
  else { reservation->phase = PtyPhase::unknown; ++worker->exec_unknown; }
  if (reservation->provider) {
    // It led its own process group. Whatever it left there ends with it.
    killpg(reservation->child, SIGKILL);
    return;
  }
  aux::descendants::DidObserveOriginalReap(reservation->descendant_cohort,
      reservation->phase == PtyPhase::settled);
}

extern "C" void AuxNativeExecDirectWaitResult(void* token, int64_t waited,
    int32_t raw_status) noexcept {
  if (getpid() != kHostProcess) return;
  auto reservation = LookupExec(token);
  if (!reservation || getpid() != reservation->process) return;
  auto worker = reservation->worker.lock();
  if (!worker) return;
  std::lock_guard<std::mutex> lock(worker->mutex);
  if (reservation->phase != PtyPhase::direct) return;
  --worker->exec_direct;
  if (waited == reservation->child && (WIFEXITED(raw_status) || WIFSIGNALED(raw_status)))
    reservation->phase = PtyPhase::settled;
  else { reservation->phase = PtyPhase::unknown; ++worker->exec_unknown; }
  aux::descendants::DidObserveOriginalReap(reservation->descendant_cohort,
      reservation->phase == PtyPhase::settled);
}

struct AuxDevelopmentWorkerHost::State {
  const pid_t process = getpid();
  uint64_t prepared_fresh_provider = 0;
  node::Environment* const browser_service_environment;
  std::shared_ptr<HostCleanObservation> clean = std::make_shared<HostCleanObservation>();
  explicit State(node::Environment* environment) : browser_service_environment(environment) {
    std::lock_guard<std::mutex> lock(Registry().mutex);
    closed = Registry().native_shutdown_closed;
    Registry().hosts.push_back(clean);
  }
  State(uint64_t provider, node::Environment* environment) : State(environment) {
    if ((kBrowserOnlyNativeStartup && !environment) || closed || !provider ||
        AuxRetainPreparedFreshRuntimeProvider(provider)) closed = true;
    else prepared_fresh_provider = provider;
  }
  ~State() {
    if (prepared_fresh_provider) AuxReleasePreparedFreshRuntimeProvider(prepared_fresh_provider);
  }
  std::mutex mutex;
  bool closed = false;
  std::vector<std::shared_ptr<Worker>> workers;
};

AuxDevelopmentWorkerHost::AuxDevelopmentWorkerHost(uint64_t provider,
    node::Environment* browser_service_environment)
    : state_(std::make_shared<State>(provider, browser_service_environment)) {}
AuxDevelopmentWorkerHost::~AuxDevelopmentWorkerHost() { CloseAndDrain(); }

namespace {
struct NativeBonjourRegistration {
  std::mutex mutex;
  DNSServiceRef service = nullptr;
  dispatch_queue_t queue = nullptr;
  // The caller's error callback, called on the JS thread when mDNSResponder
  // reports a failure after registering (a name conflict, a daemon restart).
  napi_threadsafe_function on_error = nullptr;
  void Stop() {
    DNSServiceRef active = nullptr;
    dispatch_queue_t active_queue = nullptr;
    napi_threadsafe_function report = nullptr;
    {
      std::lock_guard<std::mutex> lock(mutex);
      active = service;
      active_queue = queue;
      service = nullptr;
      queue = nullptr;
    }
    if (active) {
      if (active_queue) {
        // On the registration's own queue, so no callback runs after it.
        dispatch_sync(active_queue, ^{
          DNSServiceRefDeallocate(active);
        });
        dispatch_release(active_queue);
      } else {
        DNSServiceRefDeallocate(active);
      }
    } else if (active_queue) {
      dispatch_release(active_queue);
    }
    {
      std::lock_guard<std::mutex> lock(mutex);
      report = on_error;
      on_error = nullptr;
    }
    if (report) napi_release_threadsafe_function(report, napi_tsfn_release);
  }
  ~NativeBonjourRegistration() { Stop(); }
};
void OnBonjourRegistered(DNSServiceRef, DNSServiceFlags, DNSServiceErrorType error,
                         const char*, const char*, const char*, void* context) {
  if (error == kDNSServiceErr_NoError || !context) return;
  auto* registration = static_cast<NativeBonjourRegistration*>(context);
  std::lock_guard<std::mutex> lock(registration->mutex);
  if (registration->on_error)
    napi_call_threadsafe_function(registration->on_error,
                                  reinterpret_cast<void*>(static_cast<intptr_t>(error)),
                                  napi_tsfn_nonblocking);
}
void CallBonjourError(napi_env env, napi_value callback, void*, void* data) {
  if (!env || !callback) return;
  napi_value code = nullptr, receiver = nullptr;
  if (napi_create_int32(env, static_cast<int32_t>(reinterpret_cast<intptr_t>(data)), &code) != napi_ok ||
      napi_get_undefined(env, &receiver) != napi_ok)
    return;
  napi_call_function(env, receiver, callback, 1, &code, nullptr);
}
// `stop` finds its registration through the handle it is called on, so a stop
// function kept apart from a collected handle cannot reach a freed one.
napi_value StopNativeBonjour(napi_env env, napi_callback_info info) {
  napi_value self = nullptr;
  void* data = nullptr;
  if (napi_get_cb_info(env, info, nullptr, nullptr, &self, nullptr) == napi_ok && self &&
      napi_unwrap(env, self, &data) == napi_ok && data)
    static_cast<NativeBonjourRegistration*>(data)->Stop();
  napi_value undef;
  napi_get_undefined(env, &undef);
  return undef;
}
void FinalizeNativeBonjour(napi_env, void* data, void*) {
  delete static_cast<NativeBonjourRegistration*>(data);
}
bool ReadBoundedUtf8(napi_env env, napi_value value, size_t max_bytes, std::string* out) {
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok ||
      length == 0 || length > max_bytes)
    return false;
  out->assign(length, '\0');
  size_t copied = 0;
  return napi_get_value_string_utf8(env, value, out->data(), length + 1, &copied) == napi_ok &&
         copied == length;
}
napi_value AuxAdvertiseBonjour(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value argv[5]{};
  napi_valuetype last = napi_undefined;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 4 ||
      (argc == 5 && (napi_typeof(env, argv[4], &last) != napi_ok || last != napi_function))) {
    napi_throw_type_error(env, nullptr, "advertiseBonjour expects (name, type, port, hostId[, onError])");
    return nullptr;
  }
  std::string name, regtype, host_id;
  uint32_t port = 0;
  if (!ReadBoundedUtf8(env, argv[0], 128, &name) ||
      !ReadBoundedUtf8(env, argv[1], 64, &regtype) ||
      regtype != "_aux-link._tcp" ||
      napi_get_value_uint32(env, argv[2], &port) != napi_ok || port == 0 || port > 65535 ||
      !ReadBoundedUtf8(env, argv[3], 128, &host_id)) {
    napi_throw_type_error(env, nullptr, "Invalid Bonjour registration parameters");
    return nullptr;
  }
  TXTRecordRef txt;
  TXTRecordCreate(&txt, 0, nullptr);
  const auto set_id = TXTRecordSetValue(&txt, "id", static_cast<uint8_t>(host_id.size()), host_id.data());
  const auto set_ver = TXTRecordSetValue(&txt, "v", 1, "2");
  if (set_id != kDNSServiceErr_NoError || set_ver != kDNSServiceErr_NoError) {
    TXTRecordDeallocate(&txt);
    napi_throw_error(env, nullptr, "Bonjour TXT record failed");
    return nullptr;
  }
  auto registration = std::make_unique<NativeBonjourRegistration>();
  if (argc == 5) {
    napi_value resource_name = nullptr;
    if (napi_create_string_utf8(env, "auxBonjourError", NAPI_AUTO_LENGTH, &resource_name) != napi_ok ||
        napi_create_threadsafe_function(env, argv[4], nullptr, resource_name, 0, 1, nullptr, nullptr,
                                        nullptr, CallBonjourError, &registration->on_error) != napi_ok) {
      TXTRecordDeallocate(&txt);
      napi_throw_error(env, nullptr, "Bonjour error callback failed");
      return nullptr;
    }
    // The advertisement never keeps the daemon running by itself.
    napi_unref_threadsafe_function(env, registration->on_error);
  }
  DNSServiceRef ref = nullptr;
  const DNSServiceErrorType err = DNSServiceRegister(
      &ref, 0, 0, name.c_str(), regtype.c_str(), "local", nullptr,
      htons(static_cast<uint16_t>(port)), TXTRecordGetLength(&txt),
      TXTRecordGetBytesPtr(&txt), OnBonjourRegistered, registration.get());
  TXTRecordDeallocate(&txt);
  if (err != kDNSServiceErr_NoError || !ref) {
    if (ref) DNSServiceRefDeallocate(ref);
    napi_throw_error(env, nullptr, ("DNSServiceRegister failed: " + std::to_string(err)).c_str());
    return nullptr;
  }
  dispatch_queue_t queue =
      dispatch_queue_create("co.getaux.daemon.bonjour", DISPATCH_QUEUE_SERIAL);
  if (!queue || DNSServiceSetDispatchQueue(ref, queue) != kDNSServiceErr_NoError) {
    if (queue) dispatch_release(queue);
    DNSServiceRefDeallocate(ref);
    napi_throw_error(env, nullptr, "DNSServiceSetDispatchQueue failed");
    return nullptr;
  }
  auto* reg = registration.release();
  reg->service = ref;
  reg->queue = queue;
  napi_value handle = nullptr;
  if (napi_create_object(env, &handle) != napi_ok ||
      napi_wrap(env, handle, reg, FinalizeNativeBonjour, nullptr, nullptr) != napi_ok) {
    delete reg;
    napi_throw_error(env, nullptr, "Bonjour handle wrap failed");
    return nullptr;
  }
  napi_value stop_fn = nullptr;
  if (napi_create_function(env, "stop", NAPI_AUTO_LENGTH, StopNativeBonjour, nullptr, &stop_fn) != napi_ok ||
      napi_set_named_property(env, handle, "stop", stop_fn) != napi_ok) {
    napi_throw_error(env, nullptr, "Bonjour stop function failed");
    return nullptr;
  }
  return handle;
}
napi_value AuxNotifyHttpReady(napi_env env, napi_callback_info) {
  napi_value undef = nullptr;
  napi_get_undefined(env, &undef);
  if (getpid() != kHostProcess) return undef;
  std::function<void()> notifier;
  {
    std::lock_guard<std::mutex> lock(Registry().mutex);
    if (Registry().native_shutdown_closed || Registry().http_ready_signaled) return undef;
    Registry().http_ready_signaled = true;
    notifier = std::move(Registry().http_ready_notifier);
  }
  if (notifier) notifier();
  return undef;
}
}  // namespace

void AuxDevelopmentWorkerHost::SetHttpReadyNotifier(std::function<void()> notifier) {
  if (getpid() != state_->process) return;
  std::lock_guard<std::mutex> lock(Registry().mutex);
  if (Registry().native_shutdown_closed) {
    Registry().http_ready_notifier = nullptr;
    return;
  }
  Registry().http_ready_notifier = std::move(notifier);
}

napi_status AuxDevelopmentWorkerHost::RegisterCurrentWorker(napi_env env, napi_value target) {
  if (!env || !target || getpid() != state_->process) return napi_invalid_arg;
  auto* isolate = v8::Isolate::GetCurrent();
  if (!isolate || isolate->GetCurrentContext().IsEmpty()) return napi_generic_failure;
  auto* environment = node::GetCurrentEnvironment(isolate->GetCurrentContext());
  auto* loop = node::GetCurrentEventLoop(isolate);
  uv_loop_t* napi_loop = nullptr;
  // Both observations come from runtime APIs on this actual native callback.
  if (!environment || !loop || napi_get_uv_event_loop(env, &napi_loop) != napi_ok ||
      napi_loop != loop || !SameRuntimeEnvironment(env, environment, isolate))
    return napi_generic_failure;
  std::unique_lock<std::mutex> host_lock(state_->mutex);
  if (state_->closed) return napi_closing;
  if (kBrowserOnlyNativeStartup &&
      (environment != state_->browser_service_environment || !state_->workers.empty()))
    return napi_generic_failure; // Only the actual embedding main Environment.
  std::shared_ptr<Worker> worker;
  std::shared_ptr<Worker>* cleanup_retain = nullptr;
  try {
    uint64_t generation = NextGeneration();
    if (!generation) return napi_generic_failure;
    worker = std::make_shared<Worker>(generation, environment, isolate, loop);
    worker->ordinary_main_service = kBrowserOnlyNativeStartup && environment == state_->browser_service_environment;
    cleanup_retain = new std::shared_ptr<Worker>(worker);
    {
      std::lock_guard<std::mutex> lock(Registry().mutex);
      if (Registry().native_shutdown_closed || Registry().active.count(environment)) { delete cleanup_retain; return napi_closing; }
      Registry().active.emplace(environment, worker);
      Registry().retained.emplace(worker->generation, worker);
    }
    state_->workers.push_back(worker);
  } catch (...) {
    delete cleanup_retain;
    if (worker) {
      std::lock_guard<std::mutex> lock(Registry().mutex);
      auto entry = Registry().active.find(environment);
      if (entry != Registry().active.end() && entry->second == worker) Registry().active.erase(entry);
      Registry().retained.erase(worker->generation);
    }
    return napi_generic_failure;
  }
  host_lock.unlock();
  Initialization initialization(worker);
  // Install lifetime ownership before any protected factory. Failure stays
  // reserved/closed for this environment rather than permitting a new attempt.
  napi_status status = napi_add_env_cleanup_hook(env, Cleanup, cleanup_retain);
  if (status != napi_ok) {
    // NAPI failure did not register ownership. The current actual Node
    // Environment still supports its native cleanup hook; preserve the failed
    // reservation until teardown without leaking the record or retrying it.
    node::AddEnvironmentCleanupHook(isolate, Cleanup, cleanup_retain);
    return status;
  }
  if (!worker->CanContinue()) return napi_closing;
  uint64_t handle = 0;
  void* retained_owner = nullptr;
  int32_t prepared = AuxCreatePreparedFreshRuntimeOwner(
      state_->prepared_fresh_provider, &handle, &retained_owner);
  if (prepared || !handle || !retained_owner) {
    if (handle) AuxNativeContextRetire(handle);
    if (retained_owner) AuxReleaseSignedDevelopmentOwner(retained_owner);
    return napi_generic_failure;
  }
  std::shared_ptr<Owner> captured;
  // This exact factory success authenticates the current loaded-image policy.
  // Capture only its fixed already-loaded PDF image; no caller/JS path or flag.
  std::shared_ptr<AuxLoadedPdfLifetime> captured_pdf;
  std::shared_ptr<AuxLoadedUtilityLifetime> captured_utility;
  try {
    captured_pdf = AuxLoadedPdfLifetime::CaptureAfterAuthenticatedOwner();
    captured_utility = AuxLoadedUtilityLifetime::CaptureAfterAuthenticatedOwner();
    captured = std::make_shared<Owner>(handle, retained_owner);
  }
  catch (...) {
    AuxNativeContextRetire(handle);
    AuxReleaseSignedDevelopmentOwner(retained_owner);
    return napi_generic_failure;
  }
  {
    std::lock_guard<std::mutex> lock(worker->mutex);
    worker->owner = captured;
    worker->pdf = captured_pdf;
    worker->utility = captured_utility;
  }
  if (captured_pdf->capture_status() == AuxPdfHostCapture::refusedImage ||
      captured_utility->capture_status() == AuxUtilityHostCapture::refusedImage)
    return napi_generic_failure; // Keep refused image ownership quarantined.
  // A factory finishing after host close is retained only for retirement;
  // it must never reach the NAPI attachment/publication path.
  if (!worker->CanContinue()) return napi_closing;
  auto* adapter_retain = new (std::nothrow) std::shared_ptr<Owner>(captured);
  if (!adapter_retain) return napi_generic_failure;
  // DefineProperty may synchronously execute a Proxy trap. There is NO host
  // or worker mutex held here. Close retires captured's handle immediately,
  // reports pending while initialization is active, and cannot be bypassed by
  // a trap retaining the function object. Completion refuses success if closed.
  status = AuxAttachOwnedDispatcher(env, target, handle, adapter_retain, ReleaseAdapterOwner);
  if (status == napi_ok && worker->CanContinue()) {
    napi_value supervised_tasks;
    status = napi_get_boolean(env, !kBrowserOnlyNativeStartup, &supervised_tasks);
    if (status == napi_ok) {
      const napi_property_descriptor capability = {
        "supervisedTasksEnabled", nullptr, nullptr, nullptr, nullptr,
        supervised_tasks, napi_default, nullptr};
      status = napi_define_properties(env, target, 1, &capability);
    }
  }
  if (status == napi_ok && worker->CanContinue()) {
    const napi_property_descriptor properties[] = {
      {"createAccountMemoryProcess",nullptr,AuxCreateAccountMemoryProcess,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"createAccountComputerUseProcess",nullptr,AuxCreateAccountComputerUseProcess,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"validateMemoryRegistryTarget",nullptr,AuxValidateMemoryRegistryTarget,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"finishMemoryRegistryTarget",nullptr,AuxFinishMemoryRegistryTarget,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"captureExecPrivateParent",nullptr,CaptureExecPrivateParent,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"captureStorageRoots",nullptr,CaptureStorageRoots,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"inspectRuntimeCache",nullptr,InspectRuntimeCache,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"seedBundledRuntime",nullptr,kBrowserOnlyNativeStartup ? RefuseSupervisedTaskBinding : SeedBundledRuntime,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"acquireRuntimeMutation",nullptr,kBrowserOnlyNativeStartup ? RefuseSupervisedTaskBinding : AcquireRuntimeMutation,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"acquireRuntimeUse",nullptr,kBrowserOnlyNativeStartup ? RefuseSupervisedTaskBinding : AcquireRuntimeUse,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"beginChatGPTCredentialLock",nullptr,BeginChatGPTCredentialLock,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"withChatGPTCredentialLockSync",nullptr,WithChatGPTCredentialLockSync,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"closeChatGPTCredentialLock",nullptr,CloseChatGPTCredentialLock,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"assertBrokerOwner",nullptr,AssertBrokerOwner,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"captureSelectedBuiltinSession",nullptr,CaptureSelectedBuiltinSession,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"withBrokerSync",nullptr,WithBrokerSync,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"withBrokerAwaited",nullptr,WithBrokerAwaited,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"closeBrokerWriteAdmission",nullptr,CloseBrokerWriteAdmission,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"noteUntrackedBrokerWork",nullptr,NoteUntrackedBrokerWork,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"advertiseBonjour",nullptr,AuxAdvertiseBonjour,nullptr,nullptr,nullptr,napi_default,nullptr},
      {"notifyHttpReady",nullptr,AuxNotifyHttpReady,nullptr,nullptr,nullptr,napi_default,nullptr}};
    status = napi_define_properties(env,target,std::size(properties),properties);
  }
  if(status==napi_ok && worker->CanContinue()) RegisterFixedBuiltins(worker);
  const bool closed = initialization.Complete(status == napi_ok);
  return status == napi_ok && closed ? napi_closing : status;

}

AuxDevelopmentWorkerDrain AuxDevelopmentWorkerHost::CloseAndDrain() noexcept {
  if (getpid() != state_->process) return AuxDevelopmentWorkerDrain::wrongProcess;
  if (!kBrowserOnlyNativeStartup) aux::descendants::CloseAdmission();
  {
    std::lock_guard<std::mutex> lock(Registry().mutex);
    Registry().native_shutdown_closed = true;
    Registry().http_ready_notifier = nullptr;
  }
  size_t worker_count;
  {
    std::lock_guard<std::mutex> lock(state_->mutex);
    state_->closed = true;
    // RegisterCurrentWorker holds this same mutex from its admission check
    // through push_back. Once closed, this vector cannot grow or erase.
    worker_count = state_->workers.size();
  }
  auto result = AuxDevelopmentWorkerDrain::drained;
  if (!kBrowserOnlyNativeStartup) {
    const auto descendant_stream = aux::descendants::InspectStream();
    if (descendant_stream == aux::descendants::Result::unknown ||
        descendant_stream == aux::descendants::Result::refused)
      result = AuxDevelopmentWorkerDrain::untracked;
    else if (descendant_stream == aux::descendants::Result::pending)
      result = AuxDevelopmentWorkerDrain::pending;
  }
  // Browser-only settlement below covers actual provider/main/broker/image
  // lifetimes. It neither observes nor reports an ES descendant census.
  {
    std::lock_guard<std::mutex> lock(state_->clean->mutex);
    state_->clean->admission_closed = true;
  }
  if (state_->prepared_fresh_provider) {
    const int32_t creation = AuxClosePreparedFreshRuntimeCreation(state_->prepared_fresh_provider);
    if (creation < 0 || creation == 2)
      result = AuxMergeWorkerDrain(result, AuxDevelopmentWorkerDrain::untracked);
    else if (creation == 1)
      result = AuxMergeWorkerDrain(result, AuxDevelopmentWorkerDrain::pending);
  }
  try {
    result = AuxMergeWorkerDrain(result, AuxWorkerDrainFromUtility(
        AuxLoadedUtilityLifetime::InspectRetainedClosures()));
  } catch (...) {
    // A failed image census is unknown, not an empty image set. Continue
    // closing actual workers; no snapshot allocation is needed for that pass.
    result = AuxMergeWorkerDrain(result, AuxDevelopmentWorkerDrain::untracked);
  }
  {
    std::lock_guard<std::mutex> lock(state_->clean->mutex);
    state_->clean->factory_settled = result == AuxDevelopmentWorkerDrain::drained;
    state_->clean->images_settled = result == AuxDevelopmentWorkerDrain::drained;
    if (result != AuxDevelopmentWorkerDrain::drained &&
        result != AuxDevelopmentWorkerDrain::pending) state_->clean->unknown = true;
  }
  for (size_t i = 0; i < worker_count; ++i) {
    std::shared_ptr<Worker> worker;
    {
      std::lock_guard<std::mutex> lock(state_->mutex);
      worker = state_->workers[i]; // shared_ptr copy does not allocate.
    }
    result = AuxMergeWorkerDrain(result, worker->Close(true));
    DetachCompletedEnvironment(worker);
  }
  // Browser grant retirement intentionally remains pending until the real
  // browser peer proves teardown. Retain each exact Owner across Swift/FS work;
  // never hold a native host/Worker mutex across this callback.
  for (size_t i = 0; i < worker_count; ++i) {
    std::shared_ptr<Worker> worker;
    { std::lock_guard<std::mutex> lock(state_->mutex); worker = state_->workers[i]; }
    std::shared_ptr<Owner> owner;
    { std::lock_guard<std::mutex> lock(worker->mutex); owner = worker->owner; }
    if (owner && ObserveOwnerCleanSettlement(owner->retained) == 0) {
      const int32_t clean = AuxCompleteDevelopmentOwnerBrowserCleanShutdown(owner->retained);
      if (clean == 2 || clean < 0) {
        std::lock_guard<std::mutex> lock(worker->mutex);
        worker->retirement_failure = AuxDevelopmentWorkerDrain::untracked;
      }
    }
  }
  // Recompute instead of permanently merging a pre-ACK pending observation.
  result = AuxDevelopmentWorkerDrain::drained;
  {
    std::lock_guard<std::mutex> lock(state_->clean->mutex);
    if (state_->clean->unknown) result = AuxDevelopmentWorkerDrain::untracked;
    else if (!state_->clean->factory_settled || !state_->clean->images_settled)
      result = AuxDevelopmentWorkerDrain::pending;
  }
  for (size_t i = 0; i < worker_count; ++i) {
    std::shared_ptr<Worker> worker;
    { std::lock_guard<std::mutex> lock(state_->mutex); worker = state_->workers[i]; }
    result = AuxMergeWorkerDrain(result, worker->Close(true));
    DetachCompletedEnvironment(worker);
  }
  return result;
}
