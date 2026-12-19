#include "AuxNativeParentConnectionBridge.h"
#include "AuxBrowserRootBridge.h"
#include "AuxNativePeerTransport.h"
#include <limits>
#include <algorithm>
#include <map>
#include <memory>
#include <mutex>
#include <unistd.h>

namespace {
const pid_t kBridgeImageProcess = getpid();
using aux::peer::AuthenticatedNativeParentConnection;
struct Record {
  std::shared_ptr<AuthenticatedNativeParentConnection> connection;
  uint64_t references = 1;
};
struct Registry {
  const pid_t process = getpid();
  std::mutex mutex;
  uint64_t last_handle = 0;
  std::map<uint64_t, Record> records;
};
Registry& Connections() { static auto* registry = new Registry; return *registry; }
}
extern "C" uint64_t AuxConnectActualNativeParent(mach_port_t right,
    SecRequirementRef requirement, const uint8_t* hash, size_t length, uint32_t timeout_ms) {
  try {
    // The C argument is an explicitly transferred current-process right, not
    // an inherited object. Own it before registry allocation or process refusal
    // so every return/exception consumes it exactly once.
    auto endpoint = aux::peer::NativeSendRight::AdoptReceivedRight(right);
    if (!endpoint.is_valid()) return 0;
    auto& registry = Connections();
    if (getpid() != registry.process) return 0;
    if (!hash || (length != 20 && length != 32)) return 0;
    auto policy = aux::peer::ExactCodePolicy::CopyNativePolicy(requirement, {hash, length});
    if (!policy) return 0;
    auto actual = AuthenticatedNativeParentConnection::Connect(std::move(endpoint), policy, timeout_ms);
    if (!actual) return 0;
    std::shared_ptr<AuthenticatedNativeParentConnection> retained(std::move(actual));
    std::lock_guard<std::mutex> lock(registry.mutex);
    if (registry.last_handle == std::numeric_limits<uint64_t>::max()) return 0;
    const auto handle = ++registry.last_handle;
    registry.records.emplace(handle, Record{std::move(retained), 1});
    return handle;
  } catch (...) { return 0; }
}
extern "C" int32_t AuxRetainNativeParentConnection(uint64_t handle) {
  auto& registry = Connections();
  if (getpid() != registry.process) return -3;
  std::lock_guard<std::mutex> lock(registry.mutex);
  auto found = registry.records.find(handle);
  if (found == registry.records.end() ||
      found->second.references == std::numeric_limits<uint64_t>::max()) return -1;
  ++found->second.references;
  return 0;
}
extern "C" void AuxReleaseNativeParentConnection(uint64_t handle) {
  auto& registry = Connections();
  if (getpid() != registry.process) return;
  std::shared_ptr<AuthenticatedNativeParentConnection> released;
  {
    std::lock_guard<std::mutex> lock(registry.mutex);
    auto found = registry.records.find(handle);
    if (found == registry.records.end()) return;
    if (--found->second.references == 0) {
      released = std::move(found->second.connection);
      registry.records.erase(found);
    }
  }
  // Last reference closes outside registry lock; in-flight real checks retain it.
  if (released) released->CloseAndInspect();
}
// Inspect only the retained authenticated channel. Swift also checks the
// actual kernel parent birth and the retained root/generation bindings.
extern "C" int32_t AuxInspectRetainedNativeParentConnection(uint64_t handle) {
  try {
    auto& registry = Connections();
    if (getpid() != registry.process) return -3;
    std::shared_ptr<AuthenticatedNativeParentConnection> actual;
    {
      std::lock_guard<std::mutex> lock(registry.mutex);
      auto found = registry.records.find(handle);
      if (found == registry.records.end()) return -1;
      actual = found->second.connection;
    }
    const auto snapshot = actual->Inspect();
    if (snapshot.wrong_process) return -3;
    if (snapshot.closed || snapshot.parent_pid <= 1 ||
        snapshot.parent_pid != getppid()) return -2;
    if (snapshot.selected_home_cleanup_unresolved ||
        snapshot.unresolved_receive_cleanup ||
        snapshot.unresolved_send_cleanup) return 1;
    return 0;
  } catch (...) { return -1; }
}

extern "C" int32_t AuxRevalidateNativeParentConnection(uint64_t handle, uint32_t timeout_ms) {
  try {
    auto& registry = Connections();
    if (getpid() != registry.process) return -3;
    std::shared_ptr<AuthenticatedNativeParentConnection> actual;
    {
      std::lock_guard<std::mutex> lock(registry.mutex);
      auto found = registry.records.find(handle);
      if (found == registry.records.end()) return -1;
      actual = found->second.connection;
    }
    switch (actual->Revalidate(timeout_ms)) {
      case aux::peer::ExchangeStatus::authenticated: return 0;
      case aux::peer::ExchangeStatus::timedOut: return 1;
      case aux::peer::ExchangeStatus::closed: return -2;
      case aux::peer::ExchangeStatus::wrongProcess: return -3;
      case aux::peer::ExchangeStatus::refused: return -1;
    }
  } catch (...) { return -1; }
  return -1;
}

extern "C" int32_t AuxNotifyNativeParentHttpReady(uint64_t handle, uint32_t timeout_ms) {
  try {
    auto& registry = Connections();
    if (getpid() != registry.process) return -3;
    std::shared_ptr<AuthenticatedNativeParentConnection> actual;
    {
      std::lock_guard<std::mutex> lock(registry.mutex);
      auto found = registry.records.find(handle);
      if (found == registry.records.end()) return -1;
      actual = found->second.connection;
    }
    switch (actual->NotifyHttpReady(timeout_ms)) {
      case aux::peer::ExchangeStatus::authenticated: return 0;
      case aux::peer::ExchangeStatus::timedOut: return 1;
      case aux::peer::ExchangeStatus::closed: return -2;
      case aux::peer::ExchangeStatus::wrongProcess: return -3;
      case aux::peer::ExchangeStatus::refused: return -1;
    }
  } catch (...) { return -1; }
  return -1;
}

extern "C" int32_t AuxSendAuthenticatedFreshColdHome(uint64_t handle, uint64_t ready_service, uint32_t timeout_ms) {
  try {
    auto& registry = Connections();
    if (getpid() != registry.process) return -3;
    std::shared_ptr<AuthenticatedNativeParentConnection> actual;
    {
      std::lock_guard<std::mutex> lock(registry.mutex);
      auto found = registry.records.find(handle);
      if (found == registry.records.end()) return -1;
      actual = found->second.connection;
    }
    const auto observed = actual->SendSelectedHome(ready_service, timeout_ms);
    if (observed.right_cleanup_unresolved) return -4;
    switch (observed.status) {
      case aux::peer::ExchangeStatus::authenticated: return 0;
      case aux::peer::ExchangeStatus::timedOut: return 1;
      case aux::peer::ExchangeStatus::closed: return -2;
      case aux::peer::ExchangeStatus::wrongProcess: return -3;
      case aux::peer::ExchangeStatus::refused: return -1;
    }
  } catch (...) { return -1; }
  return -1;
}
#if defined(AUX_NATIVE_DAEMON_AUTHORITY_SERVER)
namespace {
std::shared_ptr<AuthenticatedNativeParentConnection> ActualAuthorityConnection(uint64_t handle) {
  auto& registry = Connections();
  if (getpid() != registry.process) return {};
  std::lock_guard<std::mutex> lock(registry.mutex);
  auto found = registry.records.find(handle);
  return found == registry.records.end() ? nullptr : found->second.connection;
}
}
extern "C" int32_t AuxStartPreparedDaemonAuthorityServer(uint64_t parent, uint64_t provider,
                                                         uint32_t timeout_ms) {
  try {
    if (getpid() != Connections().process) return -3;
    auto actual = ActualAuthorityConnection(parent);
    return actual ? actual->StartPreparedDaemonAuthorityServer(provider, timeout_ms) : -1;
  } catch (...) { return -1; }
}
extern "C" int32_t AuxServicePreparedDaemonAuthorityServer(uint64_t parent, uint32_t timeout_ms) {
  try {
    if (getpid() != Connections().process) return -3;
    auto actual = ActualAuthorityConnection(parent);
    return actual ? actual->ServicePreparedDaemonAuthorityServer(timeout_ms) : -1;
  } catch (...) { return -1; }
}
extern "C" int32_t AuxClosePreparedDaemonAuthorityServer(uint64_t parent) {
  try {
    if (getpid() != Connections().process) return -2;
    auto actual = ActualAuthorityConnection(parent);
    return actual ? actual->ClosePreparedDaemonAuthorityServer() : -1;
  } catch (...) { return 2; } // Unknown close is retained/untracked, never drained.
}
#endif

#if defined(AUX_NATIVE_DAEMON_AUTHORITY_SERVER)
extern "C" int32_t AuxCopyAuthenticatedNativeParentBrowserRoot(uint64_t parent, uint32_t role,
    uint64_t* generation, int32_t* descriptor) {
  if (generation) *generation = 0;
  if (descriptor) *descriptor = -1;
  if (getpid() != kBridgeImageProcess) return -3;
  if (!generation || !descriptor || role < 1 || role > 2) return -1;
  try {
    auto actual = ActualAuthorityConnection(parent);
    return actual ? actual->CopyBrowserPrivateRoot(role, generation, descriptor, 2'000) : -1;
  } catch (...) { return -1; }
}
#endif

#if defined(AUX_NATIVE_DAEMON_AUTHORITY_SERVER)
extern "C" int32_t AuxCopyAuthenticatedBrowserDrainReport(uint64_t parent,
    uint64_t generation, const uint8_t* challenge, uint8_t* output) {
  if (!challenge || !output || getpid() != kBridgeImageProcess) return 3;
  try {
    auto actual = ActualAuthorityConnection(parent);
    if (!actual) return 3;
    aux::peer::BrowserDrainChallenge nonce{};
    std::copy_n(challenge, nonce.size(), nonce.begin());
    aux::peer::BrowserDrainReport report{};
    const auto result = actual->CopyBrowserDrainReport(generation, nonce, &report, 2'000);
    std::copy(report.begin(), report.end(), output);
    return result;
  } catch (...) { return 2; }
}
extern "C" int32_t AuxAcknowledgeAuthenticatedBrowserDrainReport(uint64_t parent,
    const uint8_t* input) {
  if (!input || getpid() != kBridgeImageProcess) return 3;
  try {
    auto actual = ActualAuthorityConnection(parent);
    if (!actual) return 3;
    aux::peer::BrowserDrainReport report{};
    std::copy_n(input, report.size(), report.begin());
    return actual->AcknowledgeBrowserDrainReport(report, 2'000);
  } catch (...) { return 2; }
}
#endif

#if defined(AUX_NATIVE_DAEMON_AUTHORITY_SERVER)
extern "C" int32_t AuxRequestAuthenticatedNativeHostStop(uint64_t handle,const uint8_t* lease) {
  if(!lease)return -1;
  try {
    if(getpid()!=Connections().process)return -3;
    auto actual=ActualAuthorityConnection(handle);
    return actual?actual->RequestNativeHostStop(std::span<const uint8_t,16>(lease,16),2'000):-1;
  }catch(...){return -1;}
}
#endif
