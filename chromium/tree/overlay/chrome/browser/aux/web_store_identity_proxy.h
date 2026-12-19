// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_AUX_WEB_STORE_IDENTITY_PROXY_H_
#define CHROME_BROWSER_AUX_WEB_STORE_IDENTITY_PROXY_H_

#include "base/memory/scoped_refptr.h"
#include "content/public/browser/content_browser_client.h"
#include "services/network/public/cpp/url_loader_factory_builder.h"
#include "services/network/public/mojom/network_context.mojom-forward.h"

namespace base {
class SequencedTaskRunner;
}
namespace content {
class RenderFrameHost;
}
namespace url {
class Origin;
}

namespace aux::web_store {

// Puts the requests that may reach the Chrome Web Store as itself through
// web_store_identity.h: a main frame's document load, whose every hop is
// looked at since a redirect can end at the store (a sign-in, an old
// chrome.google.com/webstore link), and a store page's own fetches. Frames
// inside other pages, workers and every other page's fetches are not touched.
void MaybeProxyURLLoaderFactory(
    content::RenderFrameHost* frame,
    content::ContentBrowserClient::URLLoaderFactoryType type,
    const url::Origin& request_initiator,
    scoped_refptr<base::SequencedTaskRunner> navigation_response_task_runner,
    network::URLLoaderFactoryBuilder& factory_builder);

// The network service refuses a CORS-exempt header it was not told of.
void AllowIdentityHeaders(network::mojom::NetworkContextParams* params);

}  // namespace aux::web_store

#endif  // CHROME_BROWSER_AUX_WEB_STORE_IDENTITY_PROXY_H_
