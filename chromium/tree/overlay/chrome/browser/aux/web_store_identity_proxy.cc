// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/web_store_identity_proxy.h"

#include <optional>
#include <string>
#include <utility>

#include "base/build_time.h"
#include "base/functional/bind.h"
#include "base/memory/self_deleting.h"
#include "base/no_destructor.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "chrome/browser/aux/web_store_identity.h"
#include "chrome/common/chrome_version.h"
#include "components/embedder_support/user_agent_utils.h"
#include "components/version_info/version_info.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/render_frame_host.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "net/base/net_errors.h"
#include "net/url_request/redirect_info.h"
#include "services/network/public/cpp/http_request_headers_update_params.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/self_deleting_url_loader_factory.h"
#include "services/network/public/cpp/url_loader_completion_status.h"
#include "services/network/public/mojom/early_hints.mojom.h"
#include "services/network/public/mojom/network_context.mojom.h"
#include "services/network/public/mojom/url_loader.mojom.h"
#include "services/network/public/mojom/url_loader_factory.mojom.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
#include "third_party/blink/public/common/user_agent/user_agent_metadata.h"
#include "url/origin.h"

namespace aux::web_store {
namespace {
using FactoryType = content::ContentBrowserClient::URLLoaderFactoryType;

std::string Brands(std::optional<blink::UserAgentBrandVersion> added) {
  blink::UserAgentMetadata metadata;
  metadata.brand_version_list =
      embedder_support::GetUserAgentBrandMajorVersionList(std::move(added));
  return metadata.SerializeBrandMajorVersionList();
}

// The year and line are Aux's own, as Chrome sends its own: the build's year
// and the BRANDING file's copyright, whose year the build leaves to be filled.
const Identity& BuildIdentity() {
  static const base::NoDestructor<Identity> identity([] {
    Identity made;
    made.brands = Brands(std::nullopt);
    made.store_brands = Brands(blink::UserAgentBrandVersion(
        "Google Chrome", std::string(version_info::GetMajorVersionNumber())));
    base::Time::Exploded built;
    base::GetBuildTime().UTCExplode(&built);
    made.year = base::NumberToString(built.year);
    made.copyright = COPYRIGHT_STRING;
    base::ReplaceSubstringsAfterOffset(&made.copyright, 0, "@LASTCHANGE_YEAR@",
                                       made.year);
    return made;
  }());
  return *identity;
}

// One request between its sender and the network service, so that each hop of
// a redirect is sent as what it should be where it goes. Owns itself, and goes
// when the sender drops the load: a navigation's factory is gone long before
// its document's body has arrived.
class ProxiedRequest final : public network::mojom::URLLoader,
                             public network::mojom::URLLoaderClient {
 public:
  ProxiedRequest(
      network::mojom::URLLoaderFactory& target,
      Sender sender,
      scoped_refptr<base::SequencedTaskRunner> response_runner,
      mojo::PendingReceiver<network::mojom::URLLoader> loader,
      int32_t request_id,
      uint32_t options,
      network::ResourceRequest request,
      mojo::PendingRemote<network::mojom::URLLoaderClient> client,
      const net::MutableNetworkTrafficAnnotationTag& annotation)
      : identity_(sender, BuildIdentity()),
        loader_(this, std::move(loader)),
        client_(std::move(client)) {
    identity_.Start(request.url, request.headers, request.cors_exempt_headers);
    // A navigation's answer keeps the queue the browser gave it.
    target.CreateLoaderAndStart(
        target_.BindNewPipeAndPassReceiver(), request_id, options, request,
        target_client_.BindNewPipeAndPassRemote(std::move(response_runner)),
        annotation);
    // The sender cancelled, finished or went away.
    loader_.set_disconnect_handler(
        base::BindOnce(&ProxiedRequest::Done, base::Unretained(this)));
    client_.set_disconnect_handler(
        base::BindOnce(&ProxiedRequest::Done, base::Unretained(this)));
    target_client_.set_disconnect_handler(
        base::BindOnce(&ProxiedRequest::TargetLost, base::Unretained(this)));
  }
  ProxiedRequest(const ProxiedRequest&) = delete;
  ProxiedRequest& operator=(const ProxiedRequest&) = delete;

  // network::mojom::URLLoader:
  void FollowRedirect(
      network::HttpRequestHeadersUpdateParams headers_update_params,
      const std::optional<GURL>& new_url) override {
    identity_.Redirect(new_url.value_or(redirect_url_),
                       headers_update_params.modified_headers,
                       headers_update_params.modified_cors_exempt_headers,
                       headers_update_params.removed_headers);
    if (target_) target_->FollowRedirect(std::move(headers_update_params), new_url);
  }
  void SetPriority(net::RequestPriority priority,
                   int32_t intra_priority_value) override {
    if (target_) target_->SetPriority(priority, intra_priority_value);
  }

  // network::mojom::URLLoaderClient:
  void OnReceiveEarlyHints(network::mojom::EarlyHintsPtr early_hints) override {
    client_->OnReceiveEarlyHints(std::move(early_hints));
  }
  void OnReceiveResponse(
      network::mojom::URLResponseHeadPtr head,
      mojo::ScopedDataPipeConsumerHandle body,
      std::optional<mojo_base::BigBuffer> cached_metadata) override {
    client_->OnReceiveResponse(std::move(head), std::move(body),
                               std::move(cached_metadata));
  }
  void OnReceiveRedirect(const net::RedirectInfo& redirect_info,
                         network::mojom::URLResponseHeadPtr head) override {
    redirect_url_ = redirect_info.new_url;
    client_->OnReceiveRedirect(redirect_info, std::move(head));
  }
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
  ~ProxiedRequest() override = default;
  void Done() { delete this; }
  // The network service went without an answer: the sender is told, and its
  // dropping the load then ends this.
  void TargetLost() {
    target_client_.reset();
    target_.reset();
    if (std::exchange(completed_, true)) return;
    client_->OnComplete(network::URLLoaderCompletionStatus(net::ERR_FAILED));
  }

  RequestIdentity identity_;
  mojo::Receiver<network::mojom::URLLoader> loader_;
  mojo::Remote<network::mojom::URLLoaderClient> client_;
  mojo::Remote<network::mojom::URLLoader> target_;
  mojo::Receiver<network::mojom::URLLoaderClient> target_client_{this};
  GURL redirect_url_;
  bool completed_ = false;
};

class ProxyFactory final : public network::SelfDeletingURLLoaderFactory {
 public:
  ProxyFactory(mojo::PendingReceiver<network::mojom::URLLoaderFactory> receiver,
               mojo::PendingRemote<network::mojom::URLLoaderFactory> target,
               Sender sender,
               scoped_refptr<base::SequencedTaskRunner> response_runner,
               base::SelfDeletingPassKey key)
      : network::SelfDeletingURLLoaderFactory(std::move(receiver), key),
        target_(std::move(target)),
        sender_(sender),
        response_runner_(std::move(response_runner)) {
    target_.set_disconnect_handler(
        base::BindOnce(&ProxyFactory::DisconnectReceiversAndDestroy,
                       base::Unretained(this)));
  }

  void CreateLoaderAndStart(
      mojo::PendingReceiver<network::mojom::URLLoader> loader,
      int32_t request_id,
      uint32_t options,
      const network::ResourceRequest& request,
      mojo::PendingRemote<network::mojom::URLLoaderClient> client,
      const net::MutableNetworkTrafficAnnotationTag& annotation) override {
    // Only a web load can be, or become, one for the store.
    if (!request.url.SchemeIsHTTPOrHTTPS()) {
      target_->CreateLoaderAndStart(std::move(loader), request_id, options,
                                    request, std::move(client), annotation);
      return;
    }
    new ProxiedRequest(*target_, sender_, response_runner_, std::move(loader),
                       request_id, options, request, std::move(client),
                       annotation);
  }

 private:
  ~ProxyFactory() override = default;

  mojo::Remote<network::mojom::URLLoaderFactory> target_;
  const Sender sender_;
  const scoped_refptr<base::SequencedTaskRunner> response_runner_;
};
}  // namespace

void MaybeProxyURLLoaderFactory(
    content::RenderFrameHost* frame,
    FactoryType type,
    const url::Origin& request_initiator,
    scoped_refptr<base::SequencedTaskRunner> navigation_response_task_runner,
    network::URLLoaderFactoryBuilder& factory_builder) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  // The store is one only as the page itself: not framed by another.
  if (!frame || frame->GetParentOrOuterDocument()) return;
  Sender sender;
  if (type == FactoryType::kNavigation) {
    sender = Sender::kNavigation;
  } else if (type == FactoryType::kDocumentSubResource &&
             IsStoreDocument(request_initiator.GetURL())) {
    sender = Sender::kStorePage;
    navigation_response_task_runner = nullptr;
  } else {
    return;
  }
  auto [receiver, target] = factory_builder.Append();
  base::MakeSelfDeleting<ProxyFactory>(
      std::move(receiver), std::move(target), sender,
      std::move(navigation_response_task_runner));
}

void AllowIdentityHeaders(network::mojom::NetworkContextParams* params) {
  params->cors_exempt_header_list.push_back(kYearHeader);
  params->cors_exempt_header_list.push_back(kCopyrightHeader);
}

}  // namespace aux::web_store
