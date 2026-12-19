// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_AUX_BROWSER_PLATFORM_H_
#define CHROME_BROWSER_AUX_BROWSER_PLATFORM_H_
#include <condition_variable>
#include <memory>
#include <mutex>
#include <optional>
#include <vector>

#include "base/no_destructor.h"
#include "base/callback_list.h"
#include "base/memory/weak_ptr.h"
#include "base/timer/timer.h"
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/aux/daemon_supervisor.h"
#include "chrome/browser/aux/owned_direct_helper_quiesce.h"
#include "chrome/browser/devtools/aux_cdp_authority.h"
namespace aux {
// Initialize browser components on the UI sequence before loading
// profiles. Check readiness once the profile extension services exist.
class BrowserPlatform {
 public:
  static BrowserPlatform& Get();
  // Starts reading bundle.json and the Agent extension manifest on ThreadPool
  // early so BrowserPlatform::Start() avoids blocking on a nested RunLoop.
  void PreloadComponents();
  bool Start(scoped_refptr<network::SharedURLLoaderFactory> factory);
  // Holds the first window only until the Agent extension has loaded (a
  // moment, bounded), never for the daemon: browsing starts at once and the
  // Agent's own surfaces show it starting until the daemon is ready.
  // `observe`, when given, subscribes a check to "an extension became ready";
  // without it readiness is polled.
  using StartupReadinessObserver = base::OnceCallback<base::CallbackListSubscription(
      base::RepeatingClosure)>;
  void WaitForStartupExtensions(base::RepeatingCallback<bool()> extensions_ready,
                                StartupReadinessObserver observe = {});
  using DirectDaemonQuiesceResult = aux::DirectDaemonQuiesceResult;
  using DirectDaemonQuiesceCallback =
      DaemonSupervisor::DirectDaemonQuiesceCallback;
  // Closes native direct-daemon Start/retry only; not an all-writers barrier.
  void QuiesceDirectDaemonForMigration(DirectDaemonQuiesceCallback done);
  using OwnedDirectHelperQuiesceCallback =
      base::OnceCallback<void(OwnedDirectHelperQuiesceObservation)>;
  // Synchronously closes these owned helpers, then returns direct-daemon result
  // with a carrier snapshot. A pending carrier snapshot is NOT successful drain.
  void QuiesceOwnedDirectHelpersForMigration(
      OwnedDirectHelperQuiesceCallback done);
  // UI sequence; fresh carrier snapshot, no polling timeout or inferred exit.
  OwnedDirectHelperQuiesceObservation InspectOwnedDirectHelperQuiesce() const;
  // Quit is irrevocable (every page agreed to close): the daemon starts
  // draining now, alongside window teardown. Shutdown waits for it.
  void BeginShutdown();
  void Shutdown();
  bool RegisterProfileComponents(
      base::RepeatingCallback<std::string(base::DictValue,
                                          const base::FilePath&)> installer);
  CdpRequestFilter CreateBrowserCdpFilter(uint16_t port) const;
  // UI sequence; fires only after the actual installation public key loads.
  // Subscribe before trying CreateBrowserCdpFilter to cover either ordering.
  base::CallbackListSubscription ObserveBrowserCdpAuthority(
      base::RepeatingClosure callback);
  // UI sequence. The installation public key, once it has loaded.
  const std::optional<crypto::keypair::PublicKey>& installation_public_key()
      const {
    return public_key_;
  }
  const std::string& authorization() const;
  using DaemonAuthorizationCallback = DaemonSupervisor::AuthorizationCallback;
  // UI sequence. Asynchronous actual authorization, with optional cache
  // invalidation when retrying once after an HTTP 401 response.
  void RequestDaemonAuthorization(bool force,
                                  DaemonAuthorizationCallback callback);
  // UI sequence. Add never calls inline; caller may inspect authorization()
  // after subscribing to cover an already-authenticated supervisor.
  base::CallbackListSubscription ObserveDaemonAuthorization(
      base::RepeatingClosure callback);
  // UI sequence. The daemon's current state; kStopped until it is first started.
  DaemonSupervisor::State daemon_state() const {
    return supervisor_ ? supervisor_->state() : DaemonSupervisor::State::kStopped;
  }
  std::string daemon_detail() const {
    return supervisor_ ? supervisor_->detail() : std::string();
  }
  const char* daemon_authentication_step() const {
    return supervisor_ ? supervisor_->authentication_step() : "idle";
  }
  uint64_t daemon_request_generation() const {
    return supervisor_ ? supervisor_->request_generation() : 0;
  }
  // The selected daemon's epoch while it is owned, else 0.
  uint64_t daemon_epoch() const {
    return supervisor_ ? supervisor_->daemon_epoch() : 0;
  }
  // The same daemon is authenticated again; it is not starting.
  bool daemon_reauthenticating() const {
    return supervisor_ && supervisor_->Reauthenticating();
  }
  base::CallbackListSubscription ObserveDaemonState(base::RepeatingClosure callback);
  // Tries a failed daemon now instead of waiting for the backoff.
  void RetryDaemon();

 private:
  friend class base::NoDestructor<BrowserPlatform>;
  BrowserPlatform();
  ~BrowserPlatform();
  void DidChangeDaemonState(DaemonSupervisor::State state, std::string error);
  void CheckStartupReadiness();
  void FinishStartupWait();
  enum class StartupState { kNotStarted, kWaiting, kDone };
  StartupState startup_state_ = StartupState::kNotStarted;
  base::RepeatingCallback<bool()> startup_extensions_ready_;
  std::vector<base::OnceClosure> startup_waiters_;
  base::RepeatingTimer startup_timer_;
  base::OneShotTimer startup_deadline_timer_;
  base::CallbackListSubscription startup_subscription_;
  bool direct_daemon_admission_closed_ = false;
  bool daemon_shutdown_started_ = false;
  bool daemon_shutdown_done_ = false;
  base::OnceClosure daemon_shutdown_waiter_;
  OwnedDirectHelperQuiesceState owned_helper_quiesce_;
  bool loading_key_ = false;
  bool authorization_was_available_ = false;
  base::RepeatingClosureList authorization_observers_;
  base::RepeatingClosureList daemon_state_observers_;
  base::RepeatingClosureList cdp_authority_observers_;
  std::unique_ptr<DaemonSupervisor> supervisor_;
  std::mutex components_mutex_;
  std::condition_variable components_cv_;
  bool components_preload_started_ = false;
  bool components_loaded_ = false;
  std::vector<ComponentManifest> components_;
  std::optional<crypto::keypair::PublicKey> public_key_;
  base::WeakPtrFactory<BrowserPlatform> weak_{this};
};
}  // namespace aux
#endif
