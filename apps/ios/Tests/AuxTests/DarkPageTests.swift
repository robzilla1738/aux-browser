import Foundation
import Testing
import WebKit
@testable import Aux

@Test func darkPagesDefaultsOffForOlderSettings() throws {
    let saved = try JSONEncoder().encode(AppSettings())
    var object = try #require(JSONSerialization.jsonObject(with: saved) as? [String: Any])
    object.removeValue(forKey: "darkPages")
    let older = try JSONDecoder().decode(AppSettings.self, from: JSONSerialization.data(withJSONObject: object))
    #expect(older.darkPages == .off)

    var settings = AppSettings()
    settings.darkPages = .matchSpace
    let decoded = try JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(settings))
    #expect(decoded.darkPages == .matchSpace)
}

@Test func siteDarkPageFollowsSettingsUntilChosen() throws {
    let older = Data(#"{"blockAds":true,"blockTrackers":true,"blockCookieBanners":true,"desktopSite":false}"#.utf8)
    #expect(try JSONDecoder().decode(SiteSettings.self, from: older).darkPage == nil)

    var site = SiteSettings()
    site.darkPage = false
    #expect(try JSONDecoder().decode(SiteSettings.self, from: JSONEncoder().encode(site)).darkPage == false)
}

@MainActor
@Test(arguments: [
    ("<body style='background:#fff'><p>Light</p></body>", true),
    ("<body><p>No background</p></body>", true),
    ("<body style='background:#111;color:#eee'><p>Dark</p></body>", false),
    ("<body style='background:oklch(0.985 0 0)'><p>Light OKLCH</p></body>", true),
    ("<body style='background:oklch(0.15 0 0);color:#eee'><p>Dark OKLCH</p></body>", false),
    ("<body style='background:color(display-p3 1 1 1)'><p>Light P3</p></body>", true),
    ("<body style='background:color(display-p3 0.08 0.08 0.1);color:#eee'><p>Dark P3</p></body>", false),
    ("<style>:root{color-scheme:light dark}</style><body><p>Opts into dark</p></body>", false),
    ("<style>body{background:#fff}@media (prefers-color-scheme:dark){body{background:#000}}</style><body><p>Own dark theme</p></body>", false),
])
func darkPageInvertsOnlyLightPages(html: String, inverts: Bool) async throws {
    let configuration = WKWebViewConfiguration()
    configuration.userContentController.addUserScript(DarkPage.userScript)
    let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 320, height: 480), configuration: configuration)
    view.overrideUserInterfaceStyle = .dark
    let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
    let window = UIWindow(windowScene: scene)
    window.frame = view.frame
    window.addSubview(view)
    window.isHidden = false
    defer {
        view.removeFromSuperview()
        window.isHidden = true
    }
    view.loadHTMLString("<!doctype html><html><head></head>\(html)</html>", baseURL: URL(string: "https://example.com/"))

    let probe = "document.readyState === 'complete' && document.querySelector('p') ? String(document.documentElement.hasAttribute('\(DarkPage.attribute)')) : ''"
    var result = ""
    for _ in 0..<50 where result.isEmpty {
        try await Task.sleep(for: .milliseconds(100))
        result = (try? await view.evaluateJavaScript(probe) as? String) ?? ""
    }
    #expect(result == String(inverts))

    // A pending load callback must respect turning Dark Pages off.
    _ = try await view.evaluateJavaScript(DarkPage.stopScript + "window.dispatchEvent(new Event('load'));")
    let stopped = try await view.evaluateJavaScript("document.documentElement.hasAttribute('\(DarkPage.attribute)') || !!document.getElementById('aux-dark-page')") as? Bool
    #expect(stopped == false)
}

@MainActor
@Test func darkPageReevaluatesLateHtmlDarkBackgroundAndAvoidsTripleInvertingNestedMedia() async throws {
    let configuration = WKWebViewConfiguration()
    configuration.userContentController.addUserScript(DarkPage.userScript)
    let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 320, height: 480), configuration: configuration)
    view.overrideUserInterfaceStyle = .dark
    let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
    let window = UIWindow(windowScene: scene)
    window.frame = view.frame
    window.addSubview(view)
    window.isHidden = false
    defer {
        view.removeFromSuperview()
        window.isHidden = true
    }
    view.loadHTMLString("""
    <!doctype html><html><head></head><body>
    <div id="hero" style="background-image:url('https://example.com/bg.jpg')">
      <img id="nested" src="https://example.com/photo.jpg">
    </div>
    <img id="standalone" src="https://example.com/photo2.jpg">
    </body></html>
    """, baseURL: URL(string: "https://example.com/"))

    let probe = "document.readyState === 'complete' && document.getElementById('nested') ? 'ready' : ''"
    var ready = ""
    for _ in 0..<50 where ready.isEmpty {
        try await Task.sleep(for: .milliseconds(100))
        ready = (try? await view.evaluateJavaScript(probe) as? String) ?? ""
    }
    #expect(ready == "ready")
    // Initially light: inverted on html, counter-inverted on hero & standalone img, NOT triple-inverted on nested img.
    #expect(try await view.evaluateJavaScript("document.documentElement.hasAttribute('\(DarkPage.attribute)')") as? Bool == true)
    #expect(try await view.evaluateJavaScript("getComputedStyle(document.getElementById('hero')).filter") as? String != "none")
    #expect(try await view.evaluateJavaScript("getComputedStyle(document.getElementById('standalone')).filter") as? String != "none")
    #expect(try await view.evaluateJavaScript("getComputedStyle(document.getElementById('nested')).filter") as? String == "none")

    // Late stylesheet sets dark background on <html>: re-evaluation must clear the inversion attribute.
    _ = try await view.evaluateJavaScript("""
    const s = document.createElement('style');
    s.textContent = 'html { background-color: #111111; }';
    document.head.appendChild(s);
    window.__auxDark.check();
    """)
    #expect(try await view.evaluateJavaScript("document.documentElement.hasAttribute('\(DarkPage.attribute)')") as? Bool == false)
}
