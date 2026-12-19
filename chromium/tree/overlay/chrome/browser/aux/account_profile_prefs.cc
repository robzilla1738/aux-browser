// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/aux/account_profile_prefs.h"

#include <algorithm>

#include "components/prefs/pref_service.h"

namespace aux {
namespace {
constexpr char kUserId[] = "aux.account_user_id";
constexpr char kAccountId[] = "aux.account_id";
constexpr char kEmail[] = "aux.account_email";
constexpr char kName[] = "aux.account_display_name";
constexpr char kPicture[] = "aux.account_profile_url";
constexpr char kSession[] = "aux.account_has_persisted_session";
constexpr char kPaused[] = "aux.account_auth_paused";

std::optional<std::string> NonEmpty(const PrefService* prefs, const char* key) {
  if (!HasAccountProfileSession(prefs)) {
    return std::nullopt;
  }
  const auto& value = prefs->GetString(key);
  return value.empty() ? std::nullopt : std::optional(value);
}
}  // namespace

void SetAccountProfileBinding(PrefService* prefs,
                              const std::string& user_id,
                              std::optional<int> account_id) {
  if (user_id.empty()) {
    ClearAccountProfileBinding(prefs);
    return;
  }
  prefs->SetString(kUserId, user_id);
  prefs->SetInteger(kAccountId, std::max(account_id.value_or(-1), -1));
}

void ClearAccountProfileBinding(PrefService* prefs) {
  prefs->SetInteger(kAccountId, -1);
  for (const char* key : {kUserId, kEmail, kName, kPicture}) {
    prefs->SetString(key, "");
  }
  prefs->SetBoolean(kSession, false);
  prefs->SetBoolean(kPaused, false);
  prefs->SetString("aux.sync_auth_diagnostic_message", "");
  prefs->SetString("aux.sync_encryption_diagnostic_message", "");
}

void SetAccountProfileEmail(PrefService* prefs,
                            const std::string& email,
                            bool has_persisted_session) {
  const bool session = !email.empty() && has_persisted_session;
  if (prefs->GetString(kEmail) != email) {
    prefs->SetString(kEmail, email);
  }
  if (prefs->GetBoolean(kSession) != session) {
    prefs->SetBoolean(kSession, session);
  }
}

void SetAccountProfileAuthPaused(PrefService* prefs, bool paused) {
  if (prefs->GetBoolean(kPaused) != paused) {
    prefs->SetBoolean(kPaused, paused);
  }
}

bool IsAccountProfileAuthPaused(const PrefService* prefs) {
  return prefs->GetBoolean(kPaused);
}

void SetAccountProfileDisplay(PrefService* prefs,
                              const std::string& display_name,
                              const std::string& profile_url) {
  prefs->SetString(kName, display_name);
  prefs->SetString(kPicture, profile_url);
}

// Bound by user id or by account number; a pref that is not registered reads
// as unset.
bool HasAccountProfileSession(const PrefService* prefs) {
  if (!prefs) {
    return false;
  }
  const auto flag = [prefs](const char* key) {
    return prefs->FindPreference(key) && prefs->GetBoolean(key);
  };
  const bool bound =
      (prefs->FindPreference(kUserId) && !prefs->GetString(kUserId).empty()) ||
      (prefs->FindPreference(kAccountId) && prefs->GetInteger(kAccountId) >= 0);
  return bound && (flag(kSession) || flag(kPaused));
}

std::optional<std::string> GetAccountProfileDisplayName(
    const PrefService* prefs) {
  return NonEmpty(prefs, kName);
}

std::optional<std::string> GetAccountProfilePictureUrl(
    const PrefService* prefs) {
  return NonEmpty(prefs, kPicture);
}
}  // namespace aux
