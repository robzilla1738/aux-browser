// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/aux/account_profile_updater.h"

#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/callback_list.h"
#include "base/files/file_path.h"
#include "base/files/file_path_watcher.h"
#include "base/functional/bind.h"
#include "base/json/json_writer.h"
#include "base/location.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/scoped_observation.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/single_thread_task_runner.h"
#include "base/task/task_traits.h"
#include "base/task/thread_pool.h"
#include "base/time/time.h"
#include "base/values.h"
#include "chrome/browser/aux/account_profile_avatar.h"
#include "chrome/browser/aux/account_profile_prefs.h"
#include "chrome/browser/aux/account_profile_source.h"
#include "chrome/browser/aux/browser_platform.h"
#include "chrome/browser/aux/daemon_supervisor.h"
#include "chrome/browser/aux/installation_auth.h"
#include "chrome/browser/aux/profile_identity.h"
#include "chrome/browser/aux/profile_state.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/net/system_network_context_manager.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_attributes_storage.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/profiles/profile_observer.h"
#include "chrome/browser/profiles/profile_selections.h"
#include "chrome/browser/sync/sync_service_factory.h"
#include "chrome/browser/ui/aux_feature_lifecycle.h"
#include "components/keyed_service/core/keyed_service.h"
#include "components/prefs/pref_change_registrar.h"
#include "components/prefs/pref_service.h"
#include "components/sync/service/sync_prefs.h"
#include "components/sync/service/sync_service.h"
#include "components/sync/service/sync_user_settings.h"
#include "google_apis/gaia/gaia_id.h"
#include "net/http/http_request_headers.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/shared_url_loader_factory.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "services/network/public/mojom/fetch_api.mojom.h"
#include "url/gurl.h"

namespace aux {
namespace {

constexpr char kProfileIdPref[] = "aux.profile_id";
constexpr char kAccountUserIdPref[] = "aux.account_user_id";
constexpr char kAccountIdPref[] = "aux.account_id";
constexpr char kBootstrapCompletePref[] = "aux.bootstrap_complete";
constexpr char kSyncEncryptionBootstrapTokenPerAccountPref[] =
    "sync.encryption_bootstrap_token_per_account";
constexpr char kAccountsFilename[] = "accounts.json";
constexpr std::string_view kDaemonAuthPrefix = "AuxDaemonSessionToken ";
constexpr base::TimeDelta kPersistTimeout = base::Seconds(10);
constexpr size_t kPersistMaxResponseBytes = 64 * 1024;

bool HasDaemonAuthorizationToken(std::string_view header) {
  return header.size() > kDaemonAuthPrefix.size() &&
         base::StartsWith(header, kDaemonAuthPrefix);
}

constexpr net::NetworkTrafficAnnotationTag kBindingPersistTrafficAnnotation =
    net::DefineNetworkTrafficAnnotation("aux_profile_binding_sync", R"(
        semantics {
          sender: "Aux Account Profile Updater"
          description:
            "Persists or deletes the profile-to-account binding metadata with "
            "the local Aux daemon on loopback so native messaging leases and "
            "account bindings stay consistent across profiles."
          trigger:
            "Triggered when the profile's resolved account binding needs to be "
            "recorded, repaired, or removed in the local Aux daemon."
          data:
            "Profile identifier, profile path, optional profile index, and "
            "bound account identifier."
          destination: LOCAL
        }
        policy {
          cookies_allowed: NO
          setting: "Cannot be disabled while using Aux profiles."
          policy_exception_justification: "Local loopback daemon IPC only."
        })");

std::string ReadStringPref(const PrefService* prefs, std::string_view key) {
  return prefs ? prefs->GetString(key) : std::string();
}

std::optional<int> ReadAccountIdPref(const PrefService* prefs) {
  if (!prefs) {
    return std::nullopt;
  }
  const int id = prefs->GetInteger(kAccountIdPref);
  return id >= 0 ? std::optional<int>(id) : std::nullopt;
}

bool PostSerializedToDaemon(std::string_view endpoint_path,
                            std::string_view auth,
                            std::string body) {
  if (!HasDaemonAuthorizationToken(auth) || !g_browser_process ||
      !g_browser_process->system_network_context_manager()) {
    return false;
  }
  scoped_refptr<network::SharedURLLoaderFactory> factory =
      g_browser_process->system_network_context_manager()
          ->GetSharedURLLoaderFactory();
  if (!factory) {
    return false;
  }

  auto request = std::make_unique<network::ResourceRequest>();
  request->url = GURL(std::string("http://127.0.0.1:") +
                      base::NumberToString(kDaemonPort) +
                      std::string(endpoint_path));
  request->method = "POST";
  request->credentials_mode = network::mojom::CredentialsMode::kOmit;
  request->redirect_mode = network::mojom::RedirectMode::kError;
  request->headers.SetHeader(net::HttpRequestHeaders::kAuthorization, auth);

  std::unique_ptr<network::SimpleURLLoader> loader =
      network::SimpleURLLoader::Create(std::move(request),
                                       kBindingPersistTrafficAnnotation);
  if (!loader) {
    return false;
  }
  loader->SetTimeoutDuration(kPersistTimeout);
  loader->AttachStringForUpload(std::move(body), "application/json");
  network::SimpleURLLoader* raw_loader = loader.get();
  raw_loader->DownloadToString(
      factory.get(),
      base::BindOnce([](std::unique_ptr<network::SimpleURLLoader>,
                        std::optional<std::string>) {},
                     std::move(loader)),
      kPersistMaxResponseBytes);
  return true;
}

bool PostToDaemon(std::string_view endpoint_path,
                  base::DictValue payload,
                  std::optional<int> profile_index) {
  const std::string& auth = BrowserPlatform::Get().authorization();
  if (!HasDaemonAuthorizationToken(auth)) {
    return false;
  }
  if (profile_index.has_value()) {
    payload.Set("profileIndex", *profile_index);
  }
  std::optional<std::string> body = base::WriteJson(payload);
  if (!body) {
    return false;
  }
  return PostSerializedToDaemon(endpoint_path, auth, std::move(*body));
}

class RegistryWatcher {
 public:
  RegistryWatcher() = default;
  ~RegistryWatcher() = default;

  void Start(base::FilePath path,
             scoped_refptr<base::SequencedTaskRunner> notify_runner,
             base::RepeatingCallback<void(bool)> on_event,
             base::OnceClosure on_start_failed) {
    const bool ok = watcher_.Watch(
        path, base::FilePathWatcher::Type::kNonRecursive,
        base::BindRepeating(
            [](scoped_refptr<base::SequencedTaskRunner> runner,
               base::RepeatingCallback<void(bool)> callback,
               const base::FilePath&,
               bool error) {
              runner->PostTask(FROM_HERE, base::BindOnce(callback, error));
            },
            notify_runner, std::move(on_event)));
    if (!ok) {
      notify_runner->PostTask(FROM_HERE, std::move(on_start_failed));
    }
  }

 private:
  base::FilePathWatcher watcher_;
};

}  // namespace

class AccountProfileUpdater final : public KeyedService,
                                    public ProfileObserver,
                                    public ProfileAttributesStorage::Observer {
 public:
  AccountProfileUpdater(Profile* profile, ProfileAttributesStorage* storage)
      : profile_(profile),
        profile_path_(profile_->GetPath()),
        avatar_(profile_, storage),
        watch_runner_(base::ThreadPool::CreateSequencedTaskRunner(
            {base::MayBlock(), base::TaskPriority::BEST_EFFORT})) {
    profile_observation_.Observe(profile_);
    if (storage) {
      storage_observation_.Observe(storage);
    }
    if (PrefService* prefs = profile_->GetPrefs()) {
      pref_registrar_.Init(prefs);
      if (prefs->FindPreference(kProfileIdPref)) {
        pref_registrar_.Add(
            kProfileIdPref,
            base::BindRepeating(&AccountProfileUpdater::Refresh,
                                weak_.GetWeakPtr()));
      }
    }
    cookie_restore_subscription_ = ObserveProfileCookieRestoreFinished(
        profile_,
        base::BindRepeating(&AccountProfileUpdater::OnCookieRestoreFinished,
                            weak_.GetWeakPtr()));
    daemon_auth_subscription_ =
        BrowserPlatform::Get().ObserveDaemonAuthorization(base::BindRepeating(
            &AccountProfileUpdater::Refresh, weak_.GetWeakPtr()));

    auto alive = weak_.GetWeakPtr();
    avatar_.RestoreFromPrefs();
    if (!alive || shut_down_ || !profile_) {
      return;
    }
    Refresh();
  }

  ~AccountProfileUpdater() override { ResetWatcher(); }

  void Shutdown() override {
    shut_down_ = true;
    weak_.InvalidateWeakPtrs();
    pref_registrar_.Reset();
    cookie_restore_subscription_ = {};
    daemon_auth_subscription_ = {};
    local_feature_subscription_ = {};
    ResetWatcher();
    if (profile_observation_.IsObserving()) {
      profile_observation_.Reset();
    }
    profile_ = nullptr;
    if (storage_observation_.IsObserving()) {
      storage_observation_.Reset();
    }
    avatar_.Shutdown();
  }

  void OnProfileInitializationComplete(Profile* profile) override {
    if (shut_down_ || !profile_ || profile != profile_) {
      return;
    }
    avatar_.RetryPending();
  }

  void OnProfileWillBeDestroyed(Profile* profile) override {
    if (profile == profile_) {
      Shutdown();
    }
  }

  void OnProfileWillBeRemoved(const base::FilePath& profile_path) override {
    if (shut_down_ || !profile_ || profile_path != profile_path_) {
      return;
    }
    base::DictValue payload;
    const std::string profile_id =
        ReadStringPref(profile_->GetPrefs(), kProfileIdPref);
    if (!profile_id.empty()) {
      payload.Set("profileId", profile_id);
    }
    if (!profile_path.empty()) {
      payload.Set("profilePath", profile_path.AsUTF8Unsafe());
    }
    PostToDaemon("/accounts/profile-binding/delete", std::move(payload),
                 std::nullopt);
  }

 private:
  bool IsAlive(const base::WeakPtr<AccountProfileUpdater>& alive) const {
    return alive && !shut_down_ && profile_ != nullptr;
  }

  void ResetWatcher() {
    watched_state_home_.clear();
    if (watcher_) {
      if (watch_runner_) {
        watch_runner_->DeleteSoon(FROM_HERE, std::move(watcher_));
      } else {
        watcher_.reset();
      }
    }
  }

  void EnsureRegistryWatcher(const base::FilePath& state_home) {
    if (state_home.empty()) {
      ResetWatcher();
      return;
    }
    if (watcher_ && watched_state_home_ == state_home) {
      return;
    }
    ResetWatcher();
    if (!watch_runner_) {
      return;
    }
    watched_state_home_ = state_home;
    const base::FilePath accounts_path =
        state_home.AppendASCII(kAccountsFilename);
    watcher_ = std::make_unique<RegistryWatcher>();
    watch_runner_->PostTask(
        FROM_HERE,
        base::BindOnce(&RegistryWatcher::Start,
                       base::Unretained(watcher_.get()), accounts_path,
                       base::SingleThreadTaskRunner::GetCurrentDefault(),
                       base::BindRepeating(&AccountProfileUpdater::OnWatchEvent,
                                           weak_.GetWeakPtr(), state_home),
                       base::BindOnce(&AccountProfileUpdater::OnWatchStartFailed,
                                      weak_.GetWeakPtr(), state_home)));
  }

  void OnWatchStartFailed(base::FilePath watched_home) {
    if (shut_down_ || watched_state_home_ != watched_home) {
      return;
    }
    ResetWatcher();
  }

  void OnWatchEvent(base::FilePath watched_home, bool error) {
    if (shut_down_ || !profile_) {
      return;
    }
    if (error && watched_state_home_ == watched_home) {
      ResetWatcher();
    }
    Refresh();
  }

  void EnsureLocalFeatureSubscription() {
    if (!local_feature_subscription_ && profile_) {
      local_feature_subscription_ = ObserveAuxLocalFeatureSettled(
          profile_,
          base::BindRepeating(&AccountProfileUpdater::OnLocalFeatureSettled,
                              weak_.GetWeakPtr()));
    }
  }

  void OnCookieRestoreFinished() {
    if (shut_down_ || !profile_) {
      return;
    }
    if (read_in_flight_) {
      discard_in_flight_read_ = true;
      return;
    }
    if (waiting_for_cookie_restore_) {
      waiting_for_cookie_restore_ = false;
      Refresh();
    }
  }

  void OnLocalFeatureSettled() {
    if (shut_down_ || !profile_ || IsAuxLocalFeatureWritePending(profile_)) {
      return;
    }
    local_feature_subscription_ = {};
    if (waiting_for_local_feature_) {
      waiting_for_local_feature_ = false;
      Refresh();
    }
  }

  bool DeferIfLocalFeaturePending() {
    if (!profile_) {
      return true;
    }
    if (IsAuxLocalFeatureWritePending(profile_)) {
      waiting_for_local_feature_ = true;
      EnsureLocalFeatureSubscription();
      return true;
    }
    return false;
  }

  bool DeferIfPending() {
    if (DeferIfLocalFeaturePending()) {
      return true;
    }
    if (IsProfileCookieRestorePending(profile_)) {
      waiting_for_cookie_restore_ = true;
      return true;
    }
    return false;
  }

  void Refresh() {
    if (shut_down_ || !profile_) {
      return;
    }
    if (DeferIfPending()) {
      return;
    }
    if (read_in_flight_) {
      refresh_pending_ = true;
      return;
    }
    const base::FilePath state_home = StateHome();
    EnsureRegistryWatcher(state_home);

    const std::string binding_epoch = GetProfileCookieBindingEpoch(profile_);
    const std::string restore_epoch = GetProfileCookieRestoreEpoch(profile_);
    if (binding_epoch.empty() || restore_epoch.empty()) {
      return;
    }

    if (state_home.empty()) {
      OnRegistryLoaded(state_home, binding_epoch, restore_epoch, nullptr);
      return;
    }

    read_in_flight_ = true;
    discard_in_flight_read_ = false;

    auto result = std::make_unique<std::optional<base::DictValue>>();
    auto* result_ptr = result.get();
    base::ThreadPool::PostTaskAndReply(
        FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
        base::BindOnce(
            [](base::FilePath home, std::optional<base::DictValue>* out) {
              *out = ReadPrivateAccountRegistry(home);
            },
            state_home, result_ptr),
        base::BindOnce(&AccountProfileUpdater::OnRegistryLoaded,
                       weak_.GetWeakPtr(), state_home, binding_epoch,
                       restore_epoch, std::move(result)));
  }

  void OnRegistryLoaded(base::FilePath read_state_home,
                        std::string binding_epoch,
                        std::string restore_epoch,
                        std::unique_ptr<std::optional<base::DictValue>> state) {
    read_in_flight_ = false;
    auto alive = weak_.GetWeakPtr();
    if (!IsAlive(alive)) {
      return;
    }
    if (discard_in_flight_read_) {
      discard_in_flight_read_ = false;
      if (IsProfileCookieRestorePending(profile_)) {
        waiting_for_cookie_restore_ = true;
        return;
      }
      refresh_pending_ = false;
      Refresh();
      return;
    }

    const base::FilePath current_home = StateHome();
    if (IsProfileCookieRestorePending(profile_)) {
      waiting_for_cookie_restore_ = true;
      return;
    }
    if (current_home != read_state_home ||
        GetProfileCookieBindingEpoch(profile_) != binding_epoch ||
        GetProfileCookieRestoreEpoch(profile_) != restore_epoch) {
      refresh_pending_ = false;
      Refresh();
      return;
    }

    if (!state || !state->has_value()) {
      avatar_.RestoreFromPrefs();
      if (!IsAlive(alive)) {
        return;
      }
      if (refresh_pending_) {
        refresh_pending_ = false;
        Refresh();
      }
      return;
    }

    const std::string profile_id = GetProfileId(profile_);
    if (!IsAlive(alive)) {
      return;
    }
    if (profile_id.empty()) {
      return;
    }

    PrefService* prefs = profile_->GetPrefs();
    AccountProfileSourceInput input;
    input.profile_path = profile_->GetPath();
    input.profile_id = profile_id;
    input.stored_user_id = ReadStringPref(prefs, kAccountUserIdPref);
    input.stored_account_id = ReadAccountIdPref(prefs);
    input.allow_binding = true;

    ProfileManager* pm =
        g_browser_process ? g_browser_process->profile_manager() : nullptr;
    input.is_last_used_loaded_profile =
        pm && pm->GetLastUsedProfileIfLoaded() == profile_;
    if (pm) {
      for (Profile* loaded : pm->GetLoadedProfiles()) {
        if (!loaded || loaded->IsOffTheRecord()) {
          continue;
        }
        PrefService* loaded_prefs = loaded->GetPrefs();
        AccountProfileClaim claim;
        claim.profile_path = loaded->GetPath();
        claim.user_id = ReadStringPref(loaded_prefs, kAccountUserIdPref);
        claim.account_id = ReadAccountIdPref(loaded_prefs);
        input.loaded_claims.push_back(std::move(claim));
      }
    }

    std::optional<AccountProfileProjection> projection =
        ProjectAccountProfileSource(base::Value(std::move(**state)), input);
    if (!IsAlive(alive)) {
      return;
    }
    if (!projection) {
      avatar_.RestoreFromPrefs();
      if (!IsAlive(alive)) {
        return;
      }
      if (refresh_pending_) {
        refresh_pending_ = false;
        Refresh();
      }
      return;
    }

    if (DeferIfLocalFeaturePending()) {
      return;
    }

    ApplyProjection(std::move(*projection));
    if (!IsAlive(alive)) {
      return;
    }
    if (refresh_pending_) {
      refresh_pending_ = false;
      Refresh();
    }
  }

  bool WriteAccountBinding(PrefService* prefs,
                           const AccountProfileRecord& account,
                           const base::WeakPtr<AccountProfileUpdater>& alive) {
    if (account.user_id.empty() && account.id >= 0) {
      if (!ReadStringPref(prefs, kAccountUserIdPref).empty()) {
        ClearAccountProfileBinding(prefs);
        if (!IsAlive(alive)) {
          return false;
        }
      }
      if (prefs->GetInteger(kAccountIdPref) != account.id) {
        prefs->SetInteger(kAccountIdPref, account.id);
        if (!IsAlive(alive)) {
          return false;
        }
      }
      return true;
    }
    SetAccountProfileBinding(
        prefs, account.user_id,
        account.id >= 0 ? std::optional<int>(account.id) : std::nullopt);
    return IsAlive(alive);
  }

  bool WriteAccountPrefs(PrefService* prefs,
                         const AccountProfileRecord& account,
                         const base::WeakPtr<AccountProfileUpdater>& alive) {
    if (!WriteAccountBinding(prefs, account, alive)) {
      return false;
    }
    if (account.auth_paused) {
      SetAccountProfileAuthPaused(prefs, true);
      if (!IsAlive(alive)) {
        return false;
      }
      SetAccountProfileEmail(prefs, account.email,
                             account.has_persisted_session);
      if (!IsAlive(alive)) {
        return false;
      }
    } else {
      SetAccountProfileEmail(prefs, account.email,
                             account.has_persisted_session);
      if (!IsAlive(alive)) {
        return false;
      }
      SetAccountProfileAuthPaused(prefs, false);
      if (!IsAlive(alive)) {
        return false;
      }
    }
    SetAccountProfileDisplay(prefs, account.name, account.picture_url);
    return IsAlive(alive);
  }

  bool EnsureSyncFeatureSetupComplete(
      PrefService* prefs,
      const base::WeakPtr<AccountProfileUpdater>& alive) {
    if (syncer::SyncService* sync = SyncServiceFactory::GetForProfile(profile_)) {
      if (syncer::SyncUserSettings* settings = sync->GetUserSettings()) {
        if (!settings->IsInitialSyncFeatureSetupComplete()) {
          settings->SetInitialSyncFeatureSetupComplete();
        }
        return IsAlive(alive);
      }
    }
    syncer::SyncPrefs sync_prefs(prefs);
    if (!sync_prefs.IsInitialSyncFeatureSetupComplete()) {
      sync_prefs.SetInitialSyncFeatureSetupComplete();
    }
    return IsAlive(alive);
  }

  bool ClearSyncBootstrapState(
      PrefService* prefs,
      const base::WeakPtr<AccountProfileUpdater>& alive) {
    if (!prefs) {
      return IsAlive(alive);
    }
    syncer::SyncPrefs sync_prefs(prefs);
    const std::string stored_user = ReadStringPref(prefs, kAccountUserIdPref);
    if (!stored_user.empty()) {
      sync_prefs.ClearEncryptionBootstrapTokenForAccount(GaiaId(stored_user));
      if (!IsAlive(alive)) {
        return false;
      }
    }
    if (sync_prefs.IsInitialSyncFeatureSetupComplete()) {
      prefs->SetDict(kSyncEncryptionBootstrapTokenPerAccountPref,
                     base::DictValue());
      if (!IsAlive(alive)) {
        return false;
      }
    }
    sync_prefs.ClearCachedPassphraseType();
    return IsAlive(alive);
  }

  void ResetEnsureDedup() {
    last_ensure_auth_.clear();
    last_ensure_body_.clear();
  }

  void PersistAccountBindingDeduped(base::DictValue payload,
                                    std::optional<int> profile_index) {
    const std::string& auth = BrowserPlatform::Get().authorization();
    if (!HasDaemonAuthorizationToken(auth)) {
      ResetEnsureDedup();
      return;
    }
    if (profile_index.has_value()) {
      payload.Set("profileIndex", *profile_index);
    }
    std::optional<std::string> body = base::WriteJson(payload);
    if (!body) {
      ResetEnsureDedup();
      return;
    }
    if (auth == last_ensure_auth_ && *body == last_ensure_body_) {
      return;
    }
    std::string body_copy = *body;
    if (PostSerializedToDaemon("/trpc/accounts.ensureProfileAccount", auth,
                               std::move(*body))) {
      last_ensure_auth_ = auth;
      last_ensure_body_ = std::move(body_copy);
    } else {
      ResetEnsureDedup();
    }
  }

  void ApplyProjection(AccountProfileProjection projection) {
    auto alive = weak_.GetWeakPtr();
    if (!IsAlive(alive)) {
      return;
    }
    PrefService* prefs = profile_->GetPrefs();
    if (!prefs) {
      return;
    }

    if (projection.global_onboarding_complete && g_browser_process &&
        g_browser_process->local_state()) {
      g_browser_process->local_state()->SetBoolean(kInstallationOnboardedPref,
                                                   true);
      if (!IsAlive(alive)) {
        return;
      }
    }

    if (projection.auto_bound && projection.account.has_value()) {
      if (!WriteAccountPrefs(prefs, *projection.account, alive)) {
        return;
      }
      if (!EnsureSyncFeatureSetupComplete(prefs, alive)) {
        return;
      }
    }

    const bool was_bootstrap = prefs->GetBoolean(kBootstrapCompletePref);
    prefs->SetBoolean(kBootstrapCompletePref, projection.bootstrap_complete);
    if (!IsAlive(alive)) {
      return;
    }
    if (was_bootstrap && !projection.bootstrap_complete) {
      if (!ClearSyncBootstrapState(prefs, alive)) {
        return;
      }
    }

    if (projection.clear_binding || !projection.account) {
      ResetEnsureDedup();
      avatar_.ClearOwnedPicture();
      if (!IsAlive(alive)) {
        return;
      }
      if (!ClearSyncBootstrapState(prefs, alive)) {
        return;
      }
      ClearAccountProfileBinding(prefs);
      if (!IsAlive(alive)) {
        return;
      }
      avatar_.ClearAccountAttributes();
      return;
    }

    const std::optional<int> profile_index = GetProfileIndex(profile_);
    if (!IsAlive(alive)) {
      return;
    }
    if (projection.binding_to_persist) {
      PostToDaemon("/accounts/profile-binding",
                   std::move(*projection.binding_to_persist), profile_index);
      if (!IsAlive(alive)) {
        return;
      }
    }
    if (projection.account_binding_to_persist) {
      PersistAccountBindingDeduped(
          std::move(*projection.account_binding_to_persist), profile_index);
      if (!IsAlive(alive)) {
        return;
      }
    } else {
      ResetEnsureDedup();
    }

    const AccountProfileRecord& account = *projection.account;
    const bool is_connected =
        !account.email.empty() &&
        (account.has_persisted_session || account.auth_paused);
    if (!is_connected) {
      avatar_.ClearOwnedPicture();
      if (!IsAlive(alive)) {
        return;
      }
      if (!WriteAccountBinding(prefs, account, alive)) {
        return;
      }
      SetAccountProfileEmail(prefs, std::string(), false);
      if (!IsAlive(alive)) {
        return;
      }
      SetAccountProfileAuthPaused(prefs, false);
      if (!IsAlive(alive)) {
        return;
      }
      SetAccountProfileDisplay(prefs, std::string(), std::string());
      if (!IsAlive(alive)) {
        return;
      }
      avatar_.ClearAccountAttributes();
      return;
    }

    if (!WriteAccountPrefs(prefs, account, alive)) {
      return;
    }
    const std::string display_name =
        account.name.empty() ? account.email : account.name;
    avatar_.SetAccountAttributes(display_name, account.email);
    if (!IsAlive(alive)) {
      return;
    }
    avatar_.Refresh(account.picture_url);
    if (!IsAlive(alive)) {
      return;
    }
    EnsureSyncFeatureSetupComplete(prefs, alive);
  }

  raw_ptr<Profile> profile_;
  const base::FilePath profile_path_;
  base::ScopedObservation<Profile, ProfileObserver> profile_observation_{this};
  base::ScopedObservation<ProfileAttributesStorage,
                          ProfileAttributesStorage::Observer>
      storage_observation_{this};
  AccountProfileAvatar avatar_;
  PrefChangeRegistrar pref_registrar_;
  base::CallbackListSubscription cookie_restore_subscription_;
  base::CallbackListSubscription daemon_auth_subscription_;
  base::CallbackListSubscription local_feature_subscription_;
  scoped_refptr<base::SequencedTaskRunner> watch_runner_;
  base::FilePath watched_state_home_;
  std::unique_ptr<RegistryWatcher> watcher_;
  std::string last_ensure_auth_;
  std::string last_ensure_body_;
  bool read_in_flight_ = false;
  bool refresh_pending_ = false;
  bool waiting_for_local_feature_ = false;
  bool waiting_for_cookie_restore_ = false;
  bool discard_in_flight_read_ = false;
  bool shut_down_ = false;
  base::WeakPtrFactory<AccountProfileUpdater> weak_{this};
};

// static
AccountProfileUpdaterFactory* AccountProfileUpdaterFactory::GetInstance() {
  static base::NoDestructor<AccountProfileUpdaterFactory> instance;
  return instance.get();
}

// static
AccountProfileUpdater* AccountProfileUpdaterFactory::GetForProfile(
    Profile* profile) {
  return static_cast<AccountProfileUpdater*>(
      GetInstance()->GetServiceForBrowserContext(profile, /*create=*/true));
}

AccountProfileUpdaterFactory::AccountProfileUpdaterFactory()
    : ProfileKeyedServiceFactory(
          "AuxProfileAttributesUpdater",
          ProfileSelections::Builder()
              .WithRegular(ProfileSelection::kOriginalOnly)
              .Build()) {
  DependsOn(SyncServiceFactory::GetInstance());
}

AccountProfileUpdaterFactory::~AccountProfileUpdaterFactory() = default;

std::unique_ptr<KeyedService>
AccountProfileUpdaterFactory::BuildServiceInstanceForBrowserContext(
    content::BrowserContext* context) const {
  Profile* profile = Profile::FromBrowserContext(context);
  if (!profile || !g_browser_process || !g_browser_process->profile_manager()) {
    return nullptr;
  }
  return std::make_unique<AccountProfileUpdater>(
      profile,
      &g_browser_process->profile_manager()->GetProfileAttributesStorage());
}

bool AccountProfileUpdaterFactory::ServiceIsCreatedWithBrowserContext() const {
  return false;
}

}  // namespace aux
