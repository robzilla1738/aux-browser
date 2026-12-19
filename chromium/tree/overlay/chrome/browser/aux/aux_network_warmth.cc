// Copyright 2026 Aux
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/aux/aux_network_warmth.h"

#include <algorithm>
#include <string_view>

#include "base/functional/callback.h"
#include "components/pref_registry/pref_registry_syncable.h"
#include "third_party/abseil-cpp/absl/container/flat_hash_set.h"
#include "url/origin.h"

namespace aux {

BASE_FEATURE(kAuxNetworkWarmth, base::FEATURE_ENABLED_BY_DEFAULT);

BASE_FEATURE_PARAM(int,
                   kAuxNetworkWarmthMaxOrigins,
                   &kAuxNetworkWarmth,
                   "max_origins",
                   8);

namespace {

std::string CanonicalHttpOriginString(const GURL& url) {
  if (!url.is_valid() || !url.SchemeIsHTTPOrHTTPS() || !url.has_host()) {
    return std::string();
  }
  const url::Origin origin = url::Origin::Create(url);
  if (origin.opaque()) {
    return std::string();
  }
  return origin.Serialize();
}

}  // namespace

void RegisterNetworkWarmthProfilePrefs(
    user_prefs::PrefRegistrySyncable* registry) {
  registry->RegisterListPref(kAuxNetworkWarmthLaunchOriginsPref);
}

std::vector<std::string> CollectLaunchWarmthOrigins(
    base::span<const GURL> active_urls,
    base::span<const GURL> pinned_urls,
    size_t max_origins) {
  std::vector<std::string> out;
  if (max_origins == 0) {
    return out;
  }
  out.reserve(std::min<size_t>(max_origins,
                               active_urls.size() + pinned_urls.size()));
  absl::flat_hash_set<std::string> seen;

  auto append_span = [&](base::span<const GURL> urls) {
    for (const GURL& url : urls) {
      if (out.size() >= max_origins) {
        return;
      }
      std::string serialized = CanonicalHttpOriginString(url);
      if (serialized.empty() || !seen.insert(serialized).second) {
        continue;
      }
      out.push_back(std::move(serialized));
    }
  };

  append_span(active_urls);
  append_span(pinned_urls);
  return out;
}

std::vector<GURL> ParseLaunchWarmthOrigins(
    base::span<const std::string> raw_origins,
    size_t max_origins) {
  std::vector<GURL> out;
  if (max_origins == 0) {
    return out;
  }
  out.reserve(std::min(max_origins, raw_origins.size()));
  absl::flat_hash_set<std::string> seen;

  for (const std::string& raw : raw_origins) {
    if (out.size() >= max_origins) {
      break;
    }
    const GURL parsed(raw);
    const std::string canonical = CanonicalHttpOriginString(parsed);
    if (canonical.empty() || !seen.insert(canonical).second) {
      continue;
    }
    const GURL origin_url(canonical);
    if (origin_url.is_valid()) {
      out.push_back(origin_url);
    }
  }
  return out;
}

std::vector<std::string> FilterLaunchWarmthOrigins(
    base::span<const std::string> raw_origins,
    const base::RepeatingCallback<bool(const GURL&)>& should_remove) {
  std::vector<std::string> remaining;
  remaining.reserve(raw_origins.size());
  absl::flat_hash_set<std::string> seen;
  for (const std::string& raw : raw_origins) {
    const std::string canonical = CanonicalHttpOriginString(GURL(raw));
    if (canonical.empty() || !seen.insert(canonical).second) {
      continue;
    }
    const GURL origin_url(canonical);
    if (!origin_url.is_valid()) {
      continue;
    }
    if (should_remove && should_remove.Run(origin_url)) {
      continue;
    }
    remaining.push_back(canonical);
  }
  return remaining;
}

}  // namespace aux
