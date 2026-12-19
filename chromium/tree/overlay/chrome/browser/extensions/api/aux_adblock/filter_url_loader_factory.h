// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_ADBLOCK_FILTER_URL_LOADER_FACTORY_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_ADBLOCK_FILTER_URL_LOADER_FACTORY_H_

#include "content/public/browser/content_browser_client.h"
#include "services/network/public/cpp/url_loader_factory_builder.h"

namespace content {
class BrowserContext;
class RenderFrameHost;
}  // namespace content
namespace net {
class IsolationInfo;
}  // namespace net
namespace url {
class Origin;
}

namespace aux_adblock {
// Puts a page's or worker's own subresource requests through the network
// rules (NC-08). The browser-side throttle sees only navigations and loads the
// browser starts; a renderer's images, scripts and fetches go straight to the
// network service unless its factory is proxied here. Requests are decided
// off the UI thread, against the published snapshot.
void MaybeProxyURLLoaderFactory(
    content::BrowserContext* context,
    content::RenderFrameHost* frame,
    content::ContentBrowserClient::URLLoaderFactoryType type,
    const url::Origin& request_initiator,
    const net::IsolationInfo& isolation_info,
    network::URLLoaderFactoryBuilder& factory_builder);
}  // namespace aux_adblock

#endif  // CHROME_BROWSER_EXTENSIONS_API_AUX_ADBLOCK_FILTER_URL_LOADER_FACTORY_H_
