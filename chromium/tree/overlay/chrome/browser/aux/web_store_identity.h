// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_AUX_WEB_STORE_IDENTITY_H_
#define CHROME_BROWSER_AUX_WEB_STORE_IDENTITY_H_

#include <string>
#include <vector>

#include "base/memory/raw_ref.h"

class GURL;
namespace net {
class HttpRequestHeaders;
}

// The Chrome Web Store tells a browser it does not take for Chrome to switch:
// "Switch to Chrome?", a card from Google's bar, and "Switch to Chrome to
// install extensions and themes" on an item. Aux installs from it as Chrome
// does, so the nag is wrong there. From Chrome 143 Google's servers decide
// from request headers alone, on the store's document and on what its page
// fetches from its own site: the "Google Chrome" brand in Sec-CH-UA, with the
// build year and copyright line Chrome's request_header_integrity throttle
// sends (//chrome/common/request_header_integrity, Chrome-branded builds
// only). Script (navigator.userAgentData) is not consulted. So those requests,
// and no others, carry Chrome's brand beside Aux's own year and copyright
// line; every other site, the store's frames of other sites, and script see
// Aux unchanged.
namespace aux::web_store {

inline constexpr char kBrandsHeader[] = "Sec-CH-UA";
inline constexpr char kYearHeader[] = "X-Browser-Year";
inline constexpr char kCopyrightHeader[] = "X-Browser-Copyright";

// What Aux says about itself in those headers.
struct Identity {
  // Sec-CH-UA as every site gets it, and with Chrome's brand added.
  std::string brands;
  std::string store_brands;
  std::string year;
  std::string copyright;
};

enum class Sender {
  // A main frame loading a document.
  kNavigation,
  // A store page fetching.
  kStorePage,
};

// A document of the store.
bool IsStoreDocument(const GURL& url);
// The store's own site, where its page's fetches are Chrome's too (the bar's
// promotions are asked for from another host of it).
bool IsStoreSite(const GURL& url);

// One request's identity over its redirects: Chrome's on a hop to the store,
// Aux's again on a hop away. A request whose brands are not Aux's own (a
// DevTools or command-line override) is left as it is.
class RequestIdentity {
 public:
  RequestIdentity(Sender sender, const Identity& identity);

  void Start(const GURL& url,
             net::HttpRequestHeaders& headers,
             net::HttpRequestHeaders& cors_exempt_headers);
  // The three parts of network::HttpRequestHeadersUpdateParams for the hop.
  void Redirect(const GURL& url,
                net::HttpRequestHeaders& modified_headers,
                net::HttpRequestHeaders& modified_cors_exempt_headers,
                std::vector<std::string>& removed_headers);

 private:
  bool Applies(const GURL& url) const;
  void Dress(net::HttpRequestHeaders& headers,
             net::HttpRequestHeaders& cors_exempt_headers);

  const Sender sender_;
  const raw_ref<const Identity> identity_;
  // The request states Aux's untouched brands, so they may be exchanged.
  bool plain_ = false;
  // The current hop carries the store's identity.
  bool dressed_ = false;
};

}  // namespace aux::web_store

#endif  // CHROME_BROWSER_AUX_WEB_STORE_IDENTITY_H_
