// Copyright 2026 Aux
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/aux/aux_speculation_policy.h"

#include "base/strings/string_number_conversions.h"
#include "base/time/time.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace aux {
namespace {

TEST(AuxSpeculationPolicyTest, FiltersNonHttpAndNonHttpsUrls) {
  EXPECT_TRUE(IsAuxPreconnectCandidateUrl(GURL("https://example.com/a")));
  EXPECT_TRUE(IsAuxPreconnectCandidateUrl(GURL("http://example.com/a")));
  EXPECT_FALSE(IsAuxPreconnectCandidateUrl(GURL("chrome://settings")));
  EXPECT_FALSE(IsAuxPreconnectCandidateUrl(
      GURL("chrome-extension://abcdefghijklmnopabcdefghijklmnop/index.html")));
  EXPECT_FALSE(IsAuxPreconnectCandidateUrl(GURL("about:blank")));
  EXPECT_FALSE(IsAuxPreconnectCandidateUrl(GURL("file:///tmp/a.html")));
  EXPECT_FALSE(IsAuxPreconnectCandidateUrl(GURL()));

  EXPECT_TRUE(IsAuxPrerenderCandidateUrl(GURL("https://example.com/a")));
  EXPECT_FALSE(IsAuxPrerenderCandidateUrl(GURL("http://example.com/a")));
  EXPECT_FALSE(IsAuxPrerenderCandidateUrl(GURL("chrome://newtab")));
}

TEST(AuxSpeculationPolicyTest, CooldownDeduplicatesAndBoundsOrigins) {
  AuxPreconnectCooldownTracker tracker;
  const base::TimeTicks t0 = base::TimeTicks() + base::Seconds(100);
  const base::TimeDelta cooldown = base::Seconds(10);
  const url::Origin example = url::Origin::Create(GURL("https://example.com"));
  const url::Origin other = url::Origin::Create(GURL("https://aux.dev"));

  EXPECT_FALSE(tracker.TryConsume(url::Origin(), t0, cooldown));
  EXPECT_TRUE(tracker.TryConsume(example, t0, cooldown));
  EXPECT_FALSE(tracker.TryConsume(example, t0 + base::Seconds(5), cooldown));
  EXPECT_TRUE(tracker.TryConsume(other, t0 + base::Seconds(5), cooldown));
  EXPECT_TRUE(tracker.TryConsume(example, t0 + base::Seconds(10), cooldown));

  // Verify bounded size under churn.
  for (size_t i = 0; i < AuxPreconnectCooldownTracker::kMaxTrackedOrigins + 20;
       ++i) {
    const url::Origin origin = url::Origin::Create(
        GURL("https://host" + base::NumberToString(i) + ".example/"));
    EXPECT_TRUE(
        tracker.TryConsume(origin, t0 + base::Seconds(20) + base::Milliseconds(i),
                           cooldown));
  }
  EXPECT_LE(tracker.size(), AuxPreconnectCooldownTracker::kMaxTrackedOrigins);
}

}  // namespace
}  // namespace aux
