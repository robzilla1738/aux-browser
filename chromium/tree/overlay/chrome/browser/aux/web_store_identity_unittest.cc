// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/web_store_identity.h"

#include <algorithm>
#include <string>
#include <vector>

#include "net/http/http_request_headers.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"

namespace aux::web_store {
namespace {

const char kAux[] = R"("Not A Brand";v="8", "Chromium";v="158")";
const char kChrome[] =
    R"("Not A Brand";v="8", "Chromium";v="158", "Google Chrome";v="158")";
const char kLine[] = "Copyright 2026 The Chromium Authors. All rights reserved.";

// A request as its sender made it, and what the proxy leaves on it.
struct Sent {
  explicit Sent(const char* brands = kAux) {
    if (brands) headers.SetHeader("sec-ch-ua", brands);
  }
  std::string Brands() const {
    return headers.GetHeader(kBrandsHeader).value_or("");
  }
  bool Dressed() const {
    return Brands() == kChrome && exempt.GetHeader(kYearHeader) == "2026" &&
           exempt.GetHeader(kCopyrightHeader) == kLine;
  }
  bool Untouched(const char* brands = kAux) const {
    return Brands() == (brands ? brands : "") && exempt.IsEmpty();
  }
  net::HttpRequestHeaders headers;
  net::HttpRequestHeaders exempt;
};

// What a redirect's follow carries; a navigation states its hints anew.
struct Hop {
  explicit Hop(bool navigation) {
    if (!navigation) return;
    removed.push_back("sec-ch-ua");
    modified.SetHeader("sec-ch-ua", kAux);
  }
  bool Removes(const char* name) const {
    return std::ranges::find(removed, name) != removed.end();
  }
  net::HttpRequestHeaders modified;
  net::HttpRequestHeaders exempt;
  std::vector<std::string> removed;
};

class WebStoreIdentity : public testing::Test {
 protected:
  const Identity identity_{kAux, kChrome, "2026", kLine};
  const GURL store_{"https://chromewebstore.google.com/detail/name/abcdefgh"};
  const GURL bar_{"https://ogads-pa.clients6.google.com/$rpc/GetAsyncData"};
  const GURL sign_in_{"https://accounts.google.com/signin"};
  const GURL other_{"https://example.com/"};
};

TEST_F(WebStoreIdentity, OnlyTheStoreIsTheStore) {
  EXPECT_TRUE(IsStoreDocument(store_));
  EXPECT_TRUE(IsStoreDocument(GURL("https://chromewebstore.google.com/")));
  for (const char* url :
       {"http://chromewebstore.google.com/", "https://chrome.google.com/webstore",
        "https://chromewebstore.google.com.example.com/",
        "https://sub.chromewebstore.google.com/", "https://www.google.com/",
        "https://chromewebstore.google.com:8443/", "about:blank"}) {
    EXPECT_FALSE(IsStoreDocument(GURL(url))) << url;
  }
  EXPECT_TRUE(IsStoreSite(store_));
  EXPECT_TRUE(IsStoreSite(bar_));
  for (const char* url :
       {"http://ogads-pa.clients6.google.com/", "wss://www.google.com/",
        "https://www.gstatic.com/x.js", "https://www.google.co.uk/",
        "https://google.com.example.com/", "https://lh3.googleusercontent.com/"}) {
    EXPECT_FALSE(IsStoreSite(GURL(url))) << url;
  }
}

TEST_F(WebStoreIdentity, ANavigationToTheStoreIsChromes) {
  Sent sent;
  RequestIdentity(Sender::kNavigation, identity_)
      .Start(store_, sent.headers, sent.exempt);
  EXPECT_TRUE(sent.Dressed());
  // The name it came under is kept: one header, not two.
  EXPECT_EQ(sent.headers.GetHeaderVector().size(), 1u);
}

TEST_F(WebStoreIdentity, EveryOtherNavigationIsAuxs) {
  for (const GURL& url : {other_, bar_, sign_in_}) {
    Sent sent;
    RequestIdentity(Sender::kNavigation, identity_)
        .Start(url, sent.headers, sent.exempt);
    EXPECT_TRUE(sent.Untouched()) << url;
  }
}

TEST_F(WebStoreIdentity, AStorePagesFetchIsChromesOnItsOwnSiteOnly) {
  Sent bar;
  RequestIdentity(Sender::kStorePage, identity_)
      .Start(bar_, bar.headers, bar.exempt);
  EXPECT_TRUE(bar.Dressed());
  for (const char* url :
       {"https://www.gstatic.com/x.js", "https://www.google-analytics.com/g",
        "http://www.google.com/"}) {
    Sent sent;
    RequestIdentity(Sender::kStorePage, identity_)
        .Start(GURL(url), sent.headers, sent.exempt);
    EXPECT_TRUE(sent.Untouched()) << url;
  }
}

TEST_F(WebStoreIdentity, BrandsSomeoneElseSetAreLeft) {
  const char kEmulated[] = R"("Other";v="1")";
  for (const char* brands : {kEmulated, static_cast<const char*>(nullptr)}) {
    Sent sent(brands);
    RequestIdentity identity(Sender::kNavigation, identity_);
    identity.Start(store_, sent.headers, sent.exempt);
    EXPECT_TRUE(sent.Untouched(brands));
    Hop hop(false);
    identity.Redirect(store_, hop.modified, hop.exempt, hop.removed);
    EXPECT_TRUE(hop.modified.IsEmpty());
    EXPECT_TRUE(hop.exempt.IsEmpty());
    EXPECT_TRUE(hop.removed.empty());
  }
  // A build that states no brands has none to exchange.
  Sent sent(nullptr);
  const Identity none{"", kChrome, "2026", kLine};
  RequestIdentity(Sender::kNavigation, none)
      .Start(store_, sent.headers, sent.exempt);
  EXPECT_TRUE(sent.Untouched(nullptr));
}

TEST_F(WebStoreIdentity, ANavigationRedirectedToTheStoreBecomesChromes) {
  Sent sent;
  RequestIdentity identity(Sender::kNavigation, identity_);
  identity.Start(sign_in_, sent.headers,
                 sent.exempt);
  EXPECT_TRUE(sent.Untouched());

  Hop in(true);
  identity.Redirect(store_, in.modified, in.exempt, in.removed);
  EXPECT_EQ(in.modified.GetHeader(kBrandsHeader), kChrome);
  EXPECT_EQ(in.exempt.GetHeader(kYearHeader), "2026");
  EXPECT_EQ(in.exempt.GetHeader(kCopyrightHeader), kLine);
  EXPECT_FALSE(in.Removes(kYearHeader));

  // And within the store it stays so.
  Hop within(true);
  identity.Redirect(store_, within.modified, within.exempt, within.removed);
  EXPECT_EQ(within.modified.GetHeader(kBrandsHeader), kChrome);
  EXPECT_EQ(within.exempt.GetHeader(kYearHeader), "2026");
}

TEST_F(WebStoreIdentity, ANavigationRedirectedAwayIsAuxsAgain) {
  Sent sent;
  RequestIdentity identity(Sender::kNavigation, identity_);
  identity.Start(store_, sent.headers, sent.exempt);
  ASSERT_TRUE(sent.Dressed());

  Hop out(true);
  identity.Redirect(sign_in_, out.modified,
                    out.exempt, out.removed);
  EXPECT_EQ(out.modified.GetHeader(kBrandsHeader), kAux);
  EXPECT_TRUE(out.exempt.IsEmpty());
  EXPECT_TRUE(out.Removes(kYearHeader));
  EXPECT_TRUE(out.Removes(kCopyrightHeader));

  // Nothing is left to take off on the hop after.
  Hop on(true);
  identity.Redirect(other_, on.modified, on.exempt, on.removed);
  EXPECT_EQ(on.modified.GetHeader(kBrandsHeader), kAux);
  EXPECT_FALSE(on.Removes(kYearHeader));
}

TEST_F(WebStoreIdentity, ANavigationWhoseHopDropsItsHintsHasNoneToExchange) {
  Sent sent;
  RequestIdentity identity(Sender::kNavigation, identity_);
  identity.Start(other_, sent.headers, sent.exempt);
  Hop dropped(false);
  dropped.removed.push_back("sec-ch-ua");
  identity.Redirect(store_, dropped.modified, dropped.exempt, dropped.removed);
  EXPECT_TRUE(dropped.modified.IsEmpty());
  EXPECT_TRUE(dropped.exempt.IsEmpty());
}

TEST_F(WebStoreIdentity, AFetchRedirectedOffTheSiteIsAuxsAgain) {
  Sent sent;
  RequestIdentity identity(Sender::kStorePage, identity_);
  identity.Start(bar_, sent.headers, sent.exempt);
  ASSERT_TRUE(sent.Dressed());

  // A fetch's follow states no hints: the ones it started with are put back.
  Hop out(false);
  identity.Redirect(other_, out.modified, out.exempt, out.removed);
  EXPECT_EQ(out.modified.GetHeader(kBrandsHeader), kAux);
  EXPECT_TRUE(out.Removes(kYearHeader));
  EXPECT_TRUE(out.Removes(kCopyrightHeader));

  Hop back(false);
  identity.Redirect(bar_, back.modified, back.exempt, back.removed);
  EXPECT_EQ(back.modified.GetHeader(kBrandsHeader), kChrome);
  EXPECT_EQ(back.exempt.GetHeader(kCopyrightHeader), kLine);
  EXPECT_TRUE(back.removed.empty());
}

}  // namespace
}  // namespace aux::web_store
