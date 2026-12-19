// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ACTOR_ORIGIN_SCOPE_H_
#define CHROME_BROWSER_AUX_ACTOR_ORIGIN_SCOPE_H_

#include <optional>
#include <string>
#include <vector>

#include "url/origin.h"

class GURL;

namespace aux::actor {

// Where an agent surface may act, and whether its main-frame navigations are
// held to the same origins (AuxActor v1, "Origin scope").
class OriginScope {
 public:
  enum class Navigation { kScoped, kAny };

  // Entries are origins ("https://example.com") or host patterns
  // ("https://*.example.com": the host and its subdomains), http or https
  // only. On a bad entry returns nullopt and sets `error` to it.
  static std::optional<OriginScope> Parse(
      const std::vector<std::string>& entries,
      Navigation navigation,
      std::string* error);
  // Just `url`'s origin; nothing for about:blank.
  static OriginScope ForUrl(const GURL& url, Navigation navigation);

  OriginScope();
  OriginScope(const OriginScope&);
  OriginScope& operator=(const OriginScope&);
  ~OriginScope();

  bool Allows(const url::Origin& origin) const;
  // The entries as Parse() takes them: origins, then host patterns.
  std::vector<std::string> Entries() const;
  // about:blank is always allowed; it has no origin to act on.
  bool AllowsNavigationTo(const GURL& url) const;
  Navigation navigation() const { return navigation_; }

 private:
  struct Pattern {
    std::string scheme;
    std::string host;
    int port;
  };

  std::vector<url::Origin> origins_;
  std::vector<Pattern> patterns_;
  Navigation navigation_ = Navigation::kScoped;
};

}  // namespace aux::actor

#endif  // CHROME_BROWSER_AUX_ACTOR_ORIGIN_SCOPE_H_
