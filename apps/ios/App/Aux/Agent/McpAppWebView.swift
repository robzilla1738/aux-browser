import AuxRemote
import CryptoKit
import SwiftUI
import WebKit

/// An app document may execute scripts only as an opaque child in a fresh WebKit store.
struct McpAppWebView: UIViewRepresentable {
    let html: String
    let csp: RemoteMcpAppCSP?
    let isDark: Bool
    let receive: (Frame, JSONValue) -> Void
    let fail: () -> Void

    init(html: String, csp: RemoteMcpAppCSP? = nil, isDark: Bool, receive: @escaping (Frame, JSONValue) -> Void, fail: @escaping () -> Void) {
        self.html = html
        self.csp = csp
        self.isDark = isDark
        self.receive = receive
        self.fail = fail
    }

    func makeCoordinator() -> Frame { Frame() }

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        let frame = context.coordinator
        frame.receive = receive
        frame.fail = fail
        frame.appearance = isDark ? .dark : .light
        frame.open(html, csp: csp, in: view)
        return view
    }

    func updateUIView(_ view: UIView, context: Context) {
        context.coordinator.receive = receive
        context.coordinator.fail = fail
        context.coordinator.appearance = isDark ? .dark : .light
    }

    static func dismantleUIView(_ view: UIView, coordinator: Frame) { coordinator.close() }

    @MainActor
    final class Frame: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        var receive: ((Frame, JSONValue) -> Void)?
        var fail: (() -> Void)?
        var appearance = UIUserInterfaceStyle.unspecified { didSet { webView?.overrideUserInterfaceStyle = appearance } }
        private(set) var webView: WKWebView?
        private let token = UUID().uuidString
        private var loading: Task<Void, Never>?
        private var delivery: Task<Void, Never>?
        private var active = true
        private var allowedShell = false
        private var allowedApp = false
        private var mounted = false
        private var html = ""
        private var csp: RemoteMcpAppCSP?

        func open(_ html: String, csp: RemoteMcpAppCSP? = nil, in container: UIView) {
            self.html = html
            self.csp = csp
            loading = Task { [weak self, weak container] in
                do {
                    let encodedRules = Self.contentRules(for: csp)
                    let ruleID = "aux-mcp-app-\(Self.ruleHash(encodedRules))"
                    guard let rules = try await WKContentRuleListStore.default().compileContentRuleList(
                        forIdentifier: ruleID, encodedContentRuleList: encodedRules),
                        let self, let container, active, !Task.isCancelled else { return }
                    let config = WKWebViewConfiguration()
                    config.websiteDataStore = .nonPersistent()
                    config.dataDetectorTypes = []
                    let content = config.userContentController
                    content.add(rules)
                    content.addUserScript(WKUserScript(source: Self.closePeerNetworking, injectionTime: .atDocumentStart,
                                                       forMainFrameOnly: false, in: .page))
                    content.addUserScript(WKUserScript(source: Self.bridge, injectionTime: .atDocumentStart,
                                                       forMainFrameOnly: true, in: Self.hostWorld))
                    content.add(self, contentWorld: Self.hostWorld, name: "auxApp")
                    let web = WKWebView(frame: .zero, configuration: config)
                    web.isOpaque = false
                    web.overrideUserInterfaceStyle = appearance
                    web.backgroundColor = .clear
                    web.underPageBackgroundColor = .clear
                    web.navigationDelegate = self
                    web.uiDelegate = self
                    web.translatesAutoresizingMaskIntoConstraints = false
                    container.addSubview(web)
                    NSLayoutConstraint.activate([
                        web.leadingAnchor.constraint(equalTo: container.leadingAnchor),
                        web.trailingAnchor.constraint(equalTo: container.trailingAnchor),
                        web.topAnchor.constraint(equalTo: container.topAnchor),
                        web.bottomAnchor.constraint(equalTo: container.bottomAnchor),
                    ])
                    webView = web
                    web.loadHTMLString(Self.host, baseURL: nil)
                } catch { if !Task.isCancelled { self?.fail?() } }
            }
        }

        func close() {
            active = false
            loading?.cancel()
            delivery?.cancel()
            webView?.stopLoading()
            webView?.configuration.userContentController.removeScriptMessageHandler(forName: "auxApp", contentWorld: Self.hostWorld)
            webView?.navigationDelegate = nil
            webView?.uiDelegate = nil
            webView = nil
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard active, let target = action.targetFrame, let url = action.request.url?.absoluteString else { return .cancel }
            if target.isMainFrame, !allowedShell, url == "about:blank" {
                allowedShell = true
                return .allow
            }
            if !target.isMainFrame, !allowedApp, url == "about:srcdoc", action.sourceFrame.isMainFrame {
                allowedApp = true
                return .allow
            }
            return .cancel
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard active, !mounted else { return }
            mounted = true
            let html = html
            let cspDict: [String: [String]] = [
                "resourceDomains": Self.validOrigins(csp?.resourceDomains ?? []),
                "connectDomains": Self.connectSources(for: csp?.connectDomains ?? []),
            ]
            self.html = ""
            Task {
                do {
                    _ = try await webView.callAsyncJavaScript("window.auxMount(html, token, csp)", arguments: ["html": html, "token": token, "csp": cspDict],
                                                             in: nil, contentWorld: Self.hostWorld)
                } catch { if active { fail?() } }
            }
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { if active { fail?() } }

        func webView(_ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin, initiatedBy frame: WKFrameInfo,
                     type: WKMediaCaptureType) async -> WKPermissionDecision { .deny }

        /// The largest message an app may send: room for a 400,000-character draft (what a Mac chat takes) even with
        /// every character escaped.
        nonisolated static let messageLimit = 4 * 1024 * 1024

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard active, message.frameInfo.isMainFrame, let envelope = message.body as? [String: Any], envelope["token"] as? String == token,
                  let raw = envelope["json"] as? String else { return }
            guard raw.utf8.count <= Self.messageLimit else {
                // Too big to take: say so to the app's request rather than leave it waiting.
                if let request = try? JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any], let id = request["id"],
                   let data = try? JSONSerialization.data(withJSONObject: ["id": id], options: [.fragmentsAllowed]),
                   let decoded = try? JSONDecoder().decode([String: JSONValue].self, from: data), let identifier = decoded["id"] {
                    send(["jsonrpc": "2.0", "id": identifier, "error": ["code": -32000, "message": "This message is larger than Aux takes (4 MB)."]])
                }
                return
            }
            guard let value = try? JSONDecoder().decode(JSONValue.self, from: Data(raw.utf8)) else { return }
            receive?(self, value)
        }

        private static let httpsOrigin = /^https:\/\/(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d{1,5})?$/
        private static let localHttpOrigin = /^http:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2}|(?:(?:\*\.)(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+)(?:localhost|local|lan|home\.arpa|internal|ts\.net))(?::\d{1,5})?$/

        static func validOrigins(_ list: [String]) -> [String] {
            var seen = Set<String>()
            var result: [String] = []
            for raw in list {
                let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                guard lower.wholeMatch(of: httpsOrigin) != nil || lower.wholeMatch(of: localHttpOrigin) != nil,
                      seen.insert(lower).inserted else { continue }
                result.append(lower)
                if result.count >= 128 { break }
            }
            return result
        }

        /// Expands declared HTTP(S) `connectDomains` with matching `ws://` / `wss://` origins so WebSockets work under CSP `connect-src`.
        static func connectSources(for list: [String]) -> [String] {
            var seen = Set<String>()
            var result: [String] = []
            for origin in validOrigins(list) {
                if seen.insert(origin).inserted { result.append(origin) }
                if origin.hasPrefix("https://") {
                    let wss = "wss://" + origin.dropFirst("https://".count)
                    if seen.insert(wss).inserted { result.append(wss) }
                } else if origin.hasPrefix("http://") {
                    let ws = "ws://" + origin.dropFirst("http://".count)
                    if seen.insert(ws).inserted { result.append(ws) }
                }
            }
            return result
        }

        private static func ruleHash(_ text: String) -> String {
            SHA256.hash(data: Data(text.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
        }

        private static func regexEscape(_ origin: String) -> String {
            var out = ""
            for ch in origin {
                if ".^$*+()[]{}|\\?".contains(ch) { out.append("\\") }
                out.append(ch)
            }
            return out.replacingOccurrences(of: "\\*\\.", with: "[^/]+\\.")
        }

        static func contentRules(for csp: RemoteMcpAppCSP?) -> String {
            var rules: [[String: Any]] = [
                ["trigger": ["url-filter": "^http"], "action": ["type": "block"]],
                ["trigger": ["url-filter": "^ws"], "action": ["type": "block"]],
                ["trigger": ["url-filter": "^ftp"], "action": ["type": "block"]],
            ]
            let allowed = validOrigins((csp?.resourceDomains ?? []) + (csp?.connectDomains ?? []))
            for origin in allowed {
                let escaped = regexEscape(origin)
                rules.append(["trigger": ["url-filter": "^\(escaped)/"], "action": ["type": "ignore-previous-rules"]])
                rules.append(["trigger": ["url-filter": "^\(escaped)$"], "action": ["type": "ignore-previous-rules"]])
                if origin.hasPrefix("https://") {
                    let ws = regexEscape("wss://" + origin.dropFirst("https://".count))
                    rules.append(["trigger": ["url-filter": "^\(ws)/"], "action": ["type": "ignore-previous-rules"]])
                    rules.append(["trigger": ["url-filter": "^\(ws)$"], "action": ["type": "ignore-previous-rules"]])
                } else if origin.hasPrefix("http://") {
                    let ws = regexEscape("ws://" + origin.dropFirst("http://".count))
                    rules.append(["trigger": ["url-filter": "^\(ws)/"], "action": ["type": "ignore-previous-rules"]])
                    rules.append(["trigger": ["url-filter": "^\(ws)$"], "action": ["type": "ignore-previous-rules"]])
                }
            }
            guard let data = try? JSONSerialization.data(withJSONObject: rules, options: [.sortedKeys]) else { return offlineRules }
            return String(decoding: data, as: UTF8.self)
        }

        private static let offlineRules = """
        [{"trigger":{"url-filter":"^http"},"action":{"type":"block"}},
         {"trigger":{"url-filter":"^ws"},"action":{"type":"block"}},
         {"trigger":{"url-filter":"^ftp"},"action":{"type":"block"}}]
        """

        // The CSP restricts network URLs to the app's declared origins. WebRTC uses ICE outside ordinary URL loads,
        // so remove its constructors before any script in any frame. Deny additional frame loads in the delegate too.
        private static let closePeerNetworking = """
        for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'WebTransport']) {
            Object.defineProperty(globalThis, name, {value: undefined, writable: false, configurable: false});
        }
        """

        private static let hostWorld = WKContentWorld.world(name: "Aux MCP host")

        private static let host = """
        <!doctype html><html><head>
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <meta http-equiv="x-dns-prefetch-control" content="off">
        <style>body{margin:0} iframe{display:block;border:none;width:100%;height:100vh}</style>
        </head><body></body></html>
        """

        // The untrusted page cannot access messageHandlers in this WebKit content world.
        private static let bridge = """
        let app;
        window.auxMount = (html, token, csp) => {
            if (app) return;
            const resources = (csp && Array.isArray(csp.resourceDomains) ? csp.resourceDomains : []).join(' ');
            const connects = (csp && Array.isArray(csp.connectDomains) ? csp.connectDomains : []).join(' ');
            const plus = base => resources ? base + ' ' + resources : base;
            const makePolicy = outer => [
                "default-src 'none'",
                plus("script-src 'unsafe-inline'"),
                plus("style-src 'unsafe-inline'"),
                plus('img-src data: blob:'),
                plus('media-src data: blob:'),
                plus('font-src data:'),
                'connect-src ' + (connects || "'none'"),
                outer ? 'frame-src about:' : "frame-src 'none'",
                "worker-src 'none'",
                "object-src 'none'",
                "base-uri 'none'",
                "form-action 'none'",
            ].join('; ');
            const outerMeta = document.createElement('meta');
            outerMeta.httpEquiv = 'Content-Security-Policy';
            outerMeta.content = makePolicy(true);
            document.head.prepend(outerMeta);
            const documentForApp = new DOMParser().parseFromString(html, 'text/html');
            documentForApp.querySelectorAll('base,meta[http-equiv="refresh" i],link[rel~="dns-prefetch" i],link[rel~="preconnect" i]').forEach(node => node.remove());
            const policy = documentForApp.createElement('meta');
            policy.httpEquiv = 'Content-Security-Policy';
            policy.content = makePolicy(false);
            const dns = documentForApp.createElement('meta');
            dns.httpEquiv = 'x-dns-prefetch-control';
            dns.content = 'off';
            documentForApp.head.prepend(policy, dns);
            app = document.createElement('iframe');
            app.title = documentForApp.title || 'Interactive document';
            app.setAttribute('sandbox', 'allow-scripts allow-forms');
            app.srcdoc = '<!doctype html>' + documentForApp.documentElement.outerHTML;
            const encoder = new TextEncoder();
            const messageLimit = 4194304;
            addEventListener('message', event => {
                if (event.source !== app.contentWindow || event.origin !== 'null' || event.data?.jsonrpc !== '2.0') return;
                try {
                    const json = JSON.stringify(event.data);
                    if (encoder.encode(json).length > messageLimit) {
                        const id = event.data.id;
                        const validId = (typeof id === 'string' && encoder.encode(id).length <= 128) || (typeof id === 'number' && Number.isFinite(id));
                        if (validId) {
                            app.contentWindow.postMessage({
                                jsonrpc: '2.0',
                                id,
                                error: {code: -32000, message: 'This message is larger than Aux takes (4 MB).'},
                            }, '*');
                        }
                        return;
                    }
                    window.webkit.messageHandlers.auxApp.postMessage({token, json});
                } catch {}
            });
            window.auxDeliver = json => app.contentWindow.postMessage(JSON.parse(json), '*');
            document.body.append(app);
        };
        """

        func send(_ message: JSONValue) {
            guard active, let webView, let data = try? JSONEncoder().encode(message) else { return }
            let previous = delivery
            delivery = Task { [weak self] in
                await previous?.value
                guard !Task.isCancelled, self?.active == true else { return }
                _ = try? await webView.callAsyncJavaScript("window.auxDeliver(json)", arguments: ["json": String(decoding: data, as: UTF8.self)],
                                                          in: nil, contentWorld: Self.hostWorld)
            }
        }
    }
}
