import AuxAI
import AuxCore
import SwiftUI
import WebKit

/// Track travel since the last change of direction. WebKit's elastic edges
/// and the extra inset below the toolbar are not a request to hide it.
struct BrowserBarScroll {
    private var origin: CGFloat = 0

    mutating func begin(at offset: CGFloat) {
        origin = max(0, offset)
    }

    mutating func collapsed(after offset: CGFloat, travel: CGFloat, wasCollapsed: Bool) -> Bool {
        let distance = min(offset, travel)
        guard distance > 8 else {
            origin = max(0, distance)
            return false
        }
        origin = wasCollapsed ? min(travel, max(origin, distance)) : min(origin, distance)
        let collapse = wasCollapsed ? origin - distance < 8 : distance - origin >= 16
        if collapse != wasCollapsed { origin = distance }
        return collapse
    }
}

/// A live tab: owns its WKWebView and publishes what the chrome around it needs.
@MainActor
@Observable
final class TabSession: NSObject, Identifiable {
    let id: UUID
    var title: String
    var url: URL?
    var progress: Double = 0
    var isLoading = false
    var canGoBack = false
    var canGoForward = false
    var themeColor: Color?
    /// The color of whatever sits at the very top of the visible page, for the status bar band.
    var topColor: RGBColor?
    private(set) var statusBarHeight: CGFloat = 0
    /// Whether the page under the chrome is light, so the bar and status bar can flip to dark ink.
    var pageIsLight: Bool?
    var snapshot: UIImage?
    /// 0…1 while pinching in past the page's smallest zoom.
    var pinchProgress: CGFloat = 0
    var isChromeCollapsed = false
    var isSecure = true
    /// Why the last page didn't load, shown in place of the page until something loads.
    var loadError: PageLoadError?
    /// Whether the page has enough of an article to open in Reader.
    var readerAvailable = false
    var canShowReader: Bool { readerAvailable && !isLoading }
    /// Private tabs keep their cookies and storage in memory and leave no history or snapshots.
    let isPrivate: Bool

    enum LinkCommitAction: Equatable {
        case openInTab(URL)
        case openExternally(URL)
    }

    /// Schemes WebKit shows in the tab itself.
    static let pageSchemes: Set<String> = ["http", "https", "about", "data", "blob", "webkit-extension"]
    /// Schemes that are never another app: a page's script, or a file on this device.
    static let neverOutside: Set<String> = ["javascript", "file"]
    /// Links Safari hands to their app at a tap without asking.
    static let contactSchemes: Set<String> = ["tel", "mailto", "sms"]

    /// What committing a link preview should do. Web pages stay in Aux; a held-and-committed link to another app
    /// (contacts, Maps, FaceTime, the App Store, Slack, an authenticator) opens that app, since the person chose it.
    static func contextMenuCommit(for link: URL?) -> LinkCommitAction? {
        guard let link, let scheme = link.scheme?.lowercased() else { return nil }
        if ["http", "https"].contains(scheme) { return .openInTab(link) }
        if pageSchemes.contains(scheme) || neverOutside.contains(scheme) { return nil }
        return .openExternally(link)
    }

    enum OutsideLink: Equatable {
        /// Open it in its app now.
        case open
        /// Ask "Open in another app?" first.
        case ask
        /// Leave it: nobody asked for it, or the agent is driving.
        case ignore
    }

    /// How a navigation to another app's scheme is handled. Contact links open at a tap, as in Safari. Any other app
    /// opens after the person says yes, whether they tapped the link or the page handed off (a bank or sign-in
    /// redirect). A subframe that wasn't tapped and any run the agent drives never leave Aux.
    static func outsideLink(_ url: URL, tapped: Bool, mainFrame: Bool, agentDriving: Bool) -> OutsideLink {
        let scheme = url.scheme?.lowercased() ?? ""
        guard !neverOutside.contains(scheme) else { return .ignore }
        // A tapped phone, email or text link opens, the agent's taps included, as in 709.
        if contactSchemes.contains(scheme) { return tapped && mainFrame ? .open : .ignore }
        guard !agentDriving, tapped || mainFrame else { return .ignore }
        return .ask
    }

    /// Whether a tapped link to another site should stay in Aux instead of opening the site's app (a universal link).
    /// The site's own choice wins; otherwise links open in apps, as in Safari. The agent's clicks always stay.
    static func keepsInAux(_ destination: SiteSettings, agentDriving: Bool) -> Bool {
        agentDriving || destination.openInApps == false
    }

    struct Callbacks {
        var createWindow: (URL, WKWebViewConfiguration) -> WKWebView? = { _, _ in nil }
        var closeWindow: () -> Void = {}
        var didVisit: (URL, String) -> Void = { _, _ in }
        var didChangeTitle: (String, URL?) -> Void = { _, _ in }
        var pinchSummarize: () -> Void = {}
        var siteSettings: (String) -> SiteSettings = { _ in SiteSettings() }
        var pinchEnabled: () -> Bool = { true }
        var collapseEnabled: () -> Bool = { true }
        var darkPage: (String) -> Bool = { _ in false }
        var openLink: (URL, LinkOpening) -> Void = { _, _ in }
        /// While the agent drives the tab, page dialogs get WebKit's defaults instead of waiting on a person.
        var isAgentDriving: () -> Bool = { false }
    }

    @ObservationIgnored var callbacks = Callbacks()
    /// Notifies the model whenever WebKit updates the tab's URL, including SPA `pushState`/`replaceState` changes.
    @ObservationIgnored var onURLChange: ((URL) -> Void)?
    @ObservationIgnored let extensions: ExtensionStore
    @ObservationIgnored private(set) var webView: WKWebView?
    @ObservationIgnored private weak var extensionPageContext: WKWebExtensionContext?
    @ObservationIgnored private var observations: [NSKeyValueObservation] = []
    @ObservationIgnored private var barScroll = BrowserBarScroll()
    @ObservationIgnored private var pinchStep = 0
    @ObservationIgnored private var pendingURL: URL?
    @ObservationIgnored private var pendingNavigation: Task<Void, Never>?
    @ObservationIgnored private var scheduledTopSample: Task<Void, Never>?
    @ObservationIgnored private var backgroundLoad: UIBackgroundTaskIdentifier = .invalid
    @ObservationIgnored private var backgroundNavigation: WKNavigation?
    private var refreshNavigation: WKNavigation?
    var isPullRefreshing: Bool { refreshNavigation != nil }
    @ObservationIgnored private var finishedVisitURL: URL?
    /// Whether the page is being shown dark, which makes its own theme color the light one.
    @ObservationIgnored private var isDarkPage = false
    /// Main-frame navigations started and committed, so the agent can tell when an action loads a page.
    @ObservationIgnored private(set) var navigationsStarted = 0
    @ObservationIgnored private(set) var navigationsCommitted = 0
    /// Strictly monotonic token bumped on each committed navigation and teardown to drop stale async probes.
    @ObservationIgnored private var navigationGeneration = 0
    private static let controllerSessions = NSMapTable<WKUserContentController, NSHashTable<TabSession>>.weakToStrongObjects()
    @ObservationIgnored private var lastTermination: Date?
    /// Dialogs the page on screen has shown, and whether the person stopped them. Both start over with the next page.
    @ObservationIgnored private var dialogsShown = 0
    /// While the agent drives: its answer for the page's next dialog (`answer_dialog`), and the dialogs the page
    /// showed since the agent last looked, so the next page state says what was asked and answered.
    @ObservationIgnored var agentDialogAnswer: AgentDialogAnswer?
    @ObservationIgnored private(set) var agentDialogs: [AgentDialog] = []
    @ObservationIgnored private(set) var lastAgentDialog: AgentDialog?
    @ObservationIgnored private var dialogsBlocked = false
    /// The HTTP status of the page showing, so the agent can tell a block page from a real one.
    @ObservationIgnored private(set) var mainStatus: Int?

    init(tab: SavedTab, extensions: ExtensionStore = .shared) {
        self.extensions = extensions
        id = tab.id
        title = tab.title
        url = tab.url
        pendingURL = tab.url
        isPrivate = tab.isPrivate
        super.init()
    }

    var displayHost: String { OmniboxInput.displayHost(url) }

    func makeExtensionWebView(_ context: WKWebExtensionContext) -> WKWebView? {
        if extensionPageContext === context, let webView { return webView }
        guard let configuration = context.webViewConfiguration else { return nil }
        if webView != nil { tearDown() }
        extensionPageContext = context
        return makeWebView(configuration: configuration, loadsPendingRequest: true)
    }

    /// Creates the web view on first use so restored tabs cost nothing until opened.
    @discardableResult
    func makeWebView(configuration suppliedConfiguration: WKWebViewConfiguration? = nil, loadsPendingRequest: Bool = false) -> WKWebView {
        if let webView { return webView }
        let configuration = suppliedConfiguration ?? WKWebViewConfiguration()
        if suppliedConfiguration == nil {
            if isPrivate {
                configuration.websiteDataStore = PrivateBrowsing.store
            } else {
                configuration.websiteDataStore = .default()
                configuration.webExtensionController = extensions.controller
            }
        }
        configuration.applicationNameForUserAgent = BrowserIdentity.applicationName
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = .audio
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.preferences.isElementFullscreenEnabled = true
        configuration.dataDetectorTypes = [.phoneNumber, .link]
        PageActivity.install(in: configuration.userContentController)
        AgentFrames.install(in: configuration.userContentController)

        let view = WKWebView(frame: .zero, configuration: configuration)
        view.allowsBackForwardNavigationGestures = true
        view.allowsLinkPreview = true
        view.isFindInteractionEnabled = true
        #if DEBUG
        view.isInspectable = true
        #endif
        view.navigationDelegate = self
        view.uiDelegate = self
        view.scrollView.delegate = self
        view.backgroundColor = .clear
        view.isOpaque = false

        let pinch = UIPinchGestureRecognizer(target: self, action: #selector(handlePinch(_:)))
        pinch.delegate = self
        view.addGestureRecognizer(pinch)

        let refresh = UIRefreshControl()
        refresh.addTarget(self, action: #selector(handleRefresh(_:)), for: .valueChanged)
        // Short pages need to be pullable too, even when their contents fit the viewport.
        view.scrollView.alwaysBounceVertical = true
        view.scrollView.refreshControl = refresh

        observe(view)
        webView = view
        registerSession(for: configuration.userContentController)
        extensions.didOpen(self)
        if let pendingURL {
            preparePage(view, for: pendingURL)
            // WebKit loads a popup's original request itself, including POST data
            // and its relationship to window.opener. Never replace it with a GET.
            if suppliedConfiguration == nil || loadsPendingRequest { beginNavigation(to: pendingURL, in: view) }
            self.pendingURL = nil
        }
        return view
    }

    func load(_ url: URL) {
        self.url = url
        loadError = nil
        guard let webView else {
            pendingURL = url
            return
        }
        preparePage(webView, for: url)
        beginNavigation(to: url, in: webView)
    }

    private func beginNavigation(to url: URL, in view: WKWebView) {
        pendingNavigation?.cancel()
        guard !isPrivate, extensions.navigationNeedsExtensions else {
            pendingNavigation = nil
            view.load(URLRequest(url: url))
            return
        }
        isLoading = true
        pendingNavigation = Task { [weak self, weak view, extensions] in
            await extensions.load()
            guard !Task.isCancelled, let self, let view, self.webView === view else { return }
            pendingNavigation = nil
            if view.load(URLRequest(url: url)) == nil { isLoading = false }
        }
    }

    /// True when `loadError` failed on a navigation away from a still-loaded page behind the error overlay.
    var canDismissLoadErrorToCurrentPage: Bool {
        guard let error = loadError, let loaded = webView?.url, error.url != nil else { return false }
        return loaded != error.url
    }

    var canGoBackFromLoadError: Bool {
        canDismissLoadErrorToCurrentPage || canGoBack
    }

    func goBack() {
        if canDismissLoadErrorToCurrentPage, let loaded = webView?.url {
            url = loaded
            onURLChange?(loaded)
            withAnimation(Motion.snappy) { loadError = nil }
            return
        }
        loadError = nil
        webView?.goBack()
    }
    func goForward() { webView?.goForward() }

    func reload() {
        _ = reloadPage()
    }

    private func reloadPage() -> WKNavigation? {
        loadError = nil
        guard let webView else { return nil }
        if let url {
            if webView.url == nil {
                load(url)
                return nil
            }
            preparePage(webView, for: url)
        }
        return webView.reload()
    }

    func reloadFromOrigin() {
        guard let webView, let url else { return }
        preparePage(webView, for: url)
        webView.reloadFromOrigin()
    }

    private func preparePage(_ view: WKWebView, for url: URL) {
        ContentBlocker.shared.apply(to: view, settings: callbacks.siteSettings(OmniboxInput.displayHost(url)))
        prepareAppearance(of: view, for: url)
        prepareIdentity(of: view, for: url)
        prepareZoom(of: view, for: url)
    }

    func readerArticle() async -> ReaderArticle? {
        guard let webView,
              let raw = try? await webView.evaluateJavaScript(ReaderMode.extractionScript, in: nil, contentWorld: .defaultClient) as? String
        else { return nil }
        return try? JSONDecoder().decode(ReaderArticle.self, from: Data(raw.utf8))
    }

    private func probeReader(in webView: WKWebView) {
        let generation = navigationGeneration
        Task {
            let available = (try? await webView.evaluateJavaScript(ReaderMode.probeScript, in: nil, contentWorld: .defaultClient) as? Bool) ?? false
            guard webView === self.webView, navigationGeneration == generation else { return }
            if available != readerAvailable { withAnimation(Motion.snappy) { readerAvailable = available } }
        }
    }

    /// Loads the page that failed, or reloads the one showing.
    func retry() {
        if let failed = loadError?.url {
            load(failed)
        } else {
            reload()
        }
    }

    /// Applies the site's Text Size to the open page.
    func applyZoom() {
        guard let webView, let url else { return }
        prepareZoom(of: webView, for: url)
    }

    private func prepareZoom(of webView: WKWebView, for url: URL) {
        let zoom = callbacks.siteSettings(OmniboxInput.displayHost(url)).pageZoom ?? 1
        if webView.pageZoom != zoom { webView.pageZoom = zoom }
    }

    func printPage() {
        guard let webView else { return }
        let info = UIPrintInfo(dictionary: nil)
        info.jobName = title
        info.outputType = .general
        let controller = UIPrintInteractionController.shared
        controller.printInfo = info
        controller.printFormatter = webView.viewPrintFormatter()
        controller.present(animated: true)
    }

    /// The whole page as one PDF, written to a temporary file named after the page.
    func exportPDF() async -> URL? {
        guard let webView, let data = try? await webView.pdf() else { return nil }
        let name = title.isEmpty ? displayHost : title
        let directory = URL.temporaryDirectory.appending(path: UUID().uuidString)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let url = DownloadManager.availableURL(for: "\(name.prefix(80)).pdf", in: directory)
        do {
            try data.write(to: url, options: .atomic)
            return url
        } catch {
            return nil
        }
    }

    private func prepareIdentity(of webView: WKWebView, for url: URL) {
        let settings = callbacks.siteSettings(OmniboxInput.displayHost(url))
        let desktop = settings.desktopSite || UIDevice.current.userInterfaceIdiom == .pad
        webView.customUserAgent = desktop ? BrowserIdentity.desktopUserAgent : nil
    }

    func stop() {
        if let pendingNavigation {
            pendingNavigation.cancel()
            self.pendingNavigation = nil
            isLoading = false
        }
        endRefreshing()
        webView?.stopLoading()
        endBackgroundLoad()
    }

    /// Shows the open page light or dark as its site's setting now says, without reloading.
    func applyAppearance() {
        guard let webView, let url else { return }
        let wasDark = isDarkPage
        prepareAppearance(of: webView, for: url)
        guard isDarkPage != wasDark else { return }
        Task {
            _ = try? await webView.evaluateJavaScript(isDarkPage ? DarkPage.script : DarkPage.stopScript)
            updatePageColor(from: webView)
            sampleTopColor()
        }
    }

    /// Sets up dark or light for the next page load: the color scheme sites see, and the
    /// inverting script for sites that have no dark theme.
    private func prepareAppearance(of webView: WKWebView, for url: URL) {
        let dark = callbacks.darkPage(OmniboxInput.displayHost(url))
        isDarkPage = dark
        webView.overrideUserInterfaceStyle = dark ? .dark : .unspecified
        let controller = webView.configuration.userContentController
        // Popups share their opener's WKUserContentController; never wipe or mutate shared user scripts.
        guard !sharesUserContentController(controller) else { return }
        let installed = controller.userScripts.contains { $0.source == DarkPage.script }
        guard dark != installed else { return }
        let otherScripts = controller.userScripts.filter { $0.source != DarkPage.script }
        controller.removeAllUserScripts()
        for script in otherScripts { controller.addUserScript(script) }
        if dark { controller.addUserScript(DarkPage.userScript) }
    }

    private func registerSession(for controller: WKUserContentController) {
        let table = Self.controllerSessions.object(forKey: controller) ?? {
            let created = NSHashTable<TabSession>.weakObjects()
            Self.controllerSessions.setObject(created, forKey: controller)
            return created
        }()
        table.add(self)
    }

    private func unregisterSession(from controller: WKUserContentController) {
        Self.controllerSessions.object(forKey: controller)?.remove(self)
    }

    private func sharesUserContentController(_ controller: WKUserContentController) -> Bool {
        guard let sessions = Self.controllerSessions.object(forKey: controller) else { return false }
        return sessions.allObjects.contains { $0 !== self }
    }

    private func applySharedDarkPageIfNeeded(in webView: WKWebView) {
        guard sharesUserContentController(webView.configuration.userContentController) else { return }
        let script = isDarkPage ? DarkPage.script : DarkPage.stopScript
        let generation = navigationGeneration
        Task {
            _ = try? await webView.evaluateJavaScript(script)
            guard webView === self.webView, navigationGeneration == generation else { return }
            updatePageColor(from: webView)
            sampleTopColor()
        }
    }

    func findOnPage() {
        webView?.findInteraction?.presentFindNavigator(showingReplace: false)
    }

    /// Pictures the page for its tab card. `leaving`: the tab is about to go off screen, so the picture is what's on
    /// screen now. Waiting for the next screen update there pictured a web view already gone from the window, an empty
    /// image that came out as a solid card in the page's color, black on a dark site.
    func captureSnapshot(leaving: Bool = false) async {
        guard let webView, webView.window != nil, webView.bounds.width > 0 else { return }
        // Skip the strip under the status bar, which the page doesn't draw.
        let top = webView.safeAreaInsets.top
        let configuration = WKSnapshotConfiguration()
        configuration.rect = CGRect(x: 0, y: top, width: webView.bounds.width, height: webView.bounds.height - top)
        configuration.afterScreenUpdates = !leaving
        guard let raw = try? await webView.takeSnapshot(configuration: configuration) else { return }
        // A page that left the screen while it was pictured drew nothing; the card keeps the picture it had.
        guard leaving || webView.window != nil else { return }
        // The web view is transparent, so flatten onto the page color or the JPEG turns the gaps black.
        let backdrop = topColor.map { UIColor(Color($0)) } ?? themeColor.map(UIColor.init) ?? .white
        let format = UIGraphicsImageRendererFormat(for: raw.traitCollection)
        format.opaque = true
        let image = UIGraphicsImageRenderer(size: raw.size, format: format).image { context in
            backdrop.setFill()
            context.fill(CGRect(origin: .zero, size: raw.size))
            raw.draw(at: .zero)
        }
        snapshot = image
        let id = id
        if !isPrivate, let data = image.jpegData(compressionQuality: 0.72) {
            Task.detached(priority: .utility) { SnapshotCache.store(data, for: id) }
        }
    }

    /// The page as the agent sees it.
    func pageContext() async -> PageContext? {
        guard let webView, let url else { return nil }
        guard let raw = try? await webView.evaluateJavaScript(AuxPrompts.pageExtractionScript) as? String,
              let page = try? ExtractedPage(json: raw)
        else {
            return PageContext(url: url, title: title, text: "")
        }
        let selection = page.selection?.trimmingCharacters(in: .whitespacesAndNewlines)
        return PageContext(url: url, title: page.title.isEmpty ? title : page.title, text: page.text, selection: selection?.isEmpty == false ? selection : nil)
    }

    func tearDown() {
        navigationGeneration += 1
        scheduledTopSample?.cancel()
        scheduledTopSample = nil
        pendingNavigation?.cancel()
        pendingNavigation = nil
        pendingURL = url
        endRefreshing()
        endBackgroundLoad()
        observations.removeAll()
        if let webView {
            unregisterSession(from: webView.configuration.userContentController)
            webView.stopLoading()
            webView.navigationDelegate = nil
            webView.uiDelegate = nil
            webView.scrollView.delegate = nil
            webView.removeFromSuperview()
        }
        webView = nil
        extensionPageContext = nil
    }

    private func endBackgroundLoad() {
        guard backgroundLoad != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundLoad)
        backgroundLoad = .invalid
        backgroundNavigation = nil
    }

    private func observe(_ view: WKWebView) {
        observations = [
            view.observe(\.estimatedProgress, options: [.new]) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.progress = view.estimatedProgress }
            },
            view.observe(\.isLoading, options: [.new]) { [weak self] view, _ in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.isLoading = view.isLoading
                    // A policy cancellation or a download can go idle without a page finish.
                    if !view.isLoading, self.webView === view { self.endRefreshing() }
                    self.extensions.didChange(.loading, in: self)
                }
            },
            view.observe(\.title, options: [.new]) { [weak self] view, _ in
                MainActor.assumeIsolated {
                    guard let self, let title = view.title, !title.isEmpty else { return }
                    self.title = title
                    let visitedURL = self.finishedVisitURL == view.url ? self.finishedVisitURL : nil
                    self.callbacks.didChangeTitle(title, visitedURL)
                    self.extensions.didChange(.title, in: self)
                }
            },
            view.observe(\.url, options: [.new]) { [weak self] view, _ in
                MainActor.assumeIsolated {
                    guard let self, let url = view.url else { return }
                    self.url = url
                    self.onURLChange?(url)
                    self.extensions.didChange(.URL, in: self)
                }
            },
            view.observe(\.canGoBack, options: [.new]) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.canGoBack = view.canGoBack }
            },
            view.observe(\.canGoForward, options: [.new]) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.canGoForward = view.canGoForward }
            },
            view.observe(\.hasOnlySecureContent, options: [.new]) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.isSecure = view.hasOnlySecureContent }
            },
            view.observe(\.themeColor, options: [.new]) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.updatePageColor(from: view) }
            },
            view.observe(\.underPageBackgroundColor, options: [.new]) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.updatePageColor(from: view) }
            },
        ]
    }

    /// The page's own background. The web view is transparent so the Space shows while loading,
    /// which makes WebKit's `underPageBackgroundColor` clear, so ask the page instead.
    private static let pageColorScript = """
    (() => {
      \(DarkPage.colorFilterScript)
      for (const el of [document.body, document.documentElement]) {
        if (!el) continue;
        const rgba = auxShown(getComputedStyle(el).backgroundColor);
        if (rgba[3] > 0.5) return rgba;
      }
      return auxShown('white');
    })()
    """

    private func updatePageColor(from view: WKWebView) {
        if !isDarkPage, let theme = view.themeColor, applyPageColor(theme, in: view) { return }
        let generation = navigationGeneration
        Task {
            guard let rgba = try? await view.evaluateJavaScript(Self.pageColorScript) as? [Double],
                  rgba.count == 4,
                  view === self.webView,
                  navigationGeneration == generation else { return }
            _ = applyPageColor(UIColor(red: rgba[0], green: rgba[1], blue: rgba[2], alpha: rgba[3]), in: view)
        }
    }

    /// The background of the element showing at the top edge, walking up past transparent ones.
    private static let topColorScript = """
    (() => {
      \(DarkPage.colorFilterScript)
      const clear = c => !c || c === 'transparent' || /rgba\\(.*,\\s*0\\)$/.test(c);
      const width = document.documentElement.clientWidth;
      let el = document.elementFromPoint(width / 2, 1);
      while (el) {
        const bounds = el.getBoundingClientRect();
        const c = getComputedStyle(el).backgroundColor;
        if (bounds.left <= 1 && bounds.right >= width - 1 && !clear(c)) {
          const rgba = auxShown(c);
          if (rgba[3] > 0.5) return rgba;
        }
        el = el.parentElement;
      }
      return [];
    })()
    """

    func sampleTopColor() {
        guard let webView else { return }
        scheduledTopSample?.cancel()
        scheduledTopSample = nil
        let generation = navigationGeneration
        Task {
            guard let rgba = try? await webView.evaluateJavaScript(Self.topColorScript) as? [Double],
                  webView === self.webView, navigationGeneration == generation else { return }
            topColor = rgba.count == 4 ? RGBColor(red: rgba[0], green: rgba[1], blue: rgba[2]) : nil
        }
    }

    @discardableResult
    private func applyPageColor(_ raw: UIColor, in view: WKWebView) -> Bool {
        guard let srgb = CGColorSpace(name: CGColorSpace.sRGB),
              let cg = raw.resolvedColor(with: view.traitCollection).cgColor.converted(to: srgb, intent: .defaultIntent, options: nil),
              let c = cg.components, c.count >= 3, cg.alpha > 0.5
        else { return false }
        let color = UIColor(cgColor: cg)
        let light = RGBColor(red: c[0], green: c[1], blue: c[2]).contrastingInk != .white
        if light != pageIsLight {
            view.scrollView.refreshControl?.tintColor = (light ? UIColor.black : .white).withAlphaComponent(0.8)
            view.scrollView.indicatorStyle = light ? .black : .white
            withAnimation(Motion.snappy) { pageIsLight = light }
        }
        themeColor = Color(uiColor: color.withAlphaComponent(1))
        return true
    }

    @objc private func handleRefresh(_ control: UIRefreshControl) {
        guard let webView, control === webView.scrollView.refreshControl, webView.url != nil else {
            return control.endRefreshing()
        }
        guard refreshNavigation == nil else { return }
        guard let navigation = reloadPage() else { return control.endRefreshing() }
        refreshNavigation = navigation
        Haptics.tap()
    }

    private func endRefreshing() {
        guard refreshNavigation != nil else { return }
        refreshNavigation = nil
        webView?.scrollView.refreshControl?.endRefreshing()
    }

    // A cancelled load can report its failure after the next pull has begun.
    private func finishNavigation(_ navigation: WKNavigation?) {
        if backgroundNavigation === navigation { endBackgroundLoad() }
        if refreshNavigation === navigation { endRefreshing() }
    }

    @objc private func handlePinch(_ recognizer: UIPinchGestureRecognizer) {
        guard callbacks.pinchEnabled(), let scrollView = webView?.scrollView else { return }
        let atMinimum = scrollView.zoomScale <= scrollView.minimumZoomScale + 0.01
        switch recognizer.state {
        case .changed where atMinimum && recognizer.scale < 1:
            let progress = min(max((1 - recognizer.scale) / 0.42, 0), 1)
            pinchProgress = progress
            let step = Int(progress * 4)
            if step != pinchStep {
                if step > pinchStep { Haptics.threshold(0.3 + CGFloat(step) * 0.15) }
                pinchStep = step
            }
        case .ended:
            if pinchProgress >= 1 {
                Haptics.summon()
                callbacks.pinchSummarize()
            }
            fallthrough
        case .cancelled, .failed:
            pinchStep = 0
            withAnimation(Motion.bouncy) { pinchProgress = 0 }
        default:
            break
        }
    }
}

extension TabSession: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, preferences: WKWebpagePreferences) async -> (WKNavigationActionPolicy, WKWebpagePreferences) {
        guard let url = navigationAction.request.url else { return (.cancel, preferences) }
        if navigationAction.shouldPerformDownload { return (.download, preferences) }
        if self.url?.scheme?.lowercased() == ExtensionStore.pageScheme,
           let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
           navigationAction.targetFrame?.isMainFrame == true {
            callbacks.openLink(url, .newTab)
            return (.cancel, preferences)
        }
        if let scheme = url.scheme?.lowercased(), !Self.pageSchemes.contains(scheme) {
            // WebKit can't show another app's link; Aux hands it over itself (see `outsideLink`).
            switch Self.outsideLink(url, tapped: navigationAction.navigationType == .linkActivated,
                                    mainFrame: navigationAction.targetFrame?.isMainFrame ?? true, agentDriving: callbacks.isAgentDriving()) {
            case .open:
                _ = await UIApplication.shared.open(url)
            case .ask:
                if takesDialog(), await PageDialogs.openInApp(url, in: webView, block: dialogBlock) {
                    _ = await UIApplication.shared.open(url)
                }
            case .ignore:
                break
            }
            return (.cancel, preferences)
        }
        if navigationAction.targetFrame?.isMainFrame ?? true {
            let settings = callbacks.siteSettings(OmniboxInput.displayHost(url))
            ContentBlocker.shared.apply(to: webView, settings: settings)
            prepareAppearance(of: webView, for: url)
            prepareIdentity(of: webView, for: url)
            prepareZoom(of: webView, for: url)
            // .recommended is the mobile site on iPhone and the desktop site on iPad.
            preferences.preferredContentMode = settings.desktopSite ? .desktop : .recommended
        }
        if ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
           navigationAction.navigationType == .linkActivated,
           navigationAction.targetFrame?.isMainFrame == true,
           webView.url?.host()?.lowercased() != url.host()?.lowercased(),
           Self.keepsInAux(callbacks.siteSettings(OmniboxInput.displayHost(url)), agentDriving: callbacks.isAgentDriving()) {
            // Loading the request again from Aux skips the universal link, so the site stays in this tab.
            webView.load(navigationAction.request)
            return (.cancel, preferences)
        }
        return (.allow, preferences)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        if let http = navigationResponse.response as? HTTPURLResponse,
           http.value(forHTTPHeaderField: "Content-Disposition")?.lowercased().hasPrefix("attachment") == true {
            return .download
        }
        if navigationResponse.isForMainFrame, !navigationResponse.canShowMIMEType { return .download }
        if navigationResponse.isForMainFrame { mainStatus = (navigationResponse.response as? HTTPURLResponse)?.statusCode }
        return .allow
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = DownloadManager.shared
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = DownloadManager.shared
    }

    func webView(_ webView: WKWebView, respondTo challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        guard PageDialogs.isPasswordChallenge(challenge) else {
            return (.performDefaultHandling, nil)
        }
        guard challenge.previousFailureCount < 3, takesDialog(),
              let credential = await PageDialogs.credential(for: challenge, in: webView, block: dialogBlock)
        else {
            return (.cancelAuthenticationChallenge, nil)
        }
        return (.useCredential, credential)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        if refreshNavigation !== navigation { endRefreshing() }
        navigationsStarted += 1
        backgroundNavigation = navigation
        if backgroundLoad == .invalid, UIApplication.shared.applicationState == .active {
            backgroundLoad = UIApplication.shared.beginBackgroundTask(withName: "Load browser page") { [weak self] in
                MainActor.assumeIsolated { self?.endBackgroundLoad() }
            }
        }
        isChromeCollapsed = false
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        navigationsCommitted = navigationsStarted
        navigationGeneration += 1
        finishedVisitURL = nil
        dialogsShown = 0
        dialogsBlocked = false
        loadError = nil
        AgentFrames.shared.reset(webView)
        readerAvailable = false
        topColor = nil
        applySharedDarkPageIfNeeded(in: webView)
        updatePageColor(from: webView)
        sampleTopColor()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        finishNavigation(navigation)
        guard let url = webView.url else { return }
        finishedVisitURL = url
        callbacks.didVisit(url, webView.title ?? "")
        applySharedDarkPageIfNeeded(in: webView)
        probeReader(in: webView)
        updatePageColor(from: webView)
        sampleTopColor()
        Task { await captureSnapshot() }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        finishNavigation(navigation)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        finishNavigation(navigation)
        guard PageLoadError.shouldShow(error) else { return }
        withAnimation(Motion.snappy) { loadError = PageLoadError(error, url: url) }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        endRefreshing()
        // One reload brings a page back after iOS takes its memory. A page that goes again straight away would loop,
        // so it says so and leaves Try Again to the person.
        let again = lastTermination.map { $0.timeIntervalSinceNow > -20 } ?? false
        lastTermination = .now
        guard again else {
            webView.reload()
            return
        }
        withAnimation(Motion.snappy) { loadError = .stopped(url) }
    }
}

/// Where a link from a page's menu opens: a new tab, one behind this, or a private one.
enum LinkOpening {
    case newTab, background, privateTab
}

/// A page dialog the agent's run met, and how it was answered.
struct AgentDialog: Equatable {
    enum Kind: String { case alert, confirm, prompt }
    let kind: Kind
    let message: String
    let accepted: Bool
    /// The agent chose the answer with `answer_dialog`; otherwise Aux answered Cancel (OK for an alert).
    let byAgent: Bool
}

/// What the agent wants the page's next dialog answered with.
struct AgentDialogAnswer: Equatable {
    var accept: Bool
    var text: String?
}

extension TabSession: WKUIDelegate {
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let url = navigationAction.request.url, let scheme = url.scheme?.lowercased() else { return nil }
        // Pages, blank windows a script fills, and a page's own blob: or data: documents (a generated PDF or receipt)
        // open in a tab; another app's link goes through the same ask as a link in the page.
        if ["http", "https", "about", "blob", "data"].contains(scheme) { return callbacks.createWindow(url, configuration) }
        if !Self.pageSchemes.contains(scheme) {
            Task { [weak self] in
                guard let self else { return }
                switch Self.outsideLink(url, tapped: navigationAction.navigationType == .linkActivated, mainFrame: true, agentDriving: self.callbacks.isAgentDriving()) {
                case .open: _ = await UIApplication.shared.open(url)
                case .ask: if self.takesDialog(), await PageDialogs.openInApp(url, in: webView, block: self.dialogBlock) { _ = await UIApplication.shared.open(url) }
                case .ignore: break
                }
            }
        }
        return nil
    }

    func webViewDidClose(_ webView: WKWebView) {
        callbacks.closeWindow()
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        if callbacks.isAgentDriving() { _ = answerForAgent(.alert, message); return }
        guard takesDialog() else { return }
        await PageDialogs.alert(message, from: frame, in: webView, block: dialogBlock)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        if callbacks.isAgentDriving() { return answerForAgent(.confirm, message).accepted }
        guard takesDialog() else { return false }
        return await PageDialogs.confirm(message, from: frame, in: webView, block: dialogBlock)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo) async -> String? {
        if callbacks.isAgentDriving() {
            let answer = answerForAgent(.prompt, prompt)
            return answer.accepted ? answer.text ?? defaultText ?? "" : nil
        }
        guard takesDialog() else { return nil }
        return await PageDialogs.prompt(prompt, defaultText: defaultText, from: frame, in: webView, block: dialogBlock)
    }

    /// A dialog while the agent drives: answered with what the agent set (`answer_dialog`), else Cancel, and noted
    /// for its next page state. The page waits for no one, so a run never stalls on a dialog.
    private func answerForAgent(_ kind: AgentDialog.Kind, _ message: String) -> (accepted: Bool, text: String?) {
        let set = agentDialogAnswer
        agentDialogAnswer = nil
        let accepted = kind == .alert || set?.accept == true
        let dialog = AgentDialog(kind: kind, message: String(message.prefix(2_000)), accepted: accepted, byAgent: set != nil)
        agentDialogs.append(dialog)
        lastAgentDialog = dialog
        return (accepted, set?.text)
    }

    /// The dialogs since the agent last looked, for its page state.
    func takeAgentDialogs() -> [AgentDialog] {
        defer { agentDialogs = [] }
        return agentDialogs
    }

    /// Clears queued agent dialog answers and history when an agent run releases ownership of this tab.
    func clearAgentDialogState() {
        agentDialogAnswer = nil
        agentDialogs = []
        lastAgentDialog = nil
    }

    /// Counts a dialog the page is about to show; false while the agent drives or once the person stopped them.
    private func takesDialog() -> Bool {
        guard !callbacks.isAgentDriving(), !dialogsBlocked else { return false }
        dialogsShown += 1
        return true
    }

    /// From a page's third dialog on, each offers to stop them, so a page that asks in a loop can't hold the app.
    private var dialogBlock: (() -> Void)? {
        dialogsShown > 2 ? { [weak self] in self?.dialogsBlocked = true } : nil
    }

    /// Adds Open in New Tab, Open in Background and, from a regular tab, Open in Private Tab ahead of WebKit's own
    /// link actions. A private tab's links open private either way.
    func webView(_ webView: WKWebView, contextMenuConfigurationFor elementInfo: WKContextMenuElementInfo) async -> UIContextMenuConfiguration? {
        let link = elementInfo.linkURL.flatMap { ["http", "https"].contains($0.scheme?.lowercased() ?? "") ? $0 : nil }
        let isPrivate = isPrivate
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] suggested in
            guard let link else { return UIMenu(children: suggested) }
            var actions = [
                UIAction(title: isPrivate ? "Open in New Private Tab" : "Open in New Tab", image: UIImage(systemName: "plus.square.on.square")) { _ in
                    self?.callbacks.openLink(link, .newTab)
                },
                UIAction(title: "Open in Background", image: UIImage(systemName: "square.on.square")) { _ in
                    self?.callbacks.openLink(link, .background)
                },
            ]
            if !isPrivate {
                actions.append(UIAction(title: "Open in Private Tab", image: UIImage(systemName: "eye.slash")) { _ in
                    self?.callbacks.openLink(link, .privateTab)
                })
            }
            return UIMenu(children: [UIMenu(options: .displayInline, children: actions)] + suggested)
        }
    }

    func webView(_ webView: WKWebView, contextMenuForElement elementInfo: WKContextMenuElementInfo, willCommitWithAnimator animator: any UIContextMenuInteractionCommitAnimating) {
        guard let action = TabSession.contextMenuCommit(for: elementInfo.linkURL) else { return }
        animator.addCompletion { [weak self] in
            switch action {
            case .openInTab(let link):
                self?.load(link)
            case .openExternally(let link):
                Task { _ = await UIApplication.shared.open(link) }
            }
        }
    }
}

extension TabSession: UIScrollViewDelegate {
    func scrollViewDidChangeAdjustedContentInset(_ scrollView: UIScrollView) {
        // A viewport-fit=cover site draws its own top safe area. An ordinary site starts below it.
        let top = min(webView?.safeAreaInsets.top ?? 0, max(0, scrollView.adjustedContentInset.top))
        statusBarHeight = top
        // On iPad, desktop sites frequently place `position: fixed; top: 0` headers at the viewport top;
        // declaring the status-bar band as obscured keeps those headers below the status bar on ordinary pages.
        if UIDevice.current.userInterfaceIdiom == .pad, let webView, webView.obscuredContentInsets.top != top {
            var insets = webView.obscuredContentInsets
            insets.top = top
            webView.obscuredContentInsets = insets
        }
    }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        barScroll.begin(at: scrollView.contentOffset.y + scrollView.adjustedContentInset.top)
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        if scheduledTopSample == nil {
            scheduledTopSample = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(250))
                guard !Task.isCancelled else { return }
                self?.sampleTopColor()
            }
        }
        guard scrollView.isDragging || scrollView.isDecelerating,
              !scrollView.isZooming, !isPullRefreshing, callbacks.collapseEnabled() else { return }
        let inset = scrollView.adjustedContentInset.top
        let travel = scrollView.contentSize.height + inset - scrollView.bounds.height
        let collapsed = barScroll.collapsed(after: scrollView.contentOffset.y + inset,
                                            travel: travel, wasCollapsed: isChromeCollapsed)
        if isChromeCollapsed != collapsed { isChromeCollapsed = collapsed }
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
        sampleTopColor()
    }

    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate { sampleTopColor() }
    }

    func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
        isChromeCollapsed = false
        return true
    }
}

extension TabSession: UIGestureRecognizerDelegate {
    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        true
    }
}
