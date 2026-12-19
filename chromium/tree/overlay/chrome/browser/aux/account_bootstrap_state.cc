// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/aux/account_bootstrap_state.h"

#include <string>

#include "base/files/file_util.h"
#include "base/json/json_reader.h"
#include "base/strings/string_number_conversions.h"
#include "chrome/browser/aux/account_session_entry.h"

namespace aux {
namespace {

constexpr std::string_view kLocalBindings = "profileAccountBindings";
constexpr std::string_view kCloudBindings = "profileBindings";

std::string_view Text(const base::DictValue* dict, std::string_view key) {
  const auto* value = dict ? dict->FindString(key) : nullptr;
  return value ? std::string_view(*value) : std::string_view();
}

bool Flag(const base::DictValue* dict, std::string_view key) {
  return dict && dict->FindBool(key).value_or(false);
}

bool IsComplete(const base::DictValue* bootstrap) {
  return Flag(bootstrap, "isComplete") &&
         Text(bootstrap, "vaultSyncMode") != "pending_choice";
}

// Accounts without a numeric id never match.
const base::DictValue* FindAccount(const base::DictValue& state,
                                   std::optional<int> id,
                                   std::string_view user = {}) {
  const auto* accounts = state.FindList("accounts");
  if (!accounts) {
    return nullptr;
  }
  for (const auto& value : *accounts) {
    const auto* account = value.GetIfDict();
    if (!account || !account->FindInt("id")) {
      continue;
    }
    if ((id && account->FindInt("id") == id) ||
        (!id && !user.empty() && Text(account, "userId") == user)) {
      return account;
    }
  }
  return nullptr;
}

bool ValidBinding(const base::DictValue* row, bool local) {
  if (!row) {
    return false;
  }
  if (local) {
    const auto id = row->FindInt("accountId");
    return id && *id >= 0;
  }
  return !Text(row, "userId").empty();
}

// The profile's own row first, then any row recorded for the same path.
const base::DictValue* FindBinding(const base::DictValue* bindings,
                                   std::string_view profile_id,
                                   std::string_view path,
                                   bool local) {
  if (!bindings) {
    return nullptr;
  }
  if (!profile_id.empty()) {
    const auto* row = bindings->FindDict(profile_id);
    if (ValidBinding(row, local)) {
      return row;
    }
  }
  if (path.empty()) {
    return nullptr;
  }
  for (const auto [key, value] : *bindings) {
    const auto* row = value.GetIfDict();
    if (!key.empty() && ValidBinding(row, local) &&
        Text(row, "profilePath") == path) {
      return row;
    }
  }
  return nullptr;
}

bool HasSession(const base::DictValue& state, const base::DictValue* account) {
  const auto id = account ? account->FindInt("id") : std::nullopt;
  const auto* sessions = state.FindDict("sessions");
  return SessionEntryPresent(
      sessions && id ? sessions->FindDict(base::NumberToString(*id)) : nullptr);
}

bool IsPaused(const base::DictValue* account) {
  return Text(account, "authStatus") == "paused";
}

// The account's own bootstrap, else the global one when it is account 0's or
// the only one there is.
const base::DictValue* Bootstrap(const base::DictValue& state,
                                 const base::DictValue* account) {
  const auto* global = state.FindDict("localBootstrap");
  if (!account) {
    return global;
  }
  const auto id = account->FindInt("id");
  if (!id || *id < 0) {
    return nullptr;
  }
  size_t count = 0;
  bool has_zero = false;
  const base::DictValue* exact = nullptr;
  if (const auto* rows = state.FindDict("localBootstraps")) {
    for (const auto [key, value] : *rows) {
      int number = -1;
      const auto* row = value.GetIfDict();
      if (!base::StringToInt(key, &number) || number < 0 || !row) {
        continue;
      }
      ++count;
      has_zero |= number == 0;
      if (!exact && number == *id) {
        exact = row;
      }
    }
  }
  if (exact) {
    return exact;
  }
  // The global record stands in for account 0 when it has no row of its own.
  if (global && !has_zero) {
    ++count;
  }
  return global && (*id == 0 || count <= 1) ? global : nullptr;
}

bool LegacyState(const base::DictValue& state,
                 const base::DictValue* account) {
  const auto* bootstrap = Bootstrap(state, account);
  const bool complete = IsComplete(bootstrap);
  const auto bound_user = Text(bootstrap, "boundUserId");
  const auto account_user = Text(account, "userId");
  if (account) {
    // A signed-in or paused user is done only when bound to this bootstrap.
    if ((HasSession(state, account) || IsPaused(account)) &&
        !account_user.empty()) {
      return complete && !bound_user.empty() && bound_user == account_user;
    }
    if (Text(account, "mode") == "local" && complete &&
        (bound_user.empty() || account_user.empty() ||
         bound_user == account_user)) {
      return true;
    }
  }
  return complete && !Flag(bootstrap, "hasEverBoundCloudUser");
}

bool LegacyComplete(const base::DictValue& state,
                    std::string_view profile_id,
                    std::string_view path,
                    std::string_view user) {
  const auto* cloud = state.FindDict(kCloudBindings);
  const auto* local = state.FindDict(kLocalBindings);
  if (const auto* binding = FindBinding(cloud, profile_id, path, false)) {
    return LegacyState(
        state, FindAccount(state, std::nullopt, Text(binding, "userId")));
  }
  if (!user.empty()) {
    return LegacyState(state, FindAccount(state, std::nullopt, user));
  }
  if (const auto* binding = FindBinding(local, profile_id, path, true)) {
    const auto* account = FindAccount(state, binding->FindInt("accountId"));
    return account && LegacyState(state, account);
  }
  // With no binding, any trace of a cloud user means onboarding is not done.
  const auto* global = state.FindDict("localBootstrap");
  if (Flag(global, "hasEverBoundCloudUser") ||
      !Text(global, "boundUserId").empty() || (cloud && !cloud->empty()) ||
      (local && !local->empty())) {
    return false;
  }
  if (const auto* rows = state.FindDict("localBootstraps")) {
    for (const auto [key, value] : *rows) {
      int id = -1;
      const auto* row = value.GetIfDict();
      if (base::StringToInt(key, &id) && id >= 0 && row &&
          (Flag(row, "hasEverBoundCloudUser") ||
           !Text(row, "boundUserId").empty())) {
        return false;
      }
    }
  }
  if (const auto* accounts = state.FindList("accounts")) {
    for (const auto& value : *accounts) {
      const auto* account = value.GetIfDict();
      if (account && account->FindInt("id") &&
          (Text(account, "mode") == "cloud" || HasSession(state, account) ||
           IsPaused(account))) {
        return false;
      }
    }
  }
  return IsComplete(global);
}

bool Complete(const base::DictValue& state,
              std::string_view profile_id,
              std::string_view path,
              std::string_view user) {
  const base::DictValue* account = nullptr;
  bool bound = false;
  if (const auto* binding = FindBinding(state.FindDict(kLocalBindings),
                                        profile_id, path, true)) {
    bound = true;
    account = FindAccount(state, binding->FindInt("accountId"));
  } else if (const auto* cloud = FindBinding(state.FindDict(kCloudBindings),
                                             profile_id, path, false)) {
    bound = true;
    account = FindAccount(state, std::nullopt, Text(cloud, "userId"));
  }
  if (!bound && !user.empty()) {
    account = FindAccount(state, std::nullopt, user);
  } else if (!bound) {
    const auto* local = state.FindDict(kLocalBindings);
    const auto* cloud = state.FindDict(kCloudBindings);
    if ((!local || local->empty()) && (!cloud || cloud->empty())) {
      account = FindAccount(state, state.FindInt("currentAccountId"));
    }
  }
  // A present but null, empty or non-string value means not complete; only an
  // absent field falls back to the legacy bootstrap.
  if (account && account->contains("onboardingCompletedAt")) {
    return !Text(account, "onboardingCompletedAt").empty();
  }
  return LegacyComplete(state, profile_id, path, user);
}

// Drops bindings without an account or user, and lets account 0's bootstrap
// row stand as the global one.
std::optional<base::DictValue> Normalize(const base::Value& accounts) {
  const auto* parsed = accounts.GetIfDict();
  if (!parsed) {
    return std::nullopt;
  }
  base::DictValue state = parsed->Clone();
  for (const std::string_view name : {kLocalBindings, kCloudBindings}) {
    base::DictValue rows;
    if (const auto* input = parsed->FindDict(name)) {
      for (const auto [id, value] : *input) {
        const auto* row = value.GetIfDict();
        if (!id.empty() && ValidBinding(row, name == kLocalBindings)) {
          rows.Set(id, row->Clone());
        }
      }
    }
    state.Set(name, std::move(rows));
  }
  if (const auto* rows = parsed->FindDict("localBootstraps")) {
    for (const auto [key, value] : *rows) {
      int id = -1;
      if (base::StringToInt(key, &id) && id == 0 && value.is_dict()) {
        state.Set("localBootstrap", value.GetDict().Clone());
      }
    }
  }
  return state;
}

}  // namespace

std::optional<bool> EvaluateAccountBootstrapState(
    const base::Value& accounts,
    std::string_view profile_id,
    const base::FilePath& profile_path,
    std::string_view account_user_id) {
  const auto state = Normalize(accounts);
  if (!state) {
    return std::nullopt;
  }
  if (Complete(*state, profile_id, profile_path.value(), account_user_id)) {
    return true;
  }
  if (profile_path.empty()) {
    return false;
  }
  // A binding recorded under another id for this same path also counts.
  const auto normalized = profile_path.StripTrailingSeparators();
  for (const std::string_view name : {kLocalBindings, kCloudBindings}) {
    const auto* bindings = state->FindDict(name);
    if (!bindings) {
      continue;
    }
    for (const auto [id, value] : *bindings) {
      const auto path = Text(value.GetIfDict(), "profilePath");
      if (!id.empty() && !path.empty() &&
          base::FilePath(path).StripTrailingSeparators() == normalized &&
          Complete(*state, id, path, {})) {
        return true;
      }
    }
  }
  return false;
}

std::optional<bool> EvaluateLegacyAccountBootstrapState(
    const base::Value& accounts,
    std::string_view profile_id,
    const base::FilePath& profile_path,
    std::string_view account_user_id) {
  const auto state = Normalize(accounts);
  if (!state) {
    return std::nullopt;
  }
  return LegacyComplete(*state, profile_id, profile_path.value(),
                        account_user_id);
}

std::optional<bool> ReadAccountBootstrapState(
    const base::FilePath& home,
    std::string profile_id,
    base::FilePath profile_path,
    std::string account_user_id) {
  std::string contents;
  if (!base::ReadFileToString(home.AppendASCII("accounts.json"), &contents)) {
    return std::nullopt;
  }
  const auto state = base::JSONReader::Read(contents, base::JSON_PARSE_RFC);
  if (!state) {
    return std::nullopt;
  }
  return EvaluateAccountBootstrapState(*state, profile_id, profile_path,
                                       account_user_id);
}

}  // namespace aux
