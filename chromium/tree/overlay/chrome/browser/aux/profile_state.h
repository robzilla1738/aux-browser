// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_AUX_PROFILE_STATE_H_
#define CHROME_BROWSER_AUX_PROFILE_STATE_H_
#include <optional>
#include <string>

#include "base/files/file_path.h"
#include "base/values.h"
namespace aux {
// Fixed owner-private Aux account registry; blocking, MayBlock worker only.
std::optional<base::DictValue> ReadPrivateAccountRegistry(const base::FilePath& home);
struct ProfileSecurityState {
  std::optional<int> account_id;
  std::optional<int> profile_index;
  bool bound = false;
  // Unset means registry identity could not be classified safely.
  std::optional<bool> local_only;
  std::string binding_error;
  bool local_anonymous = false;
  std::string bound_user_id;
  // Actual app-account:N current PWM UUID from authenticated accounts.list.
  std::string pwm_account_id;
  bool requires_password_verification = false;
  bool configured = false;
  bool locked = true;
  bool onboarding_complete = false;
  std::string error;
  bool matches_profile_index(int requested) const {
    return bound && requested >= 0 && profile_index &&
           *profile_index == requested;
  }
  bool allows_browsing() const {
    return bound && local_only.has_value() && binding_error.empty() &&
           configured && !locked && onboarding_complete;
  }
  // The agent feed needs a verified binding and finished onboarding, not a
  // Vault: Aux excludes the Vault product (vault-product-exclusion.mjs), so no
  // account is ever `configured` and unlocked, signed in or local.
  bool allows_agent() const {
    return bound && local_only.has_value() && binding_error.empty() &&
           account_id.has_value() && onboarding_complete;
  }
  // Why allows_agent() refuses, as the agent's detail; empty when it allows.
  std::string agent_refusal() const {
    if (!binding_error.empty()) return binding_error;
    if (!bound || !account_id) return "This Space isn't bound to an account";
    if (!local_only) return "This Space's account can't be identified";
    if (!onboarding_complete) return "Onboarding isn't complete";
    return std::string();
  }
};
// Local State's record that this Mac finished onboarding.
inline constexpr char kInstallationOnboardedPref[] = "aux.onboarding_completed";
// A profile signed in after this Mac finished onboarding is onboarded: signing
// in upgrades the local account in place (decision 7), and the account's own
// onboardingCompletedAt stays empty, since only onboarding with an account
// records it.
inline void ApplyInstallationOnboarding(bool installation_onboarded,
                                        ProfileSecurityState& state) {
  state.onboarding_complete = state.onboarding_complete || installation_onboarded;
}
// Blocking metadata only; call on a MayBlock task. Vault stays locked until
// authenticated FetchProfileSecurity verifies actual daemon accounts.list authStatus.
ProfileSecurityState ReadProfileSecurity(const base::FilePath& home,
                                         const base::FilePath& profile_path,
                                         const std::string& profile_id);
}  // namespace aux
#endif
