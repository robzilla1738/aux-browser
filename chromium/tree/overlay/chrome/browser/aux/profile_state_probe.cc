// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// Disposable registry fixtures only; never opens an owner profile or daemon.
#include "chrome/browser/aux/profile_state.h"
#include "base/check.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/json/json_writer.h"

int main() {
  base::ScopedTempDir temp;
  CHECK(temp.CreateUniqueTempDir());
  const auto home = temp.GetPath();
  const auto profile = home.AppendASCII("fixture-profile");
  const std::string id = "fixture-persisted-profile-id";
  const auto registry_path = home.AppendASCII("accounts.json");
  base::DictValue registry;
  registry.Set("version", 1);
  registry.Set("accounts", base::ListValue());
  registry.Set("profileAccountBindings", base::DictValue());
  auto read = [&]() {
    const auto text = base::WriteJson(registry).value();
    CHECK(base::WriteFile(registry_path, text));
    CHECK(base::SetPosixFilePermissions(registry_path, 0600));
    auto state = aux::ReadProfileSecurity(home, profile, id);
    std::string after;
    CHECK(base::ReadFileToString(registry_path, &after));
    CHECK(after == text);  // Classification never converts or deletes bindings.
    return state;
  };
  CHECK(!aux::ReadProfileSecurity(home, profile, id).local_only.has_value());
  const auto fresh = read();
  CHECK(!fresh.bound && fresh.local_only == true && fresh.binding_error.empty());
  base::DictValue account;
  account.Set("id", 0);
  account.Set("mode", "local");
  account.Set("provider", "anonymous");
  registry.FindList("accounts")->Append(std::move(account));
  base::DictValue binding;
  binding.Set("profileId", id);
  binding.Set("profilePath", profile.value());
  binding.Set("accountId", 0);
  registry.FindDict("profileAccountBindings")->Set(id, std::move(binding));
  const auto local = read();
  CHECK(local.bound && local.account_id == 0 && local.local_only == true);
  CHECK(!aux::ReadProfileSecurity(home, profile, "").bound);
  CHECK(!aux::ReadProfileSecurity(home, profile, "wrong-canonical-id").bound);
  CHECK(local.local_anonymous && local.onboarding_complete);
  CHECK(local.locked && !local.configured && !local.allows_browsing());
  CHECK(local.allows_agent() && local.agent_refusal().empty());
  // Legacy positional requests must fail on missing, stale, or reordered index.
  CHECK(!local.matches_profile_index(0));
  auto* index_binding = registry.FindDict("profileAccountBindings")->FindDict(id);
  index_binding->Set("profileIndex", 0);
  CHECK(read().matches_profile_index(0));
  CHECK(!read().matches_profile_index(1));  // Native order changed; do not open.
  index_binding->Set("profileIndex", 1);  // Fixture of daemon metadata refresh.
  CHECK(read().matches_profile_index(1));
  CHECK(!read().matches_profile_index(0));
  index_binding->Set("profileIndex", -1);
  CHECK(!read().profile_index.has_value());
  index_binding->Remove("profileIndex");
  CHECK(!read().matches_profile_index(0));
  index_binding->Set("profileIndex", 0);

  auto& row = registry.FindList("accounts")->front().GetDict();
  row.Set("mode", "cloud");
  row.Set("provider", "email");
  row.Set("userId", "fixture-cloud-user");
  const auto cloud = read();
  CHECK(cloud.bound && cloud.account_id == 0 && cloud.local_only == false);
  CHECK(cloud.bound_user_id == "fixture-cloud-user" && !cloud.local_anonymous);
  CHECK(!cloud.onboarding_complete && !cloud.allows_browsing());
  CHECK(!cloud.allows_agent() && cloud.agent_refusal() == "Onboarding isn't complete");
  // Signed in after this Mac finished onboarding: the account's own record is
  // empty, and Local State's onboarding record counts.
  auto signed_in_later = cloud;
  aux::ApplyInstallationOnboarding(true, signed_in_later);
  CHECK(signed_in_later.onboarding_complete && signed_in_later.allows_agent());
  CHECK(signed_in_later.agent_refusal().empty() && !signed_in_later.allows_browsing());
  auto never_onboarded = cloud;
  aux::ApplyInstallationOnboarding(false, never_onboarded);
  CHECK(!never_onboarded.allows_agent());
  row.Set("onboardingCompletedAt", "2026-11-07T00:00:00.000Z");
  const auto onboarded_cloud = read();
  CHECK(onboarded_cloud.onboarding_complete && !onboarded_cloud.allows_browsing());
  CHECK(onboarded_cloud.allows_agent());  // Signed in, onboarded, no Vault.
  CHECK(onboarded_cloud.agent_refusal().empty());
  // Each condition of the rule is required, even signed in and onboarded, and
  // the refusal names it.
  auto refusal_without = [&](auto change) {
    auto state = onboarded_cloud;
    change(state);
    CHECK(!state.allows_agent());
    return state.agent_refusal();
  };
  CHECK(refusal_without([](aux::ProfileSecurityState& s) { s.bound = false; }) ==
        "This Space isn't bound to an account");
  CHECK(refusal_without([](aux::ProfileSecurityState& s) { s.local_only.reset(); }) ==
        "This Space's account can't be identified");
  CHECK(refusal_without([](aux::ProfileSecurityState& s) {
          s.binding_error = "fixture binding error";
        }) == "fixture binding error");
  CHECK(refusal_without([](aux::ProfileSecurityState& s) { s.account_id.reset(); }) ==
        "This Space isn't bound to an account");
  CHECK(refusal_without([](aux::ProfileSecurityState& s) { s.onboarding_complete = false; }) ==
        "Onboarding isn't complete");
  // From the registry: another profile's id is unbound, and an onboarded
  // signed-in row without its user is a binding error. This Mac's onboarding
  // record changes neither.
  auto unbound = aux::ReadProfileSecurity(home, profile, "wrong-canonical-id");
  aux::ApplyInstallationOnboarding(true, unbound);
  CHECK(!unbound.allows_agent() && !unbound.agent_refusal().empty());
  row.Remove("userId");
  auto broken_cloud = read();
  CHECK(!broken_cloud.bound && !broken_cloud.binding_error.empty());
  aux::ApplyInstallationOnboarding(true, broken_cloud);
  CHECK(!broken_cloud.allows_agent());
  CHECK(broken_cloud.agent_refusal() == broken_cloud.binding_error);
  row.Set("userId", "fixture-cloud-user");
  row.Remove("onboardingCompletedAt");
  row.Remove("userId");
  const auto incomplete_cloud = read();
  CHECK(!incomplete_cloud.bound && !incomplete_cloud.local_only.has_value());
  CHECK(!incomplete_cloud.binding_error.empty());
  row.Set("mode", "local");
  base::DictValue bootstrap;
  bootstrap.Set("hasEverBoundCloudUser", true);
  base::DictValue bootstraps;
  bootstraps.Set("0", std::move(bootstrap));
  registry.Set("localBootstraps", std::move(bootstraps));
  CHECK(!read().local_only.has_value());
  registry.Remove("localBootstraps");
  base::DictValue sessions;
  sessions.Set("0", base::DictValue());
  registry.Set("sessions", std::move(sessions));
  CHECK(!read().local_only.has_value());
  registry.Remove("sessions");
  row.Set("mode", "unknown");
  CHECK(!read().local_only.has_value());
  row.Set("mode", "local");
  auto* bound = registry.FindDict("profileAccountBindings")->FindDict(id);
  bound->Set("profilePath", home.AppendASCII("wrong-profile").value());
  CHECK(!read().local_only.has_value());
  bound->Set("profilePath", profile.value());
  bound->Set("accountId", 8);
  CHECK(!read().local_only.has_value());
  registry.Set("profileAccountBindings", base::DictValue());
  base::DictValue legacy_binding;
  legacy_binding.Set("profileId", "unrelated-fixture-profile");
  legacy_binding.Set("profilePath", home.AppendASCII("unrelated-profile").value());
  legacy_binding.Set("userId", "fixture-cloud-user");
  base::DictValue legacy;
  legacy.Set("unrelated-fixture-profile", std::move(legacy_binding));
  registry.Set("profileBindings", std::move(legacy));
  CHECK(read().local_only == true);  // Unrelated legacy binding stays byte-exact.
  auto* legacy_row = registry.FindDict("profileBindings")
                         ->FindDict("unrelated-fixture-profile");
  legacy_row->Set("profilePath", profile.value());
  CHECK(!read().local_only.has_value());  // Same path, even under an old ID.
  legacy_row->Set("profilePath", home.AppendASCII("unrelated-profile").value());
  registry.FindDict("profileBindings")->Set(id, legacy_row->Clone());
  CHECK(!read().local_only.has_value());  // Same ID, even with a wrong path.
  registry.Remove("profileBindings");
  registry.Set("profileAccountBindings", "malformed");
  CHECK(!read().local_only.has_value());
  registry.Set("profileAccountBindings", base::DictValue());
  registry.Remove("accounts");
  CHECK(!read().local_only.has_value());
  registry.Set("accounts", base::ListValue());
  read();
  CHECK(base::SetPosixFilePermissions(registry_path, 0644));
  CHECK(!aux::ReadProfileSecurity(home, profile, id).local_only.has_value());
  return 0;
}
