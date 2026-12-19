// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/actor/origin_scope.h"

#include <string_view>

#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "url/gurl.h"
#include "url/url_constants.h"

namespace aux::actor {
namespace {

constexpr std::string_view kWildcard = "*.";

bool IsWebScheme(const GURL& url) {
  return url.SchemeIs(url::kHttpsScheme) || url.SchemeIs(url::kHttpScheme);
}

// An origin's whole spelling: no path beyond "/", query, fragment or
// credentials.
bool IsBareOrigin(const GURL& url) {
  return url.is_valid() && IsWebScheme(url) && !url.has_username() &&
         !url.has_password() && !url.has_query() && !url.has_ref() &&
         (url.path().empty() || url.path() == "/");
}

}  // namespace

OriginScope::OriginScope() = default;
OriginScope::OriginScope(const OriginScope&) = default;
OriginScope& OriginScope::operator=(const OriginScope&) = default;
OriginScope::~OriginScope() = default;

// static
std::optional<OriginScope> OriginScope::Parse(
    const std::vector<std::string>& entries,
    Navigation navigation,
    std::string* error) {
  OriginScope scope;
  scope.navigation_ = navigation;
  for (const std::string& entry : entries) {
    const size_t separator = entry.find("://");
    const bool pattern =
        separator != std::string::npos &&
        std::string_view(entry).substr(separator + 3).starts_with(kWildcard);
    const GURL url(pattern ? base::StrCat({entry.substr(0, separator + 3),
                                           entry.substr(separator + 3 +
                                                        kWildcard.size())})
                           : entry);
    if (!IsBareOrigin(url) || (pattern && url.HostIsIPAddress())) {
      *error = entry;
      return std::nullopt;
    }
    if (pattern) {
      scope.patterns_.push_back({std::string(url.scheme()),
                                 std::string(url.host()),
                                 url.EffectiveIntPort()});
    } else {
      scope.origins_.push_back(url::Origin::Create(url));
    }
  }
  return scope;
}

// static
OriginScope OriginScope::ForUrl(const GURL& url, Navigation navigation) {
  OriginScope scope;
  scope.navigation_ = navigation;
  if (IsWebScheme(url)) {
    scope.origins_.push_back(url::Origin::Create(url));
  }
  return scope;
}

bool OriginScope::Allows(const url::Origin& origin) const {
  if (origin.opaque()) {
    return false;
  }
  for (const url::Origin& allowed : origins_) {
    if (allowed.IsSameOriginWith(origin)) {
      return true;
    }
  }
  for (const Pattern& allowed : patterns_) {
    if (origin.scheme() == allowed.scheme && origin.port() == allowed.port &&
        (origin.host() == allowed.host ||
         base::EndsWith(origin.host(), base::StrCat({".", allowed.host})))) {
      return true;
    }
  }
  return false;
}

std::vector<std::string> OriginScope::Entries() const {
  std::vector<std::string> entries;
  for (const url::Origin& origin : origins_) {
    entries.push_back(origin.Serialize());
  }
  for (const Pattern& pattern : patterns_) {
    const GURL url(base::StrCat({pattern.scheme, "://", pattern.host}));
    const bool default_port = url.EffectiveIntPort() == pattern.port;
    entries.push_back(base::StrCat(
        {pattern.scheme, "://*.", pattern.host,
         default_port ? "" : base::StrCat({":", base::NumberToString(pattern.port)})}));
  }
  return entries;
}

bool OriginScope::AllowsNavigationTo(const GURL& url) const {
  return url.IsAboutBlank() || navigation_ == Navigation::kAny ||
         Allows(url::Origin::Create(url));
}

}  // namespace aux::actor
