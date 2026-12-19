// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_site_engine_service.h"

#include "testing/gtest/include/gtest/gtest.h"

namespace aux::site_engine {
namespace {

TEST(SiteEngineTest, RecognizesPlaybackHostsOnly) {
  EXPECT_EQ(Service(GURL("https://www.Netflix.com./watch/123")), "Netflix");
  EXPECT_EQ(Service(GURL("https://play.hbomax.com/")), "HBO Max");
  EXPECT_EQ(Service(GURL("https://open.spotify.com/track/123")), "Spotify");
  EXPECT_EQ(Service(GURL("https://www.primevideo.com/")), "Prime Video");
  EXPECT_EQ(Service(GURL("https://www.disneyplus.com/")), "Disney+");
  EXPECT_EQ(Service(GURL("https://www.hulu.com/")), "Hulu");
  EXPECT_EQ(Service(GURL("https://www.peacocktv.com/")), "Peacock");
  EXPECT_EQ(Service(GURL("https://play.discoveryplus.com/")), "Discovery+");
  EXPECT_EQ(Service(GURL("https://www.paramountplus.com/")), "Paramount+");
  EXPECT_EQ(Service(GURL("https://youtube.com/")), "YouTube");
  EXPECT_EQ(Service(GURL("https://play.google.com/")), "Google Play");
  EXPECT_EQ(Service(GURL("https://www.amazon.com/gp/video/detail/123")),
            "Prime Video");
}

TEST(SiteEngineTest, PreservesUnrelatedHostsAndPaths) {
  for (const char* url :
       {"https://www.amazon.com/gp/video-games",
        "https://www.amazon.com/gp/video/../../dp/item",
        "https://open.spotify.com.evil.example/",
        "https://open.spotify.com@evil.example/",
        "https://example.org/?next=https://www.netflix.com/",
        "https://www.netflix.com:8888/", "https://accounts.spotify.com/",
        "https://support.spotify.com/", "http://play.hbomax.com/",
        "file:///www.hulu.com"}) {
    EXPECT_TRUE(Service(GURL(url)).empty()) << url;
  }
}

TEST(SiteEngineTest, OnlyExplicitChoicesOrOptedInServicesUseWebKit) {
  const GURL video("https://www.netflix.com/watch/123");
  const GURL site("https://example.org/");
  EXPECT_FALSE(PrefersWebKit(video, std::nullopt, false));
  EXPECT_TRUE(PrefersWebKit(video, std::nullopt, true));
  EXPECT_FALSE(PrefersWebKit(video, false, true));
  EXPECT_TRUE(PrefersWebKit(video, true, false));
  EXPECT_FALSE(PrefersWebKit(site, std::nullopt, true));
  EXPECT_TRUE(PrefersWebKit(site, true, false));
}

TEST(SiteEngineTest, SiteRulesDoNotCollapseDevelopmentOrigins) {
  EXPECT_EQ(SiteKey(GURL("https://Example.com./x?y#z")), "example.com");
  EXPECT_EQ(SiteKey(GURL("http://localhost:8888/a")), "http://localhost:8888");
  EXPECT_NE(SiteKey(GURL("http://localhost:8888/")),
            SiteKey(GURL("http://localhost:8889/")));
  EXPECT_NE(SiteKey(GURL("http://127.0.0.1/")),
            SiteKey(GURL("https://127.0.0.1/")));
  EXPECT_NE(SiteKey(GURL("https://example.com/")),
            SiteKey(GURL("https://login.example.com/")));
}

}  // namespace
}  // namespace aux::site_engine
