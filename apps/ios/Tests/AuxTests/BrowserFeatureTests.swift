import AuxAI
import AuxCore
import Foundation
import SwiftUI
import Testing
import UIKit
import WebKit
@testable import Aux

@MainActor
@Suite(.serialized)
struct BrowserFeatureTests {
    @Test func privateTabsAreNeverSaved() {
        var state = LocalState.initial
        state.tabs = [
            SavedTab(spaceID: "a", kind: .web(URL(string: "https://example.com")!)),
            SavedTab(spaceID: "a", kind: .web(URL(string: "https://secret.example")!), isPrivate: true),
        ]
        #expect(state.persistable.tabs.map { $0.url?.host() } == ["example.com"])
    }

    @Test func privateFlagIsNotEncoded() throws {
        let tab = SavedTab(spaceID: "a", kind: .web(URL(string: "https://example.com")!), isPrivate: true)
        let data = try JSONEncoder().encode(tab)
        let decoded = try JSONDecoder().decode(SavedTab.self, from: data)
        #expect(decoded.isPrivate == false)
        #expect(!String(decoding: data, as: UTF8.self).contains("isPrivate"))
    }

    @Test func privateTabsUseMemoryOnlyStorage() {
        let session = TabSession(tab: SavedTab(spaceID: "a", kind: .web(URL(string: "about:blank")!), isPrivate: true))
        defer { session.tearDown() }
        #expect(session.makeWebView().configuration.websiteDataStore.isPersistent == false)
    }

    /// Browse shows the kind of tab you were last in, wears the private look over private ones, and steps only among
    /// that kind. Private browsing is one session, so a private tab shows whatever the Space.
    @Test func browseShowsPrivateTabsApartFromTheSpacesTabs() throws {
        let model = AppModel()
        let regularID = model.open(URL(string: "https://regular.example.test")!, present: false)
        let privateID = model.open(URL(string: "https://private.example.test")!, present: false, isPrivate: true)
        let elsewhereID = model.open(URL(string: "https://elsewhere.example.test")!, in: "another-space", present: false, isPrivate: true)
        defer { [elsewhereID, privateID, regularID].forEach(model.close) }

        model.show(privateID)
        #expect(model.browsingPrivately)
        #expect(model.showsPrivateLook)
        #expect(model.palette == .privateBrowsing)
        #expect(Set(model.deckTabs.map(\.id)) == [privateID, elsewhereID])
        model.stepTab(by: 1)
        #expect(model.presentedTab?.isPrivate == true)

        model.show(regularID)
        #expect(!model.browsingPrivately)
        #expect(!model.showsPrivateLook)
        #expect(!model.deckTabs.contains { $0.isPrivate })
        model.stepTab(by: 1)
        #expect(model.presentedTab?.isPrivate == false)

        model.hideBrowser()
        model.beginPrivateTab()
        #expect(model.settings.screen == .browse && model.browsingPrivately && model.search?.isPrivate == true)
        model.endSearch()
        model.beginSearch()
        #expect(!model.browsingPrivately && model.search?.isPrivate == false)
        model.endSearch()
    }

    @Test func closingTheLastPrivateTabWipesItsSession() async throws {
        let model = AppModel()
        let id = model.open(URL(string: "about:blank")!, present: false, isPrivate: true)
        let store = model.session(for: try #require(model.tab(id))).makeWebView().configuration.websiteDataStore
        #expect(store === PrivateBrowsing.store)
        let cookie = try #require(HTTPCookie(properties: [.domain: "private.example.test", .path: "/", .name: "signed-in", .value: "1"]))
        await store.httpCookieStore.setCookie(cookie)
        #expect(await store.httpCookieStore.allCookies().contains { $0.name == "signed-in" })

        model.close(id)
        #expect(PrivateBrowsing.store !== store)
        var wiped = false
        for _ in 0..<50 where !wiped {
            wiped = await store.httpCookieStore.allCookies().isEmpty
            if !wiped { try await Task.sleep(for: .milliseconds(50)) }
        }
        #expect(wiped)
    }

    /// The agent only sees a private tab you hand it, never by looking through your tabs.
    @Test func theAgentDoesNotListPrivateTabs() async {
        let model = AppModel()
        let regular = URL(string: "https://listed.example.test/")!
        let hidden = URL(string: "https://unlisted.example.test/")!
        let regularID = model.open(regular, present: false)
        let privateID = model.open(hidden, present: false, isPrivate: true)
        defer { [privateID, regularID].forEach(model.close) }

        let output = await PhoneAgentTools(app: model, page: nil).run(AIToolCall(id: "test", name: "list_tabs", arguments: "{}"))
        #expect(output.content.contains(regular.absoluteString))
        #expect(!output.content.contains(hidden.absoluteString))
        #expect(!model.agentTabs.contains { $0.id == privateID })
    }

    @Test func privateBrowsingHoldsContrast() {
        let palette = AuxPalette.privateBrowsing
        let ink: RGBColor = "#FAFAFA"
        #expect(palette.isDark)
        #expect(palette.base.contrast(with: ink) >= 7)
        #expect(palette.accent.contrast(with: palette.base) >= 4.5)
        let faint = Double(palette.inkTertiary.resolve(in: EnvironmentValues()).opacity)
        for surface in [palette.base, SpaceTheme.surface(.card, of: palette.base, isDark: true)] {
            #expect(surface.mixed(with: ink, amount: faint).contrast(with: surface) >= 4.5)
        }
    }

    /// Pages fill the screen: the floating bar is in the page's bottom safe area, not cut off it.
    @Test func pagesFillTheScreenAndTheBarIsInTheirSafeArea() async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        let controller = BrowserWebViewController()
        window.rootViewController = controller
        let previousKeyWindow = window.windowScene?.keyWindow
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            previousKeyWindow?.makeKey()
        }
        controller.view.layoutIfNeeded()
        let page = WKWebView(frame: controller.view.bounds)
        page.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        controller.view.addSubview(page)
        let server = try FixtureServer { _, _ in .html("""
            <!doctype html><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
            <div id="bar" style="position:fixed;left:0;right:0;bottom:0;padding-bottom:env(safe-area-inset-bottom)">Bar</div>
            """) }
        try await server.start()
        defer { server.stop() }
        page.load(URLRequest(url: server.base))

        func measure() async -> [Double]? {
            try? await page.evaluateJavaScript("""
                (() => { const bar = document.querySelector('#bar'); if (!bar) return null;
                  return [innerHeight, bar.getBoundingClientRect().bottom, parseFloat(getComputedStyle(bar).paddingBottom)] })()
                """) as? [Double]
        }

        let viewportHeight = Double(page.bounds.height)
        var baseline: [Double]?
        for _ in 0..<100 {
            baseline = await measure()
            if baseline?.first == viewportHeight { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        let initial = try #require(baseline)
        controller.chromeHeight = 54
        var adjusted: [Double]?
        for _ in 0..<60 {
            adjusted = await measure()
            if let adjusted, adjusted[2] - initial[2] >= 54 { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        let after = try #require(adjusted)
        #expect(after[0] == viewportHeight, "the page's viewport is the whole height")
        #expect(after[1] == viewportHeight, "bottom: 0 is the bottom edge, behind the bar")
        #expect(after[2] - initial[2] >= 54, "the bar's height is in env(safe-area-inset-bottom)")
    }

    @Test func scrolledPageExtendsItsHeaderColorIntoTheStatusBar() async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        let controller = BrowserWebViewController()
        controller.additionalSafeAreaInsets.top = 20
        window.rootViewController = controller
        let previousKeyWindow = window.windowScene?.keyWindow
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            previousKeyWindow?.makeKey()
        }

        let server = try FixtureServer { path, _ in
            let cover = path == "/cover" ? ",viewport-fit=cover" : ""
            return .html("""
                <!doctype html><meta name="viewport" content="width=device-width,initial-scale=1\(cover)">
                <meta name="theme-color" content="#ee00aa">
                <style>body{margin:0;background:white;height:300vh}
                header{position:sticky;top:0;text-align:center;height:70px;background:color(srgb 0.13 0.32 0.84)}
                input{background:white;width:60%}</style><header><input></header>
                """)
        }
        try await server.start()
        defer { server.stop() }
        let session = TabSession(tab: SavedTab(spaceID: "test", kind: .web(server.base), isPrivate: true))
        let page = session.makeWebView()
        defer { session.tearDown() }
        page.frame = controller.view.bounds
        page.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        controller.view.addSubview(page)
        try await settle { session.topColor?.hex == "#2152D6" && session.statusBarHeight > 0 }
        #expect(session.statusBarHeight == page.safeAreaInsets.top)
        #expect(session.statusBarHeight > 0)
        #expect(session.topColor?.hex == "#2152D6")
        #expect(session.topColor?.contrastingInk == .white)

        _ = try await page.evaluateJavaScript("document.querySelector('header').style.background='oklch(100% 0 0)'; scrollTo(0, 240)")
        try await settle { session.topColor == .white }
        #expect(session.topColor == .white)
        #expect(session.topColor?.contrastingInk != .white)

        session.load(server.base.appending(path: "cover"))
        try await settle { session.statusBarHeight == 0 }
        #expect(page.safeAreaInsets.top > 0)
        #expect(session.statusBarHeight == 0)
    }

    @Test func installedExtensionsRunOnTheFirstNavigation() async throws {
        let record = ExtensionRecord(id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", name: "Fixture", version: "1.0")
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        let package = directory.appending(path: record.id)
        try FileManager.default.createDirectory(at: package, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try JSONEncoder().encode([record]).write(to: directory.appending(path: "index.json"))
        try """
        {"manifest_version":3,"name":"Fixture","version":"1.0","description":"First navigation test",
         "content_scripts":[{"matches":["http://127.0.0.1/*"],"js":["run.js"]}]}
        """.write(to: package.appending(path: "manifest.json"), atomically: true, encoding: .utf8)
        try "document.documentElement.dataset.extension = 'loaded';"
            .write(to: package.appending(path: "run.js"), atomically: true, encoding: .utf8)
        try "<title>Extension page</title><p>Extension settings</p>"
            .write(to: package.appending(path: "options.html"), atomically: true, encoding: .utf8)

        let server = try FixtureServer { _, _ in .html("<title>First visit</title><p>Ready</p>") }
        try await server.start()
        defer { server.stop() }
        let extensions = ExtensionStore(directory: directory, configuration: .nonPersistent())
        async let warmup: Void = extensions.load()
        let first = TabSession(tab: SavedTab(spaceID: "a", kind: .web(server.base)), extensions: extensions)
        let view = first.makeWebView()
        defer { first.tearDown() }
        await warmup
        try await settle { first.navigationsCommitted > 0 }
        #expect(first.navigationsCommitted == 1)
        #expect(try await view.evaluateJavaScript("document.documentElement.dataset.extension") as? String == "loaded")

        let url = URL(string: "webkit-extension://\(record.id)/options.html")!
        let context = try #require(extensions.context(forPage: url))
        let page = TabSession(tab: SavedTab(spaceID: "a", kind: .web(url)), extensions: extensions)
        let ownView = try #require(page.makeExtensionWebView(context))
        defer { page.tearDown() }
        try await settle { page.title == "Extension page" }
        #expect(try await ownView.evaluateJavaScript("document.title") as? String == "Extension page")
        #expect(context.isLoaded)
        #expect(extensions.issues(for: record.id).isEmpty)
    }

    @Test func passwordManagerExtensionsRunLikeAnyOtherAndKeepTheirAutoFillSetup() async throws {
        let providers: [PasswordAutoFillProvider] = [.onePassword, .bitwarden]
        let records = providers.map { ExtensionRecord(id: $0.rawValue, name: $0.name, version: "1.0") }
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try JSONEncoder().encode(records).write(to: directory.appending(path: "index.json"))

        let extensions = ExtensionStore(directory: directory, configuration: .nonPersistent())
        #expect(extensions.navigationNeedsExtensions)
        await extensions.load()

        #expect(extensions.records.map(\.autoFillProvider) == [.onePassword, .bitwarden])
        #expect(extensions.records.allSatisfy { $0.shouldStart })
    }

    @Test func zoomStepsThroughSafariLevels() {
        #expect(PageZoom.step(1, by: 1) == 1.15)
        #expect(PageZoom.step(1, by: -1) == 0.85)
        #expect(PageZoom.step(3, by: 1) == 3)
        #expect(PageZoom.step(0.5, by: -1) == 0.5)
    }

    @Test func downloadNamesNeverOverwrite() {
        let directory = URL(filePath: "/tmp/downloads")
        let taken: Set<String> = ["report.pdf", "report 2.pdf"]
        let url = DownloadManager.availableURL(for: "report.pdf", in: directory) { taken.contains($0.lastPathComponent) }
        #expect(url.lastPathComponent == "report 3.pdf")
        let archive = DownloadManager.availableURL(for: "Site photos.tar.gz", in: directory) {
            $0.lastPathComponent == "Site photos.tar.gz"
        }
        #expect(archive.lastPathComponent == "Site photos 2.tar.gz")
        #expect(DownloadManager.availableURL(for: "../a/b:c", in: directory) { _ in false }.lastPathComponent == "-a-b-c")
        #expect(DownloadManager.availableURL(for: "  ", in: directory) { _ in false }.lastPathComponent == "Download")
    }

    @Test func readerPageEscapesTextAndAllowsNoScripts() {
        let article = ReaderArticle(title: "<script>x</script>", byline: "A & B", site: "example.com", html: "<p>Hi</p>", length: 2_760)
        let colors = ReaderMode.colors(for: .sepia, palette: AuxPalette(theme: ThemePreset.standard.theme))
        let page = ReaderMode.page(for: article, colors: colors, serif: true)
        #expect(page.contains("&lt;script&gt;x&lt;/script&gt;"))
        #expect(page.contains("A &amp; B · 2 min read"))
        #expect(page.contains("default-src 'none'"))
        #expect(!page.contains("<script>"))
        #expect(page.contains("font: 19.0px/1.65"))
        #expect(ReaderMode.page(for: article, colors: colors, serif: true, textScale: 2).contains("font: 38.0px/1.65"))
    }

    @Test func loadErrorsExplainThemselves() {
        let failing = URL(string: "https://broken.example.test/page")!
        let previous = URL(string: "https://working.example.test/")!
        let nsError = NSError(
            domain: NSURLErrorDomain,
            code: NSURLErrorCannotFindHost,
            userInfo: [NSURLErrorFailingURLErrorKey: failing]
        )
        let loadError = PageLoadError(nsError, url: previous)
        #expect(loadError.url == failing, "BRW-14: prefer failing URL over reverted webView URL")

        let offline = PageLoadError(URLError(.notConnectedToInternet), url: nil)
        #expect(offline.title == "You’re Offline")
        #expect(!PageLoadError.shouldShow(URLError(.cancelled)))
        #expect(!PageLoadError.shouldShow(NSError(domain: "WebKitErrorDomain", code: 102)))
        #expect(PageLoadError.shouldShow(URLError(.cannotFindHost)))
    }

    @Test func tabSessionExposesLinkContextMenuDelegateSelector() {
        let session = TabSession(tab: SavedTab(spaceID: "a", kind: .web(URL(string: "https://example.com")!)))
        // RUN-01: Swift async WKUIDelegate method must bridge to the exact ObjC selector WebKit invokes.
        #expect(session.responds(to: NSSelectorFromString("webView:contextMenuConfigurationForElement:completionHandler:")))
    }

    @Test func privateTabsAreHiddenFromExtensionsAndWebExtensionTab() async throws {
        let record = ExtensionRecord(id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", name: "PrivacyCheck", version: "1.0")
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        let package = directory.appending(path: record.id)
        try FileManager.default.createDirectory(at: package, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try JSONEncoder().encode([record]).write(to: directory.appending(path: "index.json"))
        try """
        {"manifest_version":3,"name":"PrivacyCheck","version":"1.0","action":{"default_title":"Check"}}
        """.write(to: package.appending(path: "manifest.json"), atomically: true, encoding: .utf8)

        let extensions = ExtensionStore(directory: directory, configuration: .nonPersistent())
        await extensions.load()
        let context = try #require(extensions.context(for: record.id))

        let privateTab = SavedTab(spaceID: "a", kind: .web(URL(string: "https://secret.example.test/")!), isPrivate: true)
        let privateSession = TabSession(tab: privateTab, extensions: extensions)
        _ = privateSession.makeWebView()
        defer { privateSession.tearDown() }

        #expect(!privateSession.isExposedToExtension(context))
        #expect(privateSession.webView(for: context) == nil)
        #expect(privateSession.title(for: context) == nil)
        #expect(privateSession.url(for: context) == nil)
        #expect(privateSession.window(for: context) == nil)
        #expect(!privateSession.shouldGrantPermissionsOnUserGesture(for: context))
        #expect(extensions.badge(for: record.id, in: privateSession).isEmpty)

        // Regular tab is exposed and its webView matches the extension controller.
        let regularTab = SavedTab(spaceID: "a", kind: .web(URL(string: "about:blank")!))
        let regularSession = TabSession(tab: regularTab, extensions: extensions)
        let regularView = regularSession.makeWebView()
        defer { regularSession.tearDown() }
        #expect(regularSession.isExposedToExtension(context))
        #expect(regularSession.webView(for: context) === regularView)
    }

    @Test func extensionPermissionsFailClosedWithoutPresenterAndDescribeUnmappedPermissions() async throws {
        let record = ExtensionRecord(id: "cccccccccccccccccccccccccccccccc", name: "PermTest", version: "1.0")
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        let package = directory.appending(path: record.id)
        try FileManager.default.createDirectory(at: package, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try JSONEncoder().encode([record]).write(to: directory.appending(path: "index.json"))
        try """
        {"manifest_version":3,"name":"PermTest","version":"1.0"}
        """.write(to: package.appending(path: "manifest.json"), atomically: true, encoding: .utf8)

        let extensions = ExtensionStore(directory: directory, configuration: .nonPersistent())
        await extensions.load()
        let context = try #require(extensions.context(for: record.id))

        let described = ExtensionPermissions.describe(
            permissions: [.tabs, WKWebExtension.Permission(rawValue: "customOptionalApi")],
            patterns: []
        )
        #expect(described.contains("See your open tabs and their addresses"))
        #expect(described.contains("Use the customOptionalApi permission"))

        let granted = await withCheckedContinuation { continuation in
            extensions.ask(context, wants: described, rootProvider: { nil }) { allowed in
                continuation.resume(returning: allowed)
            }
        }
        #expect(!granted, "BRW-02: missing presenter must always fail closed")
    }

    @Test func extensionURLValidationAndBlankTabCreation() async throws {
        let recordA = ExtensionRecord(id: "dddddddddddddddddddddddddddddddd", name: "ExtA", version: "1.0")
        let recordB = ExtensionRecord(id: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", name: "ExtB", version: "1.0")
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        for rec in [recordA, recordB] {
            let pkg = directory.appending(path: rec.id)
            try FileManager.default.createDirectory(at: pkg, withIntermediateDirectories: true)
            try """
            {"manifest_version":3,"name":"\(rec.name)","version":"1.0","options_ui":{"page":"options.html"}}
            """.write(to: pkg.appending(path: "manifest.json"), atomically: true, encoding: .utf8)
            try "<p>Options</p>".write(to: pkg.appending(path: "options.html"), atomically: true, encoding: .utf8)
        }
        defer { try? FileManager.default.removeItem(at: directory) }
        try JSONEncoder().encode([recordA, recordB]).write(to: directory.appending(path: "index.json"))

        let model = AppModel()
        let extensions = ExtensionStore(directory: directory, configuration: .nonPersistent())
        extensions.attach(to: model)
        await extensions.load()
        let ctxA = try #require(extensions.context(for: recordA.id))

        #expect(extensions.allowsExtensionURL(URL(string: "https://example.com")!, for: ctxA, allowBlank: true))
        #expect(extensions.allowsExtensionURL(URL(string: "HTTP://example.com")!, for: ctxA, allowBlank: true))
        #expect(extensions.allowsExtensionURL(URL(string: "WebKit-Extension://\(recordA.id)/options.html")!, for: ctxA, allowBlank: true))
        #expect(extensions.allowsExtensionURL(URL(string: "about:blank")!, for: ctxA, allowBlank: true))
        #expect(!extensions.allowsExtensionURL(URL(string: "data:text/html,hi")!, for: ctxA, allowBlank: true))
        #expect(!extensions.allowsExtensionURL(URL(string: "blob:https://example.com/1")!, for: ctxA, allowBlank: true))
        #expect(!extensions.allowsExtensionURL(URL(string: "aux://ask?q=hi")!, for: ctxA, allowBlank: true))
        #expect(!extensions.allowsExtensionURL(URL(string: "WebKit-Extension://\(recordB.id)/options.html")!, for: ctxA, allowBlank: true))

        // BRW-07: loadURL rejects disallowed schemes and foreign mixed-case extension URLs.
        let tabID = model.open(URL(string: "https://example.com")!, present: false)
        defer { model.close(tabID) }
        let tab = try #require(model.tab(tabID))
        let session = TabSession(tab: tab, extensions: extensions)
        _ = session.makeWebView()
        defer { session.tearDown() }
        let loadError = await withCheckedContinuation { continuation in
            session.loadURL(URL(string: "WebKit-Extension://\(recordB.id)/options.html")!, for: ctxA) { err in
                continuation.resume(returning: err)
            }
        }
        #expect(loadError != nil)

        // BRW-19: options page attaches uiDelegate and navigationDelegate.
        extensions.showOptions(recordA.id)
        if case .extensionPage(let page) = model.sheet {
            #expect(page.webView.uiDelegate != nil)
            #expect(page.webView.navigationDelegate != nil)
            model.sheet = nil
        } else {
            Issue.record("Expected options page sheet")
        }
    }

    @Test func extensionPackageSecurityAndTransitiveImports() throws {
        let root = FileManager.default.temporaryDirectory.appending(path: "extpkg-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        // BRW-08a: Reject traversal and absolute escape paths.
        #expect(throws: ExtensionPackage.Failure.self) {
            try ExtensionPackage.safePath("../../Documents/secret.txt", in: root, allowRootSlash: true, failure: .manifest)
        }
        #expect(throws: ExtensionPackage.Failure.self) {
            try ExtensionPackage.safePath("/../../secret.txt", in: root, allowRootSlash: true, failure: .manifest)
        }
        #expect(throws: ExtensionPackage.Failure.self) {
            try ExtensionPackage.safePath("/etc/passwd", in: root, allowRootSlash: false, failure: .archive)
        }
        #expect(throws: ExtensionPackage.Failure.self) {
            try ExtensionPackage.safePath("//etc/passwd", in: root, allowRootSlash: true, failure: .manifest)
        }

        // BRW-08b/c: Empty compressed buffer and oversize entries fail cleanly without crashing.
        let emptyDeflate = ExtensionPackage.Entry(name: "bad.js", method: 8, compressed: Data(), size: 16)
        #expect(throws: ExtensionPackage.Failure.self) { try emptyDeflate.contents() }
        let hugeDeflate = ExtensionPackage.Entry(name: "huge.js", method: 8, compressed: Data([1, 2]), size: ExtensionPackage.maxEntryBytes + 1)
        #expect(throws: ExtensionPackage.Failure.self) { try hugeDeflate.contents() }

        // BRW-08d: Comment stripping + transitive importScripts resolution with cycle protection.
        let bgDir = root.appending(path: "bg")
        try FileManager.default.createDirectory(at: bgDir, withIntermediateDirectories: true)
        try #"{"manifest_version":3,"background":{"service_worker":"bg/worker.js"}}"#.write(
            to: root.appending(path: "manifest.json"), atomically: true, encoding: .utf8
        )
        try """
        // importScripts('commented-out.js');
        /* importScripts("block-comment.js"); */
        const url = "https://example.com//not-a-comment";
        importScripts('a.js');
        """.write(to: bgDir.appending(path: "worker.js"), atomically: true, encoding: .utf8)
        try "importScripts('b.js', 'worker.js');".write(to: bgDir.appending(path: "a.js"), atomically: true, encoding: .utf8)
        try "console.log('leaf');".write(to: bgDir.appending(path: "b.js"), atomically: true, encoding: .utf8)

        try ExtensionPackage.adaptBackground(in: root)
        let manifest = try JSONSerialization.jsonObject(with: Data(contentsOf: root.appending(path: "manifest.json"))) as? [String: Any]
        let scripts = (manifest?["background"] as? [String: Any])?["scripts"] as? [String]
        #expect(scripts == ["aux-worker-shim.js", "bg/b.js", "bg/a.js", "bg/worker.js"])
    }

    @Test func downloadNamingTimeoutCancelsAndFilenamesHandleCaseAndLength() async throws {
        // BRW-12: Timed-out AI naming cancels the task and returns promptly instead of stalling.
        let start = ContinuousClock.now
        let hung = Task<String?, Never> {
            try? await Task.sleep(for: .seconds(30))
            return Task.isCancelled ? nil : "late.pdf"
        }
        let result = await DownloadManager.value(of: hung, within: .milliseconds(80))
        let elapsed = ContinuousClock.now - start
        #expect(result == nil)
        #expect(hung.isCancelled)
        #expect(elapsed < .seconds(2))

        // BRW-18: Case-only rename on APFS succeeds cleanly via two-step move.
        let dir = FileManager.default.temporaryDirectory.appending(path: "dl-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let source = dir.appending(path: "Report.pdf")
        let target = dir.appending(path: "report.pdf")
        try Data("hello".utf8).write(to: source)
        try DownloadManager.moveDownload(from: source, to: target)
        let names = try FileManager.default.contentsOfDirectory(atPath: dir.path(percentEncoded: false))
        #expect(names == ["report.pdf"])

        // BRW-18: UTF-8 filenames clamp to <= 255 bytes preserving extension even with collision suffix.
        let longCJK = String(repeating: "漢", count: 120) + ".tar.gz"
        let clamped = DownloadManager.availableURL(for: longCJK, in: dir) { _ in false }
        #expect(clamped.lastPathComponent.utf8.count <= 255)
        #expect(clamped.lastPathComponent.hasSuffix(".tar.gz"))
        let collided = DownloadManager.availableURL(for: longCJK, in: dir) { $0.lastPathComponent == clamped.lastPathComponent }
        #expect(collided.lastPathComponent.utf8.count <= 255)
        #expect(collided.lastPathComponent.hasSuffix(" 2.tar.gz"))
    }

    @Test func spaPushStateFiresOnURLChangeCallback() async throws {
        let server = try FixtureServer { _, _ in .html("<p>SPA</p>") }
        try await server.start()
        defer { server.stop() }
        let session = TabSession(tab: SavedTab(spaceID: "a", kind: .web(server.base), isPrivate: true))
        var observed: [URL] = []
        session.onURLChange = { observed.append($0) }
        let view = session.makeWebView()
        defer { session.tearDown() }
        try await settle { session.navigationsCommitted > 0 }

        _ = try await view.evaluateJavaScript("history.pushState({}, '', '/dashboard/items');")
        try await settle { session.url?.path() == "/dashboard/items" }
        #expect(observed.last?.path() == "/dashboard/items")
    }

    @Test func readerPreservesAnchorsAndUpdatesStyleInPlace() async throws {
        let server = try FixtureServer { _, _ in
            .html("""
            <!doctype html><html><head><title>Article</title></head><body><article>
            <h1>Main Heading</h1>
            <p><a href="#note-1">Jump to footnote</a> and <a href="https://other.example.com/x">external</a>.</p>
            <p>\(String(repeating: "Readable article sentence with detail. ", count: 25))</p>
            <h2 id="note-1">Footnote One</h2>
            <p>\(String(repeating: "More article text for extraction threshold. ", count: 25))</p>
            </article></body></html>
            """)
        }
        try await server.start()
        defer { server.stop() }
        let session = TabSession(tab: SavedTab(spaceID: "a", kind: .web(server.base), isPrivate: true))
        _ = session.makeWebView()
        defer { session.tearDown() }
        try await settle { session.navigationsCommitted > 0 }
        let article = try #require(await session.readerArticle())
        #expect(article.html.contains("id=\"note-1\""))
        #expect(article.html.contains("href=\"#note-1\""))
        #expect(article.html.contains("href=\"https://other.example.com/x\""))

        // Verify in-place CSS update works inside `.defaultClient` with allowsContentJavaScript = false.
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        let readerView = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 600), configuration: config)
        let palette = AuxPalette(theme: ThemePreset.standard.theme)
        let light = ReaderMode.colors(for: .light, palette: palette)
        let dark = ReaderMode.colors(for: .dark, palette: palette)
        readerView.loadHTMLString(ReaderMode.page(for: article, colors: light, serif: true), baseURL: server.base)
        var styleReady = false
        for _ in 0..<50 where !styleReady {
            styleReady = ((try? await readerView.evaluateJavaScript("Boolean(document.getElementById('aux-reader-style'))", in: nil, contentWorld: .defaultClient)) as? Bool) == true
            if !styleReady { try await Task.sleep(for: .milliseconds(50)) }
        }
        #expect(styleReady)
        _ = try await readerView.evaluateJavaScript(
            ReaderMode.updateStyleScript(colors: dark, serif: false, textScale: 1.25),
            in: nil,
            contentWorld: .defaultClient
        )
        let updated = try await readerView.evaluateJavaScript(
            "document.getElementById('aux-reader-style').textContent",
            in: nil,
            contentWorld: .defaultClient
        ) as? String
        #expect(updated?.contains("color-scheme: dark") == true)
        #expect(updated?.contains("sans-serif") == true)
    }

    @Test func sharedPopupControllerDoesNotClobberOpenerDarkPageOrContentBlocker() async throws {
        await ContentBlocker.shared.prepare()
        let sharedConfig = WKWebViewConfiguration()
        sharedConfig.websiteDataStore = .nonPersistent()

        let opener = TabSession(tab: SavedTab(spaceID: "a", kind: .web(URL(string: "https://opener.example.test/")!), isPrivate: true))
        opener.callbacks.darkPage = { _ in true }
        opener.callbacks.siteSettings = { _ in SiteSettings(blockAds: true, blockTrackers: true, blockCookieBanners: true) }
        let openerView = opener.makeWebView(configuration: sharedConfig)
        defer { opener.tearDown() }

        #expect(sharedConfig.userContentController.userScripts.contains { $0.source == DarkPage.script })

        let popup = TabSession(tab: SavedTab(spaceID: "a", kind: .web(URL(string: "https://popup.example.test/")!), isPrivate: true))
        popup.callbacks.darkPage = { _ in false }
        popup.callbacks.siteSettings = { _ in SiteSettings(blockAds: false, blockTrackers: false, blockCookieBanners: false, bypassContentBlockers: true) }
        _ = popup.makeWebView(configuration: sharedConfig)
        defer { popup.tearDown() }

        #expect(openerView.configuration.userContentController === sharedConfig.userContentController)
        #expect(sharedConfig.userContentController.userScripts.contains { $0.source == DarkPage.script }, "BRW-17: popup must not strip opener DarkPage script")
    }

    @Test func faviconLoaderPreservesHTTPPortsAndBoundsDiskCache() async throws {
        let local = URL(string: "http://localhost:3000/docs")!
        let candidates = FaviconLoader.candidateURLs(for: local)
        #expect(candidates.first?.absoluteString == "http://localhost:3000/apple-touch-icon.png")
        #expect(candidates.last?.absoluteString == "http://localhost:3000/favicon.ico")

        let dir = FileManager.default.temporaryDirectory.appending(path: "favicons-\(UUID().uuidString)")
        let loader = FaviconLoader(directory: dir, maxDiskEntries: 3)
        defer { try? FileManager.default.removeItem(at: dir) }
        for i in 0..<5 {
            let file = dir.appending(path: "site\(i).png")
            try Data([0x89, 0x50]).write(to: file)
            try FileManager.default.setAttributes(
                [.modificationDate: Date(timeIntervalSince1970: Double(1_000 + i * 10))],
                ofItemAtPath: file.path(percentEncoded: false)
            )
        }
        await loader.pruneDiskCacheIfNeeded()
        let remaining = try FileManager.default.contentsOfDirectory(atPath: dir.path(percentEncoded: false)).sorted()
        #expect(remaining == ["site2.png", "site3.png", "site4.png"])
    }

    @Test func pageDialogsReturnsFallbackWhenUnpresented() async {
        let result = await PageDialogs.presentAlert(
            title: "Test",
            message: "No presenter",
            root: { nil },
            fallback: false
        ) { _, resolve in
            resolve(true)
        }
        #expect(result == false)
    }

    @Test func pageDialogsPreservesActionResultAfterViewDidDisappearAndDrainsFIFOQueue() async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        let root = UIViewController()
        window.rootViewController = root
        let previousKeyWindow = window.windowScene?.keyWindow
        window.makeKeyAndVisible()
        defer {
            root.dismiss(animated: false)
            window.isHidden = true
            previousKeyWindow?.makeKey()
        }

        var presentedOrder: [String] = []
        var resolveFirst: ((Bool) -> Void)?
        var resolveSecond: ((Bool) -> Void)?

        let first = Task {
            await PageDialogs.presentAlert(title: "First", message: "One", root: { root }, fallback: false) { _, resolve in
                presentedOrder.append("first")
                resolveFirst = resolve
            }
        }
        let second = Task {
            await PageDialogs.presentAlert(title: "Second", message: "Two", root: { root }, fallback: false) { _, resolve in
                presentedOrder.append("second")
                resolveSecond = resolve
            }
        }

        try await settle {
            resolveFirst != nil && (root.presentedViewController as? UIAlertController).map { !$0.isBeingPresented } == true
        }
        #expect(presentedOrder == ["first"], "Second dialog must wait in FIFO queue while first is presented")
        #expect(resolveSecond == nil)

        // Mirror UIKit's exact UIAlertAction dismissal order: viewDidDisappear fires during dismiss,
        // then the action handler invokes resolve(true) in the dismissal completion block.
        root.dismiss(animated: false) {
            resolveFirst?(true)
        }
        #expect(await first.value == true, "Positive action tap must not be overwritten by viewDidDisappear fallback")

        try await settle {
            resolveSecond != nil && (root.presentedViewController as? UIAlertController).map { !$0.isBeingPresented } == true
        }
        #expect(presentedOrder == ["first", "second"])
        root.dismiss(animated: false) {
            resolveSecond?(true)
        }
        #expect(await second.value == true)
    }

    @Test func pageDialogsExternalDismissReturnsFallbackAndUnlocksQueue() async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        let root = UIViewController()
        window.rootViewController = root
        let previousKeyWindow = window.windowScene?.keyWindow
        window.makeKeyAndVisible()
        defer {
            root.dismiss(animated: false)
            window.isHidden = true
            previousKeyWindow?.makeKey()
        }

        var firstPresented = false
        var resolveSecond: ((Bool) -> Void)?

        let first = Task {
            await PageDialogs.presentAlert(title: "External", message: "Dismissed", root: { root }, fallback: false) { _, _ in
                firstPresented = true
            }
        }
        let second = Task {
            await PageDialogs.presentAlert(title: "Queued", message: "After external dismiss", root: { root }, fallback: false) { _, resolve in
                resolveSecond = resolve
            }
        }

        try await settle {
            firstPresented && (root.presentedViewController as? UIAlertController).map { !$0.isBeingPresented } == true
        }
        // Dismiss without tapping any UIAlertAction: must resolve with fallback and unlock the next queued dialog.
        root.dismiss(animated: false)
        #expect(await first.value == false)

        try await settle {
            resolveSecond != nil && (root.presentedViewController as? UIAlertController).map { !$0.isBeingPresented } == true
        }
        root.dismiss(animated: false) {
            resolveSecond?(true)
        }
        #expect(await second.value == true)
    }

    @Test func privacyCurtainCoversAndRaisesPerScene() throws {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        PrivacyCurtain.lower(over: scene)
        #expect(PrivacyCurtain.isCovered(scene))
        PrivacyCurtain.raise(in: scene)
        #expect(!PrivacyCurtain.isCovered(scene))
    }

    @Test func fixedTopNavbarClearsStatusBarOnOrdinaryPadPage() async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        let controller = BrowserWebViewController()
        controller.additionalSafeAreaInsets.top = 24
        window.rootViewController = controller
        let previousKeyWindow = window.windowScene?.keyWindow
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            previousKeyWindow?.makeKey()
        }

        let server = try FixtureServer { path, _ in
            let cover = path == "/cover" ? ",viewport-fit=cover" : ""
            return .html("""
            <!doctype html><meta name="viewport" content="width=device-width,initial-scale=1\(cover)">
            <style>body{margin:0;height:200vh;background:#111}
            nav{position:fixed;top:0;left:0;right:0;height:44px;background:#222}</style>
            <nav id="nav">Store Mac iPad</nav>
            """)
        }
        try await server.start()
        defer { server.stop() }
        let session = TabSession(tab: SavedTab(spaceID: "test", kind: .web(server.base), isPrivate: true))
        let page = session.makeWebView()
        defer { session.tearDown() }
        page.frame = controller.view.bounds
        page.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        controller.view.addSubview(page)

        try await settle { session.statusBarHeight > 0 && session.navigationsCommitted > 0 }
        let navTop = try await page.evaluateJavaScript("document.getElementById('nav').getBoundingClientRect().top") as? Double
        if UIDevice.current.userInterfaceIdiom == .pad {
            #expect(page.obscuredContentInsets.top == session.statusBarHeight)
            #expect(page.scrollView.adjustedContentInset.top == page.safeAreaInsets.top)
            // With obscuredContentInsets.top == statusBarHeight, innerHeight shrinks below the status bar so fixed top:0 sits below it!
            let innerHeight = try await page.evaluateJavaScript("window.innerHeight") as? Double
            #expect((innerHeight ?? 0) <= Double(page.bounds.height - session.statusBarHeight) + 1)
            #expect((navTop ?? -1) >= 0)
        }
        session.load(server.base.appending(path: "cover"))
        try await settle { session.statusBarHeight == 0 }
        if UIDevice.current.userInterfaceIdiom == .pad {
            #expect(page.obscuredContentInsets.top == 0)
            let coverInnerHeight = try await page.evaluateJavaScript("window.innerHeight") as? Double
            #expect(coverInnerHeight == Double(page.bounds.height))
        }
    }
}
