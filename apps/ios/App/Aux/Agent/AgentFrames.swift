import Foundation
import WebKit

/// Cross-origin frames on a page (card fields, address forms, booking widgets) that the main
/// frame's script can't reach. A tiny script in every such frame, in the agent's world,
/// registers it here, which hands the driver a `WKFrameInfo` to run its script in.
@MainActor
final class AgentFrames: NSObject, WKScriptMessageHandler {
    static let shared = AgentFrames()
    static let handlerName = "auxFrame"

    struct Frame {
        /// The registering document's id; a frame that loads a new page registers again.
        let id: String
        /// A document identity. Never recycled when tabs navigate or replace a frame.
        let index: Int
        let info: WKFrameInfo
        let host: String
    }

    private final class Registry {
        var frames: [Frame] = []
        var main = 0
    }

    private var serial = 0

    private func registry(in webView: WKWebView) -> Registry {
        if let existing = registries.object(forKey: webView) { return existing }
        let registry = Registry()
        registries.setObject(registry, forKey: webView)
        return registry
    }

    func main(in webView: WKWebView) -> Int {
        let registry = registry(in: webView)
        if registry.main == 0 {
            serial += 1
            registry.main = serial
        }
        return registry.main
    }

    private let registries = NSMapTable<WKWebView, Registry>.weakToStrongObjects()

    /// Same-origin frames are read inline by the main frame's script, so only cross-origin ones register.
    static let source = """
    (() => {
      if (window.top === window) return;
      try { if (window.frameElement) return; } catch (e) {}
      const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
      window.__auxFrameID = id;
      try { webkit.messageHandlers.\(handlerName).postMessage({ id }); } catch (e) {}
    })();
    """

    static func install(in controller: WKUserContentController) {
        if !controller.userScripts.contains(where: { $0.source == source }) {
            controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentEnd, forMainFrameOnly: false, in: PageDriver.world))
        }
        // Popups share their opener's controller, and adding a handler name twice throws.
        controller.removeScriptMessageHandler(forName: handlerName, contentWorld: PageDriver.world)
        controller.add(shared, contentWorld: PageDriver.world, name: handlerName)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let webView = message.webView, !message.frameInfo.isMainFrame,
              let body = message.body as? [String: Any], let id = body["id"] as? String
        else { return }
        let registry = registry(in: webView)
        guard !registry.frames.contains(where: { $0.id == id }) else { return }
        serial += 1
        registry.frames.append(Frame(id: id, index: serial, info: message.frameInfo, host: message.frameInfo.securityOrigin.host))
        if registry.frames.count > 40 { registry.frames.removeFirst(registry.frames.count - 40) }
    }

    func frames(in webView: WKWebView) -> [Frame] {
        registries.object(forKey: webView)?.frames ?? []
    }

    func frame(index: Int, in webView: WKWebView) -> Frame? {
        frames(in: webView).first { $0.index == index }
    }

    func forget(_ id: String, in webView: WKWebView) {
        registries.object(forKey: webView)?.frames.removeAll { $0.id == id }
    }

    /// A new page took over the tab; its frames will register as they load.
    func reset(_ webView: WKWebView) {
        registries.removeObject(forKey: webView)
    }

    static func host(_ host: String, matches other: String) -> Bool {
        let a = host.lowercased(), b = other.lowercased()
        return a == b || a.hasSuffix("." + b) || b.hasSuffix("." + a)
    }

    /// Ad networks' frames, by their exact domains (a host or its subdomain), so "adservice-reviews.com" or a site
    /// named for "criteo" isn't one. Embedded videos, posts and widgets (YouTube, X, Facebook) are content.
    static func isAd(_ host: String) -> Bool {
        adDomains.contains { Self.host(host, isUnder: $0) }
    }

    static let adDomains = [
        "doubleclick.net", "googlesyndication.com", "googleadservices.com", "adservice.google.com", "amazon-adsystem.com",
        "adnxs.com", "criteo.com", "criteo.net", "taboola.com", "outbrain.com", "moatads.com", "adsafeprotected.com",
    ]

    private static func host(_ host: String, isUnder domain: String) -> Bool {
        let name = host.lowercased()
        return name == domain || name.hasSuffix("." + domain)
    }
}
