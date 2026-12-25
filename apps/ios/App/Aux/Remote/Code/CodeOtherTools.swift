import AuxRemote
import SwiftUI

/// Sessions from the other coding tools on the Mac in a Project's folder, to
/// continue in Aux. A Mac that can't continue them yet shows nothing.
struct CodeOtherToolsSection: View {
    let project: RemoteProject

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var sessions: [RemoteNativeSession]?
    @State private var showingAll = false

    var body: some View {
        Group {
            if let sessions, !sessions.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    SectionLabel(text: "In Other Tools")
                    VStack(spacing: 0) {
                        ForEach(sessions.prefix(3)) { session in
                            CodeNativeSessionRow(session: session, chosen: nil)
                        }
                        if sessions.count > 3 {
                            Button {
                                Haptics.tap()
                                showingAll = true
                            } label: {
                                Text("All \(sessions.count) Sessions")
                                    .font(AuxFont.row)
                                    .foregroundStyle(palette.ink)
                                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                                    .padding(.horizontal, 16)
                                    .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .workspaceCard(cornerRadius: 18)
                }
            }
        }
        .task(id: project.id) {
            // While the Mac is still looking through the tools' stores, what it has found so far shows and is read again.
            while !Task.isCancelled {
                let found = try? await model.remote.nativeSessions(in: project)
                sessions = found?.sessions
                guard found?.scanning == true else { return }
                try? await Task.sleep(for: .seconds(2))
            }
        }
        .sheet(isPresented: $showingAll) {
            CodeOtherToolsSheet(project: project)
                .environment(\.palette, palette)
        }
    }
}

/// Continue sessions from one Project, or browse all local sessions on the selected Mac in Model Usage.
struct CodeOtherToolsSheet: View {
    let project: RemoteProject?

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var sessions: [RemoteNativeSession]?
    @State private var unsupported = false
    @State private var scanning = false
    @State private var choosing = false
    @State private var chosen: Set<String> = []
    @State private var mode = RemoteContinueMode.same
    @State private var continuing = false
    @State private var problem: String?
    @State private var filter = SessionListFilter()
    @State private var request: UUID?

    var body: some View {
        let matches = filter.matching(sessions ?? [])
        let eligible = matches.filter { $0.tool != "aux" }.map(\.key)
        let selected = eligible.filter(chosen.contains)
        NavigationStack {
            List {
                if let problem {
                    Section {
                        Label(problem, systemImage: "exclamationmark.triangle")
                            .font(AuxFont.callout)
                            .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                        Button("Try Again") { Task { await load() } }
                    }
                }
                if unsupported {
                    CodeNote(text: "Update Aux on your Mac to continue other tools’ sessions here.")
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                } else if let sessions {
                    if scanning {
                        HStack(spacing: 8) {
                            RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5).frame(width: 14, height: 14)
                            Text("Still looking through your tools’ sessions…").font(AuxFont.callout).foregroundStyle(palette.inkSecondary)
                        }
                        .frame(minHeight: 44)
                        .listRowBackground(Color.clear)
                    } else if sessions.isEmpty {
                        CodeNote(text: project.map { "No sessions from other tools in \($0.name)’s folder." } ?? "No local sessions on this Mac.")
                            .listRowInsets(EdgeInsets())
                            .listRowBackground(Color.clear)
                    }
                    if !sessions.isEmpty {
                        Section {
                            Picker("Source", selection: $filter.source) {
                                Text("All Sources").tag(nil as String?)
                                ForEach(Set(sessions.map(\.tool)).sorted(), id: \.self) { tool in
                                    Text(RemoteNativeSession.toolName(tool)).tag(Optional(tool))
                                }
                            }
                            Picker("Order", selection: $filter.order) {
                                ForEach(SessionListOrder.allCases, id: \.self) { order in
                                    if order != .tokens || project == nil { Text(order.rawValue).tag(order) }
                                }
                            }
                            if choosing, !eligible.isEmpty {
                                Button(selected.count == eligible.count ? "Deselect All" : "Select All Matching Sessions") {
                                    chosen = selected.count == eligible.count ? [] : Set(eligible)
                                }
                            }
                        }
                        if matches.isEmpty {
                            ContentUnavailableView.search(text: filter.query.isEmpty ? filter.source.map(RemoteNativeSession.toolName) ?? "" : filter.query)
                        } else {
                            Section(matches.count == 1 ? "1 session" : "\(matches.count) sessions") {
                                ForEach(matches) { session in
                                    CodeNativeSessionRow(session: session, chosen: choosing && session.tool != "aux" ? $chosen : nil, mode: mode,
                                                         showsDetails: project == nil) { dismiss() }
                                        .disabled(choosing && session.tool == "aux")
                                        .listRowInsets(EdgeInsets())
                                }
                            }
                        }
                    }
                } else if problem == nil {
                    HStack(spacing: 8) {
                        RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5).frame(width: 14, height: 14)
                        Text("Looking on your Mac…").font(AuxFont.callout).foregroundStyle(palette.inkSecondary)
                    }
                    .frame(minHeight: 44)
                    .listRowBackground(Color.clear)
                }
            }
            .disabled(continuing)
            .searchable(text: $filter.query, prompt: "Session, folder, or model")
            .onChange(of: eligible) { _, keys in chosen.formIntersection(keys) }
            .scrollContentBackground(.hidden)
            .themedRows()
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .refreshable { await load() }
            .safeAreaBar(edge: .bottom, spacing: 0) {
                if choosing, !selected.isEmpty {
                    Button {
                        Task { await continueChosen(selected) }
                    } label: {
                        HStack(spacing: 8) {
                            if continuing { RemoteSpinner(color: palette.background, lineWidth: 1.5).frame(width: 14, height: 14) }
                            Text(selected.count == 1 ? "Continue 1 Session" : "Continue \(selected.count) Sessions")
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(continuing)
                    .frame(maxWidth: Layout.panel)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 8)
                }
            }
            .navigationTitle(project == nil ? "Local Sessions" : "In Other Tools")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(role: .close) { dismiss() }.accessibilityLabel("Close")
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Menu {
                        Picker("Continue As", selection: $mode) {
                            Label("The Same Session", systemImage: "arrow.forward").tag(RemoteContinueMode.same)
                            Label("A Copy", systemImage: "plus.square.on.square").tag(RemoteContinueMode.copy)
                            Label("A Session That Follows It", systemImage: "arrow.triangle.branch").tag(RemoteContinueMode.follow)
                        }
                    } label: {
                        Label("Continue As", systemImage: "slider.horizontal.3")
                    }
                    .onChange(of: mode) { Haptics.tick() }
                    .accessibilityLabel("Continue as")
                    .accessibilityValue(Self.modeName(mode))
                    if choosing || !eligible.isEmpty {
                        Button(choosing ? "Cancel" : "Select") {
                            Haptics.tick()
                            choosing.toggle()
                            chosen = []
                        }
                    }
                }
            }
            .task(id: [model.remote.account, model.remote.host?.id, project?.id]) {
                sessions = nil
                filter = SessionListFilter()
                chosen = []
                choosing = false
                await load()
            }
            .task(id: scanning) {
                while scanning, !Task.isCancelled {
                    do { try await Task.sleep(for: .seconds(2)) } catch { return }
                    await load()
                }
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
        .usesFullWidth()
    }

    static func modeName(_ mode: RemoteContinueMode) -> String {
        switch mode {
        case .same: "The same session"
        case .copy: "A copy"
        case .follow: "A session that follows it"
        }
    }

    private func load() async {
        let id = UUID()
        request = id
        problem = nil
        do {
            let loaded = try await model.remote.nativeSessions(in: project)
            guard !Task.isCancelled, id == request else { return }
            if let source = filter.source, loaded?.sessions.contains(where: { $0.tool == source }) != true { filter.source = nil }
            unsupported = loaded == nil
            sessions = loaded?.sessions ?? []
            scanning = loaded?.scanning ?? false
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, id == request else { return }
            problem = error.localizedDescription
            scanning = false
        }
    }

    private func continueChosen(_ keys: [String]) async {
        guard !keys.isEmpty, !continuing, let host = model.remote.host?.id else { return }
        continuing = true
        defer { continuing = false }
        do {
            let result = try await model.remote.continueNativeSessions(keys, mode: mode)
            guard model.remote.host?.id == host else { return }
            choosing = false
            chosen = []
            await model.remote.refresh(chatsOnly: true)
            guard model.remote.host?.id == host else { return }
            if let reason = result.failed.first?.reason {
                Haptics.error()
                problem = result.chats.isEmpty ? reason : "\(result.failed.count) didn’t continue: \(reason)"
                return
            } else {
                Haptics.success()
            }
            guard let first = result.chats.first else { return }
            dismiss()
            if result.chats.count > 1 { model.showToast("bubble.left.and.bubble.right", "Continued \(result.chats.count) sessions in Aux") }
            await model.openMacChat(first.chatID)
        } catch is CancellationError {
            return
        } catch {
            Haptics.error()
            problem = error.localizedDescription
        }
    }
}

/// One other tool's session: its mark, title and where it stands. Tapping continues it in Aux, or, while choosing
/// several, adds it to the ones to continue.
struct CodeNativeSessionRow: View {
    let session: RemoteNativeSession
    var chosen: Binding<Set<String>>?
    var mode: RemoteContinueMode = .same
    var showsDetails = false
    /// Called as its chat opens, for a sheet to get out of the way.
    var opened: () -> Void = {}

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var continuing = false

    private var isChosen: Bool { chosen?.wrappedValue.contains(session.key) ?? false }

    var body: some View {
        Button(action: tap) {
            HStack(spacing: 12) {
                if chosen != nil {
                    Image(systemName: isChosen ? "checkmark.circle.fill" : "circle")
                        .font(AuxFont.headline)
                        .foregroundStyle(isChosen ? palette.ink : palette.inkTertiary)
                        .accessibilityHidden(true)
                }
                if session.tool == "aux" {
                    ArchMark().fill(palette.ink).frame(width: 31, height: 24).accessibilityHidden(true)
                } else {
                    ProviderTile(provider: session.tool, size: 24).accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(session.title)
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                        .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                        .multilineTextAlignment(.leading)
                    Text(detail)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                    if showsDetails, !metadata.isEmpty {
                        Text(metadata)
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkSecondary)
                            .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                            .multilineTextAlignment(.leading)
                    }
                }
                Spacer(minLength: 0)
                if continuing {
                    RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5).frame(width: 14, height: 14)
                } else if chosen == nil {
                    Image(systemName: session.state == .inAux ? "bubble.left" : "arrow.forward")
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .accessibilityHidden(true)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .frame(minHeight: 56)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(continuing)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isChosen ? [.isSelected, .isButton] : .isButton)
        .accessibilityHint(chosen != nil ? "Chooses this session" : session.state == .inAux ? "Opens its chat in Aux" : "Continues it in Aux")
    }

    private var detail: String {
        let tool = RemoteNativeSession.toolName(session.tool)
        let state: String? = switch session.state {
        case .inAux: session.tool == "aux" ? nil : "In Aux"
        case .running: "Running in \(session.holder ?? tool)"
        case .openElsewhere: "Open in \(session.holder ?? tool)"
        case .none: nil
        }
        return [tool, state, session.branch, session.lastActive == .distantPast ? nil : session.lastActive.formatted(.relative(presentation: .named))]
            .compactMap { $0 }.joined(separator: " · ")
    }

    private var metadata: String {
        let folder = session.folder.isEmpty ? nil : (session.folder as NSString).lastPathComponent
        let turns = session.turns == 0 ? nil : "\(session.turns.formatted()) \(session.turns == 1 ? "turn" : "turns")"
        return [folder, session.model, turns, session.tokens.map { "\($0.formatted()) tokens" }]
            .compactMap { $0 }.joined(separator: " · ")
    }

    private func tap() {
        if let chosen {
            Haptics.tick()
            if isChosen { chosen.wrappedValue.remove(session.key) } else { chosen.wrappedValue.insert(session.key) }
            return
        }
        Haptics.tap()
        guard let host = model.remote.host?.id else { return }
        if session.state == .inAux, let chatID = session.chatID, mode == .same || session.tool == "aux" {
            opened()
            Task { await model.openMacChat(chatID) }
            return
        }
        Task {
            continuing = true
            defer { continuing = false }
            do {
                guard model.remote.host?.id == host else { return }
                let result = try await model.remote.continueNativeSessions([session.key], mode: mode)
                guard model.remote.host?.id == host else { return }
                guard let chat = result.chats.first else {
                    Haptics.error()
                    model.showToast("exclamationmark.triangle", result.failed.first?.reason ?? "Couldn’t continue that session.")
                    return
                }
                Haptics.success()
                await model.remote.refresh(chatsOnly: true)
                guard model.remote.host?.id == host else { return }
                opened()
                await model.openMacChat(chat.chatID)
            } catch {
                Haptics.error()
                model.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }
}

extension RemoteNativeSession {
    /// A tool's name as people know it.
    static func toolName(_ tool: String) -> String {
        switch tool {
        case "aux": "Aux"
        case "claude": "Claude Code"
        case "codex": "Codex"
        case "t3": "T3 Code"
        case "opencode": "OpenCode"
        case "cursor": "Cursor"
        case "grok": "Grok"
        case "droid": "Droid"
        case "pi": "Pi"
        case "muse": "Muse"
        case "gemini": "Gemini CLI"
        case "copilot": "Copilot CLI"
        case "kiro": "Kiro"
        case "antigravity": "Antigravity"
        default: tool.capitalized
        }
    }
}
