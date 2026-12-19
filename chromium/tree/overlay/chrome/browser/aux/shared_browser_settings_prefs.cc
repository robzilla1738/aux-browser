// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/shared_browser_settings_prefs.h"

#include <utility>

#include "base/values.h"
#include "components/prefs/pref_service.h"

namespace aux::shared_browser_settings {

void ApplySharedVerticalTabs(const base::DictValue& shared,
                             PrefService& profile_prefs,
                             std::string_view vertical_tabs_pref) {
  if (const auto vertical = shared.FindBool(kSharedVerticalTabsKey);
      vertical && !profile_prefs.IsManagedPreference(vertical_tabs_pref)) {
    profile_prefs.SetBoolean(vertical_tabs_pref, *vertical);
  }
}

void CaptureSharedVerticalTabs(const PrefService& profile_prefs,
                               std::string_view vertical_tabs_pref,
                               base::DictValue& shared) {
  if (!shared.contains(kSharedVerticalTabsKey) &&
      !profile_prefs.IsManagedPreference(vertical_tabs_pref)) {
    shared.Set(kSharedVerticalTabsKey,
               profile_prefs.GetBoolean(vertical_tabs_pref));
  }
}

bool RecordSharedVerticalTabs(const PrefService& profile_prefs,
                              std::string_view vertical_tabs_pref,
                              PrefService& local_state) {
  if (profile_prefs.IsManagedPreference(vertical_tabs_pref)) return false;
  const bool value = profile_prefs.GetBoolean(vertical_tabs_pref);
  const base::DictValue& current =
      local_state.GetDict(kSharedBrowserSettingsPref);
  if (const auto recorded = current.FindBool(kSharedVerticalTabsKey);
      recorded && *recorded == value) {
    return false;
  }
  base::DictValue shared = current.Clone();
  shared.Set(kSharedVerticalTabsKey, value);
  shared.Set(kSharedVersionKey, 1);
  local_state.SetDict(kSharedBrowserSettingsPref, std::move(shared));
  return true;
}

}  // namespace aux::shared_browser_settings
