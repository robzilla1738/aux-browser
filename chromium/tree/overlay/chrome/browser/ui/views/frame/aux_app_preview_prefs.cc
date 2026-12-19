// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_app_preview_prefs.h"

#include <algorithm>

#include "base/uuid.h"
#include "base/values.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/pref_service.h"
#include "components/prefs/scoped_user_pref_update.h"

namespace aux::app_preview {
namespace {

constexpr char kId[] = "id";
constexpr char kEnabled[] = "enabled";
constexpr char kPending[] = "pending";

const std::string* Url(const base::Value& calendar) {
  return calendar.is_dict() ? calendar.GetDict().FindString("url") : nullptr;
}

// What earlier builds left, and the seed with it, all leave Local State.
void EndSeed(PrefService& local_state) {
  local_state.ClearPref(kSeedPref);
  local_state.ClearPref(kCalendarsPref);
  local_state.ClearPref(kMacCalendarsOffPref);
}

}  // namespace

void RegisterProfilePrefs(PrefRegistrySimple* registry) {
  registry->RegisterBooleanPref(kEnabledPref, true);
  registry->RegisterListPref(kCalendarsPref);
  registry->RegisterListPref(kMacCalendarsOffPref);
  registry->RegisterStringPref(kSeedTakenPref, std::string());
}

void RegisterLocalStatePrefs(PrefRegistrySimple* registry) {
  registry->RegisterListPref(kCalendarsPref);
  registry->RegisterListPref(kMacCalendarsOffPref);
  registry->RegisterDictionaryPref(kSeedPref);
}

void UpdateSeed(PrefService& local_state,
                std::optional<bool> legacy_enabled,
                const std::set<std::string>& groups) {
  const bool under_way = local_state.GetDict(kSeedPref).FindString(kId) != nullptr;
  // An earlier build writes the switch into the record whenever it runs, so
  // one found there means it ran since any seed began: every group takes the
  // lists it may have added, and the switch if it has none of its own yet.
  if (legacy_enabled || (!under_way && (local_state.HasPrefPath(kCalendarsPref) ||
                                        local_state.HasPrefPath(kMacCalendarsOffPref)))) {
    base::ListValue pending;
    for (const auto& group : groups)
      pending.Append(group);
    base::DictValue seed;
    seed.Set(kId, base::Uuid::GenerateRandomV4().AsLowercaseString());
    seed.Set(kPending, std::move(pending));
    if (const auto earlier = local_state.GetDict(kSeedPref).FindBool(kEnabled))
      seed.Set(kEnabled, *earlier);
    if (legacy_enabled)
      seed.Set(kEnabled, *legacy_enabled);
    local_state.SetDict(kSeedPref, std::move(seed));
    return;
  }
  if (!under_way)
    return;  // Nothing left by an earlier build.
  bool ended = false;
  {
    // A group gone from this Mac will never take it.
    ScopedDictPrefUpdate update(&local_state, kSeedPref);
    if (auto* pending = update->FindList(kPending)) {
      pending->EraseIf([&](const base::Value& group) {
        return !group.is_string() || !groups.contains(group.GetString());
      });
      ended = pending->empty();
    }
  }
  if (ended)
    EndSeed(local_state);
}

bool TakeSeed(const PrefService& local_state,
              const std::string& group,
              bool main,
              PrefService& profile) {
  const auto& seed = local_state.GetDict(kSeedPref);
  const std::string* id = seed.FindString(kId);
  const auto* pending = seed.FindList(kPending);
  if (!id || !pending || !pending->contains(group))
    return false;
  // Taken, and maybe on disk, before Local State let go: write and confirm.
  if (profile.GetString(kSeedTakenPref) == *id)
    return true;
  // Every load under an earlier build set the switch from its record, but a
  // group that took a seed before has made its choice under a newer one.
  if (const auto enabled = seed.FindBool(kEnabled);
      enabled && profile.GetString(kSeedTakenPref).empty()) {
    profile.SetBoolean(kEnabledPref, *enabled);
  }
  {
    ScopedListPrefUpdate off(&profile, kMacCalendarsOffPref);
    for (const auto& calendar : local_state.GetList(kMacCalendarsOffPref)) {
      if (calendar.is_string() && !off->contains(calendar.GetString()))
        off->Append(calendar.Clone());
    }
  }
  if (main) {
    ScopedListPrefUpdate calendars(&profile, kCalendarsPref);
    for (const auto& calendar : local_state.GetList(kCalendarsPref)) {
      const std::string* url = Url(calendar);
      if (url && std::ranges::none_of(*calendars, [&](const base::Value& held) {
            const std::string* held_url = Url(held);
            return held_url && *held_url == *url;
          })) {
        calendars->Append(calendar.Clone());
      }
    }
  }
  profile.SetString(kSeedTakenPref, *id);
  return true;
}

void SeedTaken(PrefService& local_state, const std::string& group, bool main) {
  if (!local_state.GetDict(kSeedPref).FindString(kId))
    return;
  // Only the main group takes the addresses, which carry calendars' keys.
  if (main)
    local_state.ClearPref(kCalendarsPref);
  bool ended = false;
  {
    ScopedDictPrefUpdate update(&local_state, kSeedPref);
    if (auto* pending = update->FindList(kPending)) {
      pending->EraseIf([&](const base::Value& held) {
        return held.is_string() && held.GetString() == group;
      });
      ended = pending->empty();
    }
  }
  if (ended)
    EndSeed(local_state);
}

}  // namespace aux::app_preview
