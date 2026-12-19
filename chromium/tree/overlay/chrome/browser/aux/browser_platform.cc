// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/aux/browser_platform.h"

#include <memory>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/location.h"
#include "base/logging.h"
#include "base/no_destructor.h"
#include "base/run_loop.h"
#include "base/strings/string_util.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/task_traits.h"
#include "base/task/thread_pool.h"
#include "base/task/thread_pool/thread_pool_instance.h"
#include "base/time/time.h"
#include "chrome/browser/aux/AuxNativeParentColdLaunch.h"
#include "chrome/browser/aux/AuxSelectedStateHome.h"
#include "chrome/browser/aux/aux_startup_marks.h"
#include "chrome/browser/aux/installation_auth.h"
#include "chrome/browser/aux/ordinary_startup_build.h"

namespace aux {
namespace {

constexpr std::string_view kDaemonAuthPrefix = "AuxDaemonSessionToken ";
constexpr base::TimeDelta kStartupPollInterval = base::Milliseconds(10);
constexpr base::TimeDelta kStartupExtensionDeadline = base::Seconds(5);

std::vector<ComponentManifest> LoadBundledComponentManifests() {
  const std::optional<BundlePaths> paths = BundlePaths::FromBrowserExecutable();
  if (!paths) {
    return {};
  }
  std::optional<std::vector<ComponentManifest>> components =
      ReadBundledComponents(*paths);
  if (!components) {
    return {};
  }
  return std::move(*components);
}

bool HasDaemonAuthorizationToken(std::string_view header) {
  return header.size() > kDaemonAuthPrefix.size() &&
         base::StartsWith(header, kDaemonAuthPrefix);
}

}  // namespace

// static
BrowserPlatform& BrowserPlatform::Get() {
  static base::NoDestructor<BrowserPlatform> instance;
  return *instance;
}

BrowserPlatform::BrowserPlatform() = default;

BrowserPlatform::~BrowserPlatform() = default;

void BrowserPlatform::PreloadComponents() {
  {
    std::lock_guard<std::mutex> lock(components_mutex_);
    if (components_preload_started_ || components_loaded_) {
      return;
    }
    if (!base::ThreadPoolInstance::Get()) {
      return;
    }
    components_preload_started_ = true;
  }

  const bool posted = base::ThreadPool::PostTask(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_BLOCKING},
      base::BindOnce(
          [](BrowserPlatform* self) {
            std::vector<ComponentManifest> loaded =
                LoadBundledComponentManifests();
            {
              std::lock_guard<std::mutex> lock(self->components_mutex_);
              self->components_ = std::move(loaded);
              self->components_loaded_ = true;
            }
            self->components_cv_.notify_all();
          },
          base::Unretained(this)));
  if (!posted) {
    std::lock_guard<std::mutex> lock(components_mutex_);
    components_preload_started_ = false;
  }
}

bool BrowserPlatform::Start(
    scoped_refptr<network::SharedURLLoaderFactory> factory) {
  if (direct_daemon_admission_closed_) {
    return false;
  }
  if (supervisor_) {
    std::lock_guard<std::mutex> lock(components_mutex_);
    return components_.size() == 1;
  }
  if (peer::ReadNativeSelectedStateHome().route !=
      peer::SelectedStateHomeRoute::current) {
    return false;
  }

  {
    std::unique_lock<std::mutex> lock(components_mutex_);
    if (!components_loaded_) {
      if (components_preload_started_) {
        components_cv_.wait(lock, [this] { return components_loaded_; });
      } else {
        lock.unlock();
        std::vector<ComponentManifest> loaded = LoadBundledComponentManifests();
        lock.lock();
        if (!components_loaded_) {
          components_ = std::move(loaded);
          components_loaded_ = true;
          components_cv_.notify_all();
        }
      }
    }
    if (components_.size() != 1) {
      LOG(ERROR) << "Aux bundled extension resources are missing or invalid";
      return false;
    }
  }

  if (direct_daemon_admission_closed_) {
    return false;
  }

  authorization_was_available_ = false;
  supervisor_ = DaemonSupervisor::AdoptInstalledNativeChild(
      std::move(factory),
      base::BindRepeating(&BrowserPlatform::DidChangeDaemonState,
                          weak_.GetWeakPtr()));
  if (!supervisor_) {
    return false;
  }
  supervisor_->Start();
  return true;
}

void BrowserPlatform::WaitForStartupExtensions(
    base::RepeatingCallback<bool()> extensions_ready,
    StartupReadinessObserver observe) {
  if (startup_state_ == StartupState::kDone) {
    return;
  }

  if (startup_state_ == StartupState::kNotStarted) {
    if (!extensions_ready || extensions_ready.Run()) {
      startup_state_ = StartupState::kDone;
      return;
    }
    startup_state_ = StartupState::kWaiting;
    startup_extensions_ready_ = std::move(extensions_ready);
    if (observe) {
      startup_subscription_ = std::move(observe).Run(base::BindRepeating(
          &BrowserPlatform::CheckStartupReadiness, base::Unretained(this)));
    } else {
      startup_timer_.Start(FROM_HERE, kStartupPollInterval,
                           base::BindRepeating(
                               &BrowserPlatform::CheckStartupReadiness,
                               base::Unretained(this)));
    }
    startup_deadline_timer_.Start(
        FROM_HERE, kStartupExtensionDeadline,
        base::BindOnce(&BrowserPlatform::FinishStartupWait,
                       base::Unretained(this)));
    CheckStartupReadiness();
    if (startup_state_ == StartupState::kDone) {
      return;
    }
  }

  base::RunLoop loop;
  startup_waiters_.push_back(loop.QuitClosure());
  loop.Run();
}

void BrowserPlatform::QuiesceDirectDaemonForMigration(
    DirectDaemonQuiesceCallback done) {
  direct_daemon_admission_closed_ = true;
  if (supervisor_) {
    supervisor_->QuiesceDirectDaemonForMigration(std::move(done));
    return;
  }
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE,
      base::BindOnce(std::move(done),
                     DirectDaemonQuiesceResult{
                         DirectDaemonQuiesceResult::Scope::kOwnedDirectDaemonOnly,
                         DirectDaemonQuiesceResult::Outcome::kNoOwnedProcess,
                         std::nullopt}));
}

void BrowserPlatform::QuiesceOwnedDirectHelpersForMigration(
    OwnedDirectHelperQuiesceCallback done) {
  direct_daemon_admission_closed_ = true;
  owned_helper_quiesce_.CloseRequested();
  if (owned_helper_quiesce_.Inspect().direct_daemon.has_value()) {
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE,
        base::BindOnce(std::move(done), InspectOwnedDirectHelperQuiesce()));
    return;
  }
  QuiesceDirectDaemonForMigration(base::BindOnce(
      [](base::WeakPtr<BrowserPlatform> self,
         OwnedDirectHelperQuiesceCallback callback,
         DirectDaemonQuiesceResult result) {
        if (!self) {
          return;
        }
        self->owned_helper_quiesce_.ObserveDirectResult(result);
        std::move(callback).Run(self->owned_helper_quiesce_.Inspect());
      },
      weak_.GetWeakPtr(), std::move(done)));
}

OwnedDirectHelperQuiesceObservation
BrowserPlatform::InspectOwnedDirectHelperQuiesce() const {
  return owned_helper_quiesce_.Inspect();
}

void BrowserPlatform::BeginShutdown() {
  if (!supervisor_ || daemon_shutdown_started_) {
    return;
  }
  direct_daemon_admission_closed_ = true;
  daemon_shutdown_started_ = true;
  supervisor_->Shutdown(base::BindOnce(
      [](BrowserPlatform* self) {
        self->daemon_shutdown_done_ = true;
        if (self->daemon_shutdown_waiter_) {
          std::move(self->daemon_shutdown_waiter_).Run();
        }
      },
      base::Unretained(this)));
}

void BrowserPlatform::Shutdown() {
  direct_daemon_admission_closed_ = true;
  // No posted reply may reach this object once shutdown has begun.
  weak_.InvalidateWeakPtrs();
  FinishStartupWait();
  loading_key_ = false;
  authorization_was_available_ = false;
  // Wait for a component preload still running, even if Start() never ran,
  // so no worker touches this object after Shutdown() returns.
  {
    std::unique_lock<std::mutex> lock(components_mutex_);
    if (components_preload_started_ && !components_loaded_) {
      components_cv_.wait(lock, [this] { return components_loaded_; });
    }
    if (!supervisor_) {
      components_.clear();
      return;
    }
  }
  BeginShutdown();
  if (!daemon_shutdown_done_) {
    base::RunLoop loop;
    daemon_shutdown_waiter_ = loop.QuitClosure();
    loop.Run();
  }
  // Keep the daemon handle and what it serves unless the drain verifiably
  // stopped it.
  if (supervisor_->state() != DaemonSupervisor::State::kStopped) {
    return;
  }
  supervisor_.reset();
  {
    std::lock_guard<std::mutex> lock(components_mutex_);
    components_.clear();
  }
  public_key_.reset();
}

bool BrowserPlatform::RegisterProfileComponents(
    base::RepeatingCallback<std::string(base::DictValue, const base::FilePath&)>
        installer) {
  std::vector<ComponentManifest> copies;
  {
    std::lock_guard<std::mutex> lock(components_mutex_);
    if (!components_loaded_ || components_.size() != 1) {
      return false;
    }
    copies.reserve(components_.size());
    for (const ComponentManifest& component : components_) {
      copies.push_back(
          {component.id, component.directory, component.manifest.Clone()});
    }
  }
  return RegisterBundledComponents(std::move(copies), std::move(installer));
}

CdpRequestFilter BrowserPlatform::CreateBrowserCdpFilter(uint16_t port) const {
  if (!public_key_) {
    return CdpRequestFilter();
  }
  std::set<std::string> origins = {
      std::string("chrome-extension://") + kAgentExtensionId,
      "devtools://devtools",
  };
  auto authority =
      std::make_shared<CdpAuthority>(*public_key_, port, std::move(origins));
  return CreateCdpRequestFilter(std::move(authority));
}

base::CallbackListSubscription BrowserPlatform::ObserveBrowserCdpAuthority(
    base::RepeatingClosure callback) {
  return cdp_authority_observers_.Add(std::move(callback));
}

const std::string& BrowserPlatform::authorization() const {
  if (supervisor_) {
    return supervisor_->authorization();
  }
  static const base::NoDestructor<std::string> kEmpty;
  return *kEmpty;
}

void BrowserPlatform::RequestDaemonAuthorization(
    bool force,
    DaemonAuthorizationCallback callback) {
  if (!direct_daemon_admission_closed_ && !daemon_shutdown_started_ &&
      supervisor_) {
    supervisor_->RequestAuthorization(force, std::move(callback));
    return;
  }
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(std::move(callback), std::nullopt));
}

base::CallbackListSubscription BrowserPlatform::ObserveDaemonAuthorization(
    base::RepeatingClosure callback) {
  return authorization_observers_.Add(std::move(callback));
}

base::CallbackListSubscription BrowserPlatform::ObserveDaemonState(
    base::RepeatingClosure callback) {
  return daemon_state_observers_.Add(std::move(callback));
}

void BrowserPlatform::RetryDaemon() {
  if (direct_daemon_admission_closed_ || daemon_shutdown_started_ ||
      !supervisor_) {
    return;
  }
  supervisor_->Start();
}

void BrowserPlatform::DidChangeDaemonState(DaemonSupervisor::State state,
                                           std::string error) {
  daemon_state_observers_.Notify();

  const bool authorized = state == DaemonSupervisor::State::kReady &&
                          HasDaemonAuthorizationToken(authorization());
  const bool became_authorized = authorized && !authorization_was_available_;
  authorization_was_available_ = authorized;
  if (became_authorized) {
    NoteDaemonAuthorizedForStartup();
    authorization_observers_.Notify();
  }

#if defined(AUX_SEALED_NATIVE_COLD_ENTRY)
  if (state == DaemonSupervisor::State::kReady) {
    peer::StartDeferredSealedStrictPass();
  }
#endif

  if (!public_key_ && !loading_key_ &&
      (state == DaemonSupervisor::State::kStarting ||
       state == DaemonSupervisor::State::kReady)) {
    loading_key_ = true;
    base::ThreadPool::PostTaskAndReplyWithResult(
        FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
        base::BindOnce(&LoadInstallationPublicKey, StateHome()),
        base::BindOnce(
            [](base::WeakPtr<BrowserPlatform> self,
               std::optional<crypto::keypair::PublicKey> key) {
              if (!self) {
                return;
              }
              self->loading_key_ = false;
              if (key) {
                self->public_key_ = std::move(*key);
                self->cdp_authority_observers_.Notify();
              }
            },
            weak_.GetWeakPtr()));
  }

  if (state == DaemonSupervisor::State::kFailed && !error.empty()) {
    LOG(ERROR) << error;
  }
}

void BrowserPlatform::CheckStartupReadiness() {
  if (startup_state_ != StartupState::kWaiting) {
    return;
  }
  if (!startup_extensions_ready_ || startup_extensions_ready_.Run()) {
    FinishStartupWait();
  }
}

void BrowserPlatform::FinishStartupWait() {
  if (startup_state_ == StartupState::kDone) {
    return;
  }
  const bool was_waiting = startup_state_ == StartupState::kWaiting;
  const bool ready = !was_waiting || !startup_extensions_ready_ ||
                     startup_extensions_ready_.Run();
  if (was_waiting && !ready) {
    LOG(WARNING)
        << "Aux Agent extension not ready yet; opening the browser anyway";
  }
  startup_timer_.Stop();
  startup_deadline_timer_.Stop();
  startup_subscription_ = {};
  startup_extensions_ready_.Reset();
  startup_state_ = StartupState::kDone;
  auto waiters = std::exchange(startup_waiters_, {});
  for (base::OnceClosure& quit : waiters) {
    if (quit) {
      std::move(quit).Run();
    }
  }
}

}  // namespace aux
