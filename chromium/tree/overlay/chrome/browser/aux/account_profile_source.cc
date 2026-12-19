// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/aux/account_profile_source.h"

#include <optional>
#include <string>
#include <string_view>
#include <utility>

#include "base/strings/string_number_conversions.h"
#include "chrome/browser/aux/account_bootstrap_state.h"
#include "chrome/browser/aux/account_session_entry.h"

namespace aux {
namespace {

std::string ReadStringField(const base::DictValue& dict, std::string_view key) {
  const std::string* value = dict.FindString(key);
  return value ? *value : std::string();
}

bool IsLocalAccountDict(const base::DictValue& account) {
  const std::string* mode = account.FindString("mode");
  if (!mode || *mode != "local") {
    return false;
  }
  const std::string* user_id = account.FindString("userId");
  return !user_id || user_id->empty();
}

bool IsExplicitCloudMode(const base::DictValue& account) {
  const std::string* mode = account.FindString("mode");
  return mode && *mode == "cloud";
}

bool HasAnyPersistedSession(const base::DictValue* sessions) {
  if (!sessions) {
    return false;
  }
  for (const auto [key, value] : *sessions) {
    if (SessionEntryPresent(value.GetIfDict())) {
      return true;
    }
  }
  return false;
}

std::optional<AccountProfileRecord> ParseAccountRecord(
    const base::DictValue& account,
    const base::DictValue* sessions) {
  const std::optional<int> id = account.FindInt("id");
  if (!id) {
    return std::nullopt;
  }
  AccountProfileRecord record;
  record.id = *id;
  record.user_id = ReadStringField(account, "userId");
  record.name = ReadStringField(account, "name");
  record.email = ReadStringField(account, "email");
  record.picture_url = ReadStringField(account, "profileUrl");
  if (sessions) {
    record.has_persisted_session =
        SessionEntryPresent(sessions->FindDict(base::NumberToString(*id)));
  }
  const std::string* auth_status = account.FindString("authStatus");
  record.auth_paused = auth_status && *auth_status == "paused";
  return record;
}

AccountProfileRecord MakeLocalRecord(int id) {
  AccountProfileRecord record;
  record.id = id;
  return record;
}

bool HasUsableCloudAuth(const AccountProfileRecord& record) {
  return !record.user_id.empty() &&
         (record.has_persisted_session || record.auth_paused);
}

bool IsRegisteredLocalAccount(const base::DictValue& account,
                              const base::DictValue* sessions) {
  if (!IsLocalAccountDict(account)) {
    return false;
  }
  const std::optional<AccountProfileRecord> parsed =
      ParseAccountRecord(account, sessions);
  return parsed && parsed->id >= 0 && !parsed->has_persisted_session &&
         !parsed->auth_paused;
}

const base::DictValue* FindAccountById(const base::ListValue* accounts,
                                       std::optional<int> id) {
  if (!accounts || !id) {
    return nullptr;
  }
  for (const base::Value& item : *accounts) {
    const base::DictValue* account = item.GetIfDict();
    if (account && account->FindInt("id") == id) {
      return account;
    }
  }
  return nullptr;
}

const base::DictValue* FindAccountByUserId(const base::ListValue* accounts,
                                           std::string_view user_id) {
  if (!accounts || user_id.empty()) {
    return nullptr;
  }
  for (const base::Value& item : *accounts) {
    const base::DictValue* account = item.GetIfDict();
    if (!account || !account->FindInt("id").has_value()) {
      continue;
    }
    const std::string* item_user = account->FindString("userId");
    if (item_user && *item_user == user_id) {
      return account;
    }
  }
  return nullptr;
}

bool HasBoundUserId(const base::DictValue* binding) {
  const std::string* user_id = binding ? binding->FindString("userId") : nullptr;
  return user_id && !user_id->empty();
}

const base::DictValue* FindProfileBinding(
    const base::DictValue* bindings,
    const AccountProfileSourceInput& input) {
  if (!bindings) {
    return nullptr;
  }
  if (!input.profile_id.empty()) {
    const base::DictValue* exact = bindings->FindDict(input.profile_id);
    if (HasBoundUserId(exact)) {
      return exact;
    }
  }
  if (input.profile_path.empty()) {
    return nullptr;
  }
  for (const auto [key, value] : *bindings) {
    if (key.empty()) {
      continue;
    }
    const base::DictValue* entry = value.GetIfDict();
    if (!HasBoundUserId(entry)) {
      continue;
    }
    const std::string* path = entry->FindString("profilePath");
    if (path && *path == input.profile_path.value()) {
      return entry;
    }
  }
  return nullptr;
}

const base::DictValue* FindExactProfileAccountBinding(
    const base::DictValue* bindings,
    const AccountProfileSourceInput& input) {
  if (!bindings || input.profile_id.empty() || input.profile_path.empty()) {
    return nullptr;
  }
  const base::DictValue* entry = bindings->FindDict(input.profile_id);
  if (!entry) {
    return nullptr;
  }
  const std::string* profile_id = entry->FindString("profileId");
  const std::string* profile_path = entry->FindString("profilePath");
  const std::optional<int> account_id = entry->FindInt("accountId");
  if (!profile_id || *profile_id != input.profile_id || !profile_path ||
      *profile_path != input.profile_path.value() || !account_id ||
      *account_id < 0) {
    return nullptr;
  }
  return entry;
}

std::optional<base::DictValue> BuildBindingToPersist(
    const AccountProfileSourceInput& input,
    const AccountProfileRecord& account) {
  if (input.profile_id.empty() || account.user_id.empty()) {
    return std::nullopt;
  }
  base::DictValue payload;
  payload.Set("profileId", input.profile_id);
  payload.Set("userId", account.user_id);
  if (account.id >= 0) {
    payload.Set("accountId", account.id);
  }
  if (!input.profile_path.empty()) {
    payload.Set("profilePath", input.profile_path.value());
  }
  return payload;
}

std::optional<base::DictValue> BuildAccountBindingToPersist(
    const base::DictValue& state,
    const AccountProfileSourceInput& input,
    const AccountProfileRecord& account) {
  if (input.profile_id.empty() || input.profile_path.empty() ||
      account.id < 0) {
    return std::nullopt;
  }
  const base::DictValue* existing = FindExactProfileAccountBinding(
      state.FindDict("profileAccountBindings"), input);
  if (existing && existing->FindInt("accountId") == account.id) {
    return std::nullopt;
  }
  base::DictValue payload;
  payload.Set("profileId", input.profile_id);
  payload.Set("profilePath", input.profile_path.value());
  payload.Set("boundAccountId", account.id);
  if (!account.user_id.empty()) {
    payload.Set("boundUserId", account.user_id);
  }
  return payload;
}

bool ProfileBindingNeedsRepair(const base::DictValue& binding,
                               const AccountProfileSourceInput& input,
                               const AccountProfileRecord& account) {
  if (input.profile_id.empty() || account.user_id.empty()) {
    return false;
  }
  const std::string* stored_user = binding.FindString("userId");
  if (!stored_user || *stored_user != account.user_id) {
    return true;
  }
  if (binding.FindInt("accountId") != account.id) {
    return true;
  }
  return ReadStringField(binding, "profilePath") != input.profile_path.value();
}

}  // namespace

std::optional<AccountProfileProjection> ProjectAccountProfileSource(
    const base::Value& state,
    const AccountProfileSourceInput& input) {
  const base::DictValue* dict = state.GetIfDict();
  if (!dict) {
    return std::nullopt;
  }

  AccountProfileProjection projection;
  projection.global_onboarding_complete =
      EvaluateAccountBootstrapState(state, input.profile_id, input.profile_path,
                                    input.stored_user_id)
          .value_or(false);

  const base::ListValue* accounts = dict->FindList("accounts");
  const base::DictValue* sessions = dict->FindDict("sessions");
  const base::DictValue* account_bindings =
      dict->FindDict("profileAccountBindings");

  auto finalize_cleared = [&]() {
    if (input.stored_user_id.empty() ||
        FindAccountByUserId(accounts, input.stored_user_id) != nullptr) {
      projection.bootstrap_complete =
          EvaluateLegacyAccountBootstrapState(state, input.profile_id,
                                              input.profile_path, "")
              .value_or(false);
    }
    return std::move(projection);
  };

  // 1. Explicit cloud profileBindings entry (keyed by profile_id or exact path,
  //    requiring a non-empty key and non-empty userId).
  if (const base::DictValue* binding =
          FindProfileBinding(dict->FindDict("profileBindings"), input)) {
    const std::string* bound_user = binding->FindString("userId");
    const base::DictValue* account_dict =
        FindAccountByUserId(accounts, *bound_user);
    if (!account_dict) {
      return projection;
    }
    std::optional<AccountProfileRecord> record =
        ParseAccountRecord(*account_dict, sessions);
    if (!record) {
      return projection;
    }
    projection.clear_binding = false;
    projection.account = *record;
    projection.bootstrap_complete =
        EvaluateLegacyAccountBootstrapState(state, input.profile_id,
                                            input.profile_path, record->user_id)
            .value_or(false);
    if (ProfileBindingNeedsRepair(*binding, input, *record)) {
      projection.binding_to_persist = BuildBindingToPersist(input, *record);
    } else {
      projection.account_binding_to_persist =
          BuildAccountBindingToPersist(*dict, input, *record);
    }
    return projection;
  }

  const bool has_stored_identity =
      !input.stored_user_id.empty() || input.stored_account_id.has_value();

  // 2a. Exact profileAccountBindings registration:
  //     - Local registrations take precedence over stored browser prefs.
  //     - Explicit cloud registrations resolve directly when no stored identity
  //       conflicts with the registered row (handles duplicate userIds).
  const base::DictValue* registration =
      FindExactProfileAccountBinding(account_bindings, input);
  if (registration) {
    const std::optional<int> bound_id = registration->FindInt("accountId");
    const base::DictValue* reg_account = FindAccountById(accounts, bound_id);
    if (reg_account) {
      if (IsRegisteredLocalAccount(*reg_account, sessions)) {
        projection.clear_binding = false;
        projection.account = MakeLocalRecord(*bound_id);
        projection.bootstrap_complete = projection.global_onboarding_complete;
        return projection;
      }
      if (IsExplicitCloudMode(*reg_account)) {
        std::optional<AccountProfileRecord> reg_record =
            ParseAccountRecord(*reg_account, sessions);
        if (reg_record && HasUsableCloudAuth(*reg_record)) {
          if (!has_stored_identity) {
            projection.clear_binding = false;
            projection.auto_bound = true;
            projection.account = *reg_record;
            projection.bootstrap_complete =
                projection.global_onboarding_complete;
            return projection;
          }
          const bool stored_matches_reg =
              (input.stored_user_id.empty() ||
               input.stored_user_id == reg_record->user_id) &&
              (!input.stored_account_id ||
               *input.stored_account_id == reg_record->id);
          if (stored_matches_reg) {
            projection.clear_binding = false;
            projection.account = *reg_record;
            projection.bootstrap_complete =
                projection.global_onboarding_complete;
            return projection;
          }
        }
      }
    }
  }

  // 2b. Stored browser-side cloud account prefs (not yet in profileBindings).
  if (has_stored_identity) {
    std::string target_user = input.stored_user_id;
    if (target_user.empty() && input.stored_account_id.has_value() &&
        *input.stored_account_id >= 0) {
      if (const base::DictValue* by_id =
              FindAccountById(accounts, input.stored_account_id)) {
        target_user = ReadStringField(*by_id, "userId");
      }
    }
    const base::DictValue* stored_dict =
        FindAccountByUserId(accounts, target_user);
    if (stored_dict) {
      std::optional<AccountProfileRecord> record =
          ParseAccountRecord(*stored_dict, sessions);
      if (record && HasUsableCloudAuth(*record)) {
        projection.clear_binding = false;
        projection.account = *record;
        projection.bootstrap_complete =
            EvaluateLegacyAccountBootstrapState(
                state, input.profile_id, input.profile_path, record->user_id)
                .value_or(false);
        projection.binding_to_persist = BuildBindingToPersist(input, *record);
        return projection;
      }
    }
  }

  // Any existing profileAccountBindings entry for this profile_id that did not
  // resolve above blocks falling through to auto-bind.
  if (registration || (account_bindings && !input.profile_id.empty() &&
                       account_bindings->FindDict(input.profile_id))) {
    return finalize_cleared();
  }

  // 3. Auto-binding (only when allowed by caller).
  if (!input.allow_binding || !accounts) {
    return finalize_cleared();
  }

  const int current_id = dict->FindInt("currentAccountId").value_or(0);
  const bool any_persisted_session = HasAnyPersistedSession(sessions);

  // Select a single candidate row: prefer currentAccountId (default 0) when it
  // is authenticated (session or paused) or no persisted session exists;
  // otherwise take the first authenticated/paused row in `accounts`.
  const base::DictValue* chosen_dict = nullptr;
  std::optional<AccountProfileRecord> chosen_record;
  if (const base::DictValue* current = FindAccountById(accounts, current_id)) {
    std::optional<AccountProfileRecord> parsed =
        ParseAccountRecord(*current, sessions);
    if (parsed && (parsed->has_persisted_session || parsed->auth_paused ||
                   !any_persisted_session)) {
      chosen_dict = current;
      chosen_record = std::move(parsed);
    }
  }
  if (!chosen_dict) {
    for (const base::Value& item : *accounts) {
      const base::DictValue* account = item.GetIfDict();
      if (!account) {
        continue;
      }
      std::optional<AccountProfileRecord> parsed =
          ParseAccountRecord(*account, sessions);
      if (parsed && (parsed->has_persisted_session || parsed->auth_paused)) {
        chosen_dict = account;
        chosen_record = std::move(parsed);
        break;
      }
    }
  }
  if (!chosen_dict || !chosen_record) {
    return finalize_cleared();
  }

  // 3a. Local account auto-bind on the selected row.
  if (IsLocalAccountDict(*chosen_dict) && chosen_record->id >= 0 &&
      !chosen_record->has_persisted_session) {
    if (input.stored_user_id.empty() &&
        (!input.stored_account_id ||
         *input.stored_account_id == chosen_record->id)) {
      projection.clear_binding = false;
      projection.account = MakeLocalRecord(chosen_record->id);
      projection.bootstrap_complete = projection.global_onboarding_complete;
      projection.account_binding_to_persist =
          BuildAccountBindingToPersist(*dict, input, *projection.account);
      return projection;
    }
    return finalize_cleared();
  }

  // 3b. Cloud account auto-bind on the selected row's user. The account is
  //     the first row with that user id, which must itself be signed in.
  if (!has_stored_identity &&
      (chosen_record->has_persisted_session || chosen_record->auth_paused) &&
      !chosen_record->user_id.empty() && !chosen_record->email.empty()) {
    projection.auto_bound = true;
    const base::DictValue* bound_dict =
        FindAccountByUserId(accounts, chosen_record->user_id);
    std::optional<AccountProfileRecord> record =
        bound_dict ? ParseAccountRecord(*bound_dict, sessions) : std::nullopt;
    if (!record || !HasUsableCloudAuth(*record)) {
      return finalize_cleared();
    }
    projection.clear_binding = false;
    projection.account = *record;
    projection.bootstrap_complete =
        EvaluateLegacyAccountBootstrapState(state, input.profile_id,
                                            input.profile_path,
                                            record->user_id)
            .value_or(false);
    projection.binding_to_persist = BuildBindingToPersist(input, *record);
    return projection;
  }

  return finalize_cleared();
}

}  // namespace aux
