import AuxRemote
import CryptoKit
import Foundation
import Testing
import WebKit
@testable import Aux

@MainActor
struct PreviewSocksTests {
    @Test
    func webKitLoadsRelativeRequestsAndWebSocketsThroughOnlyThePreviewOrigin() async throws {
        let preview = try #require(RemotePairedDevelopmentPreview.demo(session: "chat"))
        let origin = UUID()
        let destination = try #require(preview.destination(for: preview.localURL, origin: origin))
        let host = try #require(destination.host())
        let site = PreviewSiteFixture()
        let proxy = try await PreviewSocksProxy.start(host: host, port: 80) { await site.openStream() }
        defer { Task { await proxy.close() } }
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.websiteDataStore.proxyConfigurations = [try await proxy.configuration()]
        let rewrite = WKUserScript(source: PairedPreviewPresentation.subresourceRewriteScript(localURL: preview.localURL, destination: destination),
                                   injectionTime: .atDocumentStart, forMainFrameOnly: false)
        configuration.userContentController.addUserScript(rewrite)
        let web = WKWebView(frame: .zero, configuration: configuration)
        let navigation = PreviewNavigationFixture()
        web.navigationDelegate = navigation
        let url = try #require(URL(string: "http://\(host)/checkout?from=phone"))
        web.load(URLRequest(url: url))
        let result = await navigation.result()
        guard result == nil else {
            await proxy.close()
            Issue.record("WebKit did not load the preview: \(result ?? "")")
            return
        }

        #expect(try await web.evaluateJavaScript("document.title") as? String == "Checkout Fixture")
        #expect(try await web.evaluateJavaScript("window.isSecureContext") as? Bool == true)
        let form = try await web.callAsyncJavaScript("""
        return await fetch('http://localhost:5173/api/checkout', {method: 'POST', body: 'item=shirt'}).then(response => response.text());
        """, arguments: [:], contentWorld: .page)
        #expect(form as? String == "saved")
        let websocket = try await web.callAsyncJavaScript("""
        return await new Promise((resolve, reject) => {
            const updates = new WebSocket('ws://localhost:5173/hmr');
            const deadline = setTimeout(() => reject(new Error('WebSocket timed out')), 3000);
            updates.onmessage = event => { clearTimeout(deadline); resolve(event.data); updates.close(); };
            updates.onerror = () => { clearTimeout(deadline); reject(new Error('WebSocket failed')); };
        });
        """, arguments: [:], contentWorld: .page)
        #expect(websocket as? String == "update")
        let rewritten = try await web.evaluateJavaScript("window.__auxPreviewRewrite('http://127.0.0.1:5173/assets/app.js')") as? String
        #expect(rewritten == "http://\(host)/assets/app.js")
        let syntheticHMR = try await web.evaluateJavaScript("window.__auxPreviewRewrite('ws://\(host):5173/hmr')") as? String
        #expect(syntheticHMR == "ws://\(host)/hmr")
        let otherPort = try await web.evaluateJavaScript("window.__auxPreviewRewrite('http://localhost:8000/')") as? String
        #expect(otherPort == "http://localhost:8000/")
        let differentPort = try await web.callAsyncJavaScript("""
        return await fetch(location.origin + ':59417/other').then(() => 'leaked', () => 'blocked');
        """, arguments: [:], contentWorld: .page)
        #expect(differentPort as? String == "blocked")

        await proxy.close()
        let requests = await site.requests()
        #expect(requests.contains { $0.contains("GET /checkout?from=phone") && $0.contains("Host: \(host)") })
        #expect(requests.contains { $0.contains("POST /api/checkout") })
        #expect(requests.contains { $0.contains("GET /hmr") && $0.lowercased().contains("upgrade: websocket") })
        #expect(!requests.contains { $0.contains("/other") })
    }
}

private actor PreviewSiteFixture {
    private var streams: [PreviewResponseFixture] = []

    func openStream() -> PreviewResponseFixture {
        let stream = PreviewResponseFixture()
        streams.append(stream)
        return stream
    }

    func requests() async -> [String] {
        var requests: [String] = []
        for stream in streams { requests.append(await stream.requestText) }
        return requests
    }
}

private actor PreviewResponseFixture: PreviewByteStream {
    private var request = Data()
    let response = AsyncStream<Data>.makeStream()
    private var replied = false
    var requestText: String { String(decoding: request, as: UTF8.self) }

    nonisolated func receive() async throws -> Data? {
        var iterator = response.stream.makeAsyncIterator()
        return await iterator.next()
    }

    func send(_ bytes: Data) {
        request.append(bytes)
        guard !replied, requestText.contains("\r\n\r\n") else { return }
        replied = true
        if let keyHeader = requestText.components(separatedBy: "\r\n").first(where: { $0.lowercased().hasPrefix("sec-websocket-key: ") }) {
            let key = String(keyHeader.dropFirst("sec-websocket-key: ".count))
            let accepted = Data(Insecure.SHA1.hash(data: Data("\(key)258EAFA5-E914-47DA-95CA-C5AB0DC85B11".utf8))).base64EncodedString()
            let headers = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accepted)\r\n\r\n"
            response.continuation.yield(Data(headers.utf8) + Data([0x81, 6]) + Data("update".utf8))
            return
        }
        let html = "<html><head><title>Checkout Fixture</title></head><body>Checkout</body></html>"
        let body = requestText.hasPrefix("POST /api/checkout") ? "saved" : html
        response.continuation.yield(Data("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)".utf8))
        response.continuation.finish()
    }

    func didWriteReceivedBytes() {}
    func finish() { response.continuation.finish() }
    nonisolated func close() { response.continuation.finish() }
}

@MainActor
private final class PreviewNavigationFixture: NSObject, WKNavigationDelegate {
    nonisolated let navigation = AsyncStream<String>.makeStream()

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        self.navigation.continuation.yield("")
        self.navigation.continuation.finish()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        self.navigation.continuation.yield(error.localizedDescription)
        self.navigation.continuation.finish()
    }

    nonisolated func result() async -> String? {
        await withTaskGroup(of: String.self) { tasks in
            tasks.addTask {
                var iterator = self.navigation.stream.makeAsyncIterator()
                return await iterator.next() ?? "No navigation"
            }
            tasks.addTask {
                try? await Task.sleep(for: .seconds(10))
                return "WebKit timed out"
            }
            defer { tasks.cancelAll() }
            let first = await tasks.next() ?? "No navigation"
            return first.isEmpty ? nil : first
        }
    }
}
