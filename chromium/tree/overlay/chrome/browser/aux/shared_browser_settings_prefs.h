// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_SHARED_BROWSER_SETTINGS_PREFS_H_
#define CHROME_BROWSER_AUX_SHARED_BROWSER_SETTINGS_PREFS_H_

#include <string_view>

class PrefService;

namespace base {
class DictValue;
}

namespace aux::shared_browser_settings {

inline constexpr char kSharedBrowserSettingsPref[] =
    "aux.shared_browser_settings";
inline constexpr char kSharedVersionKey[] = "version";
inline constexpr char kSharedVerticalTabsKey[] = "verticalTabs";

// Applies the canonical Local State `verticalTabs` choice to a profile's
// `vertical_tabs_pref`, unless managed by policy.
void ApplySharedVerticalTabs(const base::DictValue& shared,
                             PrefService& profile_prefs,
                             std::string_view vertical_tabs_pref);

// Seeds `verticalTabs` in `shared` from the Default profile once, without
// overwriting an existing canonical choice or capturing a managed pref.
void CaptureSharedVerticalTabs(const PrefService& profile_prefs,
                               std::string_view vertical_tabs_pref,
                               base::DictValue& shared);

// Records a profile's `vertical_tabs_pref` change into Local State's
// `kSharedBrowserSettingsPref`. Returns true when Local State changed and
// other loaded profiles should be mirrored; returns false for managed prefs or
// when Local State already holds the same value (preventing feedback loops).
bool RecordSharedVerticalTabs(const PrefService& profile_prefs,
                              std::string_view vertical_tabs_pref,
                              PrefService& local_state);

}  // namespace aux::shared_browser_settings

#endif  // CHROME_BROWSER_AUX_SHARED_BROWSER_SETTINGS_PREFS_H_
