// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_adblock/filter_url_loader_factory.h"

#include <array>
#include <atomic>
#include <cstdint>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>

#include "base/containers/unique_ptr_adapters.h"
#include "base/functional/bind.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "chrome/browser/extensions/api/aux_adblock/filter_hooks.h"
#include "chrome/browser/extensions/api/aux_adblock/filter_service.h"
#include "chrome/browser/profiles/profile.h"
#include "content/public/browser/render_frame_host.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "mojo/public/cpp/bindings/receiver_set.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "net/base/isolation_info.h"
#include "net/base/net_errors.h"
#include "net/base/url_util.h"
#include "net/http/http_response_headers.h"
#include "net/http/http_util.h"
#include "net/url_request/redirect_info.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/url_loader_completion_status.h"
#include "services/network/public/mojom/early_hints.mojom.h"
#include "services/network/public/mojom/url_loader.mojom.h"
#include "services/network/public/mojom/url_loader_factory.mojom.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
#include "url/origin.h"

namespace aux_adblock {
namespace {
using FactoryType = content::ContentBrowserClient::URLLoaderFactoryType;

enum class Verdict { kPass, kBlock, kRewrite };
struct Ruling {
  Verdict verdict = Verdict::kPass;
  GURL url;
};
Ruling Decide(const FilterSnapshot& snapshot,
              bool top_paused,
              const url::Origin& top_origin,
              const GURL& top_origin_url,
              const network::ResourceRequest& request,
              const GURL& url,
              const std::string& method) {
  if (!snapshot.enabled || !snapshot.engine ||
      snapshot.engine->rule_count() == 0 || !url.SchemeIsHTTPOrHTTPS() ||
      top_paused)
    return {};
  auto type = RequestType(request.destination);
  if (type == "document") return {};
  GURL initiator_buf;
  const GURL* initiator = &GURL::EmptyGURL();
  if (request.request_initiator) {
    if (*request.request_initiator == top_origin) {
      initiator = &top_origin_url;
    } else {
      initiator_buf = request.request_initiator->GetURL();
      initiator = &initiator_buf;
    }
  }
  const auto decision = snapshot.engine->Evaluate(
      MakeFilterRequest(url, *initiator, std::move(type), method));
  // A stand-in resource is a block here: a page's own loads cannot consume one
  // safely, as WebSockets cannot.
  if (decision.block || !decision.redirect.empty()) return {Verdict::kBlock};
  if (!decision.rewritten_url.empty()) {
    GURL rewritten(decision.rewritten_url);
    if (rewritten.is_valid() && rewritten != url &&
        rewritten.scheme() == url.scheme() &&
        url::IsSameOriginWith(rewritten, url) && !rewritten.has_username() &&
        !rewritten.has_password())
      return {Verdict::kRewrite, std::move(rewritten)};
  }
  return {};
}

class ProxyFactory;

// One request between the page and the network service.
class FilteredRequest final : public network::mojom::URLLoader,
                              public network::mojom::URLLoaderClient {
 public:
  FilteredRequest(ProxyFactory* factory,
                  mojo::PendingReceiver<network::mojom::URLLoader> loader,
                  int32_t request_id,
                  uint32_t options,
                  const network::ResourceRequest& request,
                  mojo::PendingRemote<network::mojom::URLLoaderClient> client,
                  const net::MutableNetworkTrafficAnnotationTag& annotation);
  ~FilteredRequest() override;
  base::WeakPtr<FilteredRequest> GetWeakPtr() { return weak_.GetWeakPtr(); }
  void Start();
  void StartWithSnapshot(const FilterSnapshot& snapshot);
  void StartWithRuling(const Ruling& ruling);

  // network::mojom::URLLoader:
  void FollowRedirect(network::HttpRequestHeadersUpdateParams headers_update_params,
                      const std::optional<GURL>& new_url) override;
  void SetPriority(net::RequestPriority priority,
                   int32_t intra_priority_value) override;
  // network::mojom::URLLoaderClient:
  void OnReceiveEarlyHints(network::mojom::EarlyHintsPtr early_hints) override {
    client_->OnReceiveEarlyHints(std::move(early_hints));
  }
  void OnReceiveResponse(network::mojom::URLResponseHeadPtr head,
                         mojo::ScopedDataPipeConsumerHandle body,
                         std::optional<mojo_base::BigBuffer> cached_metadata) override {
    client_->OnReceiveResponse(std::move(head), std::move(body),
                               std::move(cached_metadata));
  }
  void OnReceiveRedirect(const net::RedirectInfo& redirect_info,
                         network::mojom::URLResponseHeadPtr head) override;
  void OnUploadProgress(int64_t current_position,
                        int64_t total_size,
                        OnUploadProgressCallback callback) override {
    client_->OnUploadProgress(current_position, total_size, std::move(callback));
  }
  void OnTransferSizeUpdated(int32_t transfer_size_diff) override {
    client_->OnTransferSizeUpdated(transfer_size_diff);
  }
  void OnComplete(const network::URLLoaderCompletionStatus& status) override {
    completed_ = true;
    client_->OnComplete(status);
  }

 private:
  void StartTarget();
  void Fail(int error);
  void Done();

  const raw_ptr<ProxyFactory> factory_;
  mojo::Receiver<network::mojom::URLLoader> loader_;
  mojo::Remote<network::mojom::URLLoaderClient> client_;
  mojo::Remote<network::mojom::URLLoader> target_;
  mojo::Receiver<network::mojom::URLLoaderClient> target_client_{this};
  const int32_t request_id_;
  const uint32_t options_;
  network::ResourceRequest request_;
  const net::MutableNetworkTrafficAnnotationTag annotation_;
  // A rewrite was sent as a redirect; the page's FollowRedirect starts the load.
  bool internal_redirect_ = false;
  // A server redirect's URL was rewritten ($removeparam); pass to target_.
  std::optional<GURL> rewritten_redirect_url_;
  bool completed_ = false;
  std::optional<std::pair<net::RequestPriority, int32_t>> priority_;
  base::WeakPtrFactory<FilteredRequest> weak_{this};
};

class ProxyFactory final : public network::mojom::URLLoaderFactory {
 public:
  ProxyFactory(mojo::PendingReceiver<network::mojom::URLLoaderFactory> receiver,
               mojo::PendingRemote<network::mojom::URLLoaderFactory> target,
               scoped_refptr<FilterSnapshotHolder> holder,
               GURL top)
      : holder_(std::move(holder)),
        top_(std::move(top)),
        top_origin_(url::Origin::Create(top_)),
        top_origin_url_(top_origin_.GetURL()),
        top_site_(FilterService::SiteOf(top_)) {
    receivers_.Add(this, std::move(receiver));
    receivers_.set_disconnect_handler(base::BindRepeating(
        &ProxyFactory::MaybeDestroy, base::Unretained(this)));
    target_.Bind(std::move(target));
    target_.set_disconnect_handler(base::BindOnce(
        &ProxyFactory::TargetLost, base::Unretained(this)));
  }
  ProxyFactory(const ProxyFactory&) = delete;
  ProxyFactory& operator=(const ProxyFactory&) = delete;

  // Sequence-local snapshot cache: steady-state requests read one acquire
  // atomic version with zero mutex lock, zero shared_ptr refcount bounce, and
  // zero PSL lookup for `top_`.
  const FilterSnapshot& CurrentSnapshot() {
    const uint64_t current = holder_->version();
    if (current != snapshot_version_ || !snapshot_) {
      auto [snap, version] = holder_->GetWithVersion();
      snapshot_ = std::move(snap);
      snapshot_version_ = version;
      top_paused_ = snapshot_->PausedSite(top_site_);
    }
    return *snapshot_;
  }
  bool top_paused() const { return top_paused_; }
  const url::Origin& top_origin() const { return top_origin_; }
  const GURL& top_origin_url() const { return top_origin_url_; }

  void CreateLoaderAndStart(
      mojo::PendingReceiver<network::mojom::URLLoader> loader,
      int32_t request_id,
      uint32_t options,
      const network::ResourceRequest& request,
      mojo::PendingRemote<network::mojom::URLLoaderClient> client,
      const net::MutableNetworkTrafficAnnotationTag& annotation) override {
    if (!target_.is_bound()) {
      mojo::Remote<network::mojom::URLLoaderClient> direct_client(
          std::move(client));
      direct_client->OnComplete(
          network::URLLoaderCompletionStatus(net::ERR_ABORTED));
      return;
    }
    if (!request.url.SchemeIsHTTPOrHTTPS() || net::IsLocalhost(request.url)) {
      target_->CreateLoaderAndStart(std::move(loader), request_id, options, request,
                                    std::move(client), annotation);
      return;
    }
    const auto& snapshot = CurrentSnapshot();
    if (snapshot.ready &&
        (!snapshot.enabled || !snapshot.engine ||
         snapshot.engine->rule_count() == 0 || top_paused_)) {
      target_->CreateLoaderAndStart(std::move(loader), request_id, options, request,
                                    std::move(client), annotation);
      return;
    }
    // Evaluate upfront when the snapshot is ready so any blocked request (first
    // or third party) completes immediately without allocating a FilteredRequest
    // or mutating `requests_`. Passing/rewritten loads still wrap a
    // FilteredRequest so server redirects are checked via OnReceiveRedirect.
    std::optional<Ruling> ruling;
    if (snapshot.ready) {
      ruling = Decide(snapshot, top_paused_, top_origin_, top_origin_url_,
                      request, request.url, request.method);
      if (ruling->verdict == Verdict::kBlock) {
        mojo::Remote<network::mojom::URLLoaderClient> direct_client(
            std::move(client));
        direct_client->OnComplete(
            network::URLLoaderCompletionStatus(net::ERR_BLOCKED_BY_CLIENT));
        return;
      }
    }
    auto owned = std::make_unique<FilteredRequest>(
        this, std::move(loader), request_id, options, request, std::move(client),
        annotation);
    auto* raw = owned.get();
    auto weak = owned->GetWeakPtr();
    requests_.insert(std::move(owned));
    if (ruling) {
      raw->StartWithRuling(*ruling);
      return;
    }
    // Until the first engine is in place a request waits for it, as the
    // browser-side throttle defers.
    holder_->WhenReady(base::SequencedTaskRunner::GetCurrentDefault(),
                       base::BindOnce(&FilteredRequest::Start, weak));
  }
  void Clone(mojo::PendingReceiver<network::mojom::URLLoaderFactory> receiver) override {
    receivers_.Add(this, std::move(receiver));
  }

  network::mojom::URLLoaderFactory* target() {
    return target_.is_bound() ? target_.get() : nullptr;
  }
  const FilterSnapshotHolder& holder() const { return *holder_; }
  const GURL& top() const { return top_; }
  void Remove(FilteredRequest* request) {
    auto found = requests_.find(request);
    if (found != requests_.end()) requests_.erase(found);
    MaybeDestroy();
  }

 private:
  ~ProxyFactory() override = default;
  void TargetLost() {
    // Preserve already-started requests on their independent URLLoader pipes
    // (matching NetworkContext::ResetURLLoaderFactories and WebRequest); a real
    // Network Service crash still tears them down via target_client_ disconnect.
    target_.reset();
    receivers_.Clear();
    MaybeDestroy();
  }
  void MaybeDestroy() {
    if (receivers_.empty() && requests_.empty()) delete this;
  }

  mojo::ReceiverSet<network::mojom::URLLoaderFactory> receivers_;
  mojo::Remote<network::mojom::URLLoaderFactory> target_;
  const scoped_refptr<FilterSnapshotHolder> holder_;
  // The page this factory serves; a paused site's loads pass untouched.
  const GURL top_;
  const url::Origin top_origin_;
  const GURL top_origin_url_;
  const std::string top_site_;
  uint64_t snapshot_version_ = 0;
  std::shared_ptr<const FilterSnapshot> snapshot_;
  bool top_paused_ = false;
  std::set<std::unique_ptr<FilteredRequest>, base::UniquePtrComparator> requests_;
};

FilteredRequest::FilteredRequest(
    ProxyFactory* factory,
    mojo::PendingReceiver<network::mojom::URLLoader> loader,
    int32_t request_id,
    uint32_t options,
    const network::ResourceRequest& request,
    mojo::PendingRemote<network::mojom::URLLoaderClient> client,
    const net::MutableNetworkTrafficAnnotationTag& annotation)
    : factory_(factory),
      loader_(this, std::move(loader)),
      client_(std::move(client)),
      request_id_(request_id),
      options_(options),
      request_(request),
      annotation_(annotation) {
  // The page cancelled or went away.
  loader_.set_disconnect_handler(
      base::BindOnce(&FilteredRequest::Done, base::Unretained(this)));
  client_.set_disconnect_handler(
      base::BindOnce(&FilteredRequest::Done, base::Unretained(this)));
}
FilteredRequest::~FilteredRequest() = default;

void FilteredRequest::Start() {
  const auto& snapshot = factory_->CurrentSnapshot();
  StartWithSnapshot(snapshot);
}

void FilteredRequest::StartWithSnapshot(const FilterSnapshot& snapshot) {
  StartWithRuling(Decide(snapshot, factory_->top_paused(),
                         factory_->top_origin(), factory_->top_origin_url(),
                         request_, request_.url, request_.method));
}

void FilteredRequest::StartWithRuling(const Ruling& ruling) {
  switch (ruling.verdict) {
    case Verdict::kBlock:
      Fail(net::ERR_BLOCKED_BY_CLIENT);
      return;
    case Verdict::kRewrite: {
      // Only a load that follows redirects can be moved; any other goes as asked.
      if (request_.redirect_mode != network::mojom::RedirectMode::kFollow) break;
      const auto info = net::RedirectInfo::ComputeRedirectInfo(
          request_.method, request_.url, request_.site_for_cookies,
          request_.update_first_party_url_on_redirect
              ? net::RedirectInfo::FirstPartyURLPolicy::UPDATE_URL_ON_REDIRECT
              : net::RedirectInfo::FirstPartyURLPolicy::NEVER_CHANGE_URL,
          request_.referrer_policy, request_.referrer.spec(),
          request_.request_initiator, 307, ruling.url, std::nullopt, false,
          /*copy_fragment=*/false);
      auto head = network::mojom::URLResponseHead::New();
      head->headers = base::MakeRefCounted<net::HttpResponseHeaders>(
          net::HttpUtil::AssembleRawHeaders(
              "HTTP/1.1 307 Internal Redirect\nLocation: " + ruling.url.spec() +
              "\nNon-Authoritative-Reason: Aux Filter\n\n"));
      internal_redirect_ = true;
      request_.url = info.new_url;
      request_.method = info.new_method;
      request_.site_for_cookies = info.new_site_for_cookies;
      request_.referrer = GURL(info.new_referrer);
      client_->OnReceiveRedirect(info, std::move(head));
      return;
    }
    case Verdict::kPass:
      break;
  }
  StartTarget();
}

void FilteredRequest::StartTarget() {
  auto* target = factory_->target();
  if (!target) {
    Fail(net::ERR_ABORTED);
    return;
  }
  target->CreateLoaderAndStart(
      target_.BindNewPipeAndPassReceiver(), request_id_, options_, request_,
      target_client_.BindNewPipeAndPassRemote(), annotation_);
  target_client_.set_disconnect_handler(base::BindOnce(
      [](FilteredRequest* self) {
        if (!self->completed_) {
          self->Fail(net::ERR_FAILED);
          return;
        }
        self->target_.reset();
      },
      base::Unretained(this)));
  if (priority_) target_->SetPriority(priority_->first, priority_->second);
}

void FilteredRequest::FollowRedirect(
    network::HttpRequestHeadersUpdateParams headers_update_params,
    const std::optional<GURL>& new_url) {
  if (internal_redirect_) {
    internal_redirect_ = false;
    headers_update_params.Apply(request_.headers, request_.cors_exempt_headers);
    StartTarget();
    return;
  }
  std::optional<GURL> redirect_url = new_url;
  if (rewritten_redirect_url_) {
    if (!redirect_url) {
      redirect_url = std::move(rewritten_redirect_url_);
    }
    rewritten_redirect_url_.reset();
  }
  if (target_) {
    target_->FollowRedirect(std::move(headers_update_params), redirect_url);
  }
}

void FilteredRequest::SetPriority(net::RequestPriority priority,
                                  int32_t intra_priority_value) {
  priority_ = std::make_pair(priority, intra_priority_value);
  if (target_) target_->SetPriority(priority, intra_priority_value);
}

void FilteredRequest::OnReceiveRedirect(const net::RedirectInfo& redirect_info,
                                        network::mojom::URLResponseHeadPtr head) {
  // A server redirect is checked as the browser-side throttle checks one.
  const auto& snapshot = factory_->CurrentSnapshot();
  const auto ruling = Decide(snapshot, factory_->top_paused(),
                             factory_->top_origin(), factory_->top_origin_url(),
                             request_, redirect_info.new_url,
                             redirect_info.new_method);
  if (ruling.verdict == Verdict::kBlock) {
    Fail(net::ERR_BLOCKED_BY_CLIENT);
    return;
  }
  net::RedirectInfo effective_info = redirect_info;
  rewritten_redirect_url_.reset();
  if (ruling.verdict == Verdict::kRewrite &&
      request_.redirect_mode == network::mojom::RedirectMode::kFollow) {
    effective_info.new_url = ruling.url;
    rewritten_redirect_url_ = ruling.url;
  }
  request_.url = effective_info.new_url;
  request_.method = effective_info.new_method;
  request_.site_for_cookies = effective_info.new_site_for_cookies;
  request_.referrer = GURL(effective_info.new_referrer);
  client_->OnReceiveRedirect(effective_info, std::move(head));
}

void FilteredRequest::Fail(int error) {
  rewritten_redirect_url_.reset();
  target_client_.reset();
  target_.reset();
  if (!completed_) {
    completed_ = true;
    client_->OnComplete(network::URLLoaderCompletionStatus(error));
  }
  // The page drops its loader on completion; that disconnect ends this.
}

void FilteredRequest::Done() {
  factory_->Remove(this);  // Deletes this.
}

GURL TopLevel(content::RenderFrameHost* frame,
              const url::Origin& initiator,
              const net::IsolationInfo& isolation_info) {
  // A child frame's page is its outermost main frame.
  if (frame && frame->GetParentOrOuterDocument()) {
    if (GURL url = frame->GetOutermostMainFrame()->GetLastCommittedURL();
        url.is_valid()) {
      return url;
    }
  }
  // Workers (where `frame` is null or cross-origin) and committing main frames
  // carry their top-level origin on IsolationInfo.
  if (isolation_info.top_frame_origin() &&
      !isolation_info.top_frame_origin()->opaque()) {
    return isolation_info.top_frame_origin()->GetURL();
  }
  return initiator.GetURL();
}
}  // namespace

void MaybeProxyURLLoaderFactory(
    content::BrowserContext* context,
    content::RenderFrameHost* frame,
    content::ContentBrowserClient::URLLoaderFactoryType type,
    const url::Origin& request_initiator,
    const net::IsolationInfo& isolation_info,
    network::URLLoaderFactoryBuilder& factory_builder) {
  if (!context ||
      (type != FactoryType::kDocumentSubResource &&
       type != FactoryType::kWorkerSubResource &&
       type != FactoryType::kServiceWorkerSubResource))
    return;
  // Only web content: extension and browser pages keep their direct loads.
  if (request_initiator.scheme() != url::kHttpScheme &&
      request_initiator.scheme() != url::kHttpsScheme)
    return;
  const GURL top = TopLevel(frame, request_initiator, isolation_info);
  if (net::IsLocalhost(top) || net::IsLocalhost(request_initiator.GetURL())) {
    return;
  }
  auto* service = FilterService::Get(Profile::FromBrowserContext(context));
  // Bypass the proxy completely when filtering is disabled, this site is
  // paused, or zero network rules are installed. Re-enabling, resuming, or
  // installing the first network rules calls ResetURLLoaderFactories() so
  // already-open pages and workers reconnect through this proxy live.
  if (service->ready() &&
      (!service->enabled() || !service->has_network_rules() ||
       service->Paused(top))) {
    return;
  }
  auto [receiver, remote] = factory_builder.Append();
  // Shard factories across multiple ThreadPool sequences so frames and workers
  // evaluate the immutable Engine concurrently instead of serializing behind
  // one global queue across all tabs.
  constexpr size_t kRunnerShards = 8;
  static base::NoDestructor<
      std::array<scoped_refptr<base::SequencedTaskRunner>, kRunnerShards>>
      runners([] {
        std::array<scoped_refptr<base::SequencedTaskRunner>, kRunnerShards> arr;
        for (auto& runner : arr) {
          runner = base::ThreadPool::CreateSequencedTaskRunner(
              {base::TaskPriority::USER_BLOCKING});
        }
        return arr;
      }());
  static std::atomic<uint32_t> next_shard{0};
  const size_t shard =
      next_shard.fetch_add(1, std::memory_order_relaxed) % kRunnerShards;
  (*runners)[shard]->PostTask(
      FROM_HERE,
      base::BindOnce(
          [](mojo::PendingReceiver<network::mojom::URLLoaderFactory> receiver,
             mojo::PendingRemote<network::mojom::URLLoaderFactory> target,
             scoped_refptr<FilterSnapshotHolder> holder, GURL top) {
            // Owns itself: it goes once its pipes and requests are gone.
            new ProxyFactory(std::move(receiver), std::move(target),
                             std::move(holder), std::move(top));
          },
          std::move(receiver), std::move(remote), service->snapshot(),
          std::move(top)));
}
}  // namespace aux_adblock
