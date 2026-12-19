// Copyright 2026 Aux
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_AUX_AUX_NETWORK_WARMTH_H_
#define CHROME_BROWSER_AUX_AUX_NETWORK_WARMTH_H_

#include <cstddef>
#include <string>
#include <vector>

#include "base/containers/span.h"
#include "base/feature_list.h"
#include "base/functional/callback_forward.h"
#include "base/metrics/field_trial_params.h"
#include "url/gurl.h"

class PrefRegistrySimple;
class Profile;

namespace content {
class BrowsingDataFilterBuilder;
}  // namespace content

namespace user_prefs {
class PrefRegistrySyncable;
}  // namespace user_prefs

namespace aux {

// S7 network warmth across restarts:
// - Persists ONLY serialized HTTP(S) origins (scheme+host+port, never paths,
//   queries, credentials, Ghost tabs, or OTR sessions) of active & pinned tabs
//   inside each regular profile's PrefService (preserving strict per-Space
//   isolation).
// - On startup (or lazy Space hydration), immediately issues partitioned
//   LoadingPredictor::PreconnectURLIfAllowed() calls so DNS + TCP + TLS/QUIC
//   complete in parallel with UI & tab restoration.
// - Zero idle background polling (strict D4 compliance).
BASE_DECLARE_FEATURE(kAuxNetworkWarmth);
BASE_DECLARE_FEATURE_PARAM(int, kAuxNetworkWarmthMaxOrigins);

inline constexpr char kAuxNetworkWarmthLaunchOriginsPref[] =
    "aux.network_warmth.launch_origins";

void RegisterNetworkWarmthProfilePrefs(
    user_prefs::PrefRegistrySyncable* registry);

// Pure origin extraction & sanitization helpers (unit-tested).
// Preserves priority order (`active_urls` first, then `pinned_urls`), keeps
// only non-opaque HTTP(S) origins, deduplicates, and caps to `max_origins`.
std::vector<std::string> CollectLaunchWarmthOrigins(
    base::span<const GURL> active_urls,
    base::span<const GURL> pinned_urls,
    size_t max_origins);

// Parses & validates persisted origin strings into origin-only GURLs.
std::vector<GURL> ParseLaunchWarmthOrigins(
    base::span<const std::string> raw_origins,
    size_t max_origins);

// Filters out persisted origins matching `should_remove` (for Clear Browsing
// Data site/domain-scoped deletion).
std::vector<std::string> FilterLaunchWarmthOrigins(
    base::span<const std::string> raw_origins,
    const base::RepeatingCallback<bool(const GURL&)>& should_remove);

// Browser-side entry points (implemented in //chrome/browser/ui to avoid GN
// cycles, matching ntp_prerender_service).
class AuxNetworkWarmthService {
 public:
  // Issues partitioned preconnects for persisted active/pinned origins once
  // per regular non-OTR profile when its main NetworkContext initializes.
  static void WarmOnLaunch(Profile* profile);

  // Event-driven debounced snapshot of active & pinned non-Ghost tab origins.
  static void ScheduleRecordForProfile(Profile* profile);

  // Immediate flush of active & pinned non-Ghost tab origins on window close.
  static void RecordForProfile(Profile* profile);

  // Clears or filters persisted origins during Clear Browsing Data
  // (DATA_TYPE_HISTORY | DATA_TYPE_CACHE).
  static void ClearBrowsingData(
      Profile* profile,
      content::BrowsingDataFilterBuilder* filter_builder);
};

}  // namespace aux

#endif  // CHROME_BROWSER_AUX_AUX_NETWORK_WARMTH_H_
