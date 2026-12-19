// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// Settings › Experiments lets people turn off individual features.
// Every switch is on by default, so nothing changes
// until someone switches one off. Off, the feature's ways in go at once and come back when it is
// switched on again; what it already made (a Ghost tab, a live folder's links, a pop-out) stays.
#ifndef CHROME_BROWSER_AUX_AUX_EXPERIMENTS_H_
#define CHROME_BROWSER_AUX_AUX_EXPERIMENTS_H_

class Profile;
class PrefRegistrySimple;

namespace aux::experiments {

enum class Experiment { kGhostTabs, kLiveFolders, kSinceLastVisit, kPopOutSmartCopy };

// Profile prefs, browser-wide through shared_browser_settings (every Space has the same).
inline constexpr char kGhostTabsPref[] = "aux.experiments.ghost_tabs";
inline constexpr char kLiveFoldersPref[] = "aux.experiments.live_folders";
inline constexpr char kSinceLastVisitPref[] = "aux.experiments.since_last_visit";
inline constexpr char kPopOutSmartCopyPref[] = "aux.experiments.pop_out_smart_copy";

void RegisterProfilePrefs(PrefRegistrySimple* registry);

// The pref holding `experiment`'s switch, for a PrefChangeRegistrar that follows it.
const char* PrefName(Experiment experiment);

// Whether `experiment` is on for `profile` (an off-the-record profile follows its original).
bool IsOn(Profile* profile, Experiment experiment);

}  // namespace aux::experiments

#endif  // CHROME_BROWSER_AUX_AUX_EXPERIMENTS_H_
