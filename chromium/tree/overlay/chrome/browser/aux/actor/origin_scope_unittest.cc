// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/actor/origin_scope.h"

#include <string>
#include <vector>

#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace aux::actor {
namespace {

url::Origin O(const char* spec) {
  return url::Origin::Create(GURL(spec));
}

OriginScope Parse(std::vector<std::string> entries,
                  OriginScope::Navigation navigation =
                      OriginScope::Navigation::kScoped) {
  std::string error;
  std::optional<OriginScope> scope =
      OriginScope::Parse(entries, navigation, &error);
  EXPECT_TRUE(scope) << error;
  return scope.value_or(OriginScope());
}

TEST(AuxActorOriginScopeTest, ExactOrigins) {
  const OriginScope scope = Parse({"https://shop.example", "http://localhost:8080"});
  EXPECT_TRUE(scope.Allows(O("https://shop.example/cart?x=1")));
  EXPECT_TRUE(scope.Allows(O("http://localhost:8080/")));
  EXPECT_FALSE(scope.Allows(O("http://shop.example/")));       // scheme
  EXPECT_FALSE(scope.Allows(O("https://shop.example:444/")));  // port
  EXPECT_FALSE(scope.Allows(O("https://www.shop.example/")));  // subdomain
  EXPECT_FALSE(scope.Allows(O("http://localhost:8081/")));
}

TEST(AuxActorOriginScopeTest, HostPatternsCoverSubdomainsOnly) {
  const OriginScope scope = Parse({"https://*.example.com"});
  EXPECT_TRUE(scope.Allows(O("https://example.com/")));
  EXPECT_TRUE(scope.Allows(O("https://mail.example.com/")));
  EXPECT_TRUE(scope.Allows(O("https://a.b.example.com/")));
  EXPECT_FALSE(scope.Allows(O("https://evilexample.com/")));
  EXPECT_FALSE(scope.Allows(O("https://example.com.evil.net/")));
  EXPECT_FALSE(scope.Allows(O("http://mail.example.com/")));
}

TEST(AuxActorOriginScopeTest, RejectsWhatIsNotAnOrigin) {
  for (const char* bad :
       {"https://example.com/path", "https://example.com/?q", "https://example.com/#f",
        "https://user@example.com", "ftp://example.com", "file:///tmp",
        "example.com", "https://*.1.2.3.4", "javascript:alert(1)", ""}) {
    std::string error;
    EXPECT_FALSE(OriginScope::Parse({bad}, OriginScope::Navigation::kScoped,
                                    &error))
        << bad;
    EXPECT_EQ(error, bad);
  }
}

TEST(AuxActorOriginScopeTest, OpaqueOriginsNeverAct) {
  const OriginScope scope = Parse({"https://example.com"});
  EXPECT_FALSE(scope.Allows(url::Origin()));
  EXPECT_FALSE(scope.Allows(O("about:blank")));
}

TEST(AuxActorOriginScopeTest, NavigationModes) {
  const OriginScope scoped = Parse({"https://example.com"});
  EXPECT_TRUE(scoped.AllowsNavigationTo(GURL("https://example.com/next")));
  EXPECT_FALSE(scoped.AllowsNavigationTo(GURL("https://other.test/")));
  EXPECT_TRUE(scoped.AllowsNavigationTo(GURL("about:blank")));

  const OriginScope reading =
      Parse({"https://example.com"}, OriginScope::Navigation::kAny);
  EXPECT_TRUE(reading.AllowsNavigationTo(GURL("https://other.test/")));
  // Reading anywhere doesn't widen where it may act.
  EXPECT_FALSE(reading.Allows(O("https://other.test/")));
}

TEST(AuxActorOriginScopeTest, ForUrlIsJustThatOrigin) {
  const OriginScope scope = OriginScope::ForUrl(
      GURL("https://example.com/a/b"), OriginScope::Navigation::kScoped);
  EXPECT_TRUE(scope.Allows(O("https://example.com/")));
  EXPECT_FALSE(scope.Allows(O("https://www.example.com/")));
  EXPECT_FALSE(OriginScope::ForUrl(GURL("about:blank"),
                                   OriginScope::Navigation::kScoped)
                   .Allows(O("https://example.com/")));
}

}  // namespace
}  // namespace aux::actor
