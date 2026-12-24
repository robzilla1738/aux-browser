import AuxCore
import QuickLook
import SwiftUI
import WebKit

struct BrowserScreen: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var bottomChromeHeight: CGFloat?
    @State private var statusRow: StatusRow?

    var body: some View {
        let currentID = model.presentedTabID ?? model.lastPresentedTabID
        if let currentID, let tab = model.tab(currentID) {
            let session = model.session(for: tab)
            let currentURL = session.url ?? tab.url
            // A private page draws in the Space's light or dark, as it would in a regular tab; only the bar around it wears
            // the private look, over any page, so it's never taken for a regular one.
            let pageBase = tab.isPrivate ? model.palette(for: model.activeSpace) : palette
            let page = currentURL == nil || session.loadError != nil ? palette : pageBase.over(lightPage: session.pageIsLight)
            let chrome = tab.isPrivate ? palette : page
            // The status bar sits on the page's top band, which can be dark over a light page, like a site's dark header.
            let pageTopColor = session.loadError == nil ? session.topColor : nil
            let statusBarFill = pageTopColor.map { Color($0) } ?? session.themeColor ?? palette.background
            let statusIsDark = pageTopColor.map { $0.contrastingInk == .white } ?? page.isDark
            let isPad = UIDevice.current.userInterfaceIdiom == .pad
            // The agent's controls replace the bar and stay at the bottom, near its glow.
            let barRow = model.agent.drivingTabID == tab.id ? nil : statusRow
            let startsBelowStatusBar = isPad || statusRow != nil
            let contentSafeEdges: Edge.Set = if currentURL == nil {
                []
            } else if startsBelowStatusBar {
                // On iPad, desktop sites place `position: fixed; top: 0` navbars (often with `viewport-fit=cover`)
                // at the viewport's top edge; keep the web view below the iPadOS status bar while tinting that band.
                // The same goes for a status row that holds the browser bar.
                [.bottom, .horizontal]
            } else {
                .all
            }
            ZStack(alignment: .bottom) {
                if currentURL == nil {
                    SpaceBackdrop(palette: palette, lit: true)
                } else {
                    (session.themeColor ?? palette.background)
                        .ignoresSafeArea()
                    if startsBelowStatusBar, session.loadError == nil {
                        GeometryReader { proxy in
                            statusBarFill
                                .frame(height: proxy.safeAreaInsets.top)
                                .ignoresSafeArea(edges: .top)
                        }
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                    }
                }

                content(tab: tab, session: session, startsBelowStatusBar: startsBelowStatusBar, barAtTop: barRow != nil)
                    .id(tab.id)
                    .accessibilityHidden(model.search != nil || model.sheet != nil)
                    .transition(.asymmetric(insertion: .opacity, removal: .opacity))
                    .overlay(alignment: .top) {
                        if !startsBelowStatusBar, currentURL != nil, session.loadError == nil, session.statusBarHeight > 0 {
                            statusBarFill
                                .frame(height: session.statusBarHeight)
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                        }
                    }
                    .clipShape(.rect(cornerRadius: session.pinchProgress * 44, style: .continuous))
                    .scaleEffect(1 - session.pinchProgress * 0.12)
                    // After the clip, so the page reaches under the glass bar (and the status bar on iPhone)
                    // instead of being cut off at the safe area.
                    .ignoresSafeArea(edges: contentSafeEdges)
                    .overlay {
                        if session.pinchProgress > 0.02 {
                            PinchHint(progress: session.pinchProgress)
                                .environment(\.palette, chrome)
                                .environment(\.colorScheme, chrome.colorScheme)
                        }
                    }

                if case .web = tab.kind, let error = session.loadError {
                    LoadErrorView(error: error, session: session)
                        .accessibilityHidden(model.search != nil || model.sheet != nil)
                        .environment(\.palette, palette)
                        .transition(.opacity)
                }

                if model.agent.drivingTabID == tab.id {
                    if model.agent.isRunning {
                        AgentGlow()
                            .transition(.opacity)
                    }
                    AgentDriveHUD()
                        .accessibilityHidden(model.search != nil || model.sheet != nil)
                        .frame(maxWidth: Layout.bar)
                        .padding(.horizontal, 14)
                        .padding(.bottom, 4)
                        .environment(\.palette, chrome)
                        .environment(\.colorScheme, chrome.colorScheme)
                        .ignoresSafeArea(.keyboard)
                        .motionTransition(.move(edge: .bottom).combined(with: .opacity))
                        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { bottomChromeHeight = $0 }
                } else {
                    VStack(spacing: 10) {
                        if barRow == nil, let url = session.url, ExtensionStore.isStorePage(url), !session.isChromeCollapsed {
                            StoreInstallButton(url: url)
                                .motionTransition(.scale(scale: 0.8, anchor: .bottom).combined(with: .opacity))
                        }
                        BrowserBar(tab: tab, session: session, atTop: barRow != nil)
                            .id(tab.id)
                            .padding(.top, barRow.map { 2 * $0.midline - $0.height } ?? 0)
                            .frame(height: barRow?.height)
                        if barRow != nil, let url = session.url, ExtensionStore.isStorePage(url) {
                            StoreInstallButton(url: url)
                                .motionTransition(.scale(scale: 0.8, anchor: .top).combined(with: .opacity))
                        }
                    }
                    .accessibilityHidden(model.search != nil || model.sheet != nil)
                    .animation(Motion.snappy, value: session.url.map(ExtensionStore.isStorePage) ?? false)
                        .frame(maxWidth: barRow == nil ? Layout.bar : .infinity)
                        .padding(.leading, barRow?.leading ?? 14)
                        .padding(.trailing, barRow?.trailing ?? 14)
                        .padding(.bottom, barRow == nil ? 4 : 0)
                        .environment(\.palette, chrome)
                        .environment(\.colorScheme, chrome.colorScheme)
                        .motionTransition(.move(edge: barRow == nil ? .bottom : .top).combined(with: .opacity))
                        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { bottomChromeHeight = $0 }
                        .frame(maxHeight: barRow == nil ? nil : .infinity, alignment: .top)
                        .ignoresSafeArea(.container, edges: barRow == nil ? [] : .top)
                }

                if let request = model.search {
                    SearchOverlay(request: request)
                        .id(request.id)
                        .accessibilityHidden(model.sheet != nil)
                        .environment(\.palette, palette)
                        .transition(.opacity)
                        .zIndex(2)
                }

                ToastHost(top: 8)
                    .environment(\.palette, chrome)
                    .environment(\.colorScheme, chrome.colorScheme)
                    .zIndex(3)
            }
            .onStatusRowChange { statusRow = $0 }
            .animation(Motion.snappy, value: currentID)
            .animation(Motion.glide, value: model.agent.drivingTabID == tab.id)
            .animation(.easeInOut(duration: 0.5), value: model.agent.isRunning)
            .environment(\.colorScheme, page.colorScheme)
            .alert(
                "Run This Link?",
                isPresented: Binding(
                    get: { model.presentedTabID != nil && model.outsideLink != nil },
                    set: { if !$0, model.presentedTabID != nil { model.outsideLink = nil } }
                ),
                presenting: model.outsideLink
            ) { link in
                Button("Run") { model.handle(link.url, from: .confirmed) }
                Button("Just Fill It In") { model.handle(link.url, from: .fillIn) }
                Button("Cancel", role: .cancel) {}
            } message: { link in
                Text("Another app or a web page opened Aux to do this:\n\(link.action)")
            }
            // Reserve the page's downward drag for WebKit's refresh control. The drive HUD replaces the
            // tab bar, so keep interactive dismissal available while driving.
            .interactiveDismissDisabled(!isPad && currentURL != nil && model.agent.drivingTabID != tab.id)
            .modifier(SheetHost(isActive: true))
            .quickLookPreview(Binding(get: { model.previewFile }, set: { model.previewFile = $0 }))
            .preferredColorScheme(statusIsDark ? .dark : .light)
            .tint(chrome.accentColor)
            .animation(Motion.snappy, value: page.isDark)
        } else {
            Color.clear.onAppear { dismiss() }
        }
    }

    @ViewBuilder
    private func content(tab: SavedTab, session: TabSession, startsBelowStatusBar: Bool, barAtTop: Bool) -> some View {
        let chromeHeight = barAtTop ? 0 : bottomChromeHeight ?? (session.isChromeCollapsed ? 30 : 54)
        let webSafeEdges: Edge.Set = startsBelowStatusBar ? [.bottom, .horizontal] : .all
        switch tab.kind {
        case .web:
            if let url = session.url ?? tab.url, url.scheme?.lowercased() == ExtensionStore.pageScheme {
                ExtensionTabHost(session: session, url: url, chromeHeight: chromeHeight, safeEdges: webSafeEdges)
            } else {
                WebViewHost(session: session, chromeHeight: chromeHeight)
                    .ignoresSafeArea(edges: webSafeEdges)
            }
        case .browse(let query):
            BrowsePage(tabID: tab.id, query: query)
        }
    }
}

private struct ExtensionTabHost: View {
    let session: TabSession
    let url: URL
    let chromeHeight: CGFloat
    var safeEdges: Edge.Set = .all
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var ready = false

    var body: some View {
        if let context = model.extensions.context(forPage: url) {
            WebViewHost(session: session, chromeHeight: chromeHeight, extensionContext: context)
                .ignoresSafeArea(edges: safeEdges)
        } else if ready {
            ContentUnavailableView("Extension Unavailable", systemImage: "puzzlepiece.extension", description: Text("Turn on this extension in Settings to reopen its page."))
                .foregroundStyle(palette.ink)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            LoadingSkeleton(.page)
                .accessibilityLabel("Loading extension")
                .task(id: url) {
                    await model.extensions.load()
                    ready = true
                }
        }
    }
}

/// Hosts a tab's long-lived WKWebView, full screen: the page's layout viewport is the whole display, under the status
/// bar and behind the floating bar, as in Safari. The bar's height is added to the bottom safe area, so a page's
/// `env(safe-area-inset-bottom)` clears it and an ordinary page's last line scrolls up above it. WebKit sets the scroll
/// view's inset adjustment itself from the page's `viewport-fit`: an ordinary page starts below the status bar, and a
/// `viewport-fit=cover` page draws under it and pads itself with `env()`.
struct WebViewHost: UIViewControllerRepresentable {
    let session: TabSession
    let chromeHeight: CGFloat
    var extensionContext: WKWebExtensionContext?

    func makeUIViewController(context: Context) -> BrowserWebViewController {
        let controller = BrowserWebViewController()
        controller.chromeHeight = chromeHeight
        attach(to: controller.view)
        return controller
    }

    func updateUIViewController(_ controller: BrowserWebViewController, context: Context) {
        attach(to: controller.view)
        controller.chromeHeight = chromeHeight
    }

    private func attach(to container: UIView) {
        let webView: WKWebView
        if let extensionContext {
            guard let view = session.makeExtensionWebView(extensionContext) else { return }
            webView = view
        } else {
            webView = session.makeWebView()
        }
        guard webView.superview !== container else { return }
        webView.removeFromSuperview()
        webView.frame = container.bounds
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        container.addSubview(webView)
    }
}

final class BrowserWebViewController: UIViewController {
    var chromeHeight: CGFloat = 0 {
        didSet { if additionalSafeAreaInsets.bottom != chromeHeight { additionalSafeAreaInsets.bottom = chromeHeight } }
    }

    override func loadView() {
        view = UIView()
        view.backgroundColor = .clear
    }
}

/// Grows with the pinch until it's ready to summarize.
private struct PinchHint: View {
    var progress: CGFloat
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(spacing: 12) {
            AgentOrb(look: model.agentIdentity.look, size: 44 + progress * 20, isWorking: progress >= 1)
            Text(progress >= 1 ? "Release to summarize" : "Pinch to summarize")
                .font(AuxFont.row)
                .foregroundStyle(palette.ink)
                .contentTransition(.opacity)
        }
        .padding(22)
        .glassEffect(.regular, in: .rect(cornerRadius: 28, style: .continuous))
        .scaleEffect(0.7 + progress * 0.3)
        .opacity(Double(min(progress * 2, 1)))
        .animation(Motion.bouncy, value: progress >= 1)
        .allowsHitTesting(false)
    }
}
