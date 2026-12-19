// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/web_store_identity.h"

#include <algorithm>

#include "base/no_destructor.h"
#include "base/strings/string_util.h"
#include "net/base/schemeful_site.h"
#include "net/http/http_request_headers.h"
#include "url/gurl.h"
#include "url/origin.h"
#include "url/url_constants.h"

namespace aux::web_store {
namespace {
// extension_urls::kNewChromeWebstoreBaseURL, which the older
// chrome.google.com/webstore now only redirects to. Named here so these rules
// build and test without //extensions.
const GURL& Store() {
  static const base::NoDestructor<GURL> store(
      "https://chromewebstore.google.com/");
  return *store;
}
}  // namespace

bool IsStoreDocument(const GURL& url) {
  return url::IsSameOriginWith(url, Store());
}

bool IsStoreSite(const GURL& url) {
  static const base::NoDestructor<net::SchemefulSite> site(Store());
  // The scheme is asked first: a site folds wss into https.
  return url.SchemeIs(url::kHttpsScheme) && net::SchemefulSite(url) == *site;
}

RequestIdentity::RequestIdentity(Sender sender, const Identity& identity)
    : sender_(sender), identity_(identity) {}

bool RequestIdentity::Applies(const GURL& url) const {
  return sender_ == Sender::kNavigation ? IsStoreDocument(url)
                                        : IsStoreSite(url);
}

void RequestIdentity::Dress(net::HttpRequestHeaders& headers,
                            net::HttpRequestHeaders& cors_exempt_headers) {
  headers.SetHeader(kBrandsHeader, identity_->store_brands);
  // CORS-exempt as Chrome's are: a page's cross-origin fetch must not have to
  // ask leave for headers it did not set.
  cors_exempt_headers.SetHeader(kYearHeader, identity_->year);
  cors_exempt_headers.SetHeader(kCopyrightHeader, identity_->copyright);
  dressed_ = true;
}

void RequestIdentity::Start(const GURL& url,
                            net::HttpRequestHeaders& headers,
                            net::HttpRequestHeaders& cors_exempt_headers) {
  plain_ = !identity_->brands.empty() &&
           headers.GetHeader(kBrandsHeader) == identity_->brands;
  if (plain_ && Applies(url)) Dress(headers, cors_exempt_headers);
}

void RequestIdentity::Redirect(
    const GURL& url,
    net::HttpRequestHeaders& modified_headers,
    net::HttpRequestHeaders& modified_cors_exempt_headers,
    std::vector<std::string>& removed_headers) {
  // A navigation states its brands anew for each hop, or drops them; a page's
  // fetch keeps the ones it started with.
  const auto fresh = modified_headers.GetHeader(kBrandsHeader);
  if (fresh) {
    plain_ = !identity_->brands.empty() && *fresh == identity_->brands;
  } else if (std::ranges::any_of(removed_headers, [](const std::string& name) {
               return base::EqualsCaseInsensitiveASCII(name, kBrandsHeader);
             })) {
    plain_ = false;
  }
  if (plain_ && Applies(url)) {
    Dress(modified_headers, modified_cors_exempt_headers);
    return;
  }
  if (!dressed_) return;
  dressed_ = false;
  if (plain_ && !fresh) modified_headers.SetHeader(kBrandsHeader, identity_->brands);
  removed_headers.emplace_back(kYearHeader);
  removed_headers.emplace_back(kCopyrightHeader);
}

}  // namespace aux::web_store
