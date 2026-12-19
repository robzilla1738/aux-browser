// Copyright 2026 Aux
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/aux/aux_network_warmth.h"

#include <string>
#include <vector>

#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"

namespace aux {
namespace {

TEST(AuxNetworkWarmthTest, CollectsActiveThenPinnedStrippingPathsAndNonHttp) {
  const std::vector<GURL> active = {
      GURL("https://user:pass@docs.example.com/private/doc?token=secret#s"),
      GURL("chrome://settings"),
      GURL("chrome-extension://abcdefghijklmnopabcdefghijklmnop/panel.html"),
  };
  const std::vector<GURL> pinned = {
      GURL("https://docs.example.com/other-page"),  // duplicate origin
      GURL("https://mail.example.org:8443/inbox"),
      GURL("http://intranet.local/dash"),
      GURL("about:blank"),
      GURL("file:///Users/fixture/a.html"),
  };

  const auto origins = CollectLaunchWarmthOrigins(active, pinned, 8);
  ASSERT_EQ(origins.size(), 3u);
  EXPECT_EQ(origins[0], "https://docs.example.com");
  EXPECT_EQ(origins[1], "https://mail.example.org:8443");
  EXPECT_EQ(origins[2], "http://intranet.local");
}

TEST(AuxNetworkWarmthTest, EnforcesCapAndValidatesPersistedList) {
  const std::vector<GURL> active = {
      GURL("https://a.example/1"),
      GURL("https://b.example/2"),
  };
  const std::vector<GURL> pinned = {
      GURL("https://c.example/3"),
      GURL("https://d.example/4"),
  };

  const auto capped = CollectLaunchWarmthOrigins(active, pinned, 2);
  ASSERT_EQ(capped.size(), 2u);
  EXPECT_EQ(capped[0], "https://a.example");
  EXPECT_EQ(capped[1], "https://b.example");

  const std::vector<std::string> persisted = {
      "https://a.example/leaked/path?q=1",
      "javascript:alert(1)",
      "chrome://newtab",
      "https://a.example",
      "https://b.example",
      "https://c.example",
  };
  const auto parsed = ParseLaunchWarmthOrigins(persisted, 2);
  ASSERT_EQ(parsed.size(), 2u);
  EXPECT_EQ(parsed[0], GURL("https://a.example/"));
  EXPECT_EQ(parsed[1], GURL("https://b.example/"));
}

TEST(AuxNetworkWarmthTest, FiltersMatchingOriginsForClearBrowsingData) {
  const std::vector<std::string> persisted = {
      "https://a.example",
      "https://b.example:8443",
      "https://c.example",
  };
  const auto remaining = FilterLaunchWarmthOrigins(
      persisted, base::BindRepeating([](const GURL& url) {
        return url.host() == "b.example";
      }));
  ASSERT_EQ(remaining.size(), 2u);
  EXPECT_EQ(remaining[0], "https://a.example");
  EXPECT_EQ(remaining[1], "https://c.example");
}

}  // namespace
}  // namespace aux
