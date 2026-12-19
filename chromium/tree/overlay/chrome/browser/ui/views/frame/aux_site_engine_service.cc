// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_site_engine_service.h"

#include "base/containers/fixed_flat_map.h"
#include "base/strings/strcat.h"
#include "base/strings/string_util.h"
#include "url/origin.h"

namespace aux::site_engine {
namespace {
constexpr auto kSites =
    base::MakeFixedFlatMap<std::string_view, std::string_view>({
        {"netflix.com", "Netflix"},
        {"www.netflix.com", "Netflix"},
        {"disneyplus.com", "Disney+"},
        {"www.disneyplus.com", "Disney+"},
        {"primevideo.com", "Prime Video"},
        {"www.primevideo.com", "Prime Video"},
        {"hbomax.com", "HBO Max"},
        {"www.hbomax.com", "HBO Max"},
        {"play.hbomax.com", "HBO Max"},
        {"play.max.com", "HBO Max"},
        {"www.max.com", "HBO Max"},
        {"max.com", "HBO Max"},
        {"hulu.com", "Hulu"},
        {"www.hulu.com", "Hulu"},
        {"peacocktv.com", "Peacock"},
        {"www.peacocktv.com", "Peacock"},
        {"discoveryplus.com", "Discovery+"},
        {"www.discoveryplus.com", "Discovery+"},
        {"play.discoveryplus.com", "Discovery+"},
        {"paramountplus.com", "Paramount+"},
        {"www.paramountplus.com", "Paramount+"},
        {"open.spotify.com", "Spotify"},
        {"spotify.com", "Spotify"},
        {"www.spotify.com", "Spotify"},
        {"youtube.com", "YouTube"},
        {"www.youtube.com", "YouTube"},
        {"m.youtube.com", "YouTube"},
        {"music.youtube.com", "YouTube"},
        {"tv.youtube.com", "YouTube"},
        {"youtu.be", "YouTube"},
        {"play.google.com", "Google Play"},
    });

std::string_view Host(const GURL& url) {
  auto host = url.host();
  if (host.ends_with('.')) {
    host.remove_suffix(1);
  }
  return host;
}
}  // namespace

std::string_view Service(const GURL& url) {
  if (!url.SchemeIs("https") || url.has_port() || url.has_username() ||
      url.has_password()) {
    return {};
  }
  const auto host = Host(url);
  if (host == "amazon.com" || host == "www.amazon.com") {
    for (std::string_view prefix :
         {"/video", "/gp/video", "/Amazon-Video", "/Prime-Video"}) {
      auto path = url.path();
      if (path.starts_with(prefix)) {
        path.remove_prefix(prefix.size());
        if (path.empty() || path.front() == '/') {
          return "Prime Video";
        }
      }
    }
    return {};
  }
  auto found = kSites.find(host);
  return found == kSites.end() ? std::string_view() : found->second;
}

std::string SiteKey(const GURL& url) {
  const auto host = Host(url);
  if (url.has_port() || url.HostIsIPAddress() || host.ends_with(".local") ||
      host.ends_with(".localhost") || !host.contains('.')) {
    return url::Origin::Create(url).Serialize();
  }
  return std::string(host);
}

bool PrefersWebKit(const GURL& url,
                   std::optional<bool> site_rule,
                   bool automatic_streaming) {
  if (site_rule.has_value()) {
    return *site_rule;
  }
  return automatic_streaming && !Service(url).empty();
}

std::u16string StreamingServices() {
  return u"Netflix, Disney+, Prime Video, HBO Max, Hulu, Peacock, Discovery+, "
         u"Paramount+, Spotify, YouTube, Google Play";
}
}  // namespace aux::site_engine
