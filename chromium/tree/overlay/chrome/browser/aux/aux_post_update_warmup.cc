// Copyright 2026 Aux
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/aux/aux_post_update_warmup.h"

#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/pref_service.h"

namespace aux {

BASE_FEATURE(kAuxPostUpdateWarmup, base::FEATURE_ENABLED_BY_DEFAULT);

void RegisterPostUpdateWarmupLocalStatePrefs(PrefRegistrySimple* registry) {
  registry->RegisterBooleanPref(kAuxPostUpdateWarmupPendingPref, false);
  registry->RegisterStringPref(kAuxLastWarmedBuildPref, std::string());
}

bool ShouldRunPostUpdateWarmup(bool pending_flag,
                               std::string_view last_warmed_build,
                               std::string_view current_build) {
  if (current_build.empty()) {
    return false;
  }
  if (pending_flag) {
    return true;
  }
  // Empty `last_warmed_build` means a brand-new profile/home (not an update);
  // stamp the current build quietly without extra post-update prefetch churn.
  if (last_warmed_build.empty()) {
    return false;
  }
  return last_warmed_build != current_build;
}

void MarkPostUpdateWarmupPending(PrefService* local_state) {
  if (!local_state) {
    return;
  }
  local_state->SetBoolean(kAuxPostUpdateWarmupPendingPref, true);
}

}  // namespace aux
