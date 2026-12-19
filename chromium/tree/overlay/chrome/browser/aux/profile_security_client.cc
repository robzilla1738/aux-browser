// SPDX-License-Identifier: Apache-2.0

#include "chrome/browser/aux/profile_security_client.h"

#include <memory>
#include <optional>
#include <string>
#include <utility>

#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/memory/ref_counted.h"
#include "base/strings/escape.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/task/thread_pool.h"
#include "base/time/time.h"
#include "base/uuid.h"
#include "chrome/browser/aux/profile_identity.h"
#include "chrome/browser/browser_process.h"
#include "components/prefs/pref_service.h"
#include "net/http/http_response_headers.h"
#include "net/http/http_status_code.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
#include "url/gurl.h"

namespace aux {
namespace {

constexpr char kAuthorizationScheme[] = "AuxDaemonSessionToken ";
constexpr char kChangedProfile[] =
    "Loaded profile identity changed during verification";
constexpr char kChangedAccount[] =
    "Profile account changed during Vault verification";
constexpr char kStatusUnavailable[] =
    "Authenticated Vault status is unavailable";

constexpr auto kStatusTimeout = base::Seconds(2);
constexpr size_t kMaximumReplyBytes = 64 * 1024;
constexpr auto kStatusTraffic =
    net::DefineNetworkTrafficAnnotation("aux_profile_account_status",
                                        R"(
      semantics {
        sender: "Aux profile account verification"
        description: "Read account security status from the bundled local daemon."
        trigger: "An Aux profile is listed or opened."
        data: "The local account number and current daemon session token."
        destination: LOCAL
      }
      policy {
        cookies_allowed: NO
        setting: "Part of local profile verification."
        policy_exception_justification: "No remote service is contacted."
      })");

struct VaultStatus {
  std::string account;
  bool configured;
  bool locked;
  bool requires_password_verification;
};

std::optional<VaultStatus> ReadVaultStatus(
    const std::optional<std::string>& response) {
  if (!response) {
    return std::nullopt;
  }

  auto envelope = base::JSONReader::ReadDict(*response, base::JSON_PARSE_RFC);
  const auto* result = envelope ? envelope->FindDict("result") : nullptr;
  const auto* data = result ? result->FindDict("data") : nullptr;
  if (!data) {
    return std::nullopt;
  }
  const auto* current = data->FindString("currentPwmAccountId");
  const auto* accounts = data->FindList("accounts");
  if (!current || !base::Uuid::ParseLowercase(*current).is_valid() ||
      !accounts) {
    return std::nullopt;
  }

  for (const auto& item : *accounts) {
    const auto* account = item.GetIfDict();
    const auto* id = account ? account->FindString("id") : nullptr;
    if (!id || *id != *current) {
      continue;
    }
    const auto* auth = account->FindDict("authStatus");
    if (!auth) {
      return std::nullopt;
    }
    const auto configured = auth->FindBool("isInitialized");
    const auto locked = auth->FindBool("isLocked");
    const auto needs_verification =
        auth->FindBool("requiresPasswordVerification");
    if (!configured || !locked || !needs_verification) {
      return std::nullopt;
    }
    return VaultStatus{*current, *configured, *locked, *needs_verification};
  }
  return std::nullopt;
}

bool MatchesBinding(const ProfileSecurityState& before,
                    const ProfileSecurityState& after) {
  return after.bound && after.binding_error.empty() &&
         before.account_id == after.account_id &&
         before.profile_index == after.profile_index &&
         before.local_only == after.local_only &&
         before.local_anonymous == after.local_anonymous &&
         before.bound_user_id == after.bound_user_id &&
         before.onboarding_complete == after.onboarding_complete;
}

class ProfileSecurityRequest : public base::RefCounted<ProfileSecurityRequest> {
 public:
  ProfileSecurityRequest(const base::FilePath& home,
                         const base::FilePath& path,
                         std::string profile_id,
                         scoped_refptr<network::SharedURLLoaderFactory> factory,
                         uint16_t port,
                         std::string authorization,
                         bool installation_onboarded,
                         base::OnceCallback<void(ProfileSecurityState)> done)
      : home_(home),
        profile_path_(path),
        profile_id_(std::move(profile_id)),
        factory_(std::move(factory)),
        port_(port),
        authorization_(std::move(authorization)),
        installation_onboarded_(installation_onboarded),
        done_(std::move(done)) {}

  void Start() {
    ReadMetadata(base::BindOnce(&ProfileSecurityRequest::DidRead,
                                base::WrapRefCounted(this)));
  }

 private:
  friend class base::RefCounted<ProfileSecurityRequest>;
  ~ProfileSecurityRequest() = default;

  void ReadMetadata(base::OnceCallback<void(ProfileSecurityState)> done) {
    base::ThreadPool::PostTaskAndReplyWithResult(
        FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
        base::BindOnce(&ReadProfileSecurity, home_, profile_path_, profile_id_),
        std::move(done));
  }

  void DidRead(ProfileSecurityState state) {
    // Only a cleanly classified binding is worth asking the daemon about.
    if (!state.bound || !state.local_only.has_value() ||
        !state.binding_error.empty() || !state.account_id || !factory_ ||
        port_ == 0 || !authorization_.starts_with(kAuthorizationScheme)) {
      Finish(std::move(state));
      return;
    }

    const auto query =
        base::WriteJson(base::DictValue().Set("accountId", *state.account_id));
    auto request = std::make_unique<network::ResourceRequest>();
    request->url =
        GURL(base::StrCat({"http://127.0.0.1:", base::NumberToString(port_),
                           "/trpc/passwordManager.accounts.list?input=",
                           base::EscapeQueryParamValue(*query, true)}));
    request->headers.SetHeader("Authorization", authorization_);
    request->credentials_mode = network::mojom::CredentialsMode::kOmit;
    request->redirect_mode = network::mojom::RedirectMode::kError;
    loader_ =
        network::SimpleURLLoader::Create(std::move(request), kStatusTraffic);
    loader_->SetTimeoutDuration(kStatusTimeout);
    loader_->DownloadToString(
        factory_.get(),
        base::BindOnce(&ProfileSecurityRequest::DidFetch,
                       base::WrapRefCounted(this), std::move(state)),
        kMaximumReplyBytes);
  }

  void DidFetch(ProfileSecurityState state,
                std::optional<std::string> response) {
    const auto* info = loader_->ResponseInfo();
    const bool ok = info && info->headers &&
                    info->headers->response_code() == net::HTTP_OK;
    loader_.reset();
    auto vault = ok ? ReadVaultStatus(response) : std::nullopt;
    if (!vault) {
      state.error = kStatusUnavailable;
      Finish(std::move(state));
      return;
    }
    state.pwm_account_id = std::move(vault->account);
    state.configured = vault->configured;
    // An uninitialized Vault counts as locked.
    state.locked = !vault->configured || vault->locked;
    state.requires_password_verification = vault->requires_password_verification;
    state.error.clear();
    // A rebinding while the status was in flight voids it.
    ReadMetadata(base::BindOnce(&ProfileSecurityRequest::DidRevalidate,
                                base::WrapRefCounted(this), std::move(state)));
  }

  void DidRevalidate(ProfileSecurityState verified,
                     ProfileSecurityState current) {
    if (!MatchesBinding(verified, current)) {
      current.error = kChangedAccount;
      Finish(std::move(current));
      return;
    }
    Finish(std::move(verified));
  }

  // Every answer passes through here.
  void Finish(ProfileSecurityState state) {
    ApplyInstallationOnboarding(installation_onboarded_, state);
    if (GetLoadedProfileIdForPath(profile_path_) != profile_id_) {
      state.configured = false;
      state.locked = true;
      state.binding_error = kChangedProfile;
      state.error = state.binding_error;
    }
    if (done_) {
      std::move(done_).Run(std::move(state));
    }
  }

  const base::FilePath home_;
  const base::FilePath profile_path_;
  const std::string profile_id_;
  const scoped_refptr<network::SharedURLLoaderFactory> factory_;
  const uint16_t port_;
  const std::string authorization_;
  const bool installation_onboarded_;
  base::OnceCallback<void(ProfileSecurityState)> done_;
  std::unique_ptr<network::SimpleURLLoader> loader_;
};

}  // namespace

void FetchProfileSecurity(
    const base::FilePath& home,
    const base::FilePath& profile_path,
    std::string profile_id,
    scoped_refptr<network::SharedURLLoaderFactory> factory,
    uint16_t port,
    std::string authorization,
    base::OnceCallback<void(ProfileSecurityState)> done) {
  const PrefService* local_state =
      g_browser_process ? g_browser_process->local_state() : nullptr;
  base::MakeRefCounted<ProfileSecurityRequest>(
      home, profile_path, std::move(profile_id), std::move(factory), port,
      std::move(authorization),
      local_state && local_state->GetBoolean(kInstallationOnboardedPref),
      std::move(done))
      ->Start();
}

}  // namespace aux
