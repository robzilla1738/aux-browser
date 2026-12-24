import AuxRemote
import SwiftUI

/// The chat header's right side: the code tools a step away (Changes, Terminal and Plan, each its own button on a wide
/// screen; on a phone Changes stays out and the rest top the ⋯ menu as one row), then ⋯ with what you do to the chat
/// (fork, rewind, pin, archive, delete) and its details: model, context, usage, sub-agents, previews and the rest.
/// On a wide iPad the open chat's Changes and Terminal sit in an inspector beside it rather than in a sheet over it.
struct ChatInspector {
    enum Pane: String, CaseIterable {
        case changes, terminal

        var title: String { self == .changes ? "Changes" : "Terminal" }
    }

    /// The pane showing now, if any.
    var shown: Pane?
    var toggle: (Pane) -> Void
}

extension EnvironmentValues {
    @Entry var chatInspector: ChatInspector?
}

struct ChatHeaderControls: View {
    @Binding var showsDetails: Bool
    var rename: () -> Void
    @State private var reviewing: RemoteSession?
    @State private var terminalSession: RemoteSession?
    @State private var browsing: RemoteSession?
    @State private var issues: RemoteGitHubIssueScope?
    @State private var repositories: RemoteProjectRepositoryScope?
    private struct CompilePresentation: Identifiable {
        let id = UUID()
        let preview: RemotePlaybookCompilePreview
    }

    @State private var editingVocabulary: DictationVocabulary.Scope?
    @State private var editingVerifyOnStop = false
    @State private var handoffSession: RemoteSession?
    @State private var compilingPreview: CompilePresentation?
    @State private var showsCanvas = false
    @State private var canvasArtifactID: String?
    @State private var afterDismissal: (() -> Void)?
    #if DEBUG
    @State private var capturingMenu = false
    #endif
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.chatInspector) private var inspector

    private var agent: AgentStore { model.agent }
    private var session: RemoteSession? {
        guard agent.target == .mac, agent.usesRemote, let session = agent.remoteSession else { return nil }
        return model.remote.session(session.id) ?? session
    }
    private var reviewsChanges: Bool {
        guard let session else { return false }
        return RemoteChangesSheet.isAvailable(for: session, features: model.remote.features)
    }
    private var mutates: Bool { agent.supportsRemoteChatMutations && !agent.isSubagentChat }

    var body: some View {
        HStack(spacing: 0) {
            if let session, reviewsChanges {
                tool(.changes, "plus.forwardslash.minus") { reviewing = session }
            }
            if let session, sizeClass == .regular {
                tool(.terminal, "terminal") { terminalSession = session }
                if reviewsChanges { tool("Files", "folder") { browsing = session } }
                if agent.canChangeRemotePlan { planButton }
            }
            if session != nil, !agent.canvasArtifacts.isEmpty {
                tool("Canvas", "doc.richtext", shown: showsCanvas) { openCanvas(nil) }
            }
            menu
        }
        #if DEBUG
        .task(id: agent.remoteSession?.id) {
            guard model.remote.isDemo, agent.remoteSession != nil, MenuCaptureSheet<EmptyView>.requested == "more" else { return }
            try? await Task.sleep(for: .milliseconds(900))
            if !Task.isCancelled { capturingMenu = true }
        }
        .sheet(isPresented: $capturingMenu) {
            MenuCaptureSheet(title: "Chat Actions") { menuItems }
                .environment(\.palette, palette)
        }
        #endif
        .popover(isPresented: $showsDetails, arrowEdge: .top) {
            ChatInfoPanel(close: { showsDetails = false }, perform: closeThen, rename: rename,
                          showIssues: { issues = RemoteGitHubIssueScope.active(in: model) },
                          showRepositories: { repositories = RemoteProjectRepositoryScope.active(in: model) },
                          editVocabulary: { editingVocabulary = model.chatVocabularyScope },
                          showVerifyEditor: { editingVerifyOnStop = true },
                          showHandoff: { handoffSession = $0 },
                          showCompilePlaybook: { compilingPreview = CompilePresentation(preview: $0) },
                          showCanvas: openCanvas)
                .environment(model)
                .environment(\.palette, palette)
                .presentationCompactAdaptation(horizontal: .popover, vertical: .sheet)
                .onDisappear {
                    let action = afterDismissal
                    afterDismissal = nil
                    action?()
                }
        }
        .sheet(item: $reviewing) { session in
            RemoteChangesSheet(session: session)
                .environment(model)
                .environment(\.palette, palette)
        }
        .sheet(item: $browsing) { session in
            CodeFilesSheet(session: session)
                .environment(model)
                .environment(\.palette, palette)
        }
        .sheet(item: $terminalSession) { session in
            RemoteTerminalSheet(session: session)
                .environment(model)
                .environment(\.palette, palette)
        }
        .sheet(item: $issues) { scope in
            RemoteGitHubIssuesSheet(scope: scope)
                .environment(model)
                .environment(\.palette, palette)
        }
        .sheet(item: $repositories) { scope in
            RemoteProjectRepositoriesSheet(scope: scope)
                .environment(model)
                .environment(\.palette, palette)
        }
        .sheet(item: $editingVocabulary) { scope in
            DictationVocabularySheet(scope: scope)
                .environment(model)
                .environment(\.palette, palette)
        }
        .sheet(isPresented: $editingVerifyOnStop) {
            if let config = agent.verifyOnStop {
                VerifyOnStopSheet(agent: agent, config: config)
                    .environment(\.palette, palette)
            }
        }
        .onChange(of: session?.id) { editingVerifyOnStop = false }
        .onChange(of: model.remote.host?.id) { editingVerifyOnStop = false }
        .sheet(item: $handoffSession) { session in
            RemoteHandoffSheet(session: session)
                .environment(model)
                .environment(\.palette, palette)
        }
        .sheet(item: $compilingPreview) { item in
            CompilePlaybookSheet(preview: item.preview)
                .environment(model)
                .environment(\.palette, palette)
        }
        .sheet(isPresented: $showsCanvas) {
            CanvasViewerSheet(initialArtifactID: canvasArtifactID)
                .environment(model)
                .environment(\.palette, palette)
        }
        #if DEBUG
        .task(id: agent.verifyOnStop != nil) {
            if model.remote.isDemo, agent.verifyOnStop != nil, UserDefaults.standard.bool(forKey: "AuxVerifyEditorDemo") {
                editingVerifyOnStop = true
            }
        }
        .task {
            if UserDefaults.standard.bool(forKey: "AuxChanges") { reviewing = model.agent.remoteSession }
            if UserDefaults.standard.bool(forKey: "AuxChatInfo") { showsDetails = true }
        }
        .task(id: model.agent.remoteSession?.id) {
            if model.remote.isDemo, let scope = RemoteGitHubIssueScope.active(in: model),
               UserDefaults.standard.bool(forKey: "AuxGitHubIssuesDemo") {
                try? await Task.sleep(for: .milliseconds(350))
                if !Task.isCancelled { issues = scope }
            }
            if model.remote.isDemo, let scope = RemoteProjectRepositoryScope.active(in: model),
               UserDefaults.standard.string(forKey: "AuxProjectRepositoriesDemo") != nil {
                try? await Task.sleep(for: .milliseconds(350))
                if !Task.isCancelled { repositories = scope }
            }
            if model.remote.isDemo, UserDefaults.standard.bool(forKey: "AuxTerminalDemo") { terminalSession = model.agent.remoteSession }
            if model.remote.isDemo, model.agent.remoteSession != nil, UserDefaults.standard.bool(forKey: "AuxVocabularyDemo") {
                editingVocabulary = model.chatVocabularyScope
            }
            if model.remote.isDemo, let session = model.agent.remoteSession, UserDefaults.standard.bool(forKey: "AuxHandoffDemo") {
                try? await Task.sleep(for: .milliseconds(300))
                if !Task.isCancelled { handoffSession = session }
            }
            if model.remote.isDemo, model.agent.remoteSession != nil, UserDefaults.standard.bool(forKey: "AuxCompilePlaybookDemo") {
                try? await Task.sleep(for: .milliseconds(450))
                if !Task.isCancelled, let preview = model.agent.playbookCompilePreview { compilingPreview = CompilePresentation(preview: preview) }
            }
            if model.remote.isDemo, model.agent.remoteSession != nil, UserDefaults.standard.bool(forKey: "AuxCanvasDemo") {
                try? await Task.sleep(for: .milliseconds(350))
                if !Task.isCancelled { openCanvas(nil) }
            }
            if model.remote.isDemo, model.agent.remoteSession != nil, UserDefaults.standard.bool(forKey: "AuxCustomToolsDemo") {
                try? await Task.sleep(for: .milliseconds(350))
                if !Task.isCancelled { showsDetails = true }
            }
        }
        #endif
    }

    private func openCanvas(_ artifactID: String?) {
        canvasArtifactID = artifactID
        showsCanvas = true
    }

    /// Changes or Terminal: beside the chat when an inspector is there for it, otherwise in a sheet.
    private func tool(_ pane: ChatInspector.Pane, _ symbol: String, present: @escaping () -> Void) -> some View {
        tool(pane.title, symbol, shown: inspector?.shown == pane) {
            if let inspector { inspector.toggle(pane) } else { present() }
        }
    }

    private func tool(_ title: String, _ symbol: String, shown: Bool = false, open: @escaping () -> Void) -> some View {
        Button {
            Haptics.open()
            open()
        } label: {
            Image(systemName: symbol)
                .frame(minWidth: 44, minHeight: 44)
                .background(Circle().fill(shown ? palette.hover : .clear).frame(width: 36, height: 36))
                .contentShape(.rect)
        }
        .accessibilityLabel(title)
        .accessibilityAddTraits(shown ? .isSelected : [])
    }

    private var planButton: some View {
        Button {
            Haptics.tick()
            agent.setRemotePlanMode(!agent.remotePlanMode)
        } label: {
            Image(systemName: agent.remotePlanMode ? "list.clipboard.fill" : "list.clipboard")
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(.rect)
        }
        .disabled(agent.changingRemotePlan)
        .accessibilityLabel("Plan Mode")
        .accessibilityValue(agent.remotePlanMode ? "On" : "Off")
        .accessibilityHint("Plans first, and asks before it changes anything.")
    }

    private var menu: some View {
        Menu {
            menuItems
        } label: {
            Image(systemName: "ellipsis")
                .overlay(alignment: .topTrailing) {
                    // A usage limit nearly spent shows before the details are opened.
                    if ChatInfoPanel.nearlySpent(agent.remoteCLIStatus) {
                        Circle().fill(palette.ink).frame(width: 6, height: 6).offset(x: 6, y: -4)
                    }
                }
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(.rect)
        }
        .simultaneousGesture(TapGesture().onEnded { Haptics.tap() })
        .accessibilityLabel("Chat actions")
        .accessibilityValue(ChatInfoPanel.nearlySpent(agent.remoteCLIStatus) ? "Usage nearly spent" : "")
    }

    /// What the ⋯ menu offers.
    @ViewBuilder
    private var menuItems: some View {
        if let session, sizeClass != .regular {
            ControlGroup {
                Button("Terminal", systemImage: "terminal") { terminalSession = session }
                if reviewsChanges {
                    Button("Files", systemImage: "folder") { browsing = session }
                }
                if agent.canChangeRemotePlan {
                    Toggle(isOn: Binding(get: { agent.remotePlanMode }, set: { agent.setRemotePlanMode($0) })) {
                        Label("Plan", systemImage: "list.clipboard")
                    }
                    .disabled(agent.changingRemotePlan)
                }
            }
            .controlGroupStyle(.compactMenu)
        }
        if !agent.chatDevServers.isEmpty {
            Section("Development Servers") {
                ForEach(agent.chatDevServers) { ChatDevServerMenu(server: $0) }
            }
        }
        if let session {
            if mutates || agent.canRewindRemote, !agent.isSubagentChat {
                Section {
                    if mutates, !agent.messages.isEmpty {
                        Button("Fork Chat", systemImage: "arrow.branch") { Task { await agent.forkRemoteChat() } }
                    }
                    if mutates, agent.stagedRewind != nil {
                        Button("Undo Rewind", systemImage: "arrow.uturn.forward") { Task { await agent.undoRemoteRewind() } }
                    }
                    if !agent.isRunning, agent.messages.dropLast().contains(where: { $0.role == .user }) {
                        Button("Rewind Last Turn", systemImage: "arrow.uturn.backward") { Task { await agent.rewindRemote() } }
                    }
                }
            }
            Section {
                Button(session.pinned ? "Unpin" : "Pin", systemImage: session.pinned ? "pin.slash" : "pin") {
                    model.remote.setPinned(session, !session.pinned)
                }
                Button("Archive", systemImage: "archivebox") { model.archiveOpenChat() }
                if mutates {
                    Button("Delete", systemImage: "trash", role: .destructive) { model.deleteOpenChat() }
                }
            }
        } else if agent.target == .phone, agent.chatID != nil {
            Section {
                Button("Rename…", systemImage: "pencil", action: rename)
                Button("Delete", systemImage: "trash", role: .destructive) { model.deleteOpenChat() }
            }
        }
        Section {
            Button("Chat Details", systemImage: "info.circle") {
                Haptics.open()
                showsDetails = true
            }
        }
    }

    private func closeThen(_ action: @escaping () -> Void) {
        afterDismissal = action
        showsDetails = false
    }
}

/// What the chat runs on, how full its context is, what's left of the provider's usage, the sub-agents it started,
/// and what you can do with it.
struct ChatInfoPanel: View {
    var close: () -> Void
    var perform: (@escaping () -> Void) -> Void
    var rename: () -> Void
    var showIssues: () -> Void
    var showRepositories: () -> Void
    var editVocabulary: () -> Void
    var showVerifyEditor: () -> Void
    var showHandoff: (RemoteSession) -> Void
    var showCompilePlaybook: (RemotePlaybookCompilePreview) -> Void
    var showCanvas: (String?) -> Void
    @State private var showAllSubagents = false
    @State private var showSchemas = false
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOverEnabled
    private var agent: AgentStore { model.agent }
    private var isMacChat: Bool { agent.target == .mac && agent.usesRemote }
    private var session: RemoteSession? { agent.remoteSession.map { model.remote.session($0.id) ?? $0 } }
    private var status: RemoteCLIStatus? { isMacChat ? agent.remoteCLIStatus : nil }
    private var subagents: [DisplayMessage.Step] { agent.subagentSteps }

    var body: some View {
        Group {
            if verticalSizeClass == .compact {
                NavigationStack {
                    ScrollView {
                        content.frame(maxWidth: Layout.panel)
                            .frame(maxWidth: .infinity)
                    }
                    .accessibilityIdentifier("Chat details content")
                    .navigationTitle("Chat details")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .topBarTrailing) { Button(role: .close, action: close) } }
                }
                .frame(minWidth: 304, idealWidth: Layout.panel)
                .presentationSizing(.form)
            } else {
                FitOrScroll { content }
                    .frame(width: 304, alignment: .leading)
            }
        }
        .task { if isMacChat { await agent.refreshDevelopmentPreviews() } }
        .task(id: session?.id) {
            guard isMacChat else { return }
            let store = agent
            async let usage: Void = store.refreshContextUsage()
            async let servers: Void = store.refreshMcpServers()
            async let tools: Void = store.refreshCustomTools()
            async let canvas: Void = store.refreshCanvasArtifacts()
            _ = await (usage, servers, tools, canvas)
        }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 8) {
                runsOn
                if isMacChat, let current = model.remote.model(for: agent.remoteComposerSelection()) { speedControl(current) }
            }
            if isMacChat, let usage = agent.contextUsage {
                contextDetails(usage)
            } else if let context = status?.context, context.size > 0 {
                meter(title: "Context", value: "\(Int((context.fraction * 100).rounded()))% used", fraction: context.fraction,
                      detail: "\(Self.tokens(context.used)) of \(Self.tokens(context.size)) tokens", low: context.fraction > 0.9)
            }
            if let limits = status?.limits, !limits.isEmpty {
                VStack(alignment: .leading, spacing: 14) {
                    ForEach(limits) { limit in
                        let left = max(0, 100 - limit.usedPercent)
                        meter(title: limit.label, value: "\(Int(left.rounded()))% left", fraction: left / 100,
                              detail: limit.resetsAt.map { "Resets \($0.formatted(.relative(presentation: .named)))" }, low: left < 10)
                    }
                }
            }
            if isMacChat, let latest = agent.canvasArtifacts.max(by: { ($0.updatedAt ?? .distantPast) < ($1.updatedAt ?? .distantPast) }) {
                canvasRow(latest: latest, count: agent.canvasArtifacts.count)
            }
            if isMacChat, let mcp = agent.chatMcpServers, !mcp.servers.isEmpty { mcpServers(mcp) }
            if isMacChat, let custom = agent.customTools, !custom.tools.isEmpty { workspaceTools(custom) }
            if !subagents.isEmpty { subagentList }
            // A chat with no Project still lists the previews it serves; following one is kept per Project.
            if isMacChat, model.remote.features.contains(.pairedPreviews),
               agent.canFollowDevelopmentPreview || !agent.pairedDevelopmentPreviews.isEmpty { pairedDevelopmentPreviews }
            if isMacChat, !agent.developmentPreviews.isEmpty { developmentPreviews }
            actions
        }
        .padding(20)
    }

    // MARK: Parts

    /// The model and the device the chat runs on.
    private var runsOn: some View {
        let selection = model.agent.remoteComposerSelection()
        let current = isMacChat ? model.remote.model(for: selection) : nil
        let phoneModel = isMacChat ? nil : model.agent.effectiveModel
        let modelTitle = isMacChat
            ? (current?.shortName ?? selection?.modelId ?? "Default model")
            : (phoneModel.map(PhoneModelButton.name) ?? "Aux")
        return HStack(spacing: 12) {
            if isMacChat, let provider = current?.provider ?? selection?.provider {
                ProviderTile(provider: provider, size: 30)
            } else if let phoneModel {
                PhoneProviderTile(provider: phoneModel.provider, size: 30)
            } else {
                Image(systemName: isMacChat ? "macbook" : Device.symbol)
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .frame(width: 30, height: 30)
                    .background(palette.ink.opacity(0.08), in: .rect(cornerRadius: 9, style: .continuous))
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(modelTitle)
                    .font(AuxFont.headline)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                let account = (isMacChat ? selection?.provider : nil).flatMap { RemoteProviders.isNamedCodex($0) ? model.remote.providerDisplayName($0) : nil }
                Text(account.map { "\($0) · \(whereItRuns)" } ?? whereItRuns)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var whereItRuns: String {
        guard isMacChat else { return "On this \(Device.kind)" }
        let host = model.remote.host?.name ?? "your Mac"
        if let project = model.remote.project(session?.projectID ?? model.remote.newChat.projectID) { return "\(project.name) · \(host)" }
        return "On \(host)"
    }

    /// How fast the model answers: an OpenAI API model's service tier, or Fast Mode where that's the only choice.
    @ViewBuilder
    private func speedControl(_ current: RemoteModel) -> some View {
        let fast = agent.remoteComposerSelection()?.fastMode == true
        if !current.availableServiceTiers.isEmpty {
            let fallback = fast ? "priority" : "auto"
            let tier = agent.remoteSession.map { $0.serviceTier ?? fallback } ?? fallback
            let tiers = current.availableServiceTiers.contains(tier) ? current.availableServiceTiers : [tier] + current.availableServiceTiers
            Menu {
                Picker("Service Tier", selection: Binding(get: { tier }, set: { value in
                    if agent.remoteSession == nil { agent.setRemoteModel(current, fast: value == "priority") }
                    else { agent.setRemoteServiceTier(value) }
                })) {
                    ForEach(tiers, id: \.self) { Text(ModelPicker.serviceTierLabel($0)).tag($0) }
                }
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: "hare")
                        .font(.system(size: 15, weight: .medium))
                        .frame(width: 20)
                        .accessibilityHidden(true)
                    Text("Service Tier").font(AuxFont.body)
                    Spacer(minLength: 8)
                    Text(ModelPicker.serviceTierLabel(tier))
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(palette.inkSecondary)
                        .accessibilityHidden(true)
                }
                .foregroundStyle(palette.ink)
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Service Tier")
            .accessibilityValue(ModelPicker.serviceTierLabel(tier))
        } else if current.supportsFastMode {
            Toggle(isOn: Binding(get: { fast }, set: { agent.setRemoteModel(current, fast: $0) })) {
                HStack(spacing: 12) {
                    Image(systemName: "hare")
                        .font(.system(size: 15, weight: .medium))
                        .frame(width: 20)
                        .accessibilityHidden(true)
                    Text("Fast Mode").font(AuxFont.body)
                }
                .foregroundStyle(palette.ink)
            }
            .tint(palette.isDark ? palette.ink.opacity(0.36) : palette.ink)
            .disabled(!fast && !current.fastModeState.canEnable)
            .frame(minHeight: 44)
        }
    }

    /// The Mac's MCP servers this chat reaches, each switched on or off for it alone.
    private func mcpServers(_ mcp: RemoteChatMcpServers) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline) {
                Text("MCP Servers")
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                Spacer(minLength: 8)
                Text("\(mcp.enabledCount) of \(mcp.servers.count) on")
                    .font(AuxFont.meta)
                    .monospacedDigit()
                    .foregroundStyle(palette.inkSecondary)
            }
            .padding(.bottom, 4)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            ForEach(mcp.servers) { server in
                Toggle(isOn: Binding(get: { server.on }, set: { _ in Task { await agent.toggleMcpServer(server.name) } })) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(server.name)
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.ink)
                        if let hint = server.duplicateHint {
                            HStack(alignment: .firstTextBaseline, spacing: 4) {
                                Image(systemName: "exclamationmark.triangle")
                                    .accessibilityHidden(true)
                                Text(hint)
                            }
                            .font(AuxFont.meta)
                            .foregroundStyle(SwarmTone.warning(palette))
                        }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                }
                .tint(palette.isDark ? palette.ink.opacity(0.36) : palette.ink)
                .frame(minHeight: 44)
                .disabled(agent.changingMcpServers || agent.remoteSession == nil)
            }
        }
    }

    /// What the chat drew on its canvas: the latest artifact, a tap from the viewer.
    private func canvasRow(latest: RemoteCanvasArtifactSummary, count: Int) -> some View {
        let detail = count == 1 ? latest.title : "\(count) artifacts · \(latest.title)"
        return Button {
            Haptics.open()
            perform { showCanvas(latest.id) }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "doc.richtext")
                    .font(.system(size: 15, weight: .medium))
                    .frame(width: 20)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Canvas").font(AuxFont.row)
                    Text(detail)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 8)
                Image(systemName: "chevron.forward")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(palette.inkTertiary)
                    .accessibilityHidden(true)
            }
            .foregroundStyle(palette.ink)
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Canvas")
        .accessibilityValue(detail)
        .accessibilityHint("Opens the chat’s canvas.")
    }

    /// The workspace's own tools (`.aux/tools`, `.opencode/tools`) and global ones, and whether this workspace's tools may run.
    private func workspaceTools(_ custom: RemoteCustomToolsResult) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline) {
                Text("Workspace Tools")
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                Spacer(minLength: 8)
                Text(custom.trustStatus.label)
                    .font(AuxFont.meta)
                    .foregroundStyle(custom.trustStatus == .untrusted ? SwarmTone.warning(palette) : palette.inkSecondary)
            }
            .padding(.bottom, 4)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            if custom.hasWorkspaceTools {
                Toggle(isOn: Binding(get: { custom.trustStatus.isTrusted },
                                     set: { next in Task { await agent.setCustomToolsTrust(next) } })) {
                    Text("Trust Workspace Tools")
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.ink)
                }
                .tint(palette.isDark ? palette.ink.opacity(0.36) : palette.ink)
                .frame(minHeight: 44)
                .disabled(agent.changingCustomToolsTrust)
                .accessibilityHint("Lets this chat run the tools in this workspace’s tool folders.")
            }
            ForEach(custom.tools) { customTool($0) }
        }
    }

    private func customTool(_ tool: RemoteCustomTool) -> some View {
        let failed = tool.error != nil
        let state = failed ? "Couldn’t load" : tool.trusted ? "Trusted" : "Locked"
        return HStack(alignment: .firstTextBaseline, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(tool.name)
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    Text(tool.source.label)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkTertiary)
                        .lineLimit(1)
                }
                if let error = tool.error {
                    Text(error)
                        .font(AuxFont.meta)
                        .foregroundStyle(RemoteTone.error(palette.isDark))
                        .fixedSize(horizontal: false, vertical: true)
                } else if let description = tool.description, !description.isEmpty {
                    Text(description)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 8)
            Image(systemName: failed ? "exclamationmark.triangle" : tool.trusted ? "checkmark" : "lock")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(failed ? RemoteTone.error(palette.isDark) : palette.inkSecondary)
                .accessibilityHidden(true)
        }
        .padding(.vertical, 6)
        .frame(minHeight: 36, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityValue(state)
    }

    /// The context meter and what fills it, then the prompt cache, rate limits and tool schemas: one section, one rhythm.
    private func contextDetails(_ usage: RemoteContextUsage) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            contextBreakdown(usage)
            contextExtras(usage)
        }
    }

    private func contextBreakdown(_ usage: RemoteContextUsage) -> some View {
        let measured = usage.measurement != nil || !usage.estimated
        let count = Self.tokens(usage.displayUsedTokens)
        let capacity = usage.contextWindow > 0 ? "\(count) of \(Self.tokens(usage.contextWindow)) tokens" : "\(count) tokens"
        let compact = usage.autoCompactThreshold.map { " · Auto-compact at \(Self.tokens($0))" } ?? ""
        return VStack(alignment: .leading, spacing: 12) {
            usageMeter(title: "Context", value: usage.contextWindow > 0 ? "\(Self.percent(usage.usedFraction)) used" : "",
                  fraction: usage.contextWindow > 0 ? usage.usedFraction : nil,
                  detail: "\(capacity) · \(measured ? "Measured" : "Estimated")\(compact)", low: usage.usedFraction > 0.9)
            if !usage.nonEmptyCategories.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(usage.nonEmptyCategories) { category in
                        VStack(alignment: .leading, spacing: 4) {
                            metricLine(category.label, value: "\(Self.tokens(category.tokens)) · \(Self.percent(category.share))")
                                .font(AuxFont.meta)
                            inkBar(category.share, height: 3, emphasized: false)
                        }
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel(category.label)
                        .accessibilityValue("\(category.tokens) tokens, \(Self.percent(category.share))")
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func contextExtras(_ usage: RemoteContextUsage) -> some View {
        if let cache = usage.cache, cache.hitRate != nil || cache.expiresAt != nil {
            VStack(alignment: .leading, spacing: 4) {
                metricLine("Prompt Cache", value: cache.hitRate.map { "\(Self.percent($0)) hit" } ?? "")
                    .font(AuxFont.row)
                if let expiry = cache.expiresAt {
                    TimelineView(.periodic(from: .now, by: 1)) { timeline in
                        if cache.isWarm(at: timeline.date) {
                            let ttl = Duration.seconds(expiry.timeIntervalSince(timeline.date).rounded(.up))
                            Text("Warm · \(ttl.formatted(.units(allowed: [.minutes, .seconds], width: .narrow, zeroValueUnits: .show(length: 2))))")
                        } else {
                            Text("Cold")
                        }
                    }
                    .font(AuxFont.meta)
                    .monospacedDigit()
                    .foregroundStyle(palette.ink)
                }
                Text("\(Self.tokens(cache.lastCacheRead)) tokens read · \(Self.tokens(cache.lastCacheWrite)) written")
                    .font(AuxFont.meta.monospacedDigit())
                    .foregroundStyle(palette.inkSecondary)
            }
            .accessibilityElement(children: .combine)
        }
        if let limits = usage.rateLimits {
            remainingMeter("Requests left", remaining: limits.requestsRemaining, limit: limits.requestsLimit,
                           fraction: limits.requestsRemainingFraction, reset: limits.requestsResetAt)
            remainingMeter("Tokens left", remaining: limits.tokensRemaining, limit: limits.tokensLimit,
                           fraction: limits.tokensRemainingFraction, reset: limits.tokensResetAt)
        }
        if !usage.schemas.isEmpty {
            DisclosureGroup(isExpanded: $showSchemas) {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(usage.schemas) { schema in
                        VStack(alignment: .leading, spacing: 2) {
                            metricLine(schema.name, value: Self.tokens(schema.tokens))
                                .font(AuxFont.callout)
                            if let server = schema.server {
                                Text(server).font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
                            }
                        }
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel([schema.name, schema.server].compactMap { $0 }.joined(separator: ", "))
                        .accessibilityValue("\(schema.tokens) tokens")
                    }
                }
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Tool Schemas").font(AuxFont.row)
                    Text("\(usage.schemas.count) tools · \(Self.tokens(usage.totalSchemaTokens)) tokens")
                        .font(AuxFont.meta.monospacedDigit())
                        .foregroundStyle(palette.inkSecondary)
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(.rect)
            }
            .foregroundStyle(palette.ink)
            .tint(palette.inkSecondary)
        }
    }

    @ViewBuilder
    private func remainingMeter(_ title: String, remaining: Int?, limit: Int?, fraction: Double?, reset: Date?) -> some View {
        if let remaining {
            let count = Self.tokens(remaining)
            usageMeter(title: title, value: limit.map { "\(count) of \(Self.tokens($0))" } ?? count, fraction: fraction,
                  detail: reset.map { "Resets \($0.formatted(.relative(presentation: .named)))" },
                  low: fraction.map { $0 < 0.1 } ?? false)
        }
    }

    private func metricLine(_ title: String, value: String, emphasized: Bool = false) -> some View {
        let label = Text(title).foregroundStyle(palette.ink)
        let reading = Text(value)
            .font(AuxFont.meta)
            .monospacedDigit()
            .fontWeight(emphasized ? .bold : nil)
            .foregroundStyle(emphasized ? palette.ink : palette.inkSecondary)
        return ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline) {
                label.fixedSize()
                Spacer(minLength: 8)
                reading.fixedSize()
            }
            VStack(alignment: .leading, spacing: 2) {
                label
                reading
            }
        }
    }

    private func inkBar(_ fraction: Double, height: CGFloat, emphasized: Bool) -> some View {
        GeometryReader { geometry in
            Capsule().fill(palette.ink.opacity(0.08))
                .overlay(alignment: .leading) {
                    Capsule().fill(palette.ink.opacity(emphasized ? 1 : 0.7))
                        .frame(width: geometry.size.width * min(1, max(0, fraction)))
                }
        }
        .frame(height: height)
        .accessibilityHidden(true)
    }

    private func usageMeter(title: String, value: String, fraction: Double?, detail: String?, low: Bool) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            metricLine(title, value: value, emphasized: low).font(AuxFont.row)
            if let fraction {
                inkBar(fraction, height: 5, emphasized: low)
            }
            if let detail {
                Text(detail)
                    .font(AuxFont.meta.monospacedDigit())
                    .foregroundStyle(palette.inkTertiary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func meter(title: String, value: String, fraction: Double, detail: String?, low: Bool) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .firstTextBaseline) {
                Text(title)
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                Spacer(minLength: 8)
                Text(value)
                    .font(AuxFont.meta)
                    .monospacedDigit()
                    .foregroundStyle(low ? palette.ink : palette.inkSecondary)
                    .fontWeight(low ? .semibold : nil)
            }
            GeometryReader { geometry in
                Capsule().fill(palette.ink.opacity(0.08))
                    .overlay(alignment: .leading) {
                        Capsule().fill(palette.ink.opacity(low ? 1 : 0.7))
                            .frame(width: max(5, geometry.size.width * min(1, max(0, fraction))))
                    }
            }
            .frame(height: 5)
            if let detail {
                Text(detail)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkTertiary)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var subagentList: some View {
        let visible = showAllSubagents ? subagents : Array(subagents.prefix(6))
        let hiddenCount = max(0, subagents.count - visible.count)
        return VStack(alignment: .leading, spacing: 4) {
            Text("Sub-agents")
                .font(AuxFont.row)
                .foregroundStyle(palette.ink)
                .padding(.bottom, 4)
            ForEach(visible) { step in
                let preview = step.subagent?.sessionID.flatMap { agent.subagentPreviews[$0] }
                let running = preview?.isWorking ?? (step.state == .running)
                let waiting = preview?.needsYou == true
                Button {
                    guard let id = step.subagent?.sessionID else { return }
                    Haptics.open()
                    perform { Task { await agent.openSubagent(id) } }
                } label: {
                    HStack(spacing: 10) {
                        Group {
                            if running {
                                RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5).frame(width: 11, height: 11)
                            } else if waiting {
                                Circle().fill(RemoteTone.attentionWash).frame(width: 6, height: 6)
                            } else {
                                Circle().fill(palette.inkTertiary).frame(width: 6, height: 6)
                            }
                        }
                        .frame(width: 14)
                        Text(step.subagent?.description ?? step.summary)
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                        Spacer(minLength: 6)
                        if step.subagent?.sessionID != nil {
                            Image(systemName: "chevron.forward")
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(palette.inkTertiary)
                        }
                    }
                    .frame(minHeight: 34)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .disabled(step.subagent?.sessionID == nil)
                .accessibilityValue(waiting ? "Waiting for you" : running ? "Running" : "Done")
            }
            if hiddenCount > 0 {
                Button("Show \(hiddenCount) more") {
                    Haptics.tick()
                    withAnimation(Motion.snappy) { showAllSubagents = true }
                }
                .font(AuxFont.meta.weight(.medium))
                .foregroundStyle(palette.inkSecondary)
                .frame(minHeight: 36, alignment: .leading)
                .buttonStyle(.plain)
            }
        }
    }

    private var pairedDevelopmentPreviews: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(agent.canFollowDevelopmentPreview ? "Mac Project Previews" : "Mac Previews")
                .font(AuxFont.row)
                .foregroundStyle(palette.ink)
            ForEach(agent.pairedDevelopmentPreviews) { preview in
                action(preview.title, "desktopcomputer") { Task { await agent.openPairedDevelopmentPreview(preview) } }
            }
            if agent.canFollowDevelopmentPreview {
                Toggle("Follow Ready Previews", isOn: Binding(get: { agent.followsPairedDevelopmentPreviews },
                                                                set: { agent.setFollowPairedDevelopmentPreviews($0) }))
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .tint(palette.ink)
                    .frame(minHeight: 44)
                    .accessibilityHint("Opens this project’s next ready preview while this chat is open.")
            }
            if agent.canFollowDevelopmentPreview, model.remote.features.contains(.previewReadyAlerts) {
                Toggle("Notify When Ready", isOn: Binding(get: { agent.previewAlertsEnabled },
                                                          set: { enabled in Task { await agent.setPreviewAlerts(enabled) } }))
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .tint(palette.ink)
                    .frame(minHeight: 44)
                    .disabled(agent.previewAlertsBusy)
                    .accessibilityHint("Get an alert when this Project’s next Mac preview is ready.")
            }
            Text("Opens from your paired Mac on your local network or Tailscale.")
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkSecondary)
        }
    }

    private var developmentPreviews: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Tailscale Previews")
                .font(AuxFont.row)
                .foregroundStyle(palette.ink)
            ForEach(agent.developmentPreviews) { preview in
                action(preview.title, "safari") { Task { await agent.openDevelopmentPreview(preview) } }
                if agent.canFollowDevelopmentPreview {
                    Toggle("Follow \(preview.title)", isOn: Binding(get: { agent.followsDevelopmentPreview(preview) },
                                                                     set: { agent.setFollowDevelopmentPreview($0, preview) }))
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .tint(palette.ink)
                        .frame(minHeight: 44)
                        .accessibilityHint("Opens this project’s next ready preview while this chat is open.")
                }
            }
            Text("Opens over your tailnet.")
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkSecondary)
        }
    }

    /// The chat's own actions, as one row of plain buttons under a hairline.
    private var actions: some View {
        VStack(alignment: .leading, spacing: 0) {
            Rectangle().fill(palette.hairline).frame(height: 0.5).padding(.bottom, 6)
            action("New Chat", "square.and.pencil") {
                withAnimation(Motion.snappy) { agent.newChat(target: agent.target) }
            }
            if showsVoiceOverUpdates { voiceOverUpdates }
            if model.chatVocabularyScope != nil {
                action("Dictation Words", "mic", run: editVocabulary)
            }
            if let session, isMacChat {
                if let verify = agent.verifyOnStop {
                    Toggle(isOn: Binding(get: { verify.enabled }, set: { enabled in Task { await agent.setVerifyOnStop(enabled) } })) {
                        HStack(spacing: 12) {
                            Image(systemName: "checkmark.shield")
                                .font(.system(size: 15, weight: .medium))
                                .frame(width: 20)
                            Text("Verify on Stop")
                                .font(AuxFont.body)
                        }
                        .foregroundStyle(palette.ink)
                    }
                    .tint(palette.isDark ? palette.ink.opacity(0.36) : palette.ink)
                    .disabled(agent.changingVerifyOnStop)
                    .frame(minHeight: 44)
                    .accessibilityHint("Runs checks before finishing a turn and records evidence.")
                    Button {
                        Haptics.open()
                        perform(showVerifyEditor)
                    } label: {
                        HStack(spacing: 8) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Checks…").font(AuxFont.callout)
                                Text(verifySummary(verify))
                                    .font(AuxFont.meta.monospacedDigit())
                                    .foregroundStyle(palette.inkSecondary)
                            }
                            .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 0)
                            Image(systemName: "chevron.forward")
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(palette.inkTertiary)
                                .accessibilityHidden(true)
                        }
                        .foregroundStyle(palette.ink)
                        .padding(.leading, 32)
                        .frame(minHeight: 44)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .disabled(agent.changingVerifyOnStop)
                    .accessibilityLabel("Verify on Stop Checks")
                    .accessibilityValue(verifySummary(verify))
                    .accessibilityHint("Edits the commands, auto-detect and timeout.")
                }
                if !model.remote.handoffTargets.filter(\.available).isEmpty {
                    action("Continue on Another Machine…", "arrow.right.circle") { showHandoff(session) }
                }
                if !agent.isRunning, let preview = agent.playbookCompilePreview, preview.eligible {
                    action("Compile to Fast Action…", "bolt.horizontal") { showCompilePlaybook(preview) }
                }
                if RemoteProjectRepositoryScope.active(in: model) != nil {
                    action("Project Repositories", "folder", run: showRepositories)
                }
                if RemoteGitHubIssueScope.active(in: model) != nil {
                    action("GitHub Issues", "exclamationmark.circle", run: showIssues)
                }
                action("Rename…", "pencil", run: rename)
            } else if agent.target == .phone, agent.chatID != nil {
                action("Rename…", "pencil", run: rename)
            }
        }
    }

    private var showsVoiceOverUpdates: Bool {
        #if DEBUG
        if model.remote.isDemo, UserDefaults.standard.bool(forKey: "AuxVoiceOverUpdatesDemo") { return true }
        #endif
        return voiceOverEnabled
    }

    private var voiceOverUpdates: some View {
        @Bindable var model = model
        return Menu {
            Picker("VoiceOver Updates", selection: $model.settings.runAnnouncements) {
                ForEach(RunAnnouncementMode.allCases) { Text($0.title).tag($0) }
            }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "speaker.wave.2")
                    .font(.system(size: 15, weight: .medium))
                    .frame(width: 20)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text("VoiceOver Updates").font(AuxFont.body)
                    Text(model.settings.runAnnouncements.title)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(palette.inkSecondary)
                    .accessibilityHidden(true)
            }
            .foregroundStyle(palette.ink)
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("VoiceOver Updates")
        .accessibilityValue(model.settings.runAnnouncements.title)
    }

    private func action(_ title: String, _ symbol: String, run: @escaping () -> Void) -> some View {
        Button {
            Haptics.tap()
            perform(run)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: symbol)
                    .font(.system(size: 15, weight: .medium))
                    .frame(width: 20)
                Text(title)
                    .font(AuxFont.body)
                Spacer(minLength: 0)
            }
            .foregroundStyle(palette.ink)
            .frame(minHeight: 42)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }

    // MARK: Helpers

    private func verifySummary(_ config: RemoteVerifyOnStopConfig) -> String {
        guard config.hasChatOverride else { return "Project default" }
        let count = config.commands.count
        return [count == 1 ? "1 command" : "\(count) commands", config.autoDetect ? "Auto-detect" : nil,
                VerifyOnStopSheet.timeoutLabel(config.timeoutMs)].compactMap { $0 }.joined(separator: " · ")
    }

    static func nearlySpent(_ status: RemoteCLIStatus?) -> Bool {
        (status?.limits.map { 100 - $0.usedPercent }.min() ?? 100) < 10
    }

    private static func percent(_ fraction: Double) -> String {
        fraction.formatted(.percent.precision(.fractionLength(0)))
    }

    static func tokens(_ count: Int) -> String {
        count >= 1000 ? "\((Double(count) / 1000).formatted(.number.precision(.fractionLength(0...1))))k" : "\(count)"
    }
}

struct RemoteTerminalSheet: View {
    let session: RemoteSession
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @State private var terminal: RemoteTerminalSession?
    @State private var focused = true
    @State private var showComposer = false
    @State private var composerText = ""
    @FocusState private var composerFocused: Bool

    var body: some View {
        let compactHeight = verticalSizeClass == .compact
        NavigationStack {
            VStack(spacing: 0) {
                if let terminal {
                    if terminal.slots.count > 1 {
                        slotStrip(terminal)
                    }
                    ZStack(alignment: .bottom) {
                        RemoteTerminalView(terminal: terminal, focused: $focused)
                            .id(terminal.activeSlot)
                            .padding(.horizontal, 12)
                            .padding(.vertical, compactHeight ? 4 : 8)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .background(palette.card)
                            .overlay {
                                if case .failed(let message) = terminal.phase { notice(message) }
                            }

                        if let selected = terminal.selectedText, !selected.isEmpty {
                            selectionPill(selected, terminal: terminal)
                                .padding(.bottom, 12)
                                .motionTransition(.move(edge: .bottom).combined(with: .opacity))
                        } else if terminal.isScrolledUp {
                            Button {
                                Haptics.tick()
                                terminal.requestScrollToBottom()
                            } label: {
                                Label("Latest", systemImage: "arrow.down")
                                    .font(AuxFont.meta)
                                    .foregroundStyle(palette.ink)
                                    .padding(.horizontal, 12)
                                    .frame(minHeight: 32)
                                    .readableGlass(palette, interactive: true, in: .capsule)
                            }
                            .buttonStyle(.plain)
                            .padding(.bottom, 12)
                            .motionTransition(.opacity)
                            .accessibilityLabel("Jump to latest output")
                        }
                    }
                    .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: terminal.selectedText != nil)

                    VStack(spacing: 8) {
                        if showComposer {
                            composerDrawer(terminal)
                                .motionTransition(.move(edge: .bottom).combined(with: .opacity))
                        }
                        RemoteTerminalKeys(
                            terminal: terminal,
                            focused: $focused,
                            showComposer: $showComposer,
                            composerFocused: $composerFocused
                        )
                    }
                    .padding(.top, 6)
                    .padding(.bottom, compactHeight ? 4 : 8)
                    .background(palette.card)
                    .overlay(alignment: .top) {
                        Rectangle().fill(palette.hairline).frame(height: 0.5)
                    }
                    .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: showComposer)
                } else {
                    palette.card
                }
            }
            .background { palette.card.ignoresSafeArea() }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button(role: .close) { dismiss() } }
                ToolbarItem(placement: .principal) { title }
                ToolbarItem(placement: .topBarTrailing) { actions }
            }
            .navigationBarTitleDisplayMode(.inline)
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.hidden)
        .preferredColorScheme(palette.colorScheme)
        .task {
            guard terminal == nil, let host = model.remote.host?.id else { return }
            terminal = RemoteTerminalSession(
                client: model.remote.client,
                host: host,
                session: session.id,
                demo: model.remote.isDemo,
                supportsStream: model.remote.features.contains(.terminalStream)
            )
        }
        .onDisappear { terminal?.stop() }
        .usesFullWidth()
    }

    private func composerDrawer(_ terminal: RemoteTerminalSession) -> some View {
        let canSend = !composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !terminal.isEnded
        return HStack(alignment: .bottom, spacing: 8) {
            TextField("Type a command or message…", text: $composerText, axis: .vertical)
                .font(AuxFont.callout)
                .foregroundStyle(palette.ink)
                .lineLimit(1...5)
                .focused($composerFocused)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .padding(.leading, 14)
                .padding(.vertical, 9)
                .onSubmit { sendComposer(to: terminal) }

            Button {
                sendComposer(to: terminal)
            } label: {
                Image(systemName: "arrow.up")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(canSend ? (palette.isDark ? Brand.night : Brand.paper) : palette.inkTertiary)
                    .frame(width: 32, height: 32)
                    .background(canSend ? palette.ink : palette.ink.opacity(0.08), in: .circle)
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .padding(4)
            .accessibilityLabel("Send to terminal")
        }
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 22, style: .continuous))
        .padding(.horizontal, 12)
    }

    private func sendComposer(to terminal: RemoteTerminalSession) {
        let text = composerText
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !terminal.isEnded else { return }
        Haptics.tick()
        terminal.paste(text)
        terminal.type("\r")
        composerText = ""
    }

    private func slotStrip(_ terminal: RemoteTerminalSession) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(terminal.slots) { slot in
                    let active = terminal.activeSlot == slot.slot
                    Button {
                        Haptics.tick()
                        terminal.selectSlot(slot.slot)
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "terminal")
                                .font(.system(size: 11, weight: .semibold))
                            Text(slot.title)
                                .font(active ? AuxFont.headline : AuxFont.meta)
                                .lineLimit(1)
                        }
                        .foregroundStyle(active ? (palette.isDark ? Brand.night : Brand.paper) : palette.inkSecondary)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 28)
                        .background(active ? palette.ink : palette.ink.opacity(palette.isDark ? 0.1 : 0.06), in: .capsule)
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(active ? .isSelected : [])
                }
                Button {
                    Haptics.tap()
                    terminal.openNewSlot()
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(palette.inkSecondary)
                        .frame(width: 28, height: 28)
                        .background(palette.ink.opacity(palette.isDark ? 0.1 : 0.06), in: .circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("New terminal shell")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
        }
        .background(palette.card)
        .overlay(alignment: .bottom) {
            Rectangle().fill(palette.hairline).frame(height: 0.5)
        }
    }

    private func selectionPill(_ selected: String, terminal: RemoteTerminalSession) -> some View {
        HStack(spacing: 6) {
            Button {
                UIPasteboard.general.string = selected
                Haptics.success()
                model.showToast("doc.on.doc", "Copied")
                terminal.clearSelection()
            } label: {
                Label("Copy", systemImage: "doc.on.doc")
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.isDark ? Brand.night : Brand.paper)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 32)
                    .background(palette.ink, in: .capsule)
                    .frame(minHeight: 44)
                    .contentShape(.capsule)
            }
            .buttonStyle(.plain)
            Button {
                model.agent.appendTerminalSnippet(selected, heading: "Terminal selection")
                terminal.clearSelection()
                dismiss()
            } label: {
                Label("Send to Chat", systemImage: "arrow.turn.down.left")
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 32)
                    .background(palette.ink.opacity(palette.isDark ? 0.12 : 0.08), in: .capsule)
                    .frame(minHeight: 44)
                    .contentShape(.capsule)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Adds the selection to the chat’s message and closes the terminal.")
            Button {
                Haptics.tick()
                terminal.clearSelection()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.inkSecondary)
                    .frame(width: 44, height: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Clear selection")
        }
        .padding(.leading, 6)
        .readableGlass(palette, interactive: true, in: .capsule)
    }

    /// Recent output, or just the last error, added to the chat's message; the terminal closes to show it.
    private func sendOutput(of terminal: RemoteTerminalSession, errorsOnly: Bool) {
        guard let snippet = terminal.formattedSnippetForChat(preferSelection: false, errorsOnly: errorsOnly) else {
            model.showToast("terminal", "No terminal output yet")
            return
        }
        model.agent.appendTerminalSnippet(snippet.text, heading: snippet.heading)
        dismiss()
    }

    @ViewBuilder
    private func sendItems(_ terminal: RemoteTerminalSession) -> some View {
        Button("Send Error to Chat", systemImage: "exclamationmark.bubble") { sendOutput(of: terminal, errorsOnly: true) }
        Button("Send Recent Output to Chat", systemImage: "text.bubble") { sendOutput(of: terminal, errorsOnly: false) }
    }

    /// The running command and where it runs. The shell strip below switches shells, so the title doesn't.
    private var title: some View {
        VStack(spacing: 0) {
            Text(terminal?.command ?? "Terminal")
                .font(AuxFont.headline)
                .foregroundStyle(palette.ink)
                .lineLimit(1)
            if terminal != nil {
                Text(status)
                    .font(AuxFont.label)
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
                    .contentTransition(.opacity)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var status: String {
        let place = model.remote.host?.name ?? "your Mac"
        switch terminal?.phase {
        case .live: return "On \(place)"
        case .reconnecting: return "Reconnecting…"
        case .ended(let code?): return "Exited with \(code)"
        case .ended: return "Ended"
        case .failed: return "Couldn’t open"
        case .connecting, nil: return "Opening on \(place)…"
        }
    }

    @ViewBuilder
    private var actions: some View {
        if let terminal {
            if terminal.isEnded {
                HStack(spacing: 4) {
                    Button("New Shell", systemImage: "arrow.clockwise") { terminal.start() }
                    Menu {
                        sendItems(terminal)
                    } label: {
                        Image(systemName: "ellipsis")
                    }
                    .accessibilityLabel("Terminal options")
                }
            } else {
                Menu {
                    Section { sendItems(terminal) }
                    Button("New Shell Tab", systemImage: "plus.rectangle.on.rectangle") { terminal.openNewSlot() }
                    Menu("Appearance", systemImage: "textformat.size") {
                        Picker("Cursor", selection: Binding(
                            get: { terminal.appearance.cursor },
                            set: { value in terminal.setLocalAppearance { $0.cursor = value } }
                        )) {
                            ForEach(RemoteTerminalAppearance.CursorStyle.allCases) { style in
                                Text(style.title).tag(style)
                            }
                        }
                        Toggle("Blinking Cursor", isOn: Binding(
                            get: { terminal.appearance.cursorBlink },
                            set: { value in terminal.setLocalAppearance { $0.cursorBlink = value } }
                        ))
                        Divider()
                        Button("Larger Text", systemImage: "textformat.size.larger") {
                            terminal.setLocalAppearance { $0.fontSize = min(22, $0.fontSize + 1) }
                        }
                        Button("Smaller Text", systemImage: "textformat.size.smaller") {
                            terminal.setLocalAppearance { $0.fontSize = max(10, $0.fontSize - 1) }
                        }
                    }
                    if UIPasteboard.general.hasStrings {
                        Button("Paste", systemImage: "doc.on.clipboard") {
                            if let text = UIPasteboard.general.string { terminal.paste(text) }
                        }
                    }
                    Button("Clear Screen", systemImage: "eraser") { terminal.type("\u{0C}") }
                    Divider()
                    Button("End Shell", systemImage: "xmark.circle", role: .destructive) { Task { await terminal.end() } }
                } label: {
                    Image(systemName: "ellipsis")
                }
                .accessibilityLabel("Terminal options")
            }
        }
    }

    private func notice(_ message: String) -> some View {
        VStack(spacing: 12) {
            Text(message)
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
                .multilineTextAlignment(.center)
            Button("Try Again") { terminal?.start() }
                .buttonStyle(RemoteChoiceStyle(prominent: true))
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(palette.card)
    }
}

/// 3-part floating glass accessory bar above the keyboard:
/// leading compose toggle, center scrollable keybar (or D-pad navigation strip), and trailing thumb joystick + keyboard toggle.
private struct RemoteTerminalKeys: View {
    let terminal: RemoteTerminalSession
    @Binding var focused: Bool
    @Binding var showComposer: Bool
    var composerFocused: FocusState<Bool>.Binding
    @State private var showArrows = false
    @Environment(\.palette) private var palette

    private let barHeight: CGFloat = 42

    var body: some View {
        HStack(spacing: 8) {
            // 1. Leading compose drawer toggle
            Button {
                Haptics.tick()
                showComposer.toggle()
                if showComposer {
                    focused = false
                    composerFocused.wrappedValue = true
                } else {
                    composerFocused.wrappedValue = false
                    focused = true
                }
            } label: {
                Image(systemName: showComposer ? "xmark" : "text.bubble")
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(showComposer ? (palette.isDark ? Brand.night : Brand.paper) : palette.ink)
                    .frame(width: barHeight, height: barHeight)
                    .background(showComposer ? palette.ink : .clear, in: .circle)
            }
            .buttonStyle(.plain)
            .glassEffect(.regular.interactive(), in: .circle)
            .accessibilityLabel(showComposer ? "Close command composer" : "Compose command")

            // 2. Center scrollable glass keybar (or D-pad arrows)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 2) {
                    if showArrows {
                        key(symbol: "arrow.left", send: terminal.arrowSequence("D"), label: "Left")
                        key(symbol: "arrow.up", send: terminal.arrowSequence("A"), label: "Up")
                        key(symbol: "arrow.down", send: terminal.arrowSequence("B"), label: "Down")
                        key(symbol: "arrow.right", send: terminal.arrowSequence("C"), label: "Right")
                        key("home", send: "\u{1B}[H", label: "Home")
                        key("end", send: "\u{1B}[F", label: "End")
                        key("pg↑", send: "\u{1B}[5~", label: "Page Up")
                        key("pg↓", send: "\u{1B}[6~", label: "Page Down")
                    } else {
                        key("esc", send: "\u{1B}", label: "Escape")
                        modifierKey(symbol: "control", active: terminal.controlArmed, label: "Control") {
                            terminal.controlArmed.toggle()
                        }
                        modifierKey(symbol: "option", active: terminal.altArmed, label: "Option") {
                            terminal.altArmed.toggle()
                        }
                        key(symbol: "arrow.right.to.line", send: "\t", label: "Tab")
                        key("⌃C", send: "\u{03}", label: "Control C")
                        key("⌃D", send: "\u{04}", label: "Control D")
                        ForEach(["|", "/", "-", "~", "*", "$"], id: \.self) { character in
                            key(character, send: character, label: character)
                        }
                        key(symbol: "delete.left", send: "\u{7F}", label: "Delete")
                        if UIPasteboard.general.hasStrings {
                            Button {
                                Haptics.tick()
                                if let text = UIPasteboard.general.string { terminal.paste(text) }
                            } label: {
                                TerminalKeyCap(symbol: "doc.on.clipboard")
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Paste")
                        }
                    }
                }
                .padding(.horizontal, 8)
            }
            .mask { EdgeFade(width: 10) }
            .frame(height: barHeight)
            .glassEffect(.regular.interactive(), in: .capsule)

            // 3. Trailing thumb joystick + keyboard toggle
            HStack(spacing: 2) {
                TerminalJoystick(
                    active: showArrows,
                    onTap: {
                        Haptics.tick()
                        withAnimation(Motion.snappy) { showArrows.toggle() }
                    },
                    onStep: { code in
                        Haptics.tick()
                        terminal.type(terminal.arrowSequence(code))
                    }
                )

                let isShowingKeyboard = showComposer ? composerFocused.wrappedValue : focused
                Button {
                    Haptics.tick()
                    if showComposer {
                        composerFocused.wrappedValue.toggle()
                    } else {
                        focused.toggle()
                    }
                } label: {
                    TerminalKeyCap(symbol: isShowingKeyboard ? "keyboard.chevron.compact.down" : "keyboard")
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isShowingKeyboard ? "Hide keyboard" : "Show keyboard")
            }
            .padding(.horizontal, 4)
            .frame(height: barHeight)
            .glassEffect(.regular.interactive(), in: .capsule)
        }
        .padding(.horizontal, 12)
    }

    private func modifierKey(symbol: String, active: Bool, label: String, toggle: @escaping () -> Void) -> some View {
        Button {
            Haptics.tick()
            toggle()
        } label: {
            TerminalKeyCap(symbol: symbol, lit: active)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private func key(_ text: String? = nil, symbol: String? = nil, send: String, label: String) -> some View {
        Button {
            Haptics.tick()
            terminal.type(send)
        } label: {
            if let symbol { TerminalKeyCap(symbol: symbol) } else { TerminalKeyCap(text: text ?? "") }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

/// One key in the terminal's key bar: every key, modifier and toggle shares this size, type and lit pill,
/// so text keys, symbols and the joystick sit on one even row.
private struct TerminalKeyCap: View {
    var text: String?
    var symbol: String?
    var lit = false
    var offset: CGSize = .zero
    @Environment(\.palette) private var palette

    static let height: CGFloat = 34
    static let minWidth: CGFloat = 40

    init(text: String) { self.text = text }

    init(symbol: String, lit: Bool = false, offset: CGSize = .zero) {
        self.symbol = symbol
        self.lit = lit
        self.offset = offset
    }

    var body: some View {
        Group {
            if let symbol {
                Image(systemName: symbol).frame(width: 22, height: 20)
            } else {
                Text(text ?? "").padding(.horizontal, 4)
            }
        }
        .font(.system(size: 15, weight: .medium))
        .foregroundStyle(lit ? (palette.isDark ? Brand.night : Brand.paper) : palette.ink)
        .offset(offset)
        .frame(minWidth: Self.minWidth, minHeight: Self.height, maxHeight: Self.height)
        .padding(.horizontal, text == nil ? 0 : 4)
        .background(lit ? palette.ink : .clear, in: .capsule)
    }
}

/// Fades a horizontal scroller's ends so a key cut off at the edge reads as more to scroll, not clipped.
private struct EdgeFade: View {
    let width: CGFloat

    var body: some View {
        HStack(spacing: 0) {
            LinearGradient(colors: [.clear, .black], startPoint: .leading, endPoint: .trailing).frame(width: width)
            Color.black
            LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing).frame(width: width)
        }
    }
}

/// Hold-and-drag thumb joystick for terminal cursor navigation; a quick tap toggles the arrow strip.
private struct TerminalJoystick: View {
    enum Direction: Equatable {
        case up, down, left, right

        var arrowCode: Character {
            switch self {
            case .up: "A"
            case .down: "B"
            case .right: "C"
            case .left: "D"
            }
        }

        var symbol: String {
            switch self {
            case .up: "arrow.up"
            case .down: "arrow.down"
            case .left: "arrow.left"
            case .right: "arrow.right"
            }
        }
    }

    var active: Bool
    var onTap: () -> Void
    var onStep: (Character) -> Void

    @Environment(\.palette) private var palette
    @State private var dragOffset: CGSize = .zero
    @State private var direction: Direction?
    @State private var isFast = false
    @State private var didDrag = false
    @State private var repeatTask: Task<Void, Never>?

    private let deadzone: CGFloat = 10
    private let fastThreshold: CGFloat = 28
    private let maxVisualOffset: CGFloat = 6

    var body: some View {
        TerminalKeyCap(symbol: "arrow.up.and.down.and.arrow.left.and.right", lit: isHighlighted, offset: clampedOffset)
            .contentShape(.rect)
            .overlay(alignment: .top) {
                if let direction {
                    Image(systemName: direction.symbol)
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(palette.ink)
                        .frame(width: 30, height: 30)
                        .readableGlass(palette, interactive: false, in: .circle)
                        .offset(y: -40)
                        .transition(.opacity.combined(with: .scale(scale: 0.85)))
                        .allowsHitTesting(false)
                }
            }
            .animation(Motion.snappy, value: direction)
            .animation(.interactiveSpring(response: 0.22, dampingFraction: 0.78), value: dragOffset)
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { value in
                        dragOffset = value.translation
                        let dx = value.translation.width
                        let dy = value.translation.height
                        let distance = hypot(dx, dy)
                        guard distance >= deadzone else {
                            if direction != nil { stopRepeating() }
                            return
                        }
                        didDrag = true
                        let next: Direction = abs(dx) >= abs(dy)
                            ? (dx > 0 ? .right : .left)
                            : (dy > 0 ? .down : .up)
                        isFast = distance >= fastThreshold
                        if next != direction {
                            startRepeating(next)
                        }
                    }
                    .onEnded { _ in
                        let dragged = didDrag
                        stopRepeating()
                        dragOffset = .zero
                        didDrag = false
                        isFast = false
                        if !dragged {
                            onTap()
                        }
                    }
            )
            .onDisappear { stopRepeating() }
            .accessibilityLabel("Terminal navigation joystick")
            .accessibilityHint("Hold and drag in any direction to move the cursor, or tap to toggle arrow keys.")
    }

    private var isHighlighted: Bool { active || direction != nil }

    private var clampedOffset: CGSize {
        let distance = hypot(dragOffset.width, dragOffset.height)
        guard distance > 0 else { return .zero }
        let clamped = min(distance, maxVisualOffset)
        let scale = clamped / distance
        return CGSize(width: dragOffset.width * scale, height: dragOffset.height * scale)
    }

    private func startRepeating(_ next: Direction) {
        repeatTask?.cancel()
        direction = next
        onStep(next.arrowCode)
        repeatTask = Task { @MainActor in
            // Brief initial pause before auto-repeat, then velocity-sensitive cadence.
            try? await Task.sleep(for: .milliseconds(260))
            while !Task.isCancelled, direction == next {
                onStep(next.arrowCode)
                let delayMs = isFast ? 75 : 165
                try? await Task.sleep(for: .milliseconds(delayMs))
            }
        }
    }

    private func stopRepeating() {
        repeatTask?.cancel()
        repeatTask = nil
        direction = nil
    }
}
