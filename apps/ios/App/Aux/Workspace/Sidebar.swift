import AuxCore
import AuxRemote
import SwiftUI

/// The drawer: every screen, then your chats, the Mac's first, over the screen you were on, which stays in sight
/// through it. Swipe in from the left edge or tap the button at the top left. A wide window has room for it beside
/// the screen instead, where it stays while you move between chats.
struct Sidebar: View {
    var listWidth: CGFloat
    var topInset: CGFloat
    var bottomInset: CGFloat
    /// Set by ⌘K, and again by each press: the chats are searched, with the field ready to type in.
    var search: UUID?
    var isColumn = false
    var isVisible = true
    var close: () -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var searching = false
    @State private var showsAllProjects = false
    /// Mac chat groups (by Mac id) and this device's list showing every chat, not just the latest.
    @State private var expandedChats: Set<String> = []
    @State private var query = ""
    @State private var remoteSearchResults: [String: [RemoteSession]] = [:]
    /// Whether this sidebar is counted among those on screen, so each counts once and leaves once.
    @State private var countedAsShown = false
    @State private var deletingChat: LocalChat?
    @State private var bottomBarHeight: CGFloat = 78
    @FocusState private var focused: Bool
    /// A heading taps its chats shut and open again; searching shows every match whatever is folded.
    @AppStorage("sidebar.folded.projects") private var projectsFolded = false
    @AppStorage("sidebar.folded.mac") private var macFolded = false
    @AppStorage("sidebar.folded.macs") private var foldedMacs = Data()
    @AppStorage("sidebar.folded.device") private var deviceFolded = false

    private var remote: RemoteStore { model.remote }
    private var sidebarProjects: [RemoteProject] {
        remote.reachesMacs ? remote.sortedProjects.filter { !$0.archived } : []
    }
    private var searchLabel: LocalizedStringKey { sidebarProjects.isEmpty ? "Search chats" : "Search projects and chats" }

    private func countAsShown(_ shown: Bool) {
        guard shown != countedAsShown else { return }
        countedAsShown = shown
        remote.sidebar(shown: shown)
    }

    private func matches(_ title: String) -> Bool {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return term.isEmpty || title.localizedStandardContains(term)
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if !searching {
                        // The dock's own order: Code and Browse, what you've pinned, then More.
                        destination(.code, "Code")
                        destination(.browse, "Browse")
                        ForEach(model.dockPins.prefix(Dock.maxPins)) { pin in
                            pinned(pin)
                        }
                        destination(.more, "More")
                    }
                    projects
                    macChats
                    localChats
                }
                .padding(.leading, 26)
                .padding(.trailing, 16)
                .padding(.top, topInset + 18)
                .padding(.bottom, bottomBarHeight + 36)
            }
            .scrollEdgeEffectStyle(.soft, for: .vertical)
            .scrollIndicators(.hidden)
            .scrollDismissesKeyboard(.interactively)
            .frame(width: listWidth)
            // The list fades out completely above the floating buttons so rows never collide behind "New".
            .mask {
                VStack(spacing: 0) {
                    Color.black
                    LinearGradient(colors: [.black, .black.opacity(0)], startPoint: .top, endPoint: .bottom)
                        .frame(height: 36)
                    Color.clear
                        .frame(height: bottomBarHeight)
                }
                .ignoresSafeArea()
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            // On a phone the footer reaches the screen's edge; on iPad it stays under the list.
            bottomBar
                .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { bottomBarHeight = max(62, $0) }
                .frame(maxWidth: isColumn || sizeClass == .regular ? listWidth : .infinity)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .buttonStyle(.plain)
        .alert(
            "Delete Chat?",
            isPresented: Binding(get: { deletingChat != nil }, set: { if !$0 { deletingChat = nil } }),
            presenting: deletingChat
        ) { chat in
            Button("Delete", role: .destructive) {
                Haptics.close()
                model.deleteChat(chat.id)
                deletingChat = nil
            }
            Button("Cancel", role: .cancel) { deletingChat = nil }
        } message: { chat in
            Text("“\(chat.title.isEmpty ? "New chat" : chat.title)” will be removed from this \(Device.kind).")
        }
        .onChange(of: isVisible, initial: true) { _, visible in countAsShown(visible) }
        .onChange(of: remote.sidebarRefreshKey) { if isVisible { remote.refreshOtherMacsSoon() } }
        .onDisappear { countAsShown(false) }
        .task(id: query) {
            let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !term.isEmpty else {
                remoteSearchResults = [:]
                return
            }
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            let found = await remote.searchSidebarChats(query: term)
            guard !Task.isCancelled else { return }
            remoteSearchResults = found
        }
        .onChange(of: search, initial: true) {
            guard search != nil else { return }
            withAnimation(Motion.snappy) { searching = true }
            focused = true
        }
    }

    private func destination(_ screen: Screen, _ title: String) -> some View {
        let selected = model.settings.screen == screen
        return Button {
            Haptics.tap()
            model.go(to: screen)
            close()
        } label: {
            HStack(spacing: 15) {
                DockGlyph(item: .screen(screen), selected: selected)
                    .frame(width: 26)
                Text(title)
                    .font(AuxFont.title)
                    .foregroundStyle(palette.ink)
                    .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                    .minimumScaleFactor(0.7)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
            // No well behind the screen you're on: its icon is a little heavier, as the dock's is.
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, minHeight: 50, alignment: .leading)
            .contentShape(.rect)
            .rowHighlight()
        }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    /// A pin from the dock, opened as the dock opens it. Touch and hold to unpin it.
    private func pinned(_ pin: DockPin) -> some View {
        let selected: Bool = {
            guard case .project(let id, _, let host) = pin, case .project(let current) = model.settings.screen else { return false }
            return id == current && (host == nil || host == remote.selectedHostID)
        }()
        return Button {
            Haptics.tap()
            close()
            switch pin {
            case .tool(let tool): model.perform(tool)
            case .project(let id, _, let host): model.openProject(id, host: host)
            }
        } label: {
            HStack(spacing: 15) {
                PinGlyph(pin: pin, selected: selected)
                    .foregroundStyle(palette.ink)
                    .frame(width: 26)
                Text(pin.title)
                    .font(AuxFont.title)
                    .foregroundStyle(palette.ink)
                    .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                    .minimumScaleFactor(0.7)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, minHeight: 50, alignment: .leading)
            .contentShape(.rect)
            .rowHighlight()
        }
        .contextMenu {
            Button("Unpin from Dock", systemImage: "pin.slash", role: .destructive) {
                withAnimation(PinArrival.layout) { model.togglePin(pin) }
            }
        }
        .accessibilityAddTraits(selected ? .isSelected : [])
        .transition(.opacity)
    }

    @ViewBuilder
    private var projects: some View {
        let matching = sidebarProjects.filter { matches($0.name) || matches($0.workspacePath ?? "") }
        if !matching.isEmpty {
            heading("Projects", folded: $projectsFolded, items: "projects")
            if !projectsFolded || searching {
                let limit = isColumn ? 6 : 3
                let waiting = Set(remote.needsYou.compactMap(\.projectID))
                let open = remote.sessions.filter { $0.parentID == nil && $0.archivedAt == nil && !$0.isSettledLifecycle && !$0.isSnoozed }
                let working = Set(open.filter(\.isWorking).compactMap(\.projectID))
                let unread = Set(open.filter(\.unread).compactMap(\.projectID))
                ForEach(showsAllProjects || searching ? matching : Array(matching.prefix(limit))) { project in
                    let needsYou = waiting.contains(project.id)
                    let selected = model.settings.screen == .project(id: project.id)
                    row(project.name, symbol: "folder", mark: needsYou ? RemoteTone.attention(palette.isDark) : nil,
                        working: !needsYou && working.contains(project.id), selected: selected, unread: unread.contains(project.id)) {
                        model.openProject(project.id)
                    }
                }
                if !searching, matching.count > limit {
                    showAll("Projects", showing: showsAllProjects) { showsAllProjects.toggle() }
                }
            }
        }
    }

    private var macChats: some View {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        var groups = remote.sidebarChatGroups
        if !term.isEmpty {
            let existing = Set(groups.map(\.id))
            for host in remote.hosts where host.state == .online && !existing.contains(host.id) {
                if let hits = remoteSearchResults[host.id], !hits.isEmpty {
                    groups.append(.init(host: host, chats: []))
                }
            }
        }
        return ForEach(groups) { group in
            let matching = matchingChats(in: group, term: term)
            let needs = matching.filter(\.needsYou)
            let rest = matching.filter { !$0.needsYou }
            let pinned = rest.filter(\.pinned)
            let recent = rest.filter { !$0.pinned }
            let ordered = pinned + recent
            let all = searching || expandedChats.contains(group.id)
            let collapsed = isColumn
                ? ordered.filter(\.isWorking) + Array(ordered.lazy.filter { !$0.isWorking }.prefix(12))
                : Array(ordered.prefix(12))
            let shown = all ? ordered : collapsed
            if !needs.isEmpty || !shown.isEmpty {
                let folded = foldingMac(group.id, isOnlyMac: groups.count == 1)
                heading(group.host.name, folded: folded, waiting: needs.count)
                // The attention rows still show when their Mac's other chats are folded.
                ForEach(needs) { session in chatRow(session, host: group.host) }
                if !folded.wrappedValue || searching {
                    ForEach(shown) { session in chatRow(session, host: group.host).transition(.opacity) }
                    if !searching, ordered.count > collapsed.count {
                        showAll("Chats", showing: all) { expandedChats.formSymmetricDifference([group.id]) }
                    }
                }
            }
        }
    }

    private func foldingMac(_ id: String, isOnlyMac: Bool) -> Binding<Bool> {
        Binding {
            let folds = (try? JSONDecoder().decode([String: Bool].self, from: foldedMacs)) ?? [:]
            return folds[id] ?? (isOnlyMac && macFolded)
        } set: { folded in
            var folds = (try? JSONDecoder().decode([String: Bool].self, from: foldedMacs)) ?? [:]
            folds[id] = folded
            if let data = try? JSONEncoder().encode(folds) { foldedMacs = data }
        }
    }

    @ViewBuilder
    private var localChats: some View {
        let matching = model.localChats.filter { matches($0.title) }
        let all = searching || expandedChats.contains(Self.deviceGroup)
        let chats = all ? matching[...] : matching.prefix(8)
        if !chats.isEmpty {
            heading("On this \(Device.kind)", folded: $deviceFolded)
            if !deviceFolded || searching {
                ForEach(chats) { chat in
                    row(chat.title.isEmpty ? "New chat" : chat.title, mark: nil,
                        selected: model.agent.target == .phone && model.openChatID == chat.id) {
                        model.agent.openLocal(chat)
                        model.showChat(chatID: chat.id)
                    }
                    .contextMenu {
                        Button("Delete Chat", systemImage: "trash", role: .destructive) {
                            deletingChat = chat
                        }
                    }
                    .accessibilityAction(named: "Delete Chat") {
                        deletingChat = chat
                    }
                    .transition(.opacity)
                }
                if !searching, matching.count > 8 {
                    showAll("Chats", showing: all) { expandedChats.formSymmetricDifference([Self.deviceGroup]) }
                }
            }
        }
    }

    private static let deviceGroup = "this-device"

    /// Show All / Show Fewer under a list that shows only its latest few.
    private func showAll(_ items: String, showing all: Bool, toggle: @escaping () -> Void) -> some View {
        Button {
            Haptics.tick()
            withAnimation(Motion.snappy) { toggle() }
        } label: {
            Text(all ? "Show Fewer \(items)" : "Show All \(items)")
                .font(AuxFont.row)
                .foregroundStyle(palette.inkSecondary)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(.rect)
                .rowHighlight()
        }
    }

    private func heading(_ title: String, folded: Binding<Bool>, waiting: Int = 0, items: String = "chats") -> some View {
        let shut = folded.wrappedValue && !searching
        return Button {
            Haptics.tick()
            withAnimation(Motion.snappy) { folded.wrappedValue.toggle() }
        } label: {
            HStack(spacing: 6) {
                Text(title)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(palette.inkTertiary)
                    .rotationEffect(.degrees(shut ? -90 : 0))
                Spacer(minLength: 0)
            }
            .font(AuxFont.row)
            .foregroundStyle(palette.inkSecondary)
            .padding(.top, searching ? 8 : 30)
            .padding(.bottom, 8)
            .contentShape(.rect)
        }
        .disabled(searching)
        .accessibilityLabel(title)
        .accessibilityValue(shut ? (waiting > 0 ? "Collapsed, \(waiting) need you" : "Collapsed") : "Expanded")
        .accessibilityHint(shut ? "Shows \(items)" : "Hides \(items)")
    }

    private func matchingChats(in group: RemoteStore.SidebarChatGroup, term: String) -> [RemoteSession] {
        guard !term.isEmpty, !group.host.name.localizedStandardContains(term) else { return group.chats }
        let local = group.chats.filter { matches($0.displayTitle) || matches(RemotePlainText.line($0.previewText ?? "")) }
        let found = remoteSearchResults[group.host.id] ?? []
        var seen = Set(local.map(\.id))
        let additional = found.filter { $0.parentID == nil && $0.archivedAt == nil && seen.insert($0.id).inserted }
        return (local + additional).sorted(by: InboxOrder.sessions)
    }

    private func chatRow(_ session: RemoteSession, host: RemoteHost) -> some View {
        let selected = model.chatIsOpen && model.agent.isViewingRemoteChat(session.id, host: host.id)
        let mark: Color? = session.needsYou ? RemoteTone.attention(palette.isDark) : nil
        return row(session.displayTitle, mark: mark, working: session.isWorking && !session.needsYou, selected: selected, unread: session.unread) {
            guard !selected, remote.selectSidebarChatHost(host.id) else { return }
            model.showChat(chatID: session.id)
            Task {
                guard remote.host?.id == host.id, model.chatRoute?.chatID == session.id else { return }
                await model.agent.openRemote(session)
            }
        }
    }

    private func row(_ title: String, symbol: String? = nil, mark: Color?, working: Bool = false, selected: Bool, unread: Bool = false, open: @escaping () -> Void) -> some View {
        Button {
            Haptics.open()
            open()
            close()
        } label: {
            HStack(spacing: 10) {
                if let symbol {
                    Image(systemName: symbol)
                        .font(.system(size: 16, weight: selected ? .semibold : .medium))
                        .foregroundStyle(palette.inkSecondary)
                        .frame(width: 20)
                        .accessibilityHidden(true)
                }
                Text(title)
                    .font(selected ? AuxFont.row : AuxFont.body)
                    .foregroundStyle(palette.ink)
                    .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                if working {
                    RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5)
                        .frame(width: 11, height: 11)
                } else if let mark {
                    Circle().fill(mark).frame(width: 7, height: 7)
                } else if unread {
                    Circle().fill(palette.ink).frame(width: 7, height: 7)
                } else if selected {
                    Circle().fill(palette.inkSecondary).frame(width: 6, height: 6)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(.rect)
            .rowHighlight()
        }
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityValue(mark != nil ? "Needs you" : working ? "Working" : unread ? "Unread" : "")
    }

    private var bottomBar: some View {
        Group {
            if searching {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(palette.inkSecondary)
                    TextField(searchLabel, text: $query, prompt: Text(isColumn ? "Search" : "Search chats").foregroundStyle(palette.inkSecondary))
                        .font(AuxFont.body)
                        .foregroundStyle(palette.ink)
                        .focused($focused)
                    Button {
                        Haptics.tap()
                        query = ""
                        withAnimation(Motion.snappy) { searching = false }
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(palette.inkTertiary)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(.circle)
                    }
                    .padding(.trailing, -10)
                    .accessibilityLabel("Close search")
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 2)
                .frame(minHeight: 46)
                .glassEffect(.clear, in: .capsule)
            } else if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 10) {
                    newChatButton(fullWidth: true)
                    utilityControls(fullWidth: true)
                }
            } else {
                HStack {
                    newChatButton(fullWidth: false)
                    Spacer(minLength: 0)
                    utilityControls(fullWidth: false)
                }
            }
        }
        // Even margins either side, as the list's own: the buttons sit over the list rather than against the edge.
        .padding(.horizontal, isColumn ? 16 : sizeClass == .regular ? 26 : 30)
        .padding(.bottom, max(16, bottomInset))
    }

    private func newChatButton(fullWidth: Bool) -> some View {
        Button(action: newChat) {
            Label("New", systemImage: "square.and.pencil")
                .font(AuxFont.headline)
                .lineLimit(1)
                .minimumScaleFactor(0.85)
                .padding(.horizontal, isColumn ? 16 : 20)
                .padding(.vertical, 10)
                .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: 46)
                .foregroundStyle(palette.isDark ? Brand.night : Brand.paper)
                .background(palette.ink, in: .capsule)
        }
        .buttonStyle(.pressable)
        .pointerHighlight(in: .capsule)
        .accessibilityHint(remote.isReady && model.settings.chatsOn == .mac ? "Starts a chat on \(remote.host?.name ?? "your Mac")" : "Starts a chat")
    }

    private func utilityControls(fullWidth: Bool) -> some View {
        HStack(spacing: 0) {
            Button {
                Haptics.tap()
                withAnimation(Motion.snappy) { searching = true }
                focused = true
            } label: {
                Image(systemName: "magnifyingglass")
                    .frame(maxWidth: fullWidth ? .infinity : nil)
                    .frame(minWidth: 48, minHeight: 46)
            }
            .pointerHighlight(in: .capsule)
            .accessibilityLabel(searchLabel)
            Button {
                Haptics.tap()
                model.sheet = .settings
            } label: {
                Image(systemName: "gearshape")
                    .frame(maxWidth: fullWidth ? .infinity : nil)
                    .frame(minWidth: 48, minHeight: 46)
            }
            .pointerHighlight(in: .capsule)
            .accessibilityLabel("Settings")
        }
        .font(.system(size: 19, weight: .medium))
        .foregroundStyle(palette.ink)
        .padding(.horizontal, 4)
        .glassEffect(.clear.interactive(), in: .capsule)
    }

    private func newChat() {
        model.newChat()
        close()
    }
}

private extension View {
    /// A pointer's highlight for a row of the list, a little wider than the row so its words don't touch the edge.
    func rowHighlight() -> some View {
        padding(.horizontal, 10)
            .pointerHighlight(in: .rect(cornerRadius: 12, style: .continuous))
            .padding(.horizontal, -10)
    }
}
