// Copyright 2026 Aux
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_AUX_AUX_SPECULATION_POLICY_H_
#define CHROME_BROWSER_AUX_AUX_SPECULATION_POLICY_H_

#include <cstddef>

#include "base/containers/flat_map.h"
#include "base/feature_list.h"
#include "base/metrics/field_trial_params.h"
#include "base/time/time.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace aux {

// S2 speculation gate: hover preconnect for sidebar tabs & bookmarks,
// pointer-down prerender for sidebar bookmarks, and top-hit direct-URL
// preconnect/prerender in auxOmnibox. Ghost tabs, OTR profiles, and search
// URLs (D4) are strictly excluded.
BASE_DECLARE_FEATURE(kAuxSpeculation);
BASE_DECLARE_FEATURE_PARAM(base::TimeDelta, kAuxHoverPreconnectDelay);
BASE_DECLARE_FEATURE_PARAM(base::TimeDelta, kAuxOmniboxSpeculateDelay);
BASE_DECLARE_FEATURE_PARAM(base::TimeDelta, kAuxPreconnectCooldown);

// Pure URL eligibility helpers.
bool IsAuxPreconnectCandidateUrl(const GURL& url);
bool IsAuxPrerenderCandidateUrl(const GURL& url);

// Bounded per-origin preconnect rate limiter to avoid drive-by hover spam.
class AuxPreconnectCooldownTracker {
 public:
  static constexpr size_t kMaxTrackedOrigins = 128;

  AuxPreconnectCooldownTracker();
  ~AuxPreconnectCooldownTracker();

  // Returns true and records `now` if `origin` has not been preconnected within
  // `cooldown`. Returns false for opaque origins or while within cooldown.
  bool TryConsume(const url::Origin& origin,
                  base::TimeTicks now,
                  base::TimeDelta cooldown);

  void Clear();
  size_t size() const { return last_preconnect_.size(); }

 private:
  void EvictIfNeeded(base::TimeTicks now, base::TimeDelta cooldown);

  base::flat_map<url::Origin, base::TimeTicks> last_preconnect_;
};

}  // namespace aux

#endif  // CHROME_BROWSER_AUX_AUX_SPECULATION_POLICY_H_
