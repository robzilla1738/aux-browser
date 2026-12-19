// Copyright 2026 Aux
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/aux/aux_speculation_policy.h"

#include <algorithm>

namespace aux {

BASE_FEATURE(kAuxSpeculation, base::FEATURE_ENABLED_BY_DEFAULT);

BASE_FEATURE_PARAM(base::TimeDelta,
                   kAuxHoverPreconnectDelay,
                   &kAuxSpeculation,
                   "hover_preconnect_delay",
                   base::Milliseconds(75));

BASE_FEATURE_PARAM(base::TimeDelta,
                   kAuxOmniboxSpeculateDelay,
                   &kAuxSpeculation,
                   "omnibox_speculate_delay",
                   base::Milliseconds(100));

BASE_FEATURE_PARAM(base::TimeDelta,
                   kAuxPreconnectCooldown,
                   &kAuxSpeculation,
                   "preconnect_cooldown",
                   base::Seconds(10));

bool IsAuxPreconnectCandidateUrl(const GURL& url) {
  return url.is_valid() && url.SchemeIsHTTPOrHTTPS() && url.has_host();
}

bool IsAuxPrerenderCandidateUrl(const GURL& url) {
  return url.is_valid() && url.SchemeIs(url::kHttpsScheme) && url.has_host();
}

AuxPreconnectCooldownTracker::AuxPreconnectCooldownTracker() = default;
AuxPreconnectCooldownTracker::~AuxPreconnectCooldownTracker() = default;

bool AuxPreconnectCooldownTracker::TryConsume(const url::Origin& origin,
                                              base::TimeTicks now,
                                              base::TimeDelta cooldown) {
  if (origin.opaque()) {
    return false;
  }
  auto it = last_preconnect_.find(origin);
  if (it != last_preconnect_.end() && (now - it->second) < cooldown) {
    return false;
  }
  EvictIfNeeded(now, cooldown);
  last_preconnect_[origin] = now;
  return true;
}

void AuxPreconnectCooldownTracker::Clear() {
  last_preconnect_.clear();
}

void AuxPreconnectCooldownTracker::EvictIfNeeded(base::TimeTicks now,
                                                 base::TimeDelta cooldown) {
  if (last_preconnect_.size() < kMaxTrackedOrigins) {
    return;
  }
  base::EraseIf(last_preconnect_, [&](const auto& entry) {
    return (now - entry.second) >= cooldown;
  });
  if (last_preconnect_.size() >= kMaxTrackedOrigins) {
    auto oldest = std::min_element(
        last_preconnect_.begin(), last_preconnect_.end(),
        [](const auto& a, const auto& b) { return a.second < b.second; });
    if (oldest != last_preconnect_.end()) {
      last_preconnect_.erase(oldest);
    }
  }
}

}  // namespace aux
