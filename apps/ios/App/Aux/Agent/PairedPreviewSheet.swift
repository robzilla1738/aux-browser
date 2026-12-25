import AuxCore
import AuxRemote
import Network
import SwiftUI
import WebKit

struct PairedPreviewPresentation: Identifiable, Equatable {
    let id: UUID
    let origin: UUID
    let account: String
    let host: String
    let session: String
    let preview: RemotePairedDevelopmentPreview
    let destination: URL

    enum Navigation: Equatable {
        case sameOrigin
        case rewrite(URL)
        case browser(URL)
        /// A site the preview hands off to, such as a sign-in provider. It opens in a separate plain web view with no
        /// proxy and no rewriting (`PreviewHandoffSheet`), and a navigation back to the preview returns here.
        case direct
        case refused
    }

    /// Rewrites same-service loopback subresources onto this sheet's synthetic origin before WebKit
    /// creates the request. WebKit does not send localhost fetches or HMR sockets through a SOCKS
    /// proxy, so they have to be corrected in the page itself.
    static func subresourceRewriteScript(localURL: URL, destination: URL) -> String {
        func quoted(_ value: String) -> String {
            guard let data = try? JSONEncoder().encode(value), let text = String(data: data, encoding: .utf8) else { return "\"\"" }
            return text
        }
        let localScheme = localURL.scheme?.lowercased() == "https" ? "https" : "http"
        let localPort = localURL.port ?? (localScheme == "https" ? 443 : 80)
        return """
        (() => {
          const localScheme = \(quoted(localScheme));
          const localPort = \(localPort);
          const synthetic = \(quoted(destination.absoluteString));
          const syntheticHost = new URL(synthetic).hostname.toLowerCase();
          const loopback = new Set(["localhost", "127.0.0.1", "::1", "[::1]", syntheticHost]);
          const rewrite = input => {
            try {
              const url = new URL(String(input), location.href);
              const scheme = url.protocol.slice(0, -1).toLowerCase();
              const socket = scheme === "ws" || scheme === "wss";
              const schemeMatches = socket ? scheme === (localScheme === "https" ? "wss" : "ws") : scheme === localScheme;
              const host = url.hostname.toLowerCase();
              if (!schemeMatches || !(loopback.has(host) || loopback.has(host.replace(/^\\[|\\]$/g, "")))) return input;
              const defaultPort = localScheme === "https" ? 443 : 80;
              if ((url.port === "" ? defaultPort : Number(url.port)) !== localPort) return input;
              const rewritten = new URL(synthetic);
              if (socket) rewritten.protocol = url.protocol;
              rewritten.pathname = url.pathname;
              rewritten.search = url.search;
              rewritten.hash = url.hash;
              return rewritten.href;
            } catch { return input; }
          };
          window.__auxPreviewRewrite = rewrite;
          const originalFetch = window.fetch;
          if (typeof originalFetch === "function") {
            window.fetch = function(input, init) {
              if (typeof input === "string" || input instanceof URL) input = rewrite(input);
              else if (typeof Request === "function" && input instanceof Request) {
                const next = rewrite(input.url);
                if (next !== input.url) input = new Request(next, input);
              }
              return originalFetch.call(this, input, init);
            };
          }
          if (typeof window.WebSocket === "function") {
            const NativeWebSocket = window.WebSocket;
            window.WebSocket = new Proxy(NativeWebSocket, {
              construct(target, args) {
                if (args.length) args[0] = rewrite(args[0]);
                return new target(...args);
              }
            });
          }
          if (typeof window.EventSource === "function") {
            const NativeEventSource = window.EventSource;
            window.EventSource = new Proxy(NativeEventSource, {
              construct(target, args) {
                if (args.length) args[0] = rewrite(args[0]);
                return new target(...args);
              }
            });
          }
          const xhr = window.XMLHttpRequest;
          if (xhr && xhr.prototype && typeof xhr.prototype.open === "function") {
            const open = xhr.prototype.open;
            xhr.prototype.open = function(method, url, ...rest) { return open.call(this, method, rewrite(url), ...rest); };
          }
        })();
        """
    }

    func navigation(to url: URL, tapped: Bool) -> Navigation {
        guard let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let name = url.host()?.lowercased(), url.user() == nil, url.password() == nil else { return .refused }
        if scheme == destination.scheme, name == destination.host(), (url.port ?? 80) == (destination.port ?? 80) { return .sameOrigin }
        if let local = RemoteDevelopmentPreview.macPreviewURL(url) {
            return preview.destination(for: local, origin: origin).map(Navigation.rewrite) ?? .refused
        }
        // A tapped link to another site opens in the browser. A redirect (an OAuth sign-in) loads here directly; only the
        // preview's own origin uses the Mac's private connection, and private-network addresses stay out.
        guard !name.hasSuffix(".localhost") else { return .refused }
        if tapped { return .browser(url) }
        // A redirect to a public site goes over https; one on the owner's own network (a LAN or .local sign-in, an
        // auth server on the Mac's network) may be plain http, since it never crosses the internet.
        return scheme == "https" || RemoteDevelopmentPreview.isPrivateAddress(name) ? .direct : .refused
    }
}

/// Opens one directly paired project server in an isolated WebKit store.
struct PairedPreviewSheet: View {
    let route: PairedPreviewPresentation
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var proxy: PreviewSocksProxy?
    @State private var configuration: ProxyConfiguration?
    @State private var pageCommitted = false
    @State private var failure: String?
    @State private var directFailure: String?
    @State private var retry = 0
    @State private var reload = 0
    /// A sign-in or other site the preview handed off to, open beside it; and where to go when it comes back.
    @State private var handoff: PreviewHandoff?
    @State private var comeback: PreviewHandoff?

    private var current: PairedPreviewPresentation { model.agent.activePairedPreview ?? route }
    private var contextMatches: Bool {
        model.remote.account == current.account && model.remote.host?.id == current.host
            && model.agent.remoteSession?.id == current.session
    }

    var body: some View {
        NavigationStack {
            ZStack {
                SpaceBackdrop(palette: palette)
                if let failure {
                    ContentUnavailableView {
                        Label("Preview Unavailable", systemImage: "exclamationmark.triangle")
                    } description: {
                        Text(failure)
                    } actions: {
                        Button("Try Again") { retry += 1 }.buttonStyle(.bordered)
                    }
                } else if let configuration {
                    let origin = current.origin
                    PairedPreviewWebView(route: current, proxy: configuration, reload: reload, comeback: comeback) { url in
                        guard contextMatches else { return }
                        model.agent.activePairedPreview = nil
                        model.sheet = nil
                        model.open(url)
                    } onHandoff: { url in
                        handoff = PreviewHandoff(url: url)
                    } onFailure: { error in
                        if current.origin == origin { failure = directFailure ?? error.localizedDescription }
                    } onCommit: {
                        if current.origin == origin { pageCommitted = true }
                    }
                    .id(origin)
                    .opacity(pageCommitted ? 1 : 0)
                    // The page runs under the home indicator, as in the browser, so no band of backdrop shows below it.
                    .ignoresSafeArea(edges: .bottom)
                }
                // The first page commits after the transport connects. Keep
                // the same placeholder through both phases and let WebKit
                // retain the previous page on later navigations and reloads.
                if failure == nil && !pageCommitted {
                    LoadingSkeleton(.page).accessibilityLabel("Connecting to Mac…")
                }
            }
            .navigationTitle(current.preview.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
                // Reload sits opposite Done, so the page's title has the room to stay centered.
                ToolbarItem(placement: .topBarLeading) {
                    Button("Reload", systemImage: "arrow.clockwise") { reload += 1 }
                        .labelStyle(.iconOnly)
                        .disabled(configuration == nil)
                }
            }
        }
        .sheet(item: $handoff) { started in
            PreviewHandoffSheet(route: current, start: started.url) { back in
                handoff = nil
                comeback = PreviewHandoff(request: back)
            }
        }
        .task(id: "\(current.origin)/\(retry)") { await connect(current) }
        .onChange(of: contextMatches) { _, matches in if !matches { dismiss() } }
        .onDisappear {
            let closing = proxy
            proxy = nil
            Task { await closing?.close() }
        }
        .presentationDetents([.large])
        .presentationSizing(.page)
        .usesFullWidth()
    }

    private func connect(_ selected: PairedPreviewPresentation) async {
        configuration = nil
        pageCommitted = false
        failure = nil
        directFailure = nil
        let previous = proxy
        proxy = nil
        await previous?.close()
        guard !Task.isCancelled, contextMatches, let host = selected.destination.host() else { return }
        let attempt = retry
        #if DEBUG
        let demo = model.remote.isDemo && UserDefaults.standard.bool(forKey: "AuxOpenPairedPreviewDemo")
        #else
        let demo = false
        #endif
        var transport: RemotePreviewTransport?
        do {
            let selectedTransport: RemotePreviewTransport? = if demo {
                nil
            } else {
                try await model.remote.client.previewTransport(selected.preview, in: selected.session, host: selected.host, account: selected.account,
                    multiplexed: model.remote.features.contains(.pairedPreviewMultiplex))
            }
            transport = selectedTransport
            let open: @Sendable () async throws -> any PreviewByteStream = {
                #if DEBUG
                if demo { return DemoPreviewStream() }
                #endif
                guard let selectedTransport else { throw CancellationError() }
                do {
                    return try await selectedTransport.open()
                } catch is CancellationError {
                    throw CancellationError()
                } catch {
                    await MainActor.run {
                        if current.origin == selected.origin, retry == attempt { directFailure = error.localizedDescription }
                    }
                    throw error
                }
            }
            let servicePorts: Set<UInt16> = selected.preview.localURL.port.flatMap(UInt16.init).map { [$0] } ?? []
            let started = try await PreviewSocksProxy.start(host: host, port: 80, additionalPorts: servicePorts, onClose: { await selectedTransport?.close() }, open: open)
            do {
                let config = try await started.configuration()
                try Task.checkCancellation()
                guard contextMatches, current.origin == selected.origin else { throw CancellationError() }
                proxy = started
                configuration = config
            } catch {
                await started.close()
                throw error
            }
        } catch is CancellationError {
            await transport?.close()
        } catch {
            await transport?.close()
            if current.origin == selected.origin, retry == attempt { failure = error.localizedDescription }
        }
    }
}

struct PreviewHandoff: Identifiable, Equatable {
    let id = UUID()
    /// Where to go: the hand-off's start, or the way back into the preview with its method, body and headers kept
    /// (Sign in with Apple and other OAuth providers post their answer back).
    let request: URLRequest
    var url: URL { request.url ?? URL(string: "about:blank")! }

    init(url: URL) { request = URLRequest(url: url) }
    init(request: URLRequest) { self.request = request }
}

/// A site a paired preview handed off to (an OAuth sign-in, say), in a plain web view: the browser's own sign-ins, no
/// proxy to the Mac, no loopback rewriting and no Referer naming the preview. When it navigates back to the preview's
/// service, the preview loads that address and this closes.
private struct PreviewHandoffSheet: View {
    let route: PairedPreviewPresentation
    let start: URL
    let returned: (URLRequest) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            HandoffWebView(route: route, start: start, returned: returned)
                .ignoresSafeArea(edges: .bottom)
                .navigationTitle(start.host() ?? "Sign In")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
        .usesFullWidth()
    }
}

private struct HandoffWebView: UIViewRepresentable {
    let route: PairedPreviewPresentation
    let start: URL
    let returned: (URLRequest) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(route: route, returned: returned) }

    /// A form that posts back to the preview's own service (an OAuth provider's `form_post`) is handed to Aux with its
    /// fields, so the preview gets the POST rather than a bare address; WebKit doesn't pass a form's body along.
    static let formReturn = """
    (() => {
      const local = host => ["localhost", "127.0.0.1", "[::1]", "::1"].includes(host) || host.endsWith(".localhost");
      const back = form => {
        try {
          const action = new URL(form.getAttribute("action") || location.href, location.href);
          if (!local(action.hostname.toLowerCase())) return false;
          const method = (form.getAttribute("method") || "GET").toUpperCase();
          const body = new URLSearchParams(new FormData(form)).toString();
          window.webkit.messageHandlers.auxHandoff.postMessage({ action: action.href, method, body });
          return true;
        } catch (error) { return false; }
      };
      const submit = HTMLFormElement.prototype.submit;
      HTMLFormElement.prototype.submit = function () { if (!back(this)) submit.call(this); };
      addEventListener("submit", event => { if (event.target instanceof HTMLFormElement && back(event.target)) event.preventDefault(); }, true);
    })();
    """

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.userContentController.addUserScript(WKUserScript(source: Self.formReturn, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        configuration.userContentController.add(context.coordinator, name: "auxHandoff")
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.load(URLRequest(url: start))
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        let route: PairedPreviewPresentation
        let returned: (URLRequest) -> Void
        init(route: PairedPreviewPresentation, returned: @escaping (URLRequest) -> Void) {
            self.route = route
            self.returned = returned
        }

        /// The preview's own address for `url`, or nil when `url` isn't the preview's service.
        private func back(_ url: URL) -> URL? {
            switch route.navigation(to: url, tapped: false) {
            case .sameOrigin: url
            case .rewrite(let destination): destination
            case .direct, .browser, .refused: nil
            }
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = navigationAction.request.url else { return .cancel }
            guard navigationAction.targetFrame?.isMainFrame != false else { return .allow }
            if let destination = back(url) {
                var request = navigationAction.request
                request.url = destination
                returned(request)
                return .cancel
            }
            return route.navigation(to: url, tapped: false) == .refused ? .cancel : .allow
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let form = message.body as? [String: Any], let action = (form["action"] as? String).flatMap(URL.init(string:)),
                  let destination = back(action) else { return }
            let method = (form["method"] as? String) == "POST" ? "POST" : "GET"
            let body = form["body"] as? String ?? ""
            var request: URLRequest
            if method == "POST" {
                request = URLRequest(url: destination)
                request.httpMethod = "POST"
                request.httpBody = Data(body.utf8)
                request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
            } else {
                var parts = URLComponents(url: destination, resolvingAgainstBaseURL: false)
                if !body.isEmpty { parts?.percentEncodedQuery = body }
                request = URLRequest(url: parts?.url ?? destination)
            }
            returned(request)
        }

        func webView(_ webView: WKWebView, respondTo challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
            guard PageDialogs.isPasswordChallenge(challenge) else { return (.performDefaultHandling, nil) }
            guard challenge.previousFailureCount < 3, let credential = await PageDialogs.credential(for: challenge, in: webView) else {
                return (.cancelAuthenticationChallenge, nil)
            }
            return (.useCredential, credential)
        }
    }
}

private struct PairedPreviewWebView: UIViewRepresentable {
    let route: PairedPreviewPresentation
    let proxy: ProxyConfiguration
    let reload: Int
    let comeback: PreviewHandoff?
    var openBrowserLink: (URL) -> Void
    var onHandoff: (URL) -> Void
    var onFailure: (any Error) -> Void
    var onCommit: () -> Void

    func makeCoordinator() -> Navigation {
        Navigation(openBrowserLink: openBrowserLink, onHandoff: onHandoff, onFailure: onFailure, onCommit: onCommit)
    }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.websiteDataStore.proxyConfigurations = [proxy]
        let script = WKUserScript(source: PairedPreviewPresentation.subresourceRewriteScript(localURL: route.preview.localURL, destination: route.destination),
                                  injectionTime: .atDocumentStart, forMainFrameOnly: false)
        configuration.userContentController.addUserScript(script)
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = true
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        let coordinator = context.coordinator
        let changedDestination = coordinator.route?.destination != route.destination
        let shouldReload = coordinator.reload != reload
        coordinator.reload = reload
        coordinator.route = route
        if let comeback, coordinator.comeback != comeback.id {
            coordinator.comeback = comeback.id
            webView.load(comeback.request)
        } else if changedDestination {
            webView.load(URLRequest(url: route.destination))
        } else if shouldReload {
            webView.reload()
        }
    }

    final class Navigation: NSObject, WKNavigationDelegate {
        let openBrowserLink: (URL) -> Void
        let onHandoff: (URL) -> Void
        let onFailure: (any Error) -> Void
        var route: PairedPreviewPresentation?
        var reload = 0
        var comeback: UUID?

        private let onCommit: () -> Void

        init(openBrowserLink: @escaping (URL) -> Void, onHandoff: @escaping (URL) -> Void,
             onFailure: @escaping (any Error) -> Void, onCommit: @escaping () -> Void) {
            self.onCommit = onCommit
            self.openBrowserLink = openBrowserLink
            self.onHandoff = onHandoff
            self.onFailure = onFailure
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let route, let url = navigationAction.request.url else { return .cancel }
            let target = navigationAction.targetFrame
            if target?.isMainFrame == false { return .allow }
            switch route.navigation(to: url, tapped: navigationAction.navigationType == .linkActivated) {
            case .sameOrigin:
                if target != nil { return .allow }
                webView.load(navigationAction.request)
            case .rewrite(let destination):
                var request = navigationAction.request
                request.url = destination
                webView.load(request)
            case .browser(let link):
                openBrowserLink(link)
            case .direct:
                onHandoff(url)
            case .refused:
                break
            }
            return .cancel
        }

        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            onCommit()
        }

        /// HTTP Basic, Digest and NTLM sign-in on the dev server or a site it hands off to, as in a browser tab.
        func webView(_ webView: WKWebView, respondTo challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
            guard PageDialogs.isPasswordChallenge(challenge) else { return (.performDefaultHandling, nil) }
            guard challenge.previousFailureCount < 3, let credential = await PageDialogs.credential(for: challenge, in: webView) else {
                return (.cancelAuthenticationChallenge, nil)
            }
            return (.useCredential, credential)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
            if (error as NSError).code != NSURLErrorCancelled { onFailure(error) }
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
            if (error as NSError).code != NSURLErrorCancelled { onFailure(error) }
        }
    }
}


#if DEBUG
private actor DemoPreviewStream: PreviewByteStream {
    private var request = Data()
    private let response = AsyncStream<Data>.makeStream()
    private var sent = false

    func send(_ bytes: Data) {
        guard !sent else { return }
        request.append(bytes)
        guard request.range(of: Data("\r\n\r\n".utf8)) != nil else { return }
        sent = true
        let html = """
        <!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Checkout</title>
        <style>
        :root { color-scheme: light dark; }
        body { margin: 32px 24px; font: 16px system-ui; }
        main { max-width: 36rem; margin: auto; }
        p { color: #777; }
        article { border: 1px solid #8886; border-radius: 18px; padding: 20px; margin: 24px 0; }
        .line { display: flex; justify-content: space-between; padding: 12px 0; }
        .total { border-top: 1px solid #8886; margin-top: 8px; padding-top: 18px; }
        </style>
        <main><h1>Checkout</h1><p>Review your order</p><article>
        <div class="line"><span>Field notebook × 2</span><span>$32.00</span></div>
        <div class="line"><span>Shipping</span><span>$5.00</span></div>
        <div class="line total"><strong>Total</strong><strong>$37.00</strong></div>
        </article></main>
        """
        let headers = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: \(html.utf8.count)\r\nConnection: close\r\n\r\n"
        response.continuation.yield(Data((headers + html).utf8))
        response.continuation.finish()
    }

    nonisolated func receive() async throws -> Data? {
        var iterator = response.stream.makeAsyncIterator()
        return await iterator.next()
    }

    func didWriteReceivedBytes() {}
    func finish() {}
    nonisolated func close() { response.continuation.finish() }
}
#endif
