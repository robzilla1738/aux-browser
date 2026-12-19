import AuxCore
import SwiftUI
import WebKit

/// The page's article on its own: clean type, the Space's colors or a reading theme, no ads.
struct ReaderView: View {
    let tabID: UUID

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var article: ReaderArticle?
    @State private var failed = false
    @State private var progress: Double = 0
    @ScaledMetric(relativeTo: .body) private var bodySize: CGFloat = 17

    var body: some View {
        @Bindable var model = model
        let colors = ReaderMode.colors(for: model.settings.readerTheme, palette: palette)
        NavigationStack {
            Group {
                if let article {
                    let activeSession = session
                    ReaderWebView(
                        article: article,
                        colors: colors,
                        serif: model.settings.readerSerif,
                        textScale: bodySize / 17,
                        baseURL: activeSession?.url,
                        isPrivate: activeSession?.isPrivate ?? false,
                        siteSettings: activeSession.map { model.siteSettings(for: $0.displayHost) } ?? SiteSettings(),
                        zoom: model.settings.readerTextSize,
                        onLink: openLink,
                        onProgress: { progress = $0 }
                    )
                    .ignoresSafeArea(edges: .bottom)
                    .overlay(alignment: .top) {
                        GeometryReader { geometry in
                            Capsule()
                                .fill(Color(colors.accent))
                                .frame(width: max(0, geometry.size.width * progress), height: 2.5)
                        }
                        .frame(height: 2.5)
                        .opacity(progress > 0.005 ? 1 : 0)
                        .animation(.linear(duration: 0.1), value: progress)
                        .accessibilityHidden(true)
                    }
                    .transition(.opacity)
                } else if failed {
                    ContentUnavailableView("No Article Here", systemImage: "doc.plaintext", description: Text("Reader works on pages with a story or post to read."))
                } else {
                    VStack(alignment: .leading, spacing: 18) {
                        Capsule().fill(Color(colors.accent).opacity(0.15)).frame(width: 90, height: 22)
                        LoadingSkeleton(.lines, count: 2)
                        LoadingSkeleton(.lines, count: 6).padding(.top, 18)
                        Spacer()
                    }
                    .frame(maxWidth: 660)
                    .padding(.horizontal, 22)
                    .padding(.top, 24)
                    .frame(maxWidth: .infinity)
                }
            }
            .animation(Motion.glide, value: article)
            .background(Color(colors.background).ignoresSafeArea())
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Done", systemImage: "xmark") { dismiss() }
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if let url = session?.url {
                        ShareLink(item: url) { Image(systemName: "square.and.arrow.up") }
                    }
                    Menu {
                        ControlGroup {
                            Button("Smaller", systemImage: "textformat.size.smaller") { stepSize(-1) }
                            Button("\(Int((model.settings.readerTextSize * 100).rounded()))%") { model.settings.readerTextSize = 1 }
                            Button("Larger", systemImage: "textformat.size.larger") { stepSize(1) }
                        }
                        Picker("Font", selection: $model.settings.readerSerif) {
                            Text("Serif").tag(true)
                            Text("Sans Serif").tag(false)
                        }
                        Picker("Theme", selection: $model.settings.readerTheme) {
                            ForEach(ReaderTheme.allCases) { Text($0.title).tag($0) }
                        }
                    } label: {
                        Image(systemName: "textformat.size")
                    }
                    .accessibilityLabel("Reader Settings")
                }
            }
            .toolbarBackground(Color(colors.background), for: .navigationBar)
        }
        .presentationSizing(.page)
        .tint(Color(colors.ink))
        .preferredColorScheme(colors.background.luminance < 0.2 ? .dark : .light)
        .task { await load() }
    }

    private var session: TabSession? { model.tab(tabID).map(model.session(for:)) }

    private func load() async {
        guard article == nil else { return }
        guard let session else {
            failed = true
            return
        }
        if let found = await session.readerArticle(), found.length > 500 {
            article = found
        } else {
            failed = true
        }
    }

    private func stepSize(_ offset: Int) {
        Haptics.tick()
        model.settings.readerTextSize = PageZoom.step(model.settings.readerTextSize, by: offset)
    }

    private func openLink(_ url: URL) {
        dismiss()
        model.navigate(tabID: tabID, to: url)
    }
}

private struct ReaderWebView: UIViewRepresentable {
    struct Style: Equatable {
        var colors: ReaderMode.Colors
        var serif: Bool
        var textScale: Double
    }

    var article: ReaderArticle
    var colors: ReaderMode.Colors
    var serif: Bool
    var textScale: Double
    var baseURL: URL?
    var isPrivate: Bool
    var siteSettings: SiteSettings
    var zoom: Double
    var onLink: (URL) -> Void
    var onProgress: (Double) -> Void

    private var style: Style { Style(colors: colors, serif: serif, textScale: textScale) }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        // Share the tab's data store so authenticated article images load while keeping private tabs isolated.
        configuration.websiteDataStore = isPrivate ? PrivateBrowsing.store : .default()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.backgroundColor = .clear
        view.navigationDelegate = context.coordinator
        view.isFindInteractionEnabled = true
        ContentBlocker.shared.apply(to: view, settings: siteSettings)
        context.coordinator.watch(view.scrollView)
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        let coordinator = context.coordinator
        coordinator.baseURL = baseURL
        coordinator.onLink = onLink
        coordinator.onProgress = onProgress
        ContentBlocker.shared.apply(to: view, settings: siteSettings)
        if coordinator.article != article {
            coordinator.article = article
            coordinator.style = style
            view.loadHTMLString(
                ReaderMode.page(for: article, colors: colors, serif: serif, textScale: textScale),
                baseURL: baseURL
            )
        } else if coordinator.style != style {
            let reflows = coordinator.style?.serif != style.serif || coordinator.style?.textScale != style.textScale
            coordinator.style = style
            coordinator.updateStyle(in: view, style: style, preserveFraction: reflows)
        }
        if view.pageZoom != zoom { view.pageZoom = zoom }
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        var article: ReaderArticle?
        var style: Style?
        var baseURL: URL?
        var onLink: (URL) -> Void = { _ in }
        var onProgress: (Double) -> Void = { _ in }
        private var observation: NSKeyValueObservation?
        private var reported = 0.0

        /// Reports how far through the article the reader has scrolled.
        func watch(_ scrollView: UIScrollView) {
            observation = scrollView.observe(\.contentOffset) { [weak self] scrollView, _ in
                MainActor.assumeIsolated {
                    let travel = scrollView.contentSize.height - scrollView.bounds.height + scrollView.adjustedContentInset.top + scrollView.adjustedContentInset.bottom
                    let progress = travel > 0 ? min(1, max(0, (scrollView.contentOffset.y + scrollView.adjustedContentInset.top) / travel)) : 0
                    guard let self, abs(progress - self.reported) > 0.004 else { return }
                    self.reported = progress
                    self.onProgress(progress)
                }
            }
        }

        @MainActor
        func updateStyle(in view: WKWebView, style: Style, preserveFraction: Bool) {
            let scrollView = view.scrollView
            let topInset = scrollView.adjustedContentInset.top
            let oldTravel = scrollView.contentSize.height - scrollView.bounds.height + topInset + scrollView.adjustedContentInset.bottom
            let fraction = oldTravel > 0 ? min(1, max(0, (scrollView.contentOffset.y + topInset) / oldTravel)) : 0
            let script = ReaderMode.updateStyleScript(colors: style.colors, serif: style.serif, textScale: style.textScale)
            Task { @MainActor [weak view] in
                guard let view else { return }
                _ = try? await view.evaluateJavaScript(script, in: nil, contentWorld: .defaultClient)
                guard preserveFraction, fraction > 0 else { return }
                let sv = view.scrollView
                let newTop = sv.adjustedContentInset.top
                let newTravel = sv.contentSize.height - sv.bounds.height + newTop + sv.adjustedContentInset.bottom
                if newTravel > 0 {
                    sv.setContentOffset(CGPoint(x: sv.contentOffset.x, y: fraction * newTravel - newTop), animated: false)
                }
            }
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard navigationAction.navigationType == .linkActivated else { return .allow }
            if let url = navigationAction.request.url {
                if Self.isSameDocumentFragment(url, baseURL: baseURL ?? webView.url) {
                    return .allow
                }
                if ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
                    onLink(url)
                }
            }
            return .cancel
        }

        static func isSameDocumentFragment(_ url: URL, baseURL: URL?) -> Bool {
            guard let fragment = url.fragment, !fragment.isEmpty else { return false }
            if url.scheme?.lowercased() == "about", baseURL == nil { return true }
            guard let baseURL,
                  let target = URLComponents(url: url, resolvingAgainstBaseURL: true),
                  let base = URLComponents(url: baseURL, resolvingAgainstBaseURL: true) else { return false }
            return target.scheme?.lowercased() == base.scheme?.lowercased()
                && target.host?.lowercased() == base.host?.lowercased()
                && target.port == base.port
                && target.path == base.path
                && target.query == base.query
        }
    }
}
