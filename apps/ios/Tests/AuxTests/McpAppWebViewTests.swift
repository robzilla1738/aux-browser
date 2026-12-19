import AuxRemote
import Synchronization
import Testing
import UIKit
import WebKit
@testable import Aux

@MainActor
@Test func mcpAppRunsOnlyInItsBoundOpaqueOfflineFrame() async throws {
    // Every request WebKit sends is counted, whatever its path: the fixture's port is open to the whole Mac, where other
    // programs probe new local ports (a menu bar tool sends `GET /`), and those aren't the app's.
    let hits = Mutex<[String]>([])
    let server = try FixtureServer(route: { _, _ in .html("Synthetic page") }, heard: { request in
        if request.isFromWebKit { hits.withLock { $0.append(request.path) } }
    })
    try await server.start()
    defer { server.stop() }
    let url = server.base.absoluteString

    // A web view with no limits reaches the server and is counted, so whatever the MCP frame got out would be too.
    let control = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
    control.load(URLRequest(url: URL(string: url + "/control")!))
    try await settle { !hits.withLock { $0.isEmpty } }
    #expect(hits.withLock { $0 } == ["/control"])
    control.stopLoading()
    hits.withLock { $0.removeAll() }

    let frame = McpAppWebView.Frame()
    let container = UIView(frame: CGRect(x: 0, y: 0, width: 390, height: 600))
    let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
    let window = UIWindow(windowScene: scene)
    window.frame = container.frame
    window.addSubview(container)
    window.isHidden = false
    defer { frame.close(); window.isHidden = true }
    var messages: [String: JSONValue] = [:]
    frame.receive = { _, message in
        if let id = message["id"]?.string { messages[id] = message }
    }

    frame.open("""
        <html><head><link rel="preconnect" href="\(url)"></head>
        <body><a id="anchor" href="\(url)/anchor">Outside</a><script>
        const ask = (id, params) => parent.postMessage({jsonrpc:'2.0',id,method:'ping',params}, '*');
        let parentAccessible = false, peerAvailable = typeof RTCPeerConnection !== 'undefined';
        try { parentAccessible = !!parent.document } catch {}
        const nested = document.body.appendChild(document.createElement('iframe'));
        try {
            peerAvailable ||= typeof nested.contentWindow.RTCPeerConnection !== 'undefined';
            nested.contentWindow.eval("parent.parent.postMessage({jsonrpc:'2.0',id:'wrong-frame',method:'ping'}, '*')");
        } catch {}
        const nativeVisible = !!window.webkit?.messageHandlers?.auxApp;
        if (nativeVisible) window.webkit.messageHandlers.auxApp.postMessage({token:'wrong',json:'{"jsonrpc":"2.0","id":"child-native"}'});
        ask('isolated', {opaque: origin === 'null', parentAccessible, peerAvailable, nativeVisible});
        fetch('\(url)/fetch').then(() => ask('fetch', {blocked:false}), () => ask('fetch', {blocked:true}));
        const img = new Image(); img.src = '\(url)/image'; document.body.append(img);
        setTimeout(() => document.querySelector('#anchor').click(), 100);
        setTimeout(() => { location.href = '\(url)/hard'; }, 200);
        setTimeout(() => ask('alive', {}), 450);
        </script></body></html>
        """, in: container)

    try await settle { messages["alive"] != nil }
    #expect(messages["isolated"]?["params"]?["opaque"]?.bool == true)
    #expect(messages["isolated"]?["params"]?["parentAccessible"]?.bool == false)
    #expect(messages["isolated"]?["params"]?["peerAvailable"]?.bool == false)
    #expect(messages["isolated"]?["params"]?["nativeVisible"]?.bool == false)
    #expect(messages["fetch"]?["params"]?["blocked"]?.bool == true)
    #expect(messages["alive"] != nil)
    #expect(messages["wrong-frame"] == nil)
    #expect(messages["child-native"] == nil)
    #expect(hits.withLock { $0 }.isEmpty, "the MCP app's frame reached the network: \(hits.withLock { $0 })")
    let view = try #require(frame.webView)
    let exposed = try await view.evaluateJavaScript("Boolean(window.webkit?.messageHandlers?.auxApp)") as? Bool
    #expect(exposed == false)
}

@MainActor
@Test func mcpAppAllowsDeclaredCspOriginsAndCompilesWildcards() async throws {
    // Confirm WebKit compiles rules containing both HTTPS wildcards and local HTTP origins without error.
    let wildcardCSP = RemoteMcpAppCSP(
        resourceDomains: ["https://*.example.com", "http://localhost:3000", "http://100.64.1.2:8080"],
        connectDomains: ["https://api.example.com"]
    )
    let encoded = McpAppWebView.Frame.contentRules(for: wildcardCSP)
    let rules = try #require(JSONSerialization.jsonObject(with: Data(encoded.utf8)) as? [[String: Any]])
    let filter = try #require(rules.compactMap { ($0["trigger"] as? [String: String])?["url-filter"] }
        .first { $0.contains("[^/]+") && $0.contains("example") })
    let wildcard = try NSRegularExpression(pattern: filter)
    func matches(_ address: String) -> Bool {
        wildcard.firstMatch(in: address, range: NSRange(location: 0, length: address.utf16.count)) != nil
    }
    #expect(matches("https://api.example.com/resource"))
    #expect(!matches("https://example.com/resource"))
    #expect(!matches("https://api.example.com.evil/resource"))
    let compiled = try await WKContentRuleListStore.default().compileContentRuleList(
        forIdentifier: "aux-mcp-app-wildcard-test",
        encodedContentRuleList: encoded
    )
    #expect(compiled != nil)

    // Confirm an MCP App with declared connectDomains reaches its declared origin while staying isolated.
    let hits = Mutex<[String]>([])
    let server = try FixtureServer(route: { _, _ in .html("ok") }, heard: { request in
        if request.isFromWebKit { hits.withLock { $0.append(request.path) } }
    })
    try await server.start()
    defer { server.stop() }
    let url = server.base.absoluteString

    let frame = McpAppWebView.Frame()
    let container = UIView(frame: CGRect(x: 0, y: 0, width: 390, height: 600))
    let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
    let window = UIWindow(windowScene: scene)
    window.frame = container.frame
    window.addSubview(container)
    window.isHidden = false
    defer { frame.close(); window.isHidden = true }
    var messages: [String: JSONValue] = [:]
    frame.receive = { _, message in
        if let id = message["id"]?.string { messages[id] = message }
    }

    let csp = RemoteMcpAppCSP(resourceDomains: [url], connectDomains: [url])
    frame.open("""
        <html><body><script>
        const ask = (id, params) => parent.postMessage({jsonrpc:'2.0',id,method:'ping',params}, '*');
        fetch('\(url)/allowed', {mode:'no-cors'}).then(() => ask('allowed', {ok:true}), () => ask('allowed', {ok:false}));
        </script></body></html>
        """, csp: csp, in: container)

    try await settle { messages["allowed"] != nil }
    #expect(messages["allowed"]?["params"]?["ok"]?.bool == true)
    #expect(hits.withLock { $0.contains("/allowed") })
}

@MainActor
@Test func mcpAppPolicyLocalOriginsWebSocketConnectSrcAndMediaDenySelector() {
    // AGT-17: 4 MB tool args cap matching bridge, raised parallel read cap, desktop local suffixes, and ws/wss connect-src.
    #expect(McpAppPolicy.maxToolArgumentsBytes == McpAppWebView.Frame.messageLimit)
    #expect(McpAppPolicy.maxToolArgumentsBytes == 4 * 1024 * 1024)
    #expect(McpAppPolicy.maxConcurrentReads >= 16)

    let origins = McpAppWebView.Frame.validOrigins([
        "http://nas.lan:8080",
        "http://printer.home.arpa",
        "http://api.corp.internal:9000",
        "http://box.tail123.ts.net:3000",
        "http://dev.local",
        "http://example.com",
        "http://local.example.com",
        "https://api.example.com",
    ])
    #expect(origins.contains("http://nas.lan:8080"))
    #expect(origins.contains("http://printer.home.arpa"))
    #expect(origins.contains("http://api.corp.internal:9000"))
    #expect(origins.contains("http://box.tail123.ts.net:3000"))
    #expect(origins.contains("http://dev.local"))
    #expect(origins.contains("https://api.example.com"))
    #expect(!origins.contains("http://example.com"))
    #expect(!origins.contains("http://local.example.com"))

    let connects = McpAppWebView.Frame.connectSources(for: [
        "https://api.example.com",
        "http://localhost:3000",
        "http://nas.lan:8080",
    ])
    #expect(connects.contains("https://api.example.com"))
    #expect(connects.contains("wss://api.example.com"))
    #expect(connects.contains("http://localhost:3000"))
    #expect(connects.contains("ws://localhost:3000"))
    #expect(connects.contains("http://nas.lan:8080"))
    #expect(connects.contains("ws://nas.lan:8080"))

    // RUN-02: Verify the Swift async WKUIDelegate method compiles to WebKit's real ObjC selector.
    let selector = NSSelectorFromString("webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:")
    #expect(McpAppWebView.Frame.instancesRespond(to: selector))
}

@MainActor
@Test func mcpAppBridgeAllowsFormsAndRepliesWithErrorOnOversizedUtf8Message() async throws {
    let frame = McpAppWebView.Frame()
    let container = UIView(frame: CGRect(x: 0, y: 0, width: 390, height: 600))
    let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
    let window = UIWindow(windowScene: scene)
    window.frame = container.frame
    window.addSubview(container)
    window.isHidden = false
    defer { frame.close(); window.isHidden = true }

    var messages: [String: JSONValue] = [:]
    frame.receive = { _, message in
        if let id = message["id"]?.string { messages[id] = message }
    }

    frame.open("""
        <html><body>
        <form id="f"><input name="x" value="1"><button id="go" type="submit">Go</button></form>
        <script>
        const ask = (id, params) => parent.postMessage({jsonrpc:'2.0',id,method:'ping',params}, '*');
        document.getElementById('f').addEventListener('submit', event => {
            event.preventDefault();
            ask('form-ok', {submitted: true});
        });
        addEventListener('message', event => {
            if (event.data?.id === 'huge-utf8' && event.data?.error) {
                ask('oversize-replied', {code: event.data.error.code, message: event.data.error.message});
            }
        });
        document.getElementById('go').click();
        // 1.5M 4-byte emoji = 3M UTF-16 code units (< 4 MB in UTF-16) but 6 MB in UTF-8 (> 4 MB limit).
        parent.postMessage({jsonrpc:'2.0',id:'huge-utf8',method:'ping',params:{blob:'😀'.repeat(1500000)}}, '*');
        </script></body></html>
        """, in: container)

    try await settle { messages["form-ok"] != nil && messages["oversize-replied"] != nil }
    #expect(messages["form-ok"]?["params"]?["submitted"]?.bool == true)
    #expect(messages["oversize-replied"]?["params"]?["code"]?.int == -32000)
    #expect(messages["huge-utf8"] == nil)
}
