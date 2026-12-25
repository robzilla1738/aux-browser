import AuxCore
import SwiftUI

/// The floating glass bar under a page: tabs, the address, and the agent.
/// Swipe the address sideways for the next tab, up for the tab deck. On an unfolded iPhone Duo it sits in the status row
/// at the top instead, so what opens or swipes up from it goes down, and it has no reason to collapse.
struct BrowserBar: View {
    let tab: SavedTab
    @Bindable var session: TabSession
    var atTop = false

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.horizontalSizeClass) private var widthClass
    @Environment(\.layoutDirection) private var layoutDirection
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var drag: CGSize = .zero
    @State private var pendingStep = 0
    @State private var chatRequest: Task<Void, Never>?

    var body: some View {
        VStack(spacing: 6) {
            if session.isChromeCollapsed, !atTop {
                collapsed
                    .motionTransition(.move(edge: .bottom).combined(with: .opacity))
            } else {
                expanded
                    .motionTransition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(Motion.respectingReduceMotion(.easeOut(duration: 0.22), reduceMotion), value: session.isChromeCollapsed)
        .onChange(of: model.settings.collapseBottomBar, initial: true) { _, enabled in
            if !enabled { session.isChromeCollapsed = false }
        }
        .onChange(of: model.tabIsInFront) { if !model.tabIsInFront { cancelChatRequest() } }
        .onDisappear { cancelChatRequest() }
    }

    private var currentURL: URL? { session.url ?? tab.url }

    private var collapsed: some View {
        Button {
            Haptics.tap()
            session.isChromeCollapsed = false
        } label: {
            HStack(spacing: 6) {
                if !session.isSecure, currentURL?.scheme?.lowercased() == "http" {
                    Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 10))
                }
                if tab.isPrivate {
                    Image(systemName: "eye.slash.fill").font(.system(size: 10))
                }
                Text(host)
                    .font(AuxFont.meta)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .foregroundStyle(palette.ink)
            .padding(.horizontal, 14)
            .frame(minHeight: 26)
            .readableGlass(palette, interactive: true, in: .capsule)
            .privateEdge(tab.isPrivate, palette)
            .contentShape(Rectangle().inset(by: -9))
        }
        .buttonStyle(.pressable)
        .accessibilityHint("Show browser controls")
        .overlay(alignment: .top) { progressLine.offset(y: -4) }
        .highPriorityGesture(overviewSwipe)
        .accessibilityAction(named: "Show All Tabs") { model.go(to: .browse) }
    }

    private var expanded: some View {
        GlassEffectContainer(spacing: 10) {
            HStack(spacing: 10) {
                let count = model.browsingTabs(private: tab.isPrivate).count
                GlassCircleButton(size: 50, surface: palette) {
                    model.go(to: .browse)
                } label: {
                    TabsGlyph(count: count)
                        .foregroundStyle(palette.ink)
                }
                .accessibilityLabel(tab.isPrivate ? "Private tabs, \(count) open" : "Tabs, \(count) open")
                .highPriorityGesture(overviewSwipe)
                .contextMenu {
                    Button("New Tab", systemImage: "plus") { model.beginSearch() }
                    Button("New Private Tab", systemImage: "eye.slash") { model.beginPrivateTab() }
                    if model.canReopenClosedTab {
                        Button("Reopen Closed Tab", systemImage: "arrow.uturn.backward") { model.reopenClosedTab() }
                    }
                    Button("Close Tab", systemImage: "xmark", role: .destructive) { model.close(tab.id) }
                }

                if widthClass == .regular, case .web = tab.kind {
                    history
                }

                address
                    .overlay(alignment: atTop ? .bottom : .top) {
                        progressLine.padding(.horizontal, 10).offset(y: atTop ? 6 : -6)
                    }

                QuickActionOrb(
                    size: 50,
                    orbSize: 28,
                    opensDown: atTop,
                    status: model.macChatStatus,
                    label: "Ask Aux about this page",
                    actions: quickActions,
                    onTap: openAgent
                )
                .id(currentURL)
            }
        }
    }

    private var address: some View {
        HStack(spacing: 8) {
            Group {
                if case .browse = tab.kind {
                    AgentOrb(look: model.agentIdentity.look, size: 16)
                } else if session.isLoading && !session.isPullRefreshing {
                    ProgressView().controlSize(.mini)
                } else if currentURL?.scheme?.lowercased() == "http" {
                    Image(systemName: "lock.slash")
                } else {
                    FaviconView(url: currentURL, size: 16, cornerRadius: 4, loadsIcon: !tab.isPrivate)
                }
            }
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(palette.inkSecondary)
            .frame(width: 18)

            HStack(spacing: 5) {
                if tab.isPrivate {
                    Image(systemName: "eye.slash.fill")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(palette.inkSecondary)
                        .accessibilityLabel("Private")
                }
                Text(host)
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
            }
                .frame(maxWidth: .infinity)
                .contentTransition(.opacity)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(tab.isPrivate ? "Private address, \(host)" : "Address, \(host)")
                .accessibilityHint("Double tap to edit. Swipe sideways for other tabs.")
                .accessibilityAddTraits(.isButton)

            if session.canShowReader {
                Button {
                    Haptics.tap()
                    model.sheet = .reader(tabID: tab.id)
                } label: {
                    Image(systemName: "doc.plaintext")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(palette.inkSecondary)
                        .frame(width: 34, height: 42)
                        .contentShape(.rect)
                }
                .buttonStyle(.pressable)
                .accessibilityLabel("Show Reader")
                .motionTransition(.scale(scale: 0.6).combined(with: .opacity))
            }

            PageMenu(tab: tab, session: session)
        }
        .animation(Motion.snappy, value: session.readerAvailable)
        .padding(.leading, 14)
        .padding(.trailing, 4)
        .frame(height: 50)
        .contentShape(.capsule)
        .offset(x: drag.width * 0.35, y: atTop ? max(0, drag.height) * 0.35 : min(0, drag.height) * 0.35)
        .readableGlass(palette, interactive: true, in: .capsule)
        .privateEdge(tab.isPrivate, palette)
        .onTapGesture {
            switch tab.kind {
            case .web(let url): model.beginSearch(.editing(tabID: tab.id), text: (session.url ?? url).absoluteString)
            case .browse(let query): model.beginSearch(.newTab, text: query)
            }
        }
        .gesture(swipe)
    }

    /// Back and forward, on screens wide enough to keep them out of the menu.
    private var history: some View {
        HStack(spacing: 0) {
            historyButton("chevron.backward", label: "Back", enabled: session.canGoBackFromLoadError) { session.goBack() }
            historyButton("chevron.forward", label: "Forward", enabled: session.canGoForward) { session.goForward() }
        }
        .frame(height: 50)
        .readableGlass(palette, interactive: true, in: .capsule)
    }

    private func historyButton(_ symbol: String, label: String, enabled: Bool, action: @escaping () -> Void) -> some View {
        Button {
            Haptics.tap()
            action()
        } label: {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(enabled ? palette.ink : palette.ink.opacity(0.3))
                .frame(width: 48, height: 50)
                .contentShape(.rect)
        }
        .buttonStyle(.pressable)
        .disabled(!enabled)
        .accessibilityLabel(label)
    }

    @ViewBuilder
    private var progressLine: some View {
        if session.isLoading && !session.isPullRefreshing {
            GeometryReader { geometry in
                Capsule()
                    .fill(palette.accentColor)
                    .frame(width: max(12, geometry.size.width * session.progress), height: 2.5)
                    .shadow(color: palette.accentColor.opacity(0.8), radius: 6)
                    .animation(.easeOut(duration: 0.25), value: session.progress)
            }
            .frame(height: 3)
            .transition(.opacity)
        }
    }

    private var host: String {
        switch tab.kind {
        case .web: session.displayHost.isEmpty ? "Loading" : session.displayHost
        case .browse(let query): query
        }
    }

    private func opensTabOverview(_ value: DragGesture.Value) -> Bool {
        TabSwipePhysics.opensTabOverview(translation: value.translation, predicted: value.predictedEndTranslation, downward: atTop)
    }

    // The tab count and collapsed button take a tap or an upward drag. Only the address switches tabs.
    private var overviewSwipe: some Gesture {
        DragGesture(minimumDistance: 12)
            .onEnded { value in
                guard opensTabOverview(value) else { return }
                Haptics.threshold(0.45)
                model.go(to: .browse)
            }
    }

    private var swipe: some Gesture {
        DragGesture(minimumDistance: 12)
            .onChanged { value in
                drag = value.translation
                let step = TabSwipePhysics.horizontalStep(
                    translation: value.translation,
                    predicted: value.translation,
                    distanceThreshold: 64,
                    flickMinimumDistance: .infinity,
                    predictedThreshold: .infinity,
                    isRTL: layoutDirection == .rightToLeft
                )
                if step != pendingStep {
                    pendingStep = step
                    if step != 0 { Haptics.threshold(0.45) }
                }
            }
            .onEnded { value in
                if opensTabOverview(value) {
                    Haptics.threshold(0.45)
                    model.go(to: .browse)
                } else {
                    let step = pendingStep != 0 ? pendingStep : TabSwipePhysics.horizontalStep(
                        translation: value.translation,
                        predicted: value.predictedEndTranslation,
                        distanceThreshold: 64,
                        flickMinimumDistance: 20,
                        predictedThreshold: 140,
                        isRTL: layoutDirection == .rightToLeft
                    )
                    if step != 0 {
                        if pendingStep == 0 { Haptics.threshold(0.45) }
                        model.stepTab(by: step)
                    }
                }
                pendingStep = 0
                withAnimation(Motion.respectingReduceMotion(Motion.bouncy, reduceMotion)) { drag = .zero }
            }
    }

    /// Shortcuts in the orb's hold menu, from straight left of it up to straight above it.
    private func quickActions() -> [QuickAction] {
        var actions = [
            QuickAction(id: "new", title: tab.isPrivate ? "New Private Tab" : "New Tab", symbol: tab.isPrivate ? "eye.slash" : "plus") {
                model.beginSearch(isPrivate: tab.isPrivate)
            },
            QuickAction(id: "speak", title: "Say What to Do", symbol: "mic") {
                model.beginSearch(listen: true, isPrivate: tab.isPrivate)
            },
        ]
        if let url = currentURL {
            let saved = model.isBookmarked(url)
            actions.append(QuickAction(id: "bookmark", title: saved ? "Remove Bookmark" : "Bookmark", symbol: saved ? "bookmark.slash" : "bookmark") {
                model.toggleBookmark(url: url, title: session.title)
            })
            if model.canOpenOnMac {
                actions.append(QuickAction(id: "mac", title: "Open on \(model.openOnMacName)", symbol: "macbook") { model.sendToMac(url) })
            } else {
                actions.append(QuickAction(id: "copy", title: "Copy Link", symbol: "link") {
                    UIPasteboard.general.url = url
                    model.showToast("link", "Link copied")
                })
            }
            actions.append(QuickAction(id: "ask", title: "Ask About Page", symbol: "bubble.left.and.text.bubble.right") { openAgent() })
            actions.append(QuickAction(id: "summary", title: "Summarize", symbol: "text.redaction") { model.sheet = .summary(tabID: tab.id) })
        } else {
            actions.append(QuickAction(id: "ask", title: "New Chat", symbol: "bubble.left") { openAgent() })
        }
        return actions
    }

    private func openAgent() {
        guard chatRequest == nil, model.tabIsInFront, model.presentedTabID == tab.id else { return }
        Haptics.summon()
        let navigation = session.navigationsStarted
        let url = currentURL
        chatRequest = Task {
            let page = await session.pageContext()
            guard !Task.isCancelled else { return }
            chatRequest = nil
            guard model.tabIsInFront, model.presentedTabID == tab.id,
                  session.navigationsStarted == navigation, currentURL == url else { return }
            model.agent.newChat(page: page)
            model.showChat(chatID: nil, prompt: nil)
        }
    }

    private func cancelChatRequest() {
        chatRequest?.cancel()
        chatRequest = nil
    }
}

/// Shared velocity-aware, RTL-safe gesture thresholds for horizontal tab/Space switching and overview flicks, which go
/// up from a bar at the bottom and down from one at the top.
enum TabSwipePhysics {
    static func horizontalStep(
        translation: CGSize,
        predicted: CGSize,
        distanceThreshold: CGFloat,
        flickMinimumDistance: CGFloat,
        predictedThreshold: CGFloat,
        isRTL: Bool
    ) -> Int {
        guard abs(translation.width) > abs(translation.height) * 1.25 else { return 0 }
        let distance = abs(translation.width)
        let projected = abs(predicted.width)
        let triggered = distance > distanceThreshold || (distance > flickMinimumDistance && projected > predictedThreshold)
        guard triggered else { return 0 }
        let rawStep = translation.width < 0 ? 1 : -1
        return isRTL ? -rawStep : rawStep
    }

    static func opensTabOverview(translation: CGSize, predicted: CGSize, downward: Bool = false) -> Bool {
        guard abs(translation.height) > abs(translation.width) * 1.25 else { return false }
        let distance = downward ? translation.height : -translation.height
        let projected = downward ? predicted.height : -predicted.height
        return distance > 56 || (distance > 24 && projected > 150)
    }
}

extension View {
    /// A private tab's address wears a fine line of the private accent, so it reads as private over any page.
    @ViewBuilder
    func privateEdge(_ isPrivate: Bool, _ palette: AuxPalette) -> some View {
        if isPrivate {
            overlay(Capsule().strokeBorder(palette.accentColor.opacity(0.45), lineWidth: 1).allowsHitTesting(false))
        } else {
            self
        }
    }
}

/// One rounded square with the tab count inside.
struct TabsGlyph: View {
    var count: Int

    var body: some View {
        RoundedRectangle(cornerRadius: 6, style: .continuous)
            .strokeBorder(.foreground, lineWidth: 1.7)
            .frame(width: 21, height: 21)
            .overlay {
                Text(count > 99 ? "∞" : "\(count)")
                    .font(.custom("Geist-SemiBold", size: count > 9 ? 10 : 12))
                    .monospacedDigit()
                    .contentTransition(.numericText(value: Double(count)))
            }
            .animation(Motion.snappy, value: count)
    }
}

private struct PageMenu: View {
    let tab: SavedTab
    let session: TabSession
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    // The tab counter always opens Browse. Dismissing the page instead keeps the underlying chat or screen.
    private var returnTitle: LocalizedStringKey? {
        if model.chatRoute != nil { return "Back to Chat" }
        switch model.settings.screen {
        case .browse: return nil
        case .code: return "Back to Code"
        case .project: return "Back to Project"
        case .more: return "Back to More"
        }
    }

    var body: some View {
        Menu {
            if case .web(let savedURL) = tab.kind {
                let url = session.url ?? savedURL
                if let returnTitle {
                    Button(returnTitle, systemImage: "arrow.uturn.backward") { model.hideBrowser() }
                }
                ControlGroup {
                    Button("Back", systemImage: "chevron.backward") { session.goBack() }
                        .disabled(!session.canGoBackFromLoadError)
                    Button("Forward", systemImage: "chevron.forward") { session.goForward() }
                        .disabled(!session.canGoForward)
                    if session.isLoading {
                        Button("Stop", systemImage: "xmark") { session.stop() }
                    } else {
                        Button("Reload", systemImage: "arrow.clockwise") { session.reload() }
                    }
                }
                ControlGroup {
                    Button("Smaller Text", systemImage: "textformat.size.smaller") { model.stepPageZoom(by: -1, for: session.displayHost) }
                    Button {
                        model.stepPageZoom(by: 0, for: session.displayHost)
                    } label: {
                        Text("\(Int((model.pageZoom(for: session.displayHost) * 100).rounded()))%")
                    }
                    .accessibilityLabel("Reset Text Size")
                    Button("Larger Text", systemImage: "textformat.size.larger") { model.stepPageZoom(by: 1, for: session.displayHost) }
                }
                Section {
                    Toggle("Dark Page", systemImage: "moon", isOn: Binding {
                        model.darkPage(for: session.displayHost)
                    } set: {
                        Haptics.tick()
                        model.setDarkPage($0, for: session.displayHost)
                    })
                    Button("Summarize", systemImage: "text.redaction") { model.sheet = .summary(tabID: tab.id) }
                    if session.canShowReader {
                        Button("Show Reader", systemImage: "doc.plaintext") { model.sheet = .reader(tabID: tab.id) }
                    }
                    Button("Find on Page", systemImage: "text.magnifyingglass") { session.findOnPage() }
                    Button("Site Settings", systemImage: "slider.horizontal.3") { model.sheet = .siteSettings(host: session.displayHost) }
                }
                Menu("Save & Share", systemImage: "square.and.arrow.up") {
                    if model.canOpenOnMac {
                        Button("Open on \(model.openOnMacName)", systemImage: "macbook") { model.sendToMac(url) }
                    }
                    if model.isBookmarked(url) {
                        Button("Remove Bookmark", systemImage: "bookmark.slash") { model.toggleBookmark(url: url, title: session.title) }
                    } else {
                        Button("Bookmark", systemImage: "bookmark") { model.toggleBookmark(url: url, title: session.title) }
                    }
                    if !tab.isPrivate, model.canSaveBookmarksToMac {
                        if model.macBookmarkSpaces.count == 1, let space = model.macBookmarkSpaces.first {
                            Button("Save Bookmark to \(model.openOnMacName)", systemImage: "bookmark.circle") {
                                model.saveBookmarkToMac(url: url, title: session.title, spaceID: space.id)
                            }
                        } else {
                            Menu("Save Bookmark to \(model.openOnMacName)", systemImage: "bookmark.circle") {
                                ForEach(model.macBookmarkSpaces) { space in
                                    Button {
                                        model.saveBookmarkToMac(url: url, title: session.title, spaceID: space.id)
                                    } label: {
                                        if let symbol = space.symbolName {
                                            Label(space.displayName, systemImage: symbol)
                                        } else if let emoji = space.emojiIcon {
                                            Text("\(emoji) \(space.displayName)")
                                        } else {
                                            Text(space.displayName)
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if !model.isPinned(url) {
                        Button("Pin to \(model.activeSpace.name)", systemImage: "pin") { model.pin(url: url, title: session.title) }
                    }
                    ShareLink(item: url) { Label("Share", systemImage: "square.and.arrow.up") }
                    Button("Save as PDF", systemImage: "doc.richtext") { model.savePDF(of: session) }
                    Button("Print", systemImage: "printer") { session.printPage() }
                    Button("Copy Link", systemImage: "link") {
                        UIPasteboard.general.url = url
                        Haptics.success()
                        model.showToast("link", "Link copied")
                    }
                }
                if !tab.isPrivate {
                    let extensions = model.extensions.enabled
                    if !extensions.isEmpty {
                        Menu("Extensions", systemImage: "puzzlepiece.extension") {
                            ForEach(extensions) { record in
                                let badge = model.extensions.badge(for: record.id, in: session)
                                Button {
                                    model.extensions.performAction(record.id, in: session)
                                } label: {
                                    Label {
                                        Text(badge.isEmpty ? record.name : "\(record.name)  \(badge)")
                                    } icon: {
                                        if let icon = model.extensions.icon(for: record.id, size: 24) {
                                            Image(uiImage: icon)
                                        } else {
                                            Image(systemName: "puzzlepiece.extension")
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            // A row rather than three, so the whole menu fits above the bar without scrolling.
            ControlGroup {
                Button("New Tab", systemImage: "plus") { model.beginSearch() }
                Button("Private Tab", systemImage: "eye.slash") { model.beginPrivateTab() }
                    .accessibilityLabel("New Private Tab")
                Button("Close Tab", systemImage: "xmark", role: .destructive) { model.close(tab.id) }
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 15, weight: .bold))
                .foregroundStyle(palette.inkSecondary)
                .frame(width: 42, height: 42)
                .contentShape(.circle)
        }
        .simultaneousGesture(TapGesture().onEnded { Haptics.tap() })
        .accessibilityLabel("Page options")
    }
}
