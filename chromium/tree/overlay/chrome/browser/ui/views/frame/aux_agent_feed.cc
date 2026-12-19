// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_agent_feed.h"

#include <utility>

#include "base/functional/bind.h"
#include "chrome/browser/profiles/profile.h"
#include "content/public/browser/storage_partition.h"
#include "net/http/http_response_headers.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/shared_url_loader_factory.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "services/network/public/mojom/url_response_head.mojom.h"

namespace aux {
namespace {
const char kFeedKey[] = "aux.agent.feed";
}  // namespace

AgentFeed::Entry::Entry() = default;
AgentFeed::Entry::~Entry() = default;
AgentFeed::AgentFeed(Profile& profile) : profile_(&profile) {}
AgentFeed::~AgentFeed() = default;

AgentFeed& AgentFeed::For(Profile& profile) {
  auto* feed = static_cast<AgentFeed*>(profile.GetUserData(kFeedKey));
  if (feed) return *feed;
  auto created = std::make_unique<AgentFeed>(profile);
  feed = created.get();
  profile.SetUserData(kFeedKey, std::move(created));
  return *feed;
}

void AgentFeed::Read(const Request& request, Done done) {
  // Library reads name the revision they already have, so each one is a URL
  // of its own: answers nobody can still use go.
  const auto now = base::TimeTicks::Now();
  std::erase_if(entries_, [&](const auto& item) {
    const Entry& stale = item.second;
    return item.first != request.url && !stale.loader && stale.waiters.empty() &&
           now - stale.fetched > base::Minutes(1);
  });
  auto& entry = entries_[request.url];
  if (entry.body && base::TimeTicks::Now() - entry.fetched < request.fresh) {
    std::move(done).Run(200, entry.body);
    return;
  }
  entry.waiters.push_back(std::move(done));
  if (entry.loader) return;
  auto resource = std::make_unique<network::ResourceRequest>();
  resource->url = request.url;
  resource->credentials_mode = network::mojom::CredentialsMode::kOmit;
  resource->redirect_mode = network::mojom::RedirectMode::kError;
  resource->headers.SetHeader("Authorization", request.authorization);
  entry.loader = network::SimpleURLLoader::Create(std::move(resource), request.traffic);
  entry.loader->SetTimeoutDuration(request.timeout);
  entry.loader->SetAllowHttpErrorResults(true);
  entry.loader->DownloadToString(
      profile_->GetDefaultStoragePartition()->GetURLLoaderFactoryForBrowserProcess().get(),
      base::BindOnce(&AgentFeed::Loaded, weak_.GetWeakPtr(), request.url),
      request.response_limit);
}

void AgentFeed::Loaded(GURL url, std::optional<std::string> body) {
  auto& entry = entries_[url];
  const auto* info = entry.loader->ResponseInfo();
  const int status = info && info->headers ? info->headers->response_code() : 0;
  entry.loader.reset();
  if (status == 200 && body) {
    entry.fetched = base::TimeTicks::Now();
    entry.body = body;
  }
  // A waiter's reply may read again, which needs an empty list.
  auto waiters = std::move(entry.waiters);
  entry.waiters.clear();
  for (auto& waiter : waiters) std::move(waiter).Run(status, body);
}
}  // namespace aux
