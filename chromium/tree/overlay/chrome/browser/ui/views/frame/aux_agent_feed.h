// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_AGENT_FEED_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_AGENT_FEED_H_

#include <cstddef>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/supports_user_data.h"
#include "base/time/time.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "url/gurl.h"

class Profile;
namespace network { class SimpleURLLoader; }

namespace aux {
// One daemon reader per profile, however many windows watch the agent. Windows
// keep their own timers and scope checks; the first to ask in an interval reads,
// and everyone asking meanwhile joins that request.
class AgentFeed final : public base::SupportsUserData::Data {
 public:
  using Done = base::OnceCallback<void(int status, std::optional<std::string> body)>;
  struct Request {
    GURL url;
    std::string authorization;
    base::TimeDelta fresh;
    base::TimeDelta timeout;
    size_t response_limit = 0;
    net::NetworkTrafficAnnotationTag traffic;
  };
  static AgentFeed& For(Profile& profile);
  explicit AgentFeed(Profile& profile);
  ~AgentFeed() override;
  void Read(const Request& request, Done done);

 private:
  struct Entry {
    Entry();
    ~Entry();
    base::TimeTicks fetched;
    std::optional<std::string> body;
    std::unique_ptr<network::SimpleURLLoader> loader;
    std::vector<Done> waiters;
  };
  void Loaded(GURL url, std::optional<std::string> body);
  raw_ptr<Profile> profile_;
  std::map<GURL, Entry> entries_;
  base::WeakPtrFactory<AgentFeed> weak_{this};
};
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_AGENT_FEED_H_
