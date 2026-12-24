import AuxAI
import AuxCore
import AuxRemote
import SwiftUI

/// What a row in the search panel does when tapped.
enum Suggestion: Identifiable, Hashable {
    case go(URL)
    case history(HistoryItem)
    case pin(LinkPin)
    case macTab(RemoteMacTab)
    case openTab(SavedTab)
    case bookmark(Bookmark)
    case macBookmark(RemoteBookmarkItem)
    case search(String)

    var id: String {
        switch self {
        case .go(let url): "go-\(url)"
        case .history(let item): "history-\(item.url)"
        case .pin(let pin): "pin-\(pin.id)"
        case .macTab(let tab): "mac-\(tab.id)"
        case .openTab(let tab): "tab-\(tab.id)"
        case .bookmark(let bookmark): "bookmark-\(bookmark.id)"
        case .macBookmark(let item): "mac-bookmark-\(item.id)"
        case .search(let text): "search-\(text)"
        }
    }
}

/// Builds suggestions from what's local first (pins, open tabs, Mac tabs, history), then the engine's.
@MainActor
@Observable
final class SuggestionEngine {
    private(set) var items: [Suggestion] = []
    private let fetch: @Sendable (String) async -> [String]

    init(fetch: @escaping @Sendable (String) async -> [String] = SuggestionEngine.fetchRemote) {
        self.fetch = fetch
    }

    func update(text: String, model: AppModel, isPrivate: Bool = false) async {
        guard !Task.isCancelled else { return }
        let query = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = query.lowercased()
        guard !query.isEmpty else {
            items = isPrivate ? [] : model.history.prefix(5).map(Suggestion.history)
            return
        }
        var results: [Suggestion] = []
        let address = model.omniboxAddress(query, isPrivate: isPrivate)
        if let address { results.append(.go(address)) }
        func matches(_ title: String, _ url: URL) -> Bool {
            title.lowercased().contains(lower) || url.absoluteString.lowercased().contains(lower)
        }
        results += model.browsingTabs(private: isPrivate).filter { tab in
            tab.url.map { matches(tab.title, $0) } == true
        }.prefix(2).map(Suggestion.openTab)
        if !isPrivate {
            results += model.bookmarks.filter { matches($0.title, $0.url) }.prefix(2).map(Suggestion.bookmark)
            results += model.macBookmarks.filter { matches($0.title, $0.url) || matches($0.locationLabel, $0.url) }.prefix(2).map(Suggestion.macBookmark)
            results += model.pins.filter { matches($0.title, $0.url) }.prefix(2).map(Suggestion.pin)
            results += model.macTabs.filter { matches($0.title, $0.url) }.prefix(2).map(Suggestion.macTab)
            results += model.history.filter { matches($0.displayTitle, $0.url) }.prefix(3).map(Suggestion.history)
        }
        var seen = Set<String>()
        results = results.filter { seen.insert(Self.dedupeKey($0)).inserted }
        let local = Array(results.prefix(5))
        items = address == nil ? local + [.search(query)] : local

        guard address == nil, !isPrivate else { return }
        try? await Task.sleep(for: .milliseconds(140))
        guard !Task.isCancelled else { return }
        let fetched = await fetch(query)
        guard !Task.isCancelled else { return }
        var seenQueries = Set<String>()
        let searches = ([query] + fetched).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && seenQueries.insert($0.lowercased()).inserted }.prefix(5).map(Suggestion.search)
        withAnimation(Motion.snappy) { items = local + searches }
    }

    private static func dedupeKey(_ suggestion: Suggestion) -> String {
        switch suggestion {
        case .go(let url): AppModel.pageKey(url)
        case .history(let item): AppModel.pageKey(item.url)
        case .pin(let pin): AppModel.pageKey(pin.url)
        case .macTab(let tab): AppModel.pageKey(tab.url)
        case .openTab(let tab): tab.url.map(AppModel.pageKey) ?? tab.id.uuidString
        case .bookmark(let bookmark): AppModel.pageKey(bookmark.url)
        case .macBookmark(let item): AppModel.pageKey(item.url)
        case .search(let text): "q:\(text)"
        }
    }

    nonisolated private static func fetchRemote(_ query: String) async -> [String] {
        var components = URLComponents(string: "https://duckduckgo.com/ac/")!
        components.queryItems = [URLQueryItem(name: "q", value: query), URLQueryItem(name: "type", value: "list")]
        guard let url = components.url,
              let (data, _) = try? await URLSession.shared.data(from: url),
              let json = try? JSONSerialization.jsonObject(with: data) as? [Any],
              json.count > 1, let list = json[1] as? [String]
        else { return [] }
        return list
    }
}

/// The search panel that rises with the keyboard: type a URL, search, ask the agent,
/// or have it browse for you.
struct SearchOverlay: View {
    private struct SuggestionInput: Hashable {
        var query: String
        var macTabs: [RemoteMacTab]
        var macBookmarks: [RemoteBookmarkItem]
    }

    let request: SearchRequest

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var text = ""
    @State private var askMode = false
    @State private var engine = SuggestionEngine()
    @State private var appeared = false
    @FocusState private var focused: Bool
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var statusRow: StatusRow?

    private var floatsAtTop: Bool { sizeClass == .regular }

    var body: some View {
        ZStack(alignment: floatsAtTop ? .top : .bottom) {
            // A soft shade toward the panel, so the page stays in view behind it.
            LinearGradient(
                stops: [
                    .init(color: palette.background.opacity(0.06), location: 0),
                    .init(color: palette.background.opacity(0.14), location: 0.45),
                    .init(color: palette.background.opacity(palette.isDark ? 0.5 : 0.32), location: 1),
                ],
                startPoint: floatsAtTop ? .bottom : .top,
                endPoint: floatsAtTop ? .top : .bottom
            )
            .opacity(appeared ? 1 : 0)
            .ignoresSafeArea()
            .contentShape(.rect)
            .onTapGesture { model.endSearch() }

            if !floatsAtTop {
                // Mask the bottom chrome/dock edge cleanly when SearchOverlay sits at the bottom without a keyboard.
                VStack(spacing: 0) {
                    Spacer(minLength: 0)
                    LinearGradient(
                        stops: [
                            .init(color: palette.background.opacity(0), location: 0),
                            .init(color: palette.background.opacity(0.92), location: 0.42),
                            .init(color: palette.background, location: 0.62),
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                    .frame(height: 120)
                }
                .opacity(appeared ? 1 : 0)
                .ignoresSafeArea(edges: .bottom)
                .allowsHitTesting(false)
            }

            panel
                .frame(maxWidth: Layout.panel)
                .padding(.horizontal, 10)
                .padding(.bottom, 8)
                // Under the header, which a status row holds above the safe area.
                .padding(.top, !floatsAtTop ? 0 : statusRow == nil ? 72 : 8)
                .offset(y: appeared ? 0 : (floatsAtTop ? -24 : 60))
                .scaleEffect(appeared || !floatsAtTop ? 1 : 0.97)
                .opacity(appeared ? 1 : 0)
        }
        .onStatusRowChange { statusRow = $0 }
        .onAppear {
            text = request.text
            askMode = request.askMode
            withAnimation(Motion.glide) { appeared = true }
            if request.listens {
                listen()
            } else {
                focused = true
            }
        }
        .onDisappear { model.voice.cancel() }
        .accessibilityAction(.escape) { model.endSearch() }
        .task(id: askMode ? nil : SuggestionInput(
            query: text,
            macTabs: request.isPrivate ? [] : model.macTabs,
            macBookmarks: request.isPrivate ? [] : model.macBookmarks
        )) {
            guard !askMode else { return }
            await engine.update(text: text, model: model, isPrivate: request.isPrivate)
        }
        .onChange(of: model.voice.transcript) { _, heard in
            if model.voice.isActive, !heard.isEmpty { text = heard }
        }
    }

    private var panel: some View {
        VStack(spacing: 0) {
            if request.isPrivate {
                Label("Private", systemImage: "eye.slash")
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 24)
                    .padding(.top, 14)
            }
            field
                .padding(12)

            if case .unavailable(let message) = model.voice.state {
                Text(message)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .padding(.horizontal, 24)
                    .padding(.bottom, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .transition(.opacity)
            }

            if askMode {
                askHints
                    .motionTransition(.opacity.combined(with: .move(edge: .top)))
            } else {
                suggestions
                    .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity)
        .readableGlass(palette, in: .rect(cornerRadius: 32, style: .continuous))
        .environment(\.colorScheme, palette.colorScheme)
        .animation(Motion.snappy, value: askMode)
    }

    private var field: some View {
        HStack(spacing: 10) {
            if askMode {
                AgentOrb(look: model.agentIdentity.look, size: 22)
                    .motionTransition(.scale.combined(with: .opacity))
            }
            TextField(placeholder, text: $text, prompt: palette.prompt(placeholder))
                .font(AuxFont.body)
                .foregroundStyle(hearing ? .clear : palette.ink)
                // While words come in, the newest stay in view; the field would cut them off.
                .overlay(alignment: .leading) {
                    if hearing {
                        Text(text)
                            .font(AuxFont.body)
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                            .truncationMode(.head)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                }
                .tint(palette.ink)
                .focused($focused)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled(!askMode)
                .keyboardType(askMode ? .default : .webSearch)
                .submitLabel(askMode ? .send : .go)
                .onSubmit(submit)
                .onKeyPress(.escape) {
                    model.endSearch()
                    return .handled
                }
                .onAppear {
                    if request.origin != .newTab {
                        DispatchQueue.main.async {
                            UIApplication.shared.sendAction(#selector(UIResponder.selectAll(_:)), to: nil, from: nil, for: nil)
                        }
                    }
                }

            if model.voice.isActive || text.isEmpty {
                VoiceButton(voice: model.voice) {
                    model.voice.isActive ? model.voice.finish() : listen()
                }
                .motionTransition(.scale.combined(with: .opacity))
            } else {
                Button {
                    Haptics.tap()
                    text = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 18))
                        .foregroundStyle(palette.inkTertiary)
                }
                .motionTransition(.scale.combined(with: .opacity))
                .accessibilityLabel("Clear")
            }

            Button {
                Haptics.tick()
                withAnimation(Motion.bouncy) { askMode.toggle() }
            } label: {
                ZStack {
                    // The same 34-point circle as the mic beside it.
                    if askMode {
                        Image(systemName: "magnifyingglass")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(palette.ink)
                            .frame(width: 34, height: 34)
                            .background(palette.ink.opacity(palette.isDark ? 0.12 : 0.08), in: .circle)
                            .motionTransition(.scale(scale: 0.6).combined(with: .opacity))
                    } else {
                        AgentOrb(look: model.agentIdentity.look, size: 34)
                            .motionTransition(.scale(scale: 0.6).combined(with: .opacity))
                    }
                }
            }
            .accessibilityLabel(askMode ? "Search instead" : "Ask Aux")
        }
        .padding(.leading, 16)
        .padding(.trailing, 8)
        .frame(height: 54)
        .background(palette.ink.opacity(0.07), in: .capsule)
        .animation(Motion.snappy, value: text.isEmpty)
        .animation(Motion.snappy, value: model.voice.isActive)
    }

    private var hearing: Bool { model.voice.isActive && !text.isEmpty }

    private var placeholder: String {
        if model.voice.isActive { return "Listening…" }
        if askMode { return "Ask Aux anything…" }
        return request.isPrivate ? "Private search or URL" : "Search or type a URL"
    }

    private func listen() {
        focused = false
        model.voice.start { heard in
            text = heard
            spoken(heard)
        }
    }

    /// Acts on what was said: an address opens, a task starts, a question to the agent sends.
    /// Private speech never routes to persisted Browse for Me; anything else waits in the field with its suggestions.
    private func spoken(_ query: String) {
        if askMode {
            submit()
        } else if let url = model.omniboxAddress(query, isPrivate: request.isPrivate) {
            go(url)
        } else if request.isPrivate {
            submit()
        } else if AuxPrompts.isTask(query), model.agent.canDoTasks {
            model.endSearch()
            model.browseForMe(query)
        }
    }

    // A plain VStack, and rows that only fade: a lazy stack sized to fit lets rows that are
    // sliding in or out draw over each other while the engine's results arrive.
    private var suggestions: some View {
        list {
            VStack(spacing: 0) {
                if !request.isPrivate, text.isEmpty, !model.history.isEmpty {
                    SectionLabel(text: "Recent")
                        .padding(.horizontal, 20)
                        .padding(.vertical, 6)
                }
                if let query = browseQuery {
                    BrowseForMeRow(query: query) {
                        Haptics.summon()
                        model.endSearch()
                        model.browseForMe(query)
                    }
                    .padding(.horizontal, 10)
                    .padding(.bottom, 4)
                    .transition(.opacity)
                }
                ForEach(engine.items) { item in
                    SuggestionRow(suggestion: item, isPrivate: request.isPrivate) { select(item) }
                        .transition(.opacity)
                }
            }
            .padding(.bottom, 8)
        }
    }

    /// As tall as its rows, until that would reach past the limit or behind the keyboard; then it scrolls.
    private func list(@ViewBuilder _ rows: () -> some View) -> some View {
        HuggingHeight(limit: floatsAtTop ? 460 : 340) {
            ScrollView { rows() }
                .scrollBounceBehavior(.basedOnSize)
        }
    }

    /// What "Browse for me" would research: anything typed that isn't an address (never offered in Private Browsing).
    private var browseQuery: String? {
        Self.browseQuery(for: text, isPrivate: request.isPrivate, isListening: model.voice.isActive)
    }

    static func browseQuery(for text: String, isPrivate: Bool, isListening: Bool) -> String? {
        guard !isPrivate, !isListening else { return nil }
        let query = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard query.count > 2, OmniboxInput.navigableURL(query) == nil else { return nil }
        return query
    }

    private var askHints: some View {
        list { askPrompts }
    }

    private var askPrompts: some View {
        VStack(alignment: .leading, spacing: 8) {
            let prompts = model.presentedTabID != nil
                ? ["Summarize this page", "What should I know here?", "Explain this simply"]
                : ["Plan a weekend in Nashville", "Compare the newest MacBooks", "What's happening in AI today?"]
            ForEach(prompts, id: \.self) { prompt in
                Button {
                    text = prompt
                    submit()
                } label: {
                    HStack {
                        Image(systemName: "arrow.up.right")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(palette.inkTertiary)
                        Text(prompt)
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.ink)
                        Spacer()
                    }
                    .padding(.horizontal, 20)
                    .padding(.vertical, 10)
                    .contentShape(.rect)
                }
                .buttonStyle(.pressable)
            }
        }
        .padding(.bottom, 12)
    }

    private func select(_ suggestion: Suggestion) {
        Haptics.tap()
        switch suggestion {
        case .go(let url): go(url)
        case .history(let item): go(item.url)
        case .pin(let pin): go(pin.url)
        case .macTab(let tab): go(tab.url)
        case .bookmark(let bookmark): go(bookmark.url)
        case .macBookmark(let item): go(item.url)
        case .openTab(let tab):
            guard tab.isPrivate == request.isPrivate else { return }
            model.endSearch()
            model.show(tab.id)
        case .search(let query): model.submit(query, request: request)
        }
    }

    private func go(_ url: URL) {
        model.endSearch()
        switch request.origin {
        case .newTab: model.open(url, isPrivate: request.isPrivate)
        case .editing(let id): model.navigate(tabID: id, to: url)
        }
    }

    private func submit() {
        let query = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return }
        if askMode {
            Haptics.summon()
            model.endSearch()
            Task {
                var page: PageContext?
                if case .editing(let id) = request.origin, let tab = model.tab(id) {
                    page = await model.session(for: tab).pageContext()
                }
                model.agent.newChat(page: page)
                model.showChat(chatID: nil, prompt: query)
            }
        } else {
            Haptics.open()
            model.submit(query, request: request)
        }
    }
}

/// One place to hand the query to the agent, and say where it'll run.
private struct BrowseForMeRow: View {
    let query: String
    var action: () -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    private var isTask: Bool { AuxPrompts.isTask(query) && model.agent.canDoTasks }

    private var subtitle: String {
        let mac = model.macName
        if isTask {
            return model.agent.routesToMac ? "Aux does it on \(mac)" : "Aux does it in a tab and checks with you first"
        }
        return model.agent.browsesOnMac ? "Aux reads the web on \(mac) and answers" : "Aux reads a few pages and answers"
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                AgentOrb(look: model.agentIdentity.look, size: 28)
                VStack(alignment: .leading, spacing: 1) {
                    Text(isTask ? "Do it for me" : "Browse for me")
                        .font(AuxFont.headline)
                        .foregroundStyle(palette.ink)
                    Text(subtitle)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .lineLimit(2)
                }
                Spacer(minLength: 4)
                Image(systemName: model.agent.browsesOnMac ? "macbook" : "arrow.up.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(palette.accentColor)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(palette.accentColor.opacity(0.12), in: .rect(cornerRadius: 20, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).stroke(palette.accentColor.opacity(0.22), lineWidth: 0.5))
            .contentShape(.rect)
        }
        .buttonStyle(.pressable)
        .accessibilityLabel("\(isTask ? "Do it for me" : "Browse for me"): \(query)")
    }
}

private struct SuggestionRow: View {
    let suggestion: Suggestion
    let isPrivate: Bool
    var action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: action) {
            HStack(spacing: 14) {
                icon.frame(width: 26, height: 26)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title)
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    if let subtitle {
                        Text(subtitle)
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkTertiary)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 4)

                if case .search = suggestion {
                    Image(systemName: "arrow.up.left")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(palette.inkTertiary)
                        .accessibilityHidden(true)
                } else if let badge {
                    Text(badge)
                        .font(AuxFont.label)
                        .foregroundStyle(palette.inkTertiary)
                }
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 8)
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.pressable)
    }

    @ViewBuilder private var icon: some View {
        switch suggestion {
        case .go(let url): FaviconView(url: url, size: 24, cornerRadius: 6, loadsIcon: !isPrivate)
        case .history(let item): FaviconView(url: item.url, size: 24, cornerRadius: 6)
        case .pin(let pin): FaviconView(url: pin.url, size: 24, cornerRadius: 6)
        case .macTab(let tab): FaviconView(url: tab.url, size: 24, cornerRadius: 6)
        case .openTab(let tab): FaviconView(url: tab.url, size: 24, cornerRadius: 6, loadsIcon: !isPrivate)
        case .bookmark(let bookmark): FaviconView(url: bookmark.url, size: 24, cornerRadius: 6)
        case .macBookmark(let item): FaviconView(url: item.url, size: 24, cornerRadius: 6)
        case .search:
            Image(systemName: "magnifyingglass")
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(palette.inkSecondary)
        }
    }

    private var title: String {
        switch suggestion {
        case .go(let url): OmniboxInput.displayHost(url)
        case .history(let item): item.displayTitle
        case .pin(let pin): pin.title
        case .macTab(let tab): tab.title
        case .openTab(let tab): tab.title
        case .bookmark(let bookmark): bookmark.title
        case .macBookmark(let item): item.title
        case .search(let text): text
        }
    }

    private var subtitle: String? {
        switch suggestion {
        case .go(let url): url.absoluteString
        case .history(let item): OmniboxInput.displayHost(item.url)
        case .pin(let pin): OmniboxInput.displayHost(pin.url)
        case .macTab(let tab): OmniboxInput.displayHost(tab.url)
        case .openTab(let tab): OmniboxInput.displayHost(tab.url)
        case .bookmark(let bookmark): OmniboxInput.displayHost(bookmark.url)
        case .macBookmark(let item): "\(item.locationLabel) · \(OmniboxInput.displayHost(item.url))"
        case .search: nil
        }
    }

    private var badge: String? {
        switch suggestion {
        case .pin: "Pinned"
        case .bookmark: "Bookmark"
        case .macBookmark: "On Mac"
        case .macTab: "On Mac"
        case .openTab: "Switch to tab"
        default: nil
        }
    }
}
