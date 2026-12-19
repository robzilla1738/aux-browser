// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_PREVIEW_PREFS_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_PREVIEW_PREFS_H_

#include <optional>
#include <set>
#include <string>

class PrefRegistrySimple;
class PrefService;

namespace aux::app_preview {

// Web app previews' settings are each data
// group's own, as its accounts and memory are: every shared Space lives in
// the main profile and shares them, and each isolated Space has its own.
// macOS Calendar's permission stays the app's, as macOS grants it.

// The switch, on by default.
inline constexpr char kEnabledPref[] = "aux.app_previews.enabled";
// The calendars added by address, as [{id, url, name}].
inline constexpr char kCalendarsPref[] = "aux.app_previews.calendars";
// The macOS calendars turned off, by identifier, so a calendar new to the
// Mac shows until it is turned off.
inline constexpr char kMacCalendarsOffPref[] = "aux.app_previews.mac_calendars_off";

// --- The seed --------------------------------------------------------------
// Older builds kept these browser-wide: the switch in the shared
// settings record, applied to each group as it loaded, and both lists in
// Local State (kCalendarsPref and kMacCalendarsOffPref there). That is kept
// as a one-time seed in Local State: every group that existed when the seed
// began takes it on its first load under a newer build, and a group made
// later starts from the defaults.
//
// A group takes the seed once (its kSeedTakenPref names the seed), in one
// write of its own prefs: the macOS calendars turned off joined with its own,
// for the main group the calendars by address joined with its own by address,
// and, only for a group that has never taken a seed, the switch as the
// earlier build would have set it on that load. A group that has made its
// choice under a newer build keeps it. Local State lets go of the group only
// in the reply to that write (SeedTaken from the profile's commit reply,
// which runs once the write has been attempted), so a quit before then only
// repeats the take, which changes nothing the second time.
//
// The seed ends, and Local State keeps none of it, once every group it began
// with has taken it or is gone from this Mac. The calendars by address, which
// only the main group takes, leave Local State as soon as it has. An earlier
// build run again on the same home writes Local State again; the next start
// begins a new seed, which joins the lists it added with what each group
// holds and leaves each group's switch as it is.

// Local State: {id, enabled (absent when the record had none), pending: the
// groups still to take it}.
inline constexpr char kSeedPref[] = "aux.app_previews.seed";
// Profile: the id of the seed this group took.
inline constexpr char kSeedTakenPref[] = "aux.app_previews.seed_taken";

void RegisterProfilePrefs(PrefRegistrySimple* registry);
void RegisterLocalStatePrefs(PrefRegistrySimple* registry);

// At each group's load, before TakeSeed: `legacy_enabled` is the switch the
// caller took out of the shared settings record, where an earlier build
// writes it each time it runs. One there, or settings an earlier build left
// in Local State with no seed under way, begins a seed for `groups` (every
// group on this Mac). Otherwise groups no longer in `groups` leave the seed
// under way, which ends it when none is left.
void UpdateSeed(PrefService& local_state,
                std::optional<bool> legacy_enabled,
                const std::set<std::string>& groups);
// Gives `group`'s profile the seed if it is still to take it. True when the
// caller must write the profile and then call SeedTaken.
bool TakeSeed(const PrefService& local_state,
              const std::string& group,
              bool main,
              PrefService& profile);
// `group`'s profile is on disk with the seed.
void SeedTaken(PrefService& local_state, const std::string& group, bool main);

}  // namespace aux::app_preview

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_PREVIEW_PREFS_H_
