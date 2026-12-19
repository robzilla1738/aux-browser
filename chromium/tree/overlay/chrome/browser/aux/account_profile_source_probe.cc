// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// Synthetic source-projection checks only. No files/Profile/daemon/network/OS.
#include "chrome/browser/aux/account_profile_source.h"
#include <utility>
#include "base/check.h"
#include "base/json/json_reader.h"
int main() {
  auto state = base::JSONReader::Read(R"({
    "currentAccountId":7,
    "accounts":[{"id":7,"userId":"fixture-user","name":"Fixture",
                 "email":"fixture@example.invalid","profileUrl":""}],
    "sessions":{"7":{"accessToken":"synthetic-presence-only",
                        "refreshToken":"synthetic-presence-only"}},
    "profileBindings":{}
  })", base::JSON_PARSE_RFC);
  CHECK(state);
  aux::AccountProfileSourceInput input;
  input.profile_path = base::FilePath("/disposable/Profile");
  input.profile_id = "fixture-profile";
  input.allow_binding = true;
  input.is_last_used_loaded_profile = true;
  auto chosen = aux::ProjectAccountProfileSource(*state, input);
  CHECK(chosen && chosen->auto_bound && !chosen->clear_binding);
  CHECK(chosen->account && chosen->account->id == 7);
  CHECK(chosen->binding_to_persist);
  input.is_last_used_loaded_profile = false;
  auto not_last = aux::ProjectAccountProfileSource(*state, input);
  CHECK(not_last && !not_last->clear_binding && not_last->auto_bound);
  input.is_last_used_loaded_profile = true;
  input.loaded_claims.push_back({base::FilePath("/disposable/Other"),
                                  "fixture-user", 7});
  auto claimed = aux::ProjectAccountProfileSource(*state, input);
  CHECK(claimed && !claimed->clear_binding && claimed->auto_bound);
  input.loaded_claims.clear();
  input.stored_user_id = "missing-user";
  auto missing = aux::ProjectAccountProfileSource(*state, input);
  CHECK(missing && missing->clear_binding && !missing->bootstrap_complete);
  input.stored_user_id = "fixture-user";
  state->GetDict().Set("sessions", base::DictValue());
  auto disconnected_unclaimed = aux::ProjectAccountProfileSource(*state, input);
  CHECK(disconnected_unclaimed && disconnected_unclaimed->clear_binding);
  base::DictValue binding;
  binding.Set("userId", "fixture-user");
  binding.Set("accountId", 7);
  binding.Set("profilePath", "/disposable/Profile");
  base::DictValue bindings;
  bindings.Set("fixture-profile", std::move(binding));
  state->GetDict().Set("profileBindings", std::move(bindings));
  auto disconnected_bound = aux::ProjectAccountProfileSource(*state, input);
  CHECK(disconnected_bound && !disconnected_bound->clear_binding);
  CHECK(disconnected_bound->account &&
        !disconnected_bound->account->has_persisted_session &&
        !disconnected_bound->account->auth_paused);
  auto local = base::JSONReader::Read(R"({
    "currentAccountId":7,
    "accounts":[{"id":0,"mode":"local","onboardingCompletedAt":"2026-10-26"},
                {"id":7,"mode":"local"}],
    "profileBindings":{}, "sessions":{},
    "profileAccountBindings":{"fixture-profile":{"profileId":"fixture-profile",
      "profilePath":"/disposable/Profile","accountId":0}}
  })", base::JSON_PARSE_RFC);
  CHECK(local);
  input.stored_user_id.clear(); input.stored_account_id.reset();
  input.allow_binding = false; input.is_last_used_loaded_profile = false;
  auto zero = aux::ProjectAccountProfileSource(*local, input);
  CHECK(zero && !zero->clear_binding && zero->account->id == 0);
  CHECK(zero->account->user_id.empty() && !zero->account->has_persisted_session);
  CHECK(zero->bootstrap_complete && !zero->auto_bound && !zero->binding_to_persist);
  input.profile_path = base::FilePath("/disposable/Other");
  CHECK(aux::ProjectAccountProfileSource(*local,input)->clear_binding);
  input.profile_path = base::FilePath("/disposable/Profile");
  input.profile_id = "other-profile";
  CHECK(aux::ProjectAccountProfileSource(*local,input)->clear_binding);
  input.profile_id = "fixture-profile";
  auto* local_row=local->GetDict().FindList("accounts")->front().GetIfDict();
  local_row->Set("mode","cloud");
  CHECK(aux::ProjectAccountProfileSource(*local,input)->clear_binding);
  local_row->Set("mode","local");local_row->Set("userId","not-local");
  CHECK(aux::ProjectAccountProfileSource(*local,input)->clear_binding);
  local_row->Remove("userId");
  local->GetDict().FindDict("profileAccountBindings")->FindDict("fixture-profile")->Set("accountId",99);
  CHECK(aux::ProjectAccountProfileSource(*local,input)->clear_binding);
  CHECK(!aux::ProjectAccountProfileSource(base::Value(), input));

  // The worker already registered both profiles to the installation account.
  // The isolated profile has no native account prefs or legacy cloud row yet.
  auto registered = base::JSONReader::Read(R"({
    "currentAccountId":8,
    "accounts":[{"id":7,"mode":"cloud","userId":"fixture-user",
                 "email":"fixture@example.invalid","onboardingCompletedAt":"2026-12-01"},
                {"id":8,"mode":"cloud","userId":"other-user"}],
    "sessions":{"7":{"accessToken":"synthetic","refreshToken":"synthetic"},
                "8":{"accessToken":"synthetic","refreshToken":"synthetic"}},
    "profileBindings":{},
    "profileAccountBindings":{
      "main":{"profileId":"main","profilePath":"/disposable/Default","accountId":7},
      "fixture-profile":{"profileId":"fixture-profile","profilePath":"/disposable/Profile","accountId":7}
    }
  })", base::JSON_PARSE_RFC);
  CHECK(registered);
  auto isolated = aux::ProjectAccountProfileSource(*registered, input);
  CHECK(isolated && isolated->auto_bound && !isolated->clear_binding);
  CHECK(isolated->account && isolated->account->id == 7 &&
        isolated->account->user_id == "fixture-user" && isolated->account->has_persisted_session);
  CHECK(isolated->bootstrap_complete && !isolated->binding_to_persist);
  input.profile_path = base::FilePath("/disposable/Other");
  CHECK(aux::ProjectAccountProfileSource(*registered, input)->clear_binding);
  input.profile_path = base::FilePath("/disposable/Profile");
  input.stored_account_id = 8;
  input.stored_user_id = "other-user";
  auto other = aux::ProjectAccountProfileSource(*registered, input);
  CHECK(other && other->account && other->account->id == 8);
  input.stored_account_id.reset();
  input.stored_user_id.clear();
  registered->GetDict().FindDict("sessions")->Remove("7");
  CHECK(aux::ProjectAccountProfileSource(*registered, input)->clear_binding);

  // A newly isolated local Space projects the local account and asks the daemon
  // to register profileAccountBindings so native messaging leases succeed,
  // even across repeated refreshes after aux.account_id is written to prefs.
  auto local_unregistered = base::JSONReader::Read(R"({
    "currentAccountId":0,
    "accounts":[{"id":0,"mode":"local","onboardingCompletedAt":"2026-10-26"}],
    "profileBindings":{}, "sessions":{}, "profileAccountBindings":{}
  })", base::JSON_PARSE_RFC);
  CHECK(local_unregistered);
  aux::AccountProfileSourceInput fresh_local;
  fresh_local.profile_path = base::FilePath("/disposable/Profile 2");
  fresh_local.profile_id = "isolated-local-profile";
  fresh_local.allow_binding = true;
  auto first_local = aux::ProjectAccountProfileSource(*local_unregistered, fresh_local);
  CHECK(first_local && !first_local->clear_binding && first_local->account &&
        first_local->account->id == 0 && first_local->account_binding_to_persist);
  CHECK(*first_local->account_binding_to_persist->FindString("profileId") ==
        "isolated-local-profile");
  CHECK(*first_local->account_binding_to_persist->FindString("profilePath") ==
        "/disposable/Profile 2");
  CHECK(*first_local->account_binding_to_persist->FindInt("boundAccountId") == 0);

  // Subsequent refresh after aux.account_id=0 was persisted to prefs must keep
  // the local binding and keep requesting registration until daemon writes it.
  fresh_local.stored_account_id = 0;
  auto second_local = aux::ProjectAccountProfileSource(*local_unregistered, fresh_local);
  CHECK(second_local && !second_local->clear_binding && second_local->account &&
        second_local->account->id == 0 && second_local->account_binding_to_persist);

  // Once accounts.json holds the exact registration, no further ensure RPC is needed.
  base::DictValue local_reg;
  local_reg.Set("profileId", "isolated-local-profile");
  local_reg.Set("profilePath", "/disposable/Profile 2");
  local_reg.Set("accountId", 0);
  local_unregistered->GetDict().FindDict("profileAccountBindings")
      ->Set("isolated-local-profile", std::move(local_reg));
  auto registered_local = aux::ProjectAccountProfileSource(*local_unregistered, fresh_local);
  CHECK(registered_local && !registered_local->clear_binding &&
        registered_local->account && registered_local->account->id == 0 &&
        !registered_local->account_binding_to_persist);
}
