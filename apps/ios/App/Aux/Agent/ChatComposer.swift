import AuxAI
import AuxCore
import AuxRemote
import PhotosUI
import SwiftUI

/// The chat's composer, as the desktop's (chat/composer): one card with the message above its controls.
/// The access, project and model controls have their own row at accessibility text sizes in a Mac chat. How
/// full its context is and what's left of its usage are in the header's ⋯. Nothing above it but what you attach.
struct ChatComposer: View {
    var focused: FocusState<Bool>.Binding
    @Binding var showAttachPicker: Bool

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.verticalSizeClass) private var heightClass
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ScaledMetric(relativeTo: .body) private var promptWidth: CGFloat = 160
    @State private var rowWidth: CGFloat = 0
    @ScaledMetric(relativeTo: .callout) private var skillLineHeight: CGFloat = 20
    @State private var dictation: DictatedChatDraft?
    @State private var pickingPhotos = false
    @State private var pickedPhotos: [PhotosPickerItem] = []
    @State private var pickingFiles = false
    @State private var showsOutbox = false
    @State private var comparing = false
    @State private var savedPromptScope: SavedPrompt.Scope?
    @State private var attachPickerTriggeredByAt = false
    @State private var symbolSearch: SymbolSearch?
    @State private var expandingPromptID: String?
    /// Where the caret is, for a line break from a hardware keyboard.
    @State private var selection: TextSelection?
    /// What the field holds. It's the field's own while you type; the chat's draft follows it (see `DraftSync`).
    @State private var fieldText = ""
    @State private var draftSync = DraftSync()
    #if DEBUG
    @State private var startedDictationDemo = false
    @State private var startedSavedPromptsDemo = false
    #endif

    private var agent: AgentStore { model.agent }
    private var isRemoteChat: Bool { agent.target == .mac && agent.usesRemote }

    private struct Suggestion: Identifiable {
        let name: String
        let draft: String
        let range: Range<String.Index>
        let source: String?
        let detail: String?
        let provider: RemoteProviderInvocation?
        /// An Aux command, like `/swarm`, that the composer runs itself.
        var command: String? = nil
        /// A custom slash command from the Mac's agent files.
        var agentCommand: RemoteAgentCommand? = nil
        /// An MCP server's prompt template, expanded on the Mac when chosen.
        var mcpPrompt: RemoteMcpPrompt? = nil
        var icon: String? = nil
        var id: String {
            if let agentCommand { return "agent:" + agentCommand.id }
            if let mcpPrompt { return "mcp:" + mcpPrompt.id }
            return command.map { "command:" + $0 } ?? provider.map { "provider:" + $0.token } ?? "aux:" + name
        }
        var title: String { command ?? provider?.token ?? name }
        var symbol: String {
            if let icon { return icon }
            if mcpPrompt != nil { return "puzzlepiece.extension" }
            if agentCommand != nil { return "doc.text" }
            return provider == nil ? "book.closed" : "terminal"
        }
        var lines: [String] { [source, detail].compactMap { $0?.nilIfEmpty } }
    }

    /// An `@` token being typed in a Mac chat: choosing what to attach, or searching symbols or MCP resources.
    private struct MentionQuery: Equatable {
        enum Mode: Equatable { case kinds, symbols, resources }
        let mode: Mode
        let query: String
        let draft: String
        let range: Range<String.Index>
    }

    private enum MentionItem: Identifiable {
        case kind(ComposerMention.Kind)
        case tab
        case symbol(RemoteCodeSymbol)
        case resource(RemoteMcpResource)

        var id: String {
            switch self {
            case .kind(let kind): "kind:" + kind.rawValue
            case .tab: "tab"
            case .symbol(let symbol): "symbol:" + symbol.id
            case .resource(let resource): "resource:" + resource.id
            }
        }
    }

    private struct SymbolSearch {
        let query: String
        let results: [RemoteCodeSymbol]
    }

    /// `/swarm <task>` runs the task as a swarm with this chat as coordinator, where the Mac offers swarms.
    private var offersSwarm: Bool {
        isRemoteChat && (model.remote.isDemo || model.remote.features.contains(.swarm))
    }

    private var suggestions: [Suggestion] {
        guard focused.wrappedValue else { return [] }
        let text = fieldText
        let runtime = isRemoteChat ? agent.activeProviderRuntime : nil
        let trigger: (prefix: RemoteProviderRuntime.Prefix, query: String, range: Range<String.Index>)
        let caret = self.caret(in: text)
        let beforeCaret = text[..<caret]
        let start = beforeCaret.lastIndex(where: \.isWhitespace).map { text.index(after: $0) } ?? text.startIndex
        if runtime != nil, text[start..<caret].hasPrefix("$") {
            let end = text[caret...].firstIndex(where: \.isWhitespace) ?? text.endIndex
            trigger = (.skill, String(text[text.index(after: start)..<caret]), start..<end)
        } else {
            guard text.hasPrefix("/"), !agent.selectedProviderCommands.contains(where: { $0.prefix == .command }) else { return [] }
            let query = text.dropFirst().trimmingCharacters(in: .whitespaces)
            guard !query.contains("/"), !query.contains(where: \.isNewline) else { return [] }
            trigger = (.command, query, text.startIndex..<text.endIndex)
        }
        let providers = runtime.map { active in
            active.commands.filter { $0.prefix == trigger.prefix && matchesSuggestion($0.name, query: trigger.query) }.map { command in
                Suggestion(name: command.name, draft: text, range: trigger.range, source: model.remote.providerDisplayName(active.provider),
                           detail: command.description ?? command.hint, provider: active.choose(command))
            }
        } ?? []
        // `/swarm` leads, and stands in for the Mac's swarm skill of the same name.
        let bareCommand = trigger.prefix == .command && !text.contains(where: \.isWhitespace)
        let swarm = offersSwarm && bareCommand && (trigger.query.isEmpty || "swarm".hasPrefix(trigger.query.lowercased()))
        var names = isRemoteChat ? model.remote.skills.map(\.name) : model.settings.skills.filter(\.isEnabled).map(\.name)
        if swarm { names.removeAll { $0.lowercased() == "swarm" } }
        let aux = Set(names).filter { matchesSuggestion($0, query: trigger.query) }.sorted {
            $0.localizedStandardCompare($1) == .orderedAscending
        }.map { name in
            Suggestion(name: name, draft: text, range: trigger.range, source: providers.isEmpty ? nil : "Aux skill", detail: nil, provider: nil)
        }
        var commands = swarm
            ? [Suggestion(name: "swarm", draft: text, range: trigger.range, source: "Aux", detail: "Run a task as a team of agents, led by this chat",
                          provider: nil, command: "/swarm", icon: "person.3")]
            : []
        if isRemoteChat, model.remote.features.contains(.chatGoals), bareCommand, "goal".hasPrefix(trigger.query.lowercased()) {
            commands.append(Suggestion(name: "goal", draft: text, range: trigger.range, source: "Aux",
                                       detail: "Set a goal for this chat, pause it or resume it", provider: nil, command: "/goal", icon: "target"))
        }
        guard isRemoteChat, bareCommand else {
            return commands + aux.filter { skill in !commands.contains { $0.name == skill.name.lowercased() } } + providers
        }
        if "moa".hasPrefix(trigger.query.lowercased()) {
            commands.append(Suggestion(name: "moa", draft: text, range: trigger.range, source: "Aux", detail: "Combine answers from multiple models",
                                       provider: nil, command: "/moa", icon: "square.stack.3d.up"))
        }
        let custom = agent.agentCommands.filter { matchesSuggestion($0.name, query: trigger.query) }.map { command in
            Suggestion(name: "/\(command.name)", draft: text, range: trigger.range, source: command.source ?? "Command",
                       detail: command.description, provider: nil, agentCommand: command)
        }
        let prompts = agent.mcpPrompts.filter { matchesSuggestion($0.name, query: trigger.query) }.map { prompt in
            Suggestion(name: prompt.name, draft: text, range: trigger.range, source: "MCP · \(prompt.server)",
                       detail: prompt.description, provider: nil, mcpPrompt: prompt)
        }
        return commands + aux.filter { skill in !commands.contains { $0.name == skill.name.lowercased() } } + custom + prompts + providers
    }

    /// Where the caret is in `text`, or its end.
    private func caret(in text: String) -> String.Index {
        if case .selection(let range) = selection?.indices, range.upperBound <= text.endIndex { range.upperBound } else { text.endIndex }
    }

    private var mentionQuery: MentionQuery? {
        guard isRemoteChat, focused.wrappedValue, !resting, privateAnswer == nil else { return nil }
        let text = fieldText
        let cursor = caret(in: text)
        let before = text[..<cursor]
        for (token, mode) in [("@symbols ", MentionQuery.Mode.symbols), ("@mcp ", .resources)] {
            guard let found = before.range(of: token, options: .backwards),
                  found.lowerBound == text.startIndex || text[text.index(before: found.lowerBound)].isWhitespace else { continue }
            let query = text[found.upperBound..<cursor]
            guard !query.contains(where: \.isNewline) else { continue }
            return MentionQuery(mode: mode, query: query.trimmingCharacters(in: .whitespaces), draft: text, range: found.lowerBound..<cursor)
        }
        let start = before.lastIndex(where: \.isWhitespace).map { text.index(after: $0) } ?? text.startIndex
        guard text[start..<cursor].hasPrefix("@") else { return nil }
        let end = text[cursor...].firstIndex(where: \.isWhitespace) ?? text.endIndex
        let query = MentionQuery(mode: .kinds, query: String(text[text.index(after: start)..<cursor]), draft: text, range: start..<end)
        return mentionItems(query).isEmpty ? nil : query
    }

    private func mentionItems(_ query: MentionQuery) -> [MentionItem] {
        switch query.mode {
        case .kinds:
            let typed = query.query.lowercased()
            let items = ComposerMention.Kind.allCases.map(MentionItem.kind) + [.tab]
            return typed.isEmpty ? items : items.filter { item in
                let row = mentionRow(item)
                return row.title.dropFirst().hasPrefix(typed) || row.lines.contains { $0.localizedStandardContains(typed) }
            }
        case .symbols:
            guard let search = symbolSearch, search.query == query.query, !query.query.isEmpty else { return [] }
            return search.results.map(MentionItem.symbol)
        case .resources:
            return agent.mcpResources.filter { resource in
                query.query.isEmpty || [resource.name, resource.server, resource.uri].contains { $0.localizedStandardContains(query.query) }
            }.map(MentionItem.resource)
        }
    }

    private func mentionRow(_ item: MentionItem) -> (symbol: String, title: String, lines: [String]) {
        switch item {
        case .kind(.symbols): (ComposerMention.Kind.symbols.symbolName, "@symbols", ["Search Symbols"])
        case .kind(.mcp): (ComposerMention.Kind.mcp.symbolName, "@mcp", ["MCP Resources"])
        case .kind(let kind): (kind.symbolName, kind.token, [kind.title])
        case .tab: ("square.on.square", "@tab", ["Attach a Tab"])
        case .symbol(let symbol):
            (ComposerMention.Kind.symbols.symbolName, symbol.name,
             [[symbol.kind, symbol.containerName].compactMap { $0?.nilIfEmpty }.joined(separator: " · ").nilIfEmpty,
              symbol.path + (symbol.line.map { ":\($0)" } ?? "")].compactMap { $0 })
        case .resource(let resource):
            (ComposerMention.Kind.mcp.symbolName, resource.name,
             [resource.server, resource.uri == resource.name ? nil : resource.uri].compactMap { $0 })
        }
    }

    private var symbolQuery: String? {
        guard let query = mentionQuery, query.mode == .symbols, !query.query.isEmpty else { return nil }
        return query.query
    }

    private func matchesSuggestion(_ name: String, query: String) -> Bool {
        query.isEmpty || name.localizedStandardContains(query)
    }

    var body: some View {
        @Bindable var agent = model.agent
        let suggestions = suggestions
        VStack(alignment: .leading, spacing: 8) {
            if case .unavailable(let message) = model.voice.state {
                HStack(spacing: 8) {
                    Text(message)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button {
                        Haptics.tap()
                        model.voice.dismissError()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(palette.inkTertiary)
                            .frame(minWidth: 32, minHeight: 32)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Dismiss voice notice")
                }
                .padding(.horizontal, 12)
                .contentShape(.rect)
                .onTapGesture { model.voice.dismissError() }
                .transition(.opacity)
            }
            if isRemoteChat, let notice = agent.attachments.notice {
                Text(notice)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .padding(.horizontal, 12)
                    .transition(.opacity)
            }
            if showAttachPicker {
                AttachPicker(close: {
                    attachPickerTriggeredByAt = false
                    withAnimation(Motion.snappy) { showAttachPicker = false }
                }) { page in
                    withAnimation(Motion.snappy) {
                        agent.cancelPageRead()
                        agent.attachedPage = page
                        showAttachPicker = false
                        if attachPickerTriggeredByAt, Self.endsWithAttachTrigger(agent.draft) { agent.draft.removeLast() }
                        attachPickerTriggeredByAt = false
                    }
                }
                .id(agent.chatID)
                .motionTransition(.move(edge: .bottom).combined(with: .opacity))
            }
            if !suggestions.isEmpty {
                suggestionList(suggestions)
            } else if let mention = mentionQuery {
                mentionList(mention)
            }
            VStack(alignment: .leading, spacing: 0) {
                if isRemoteChat, !agent.attachments.items.isEmpty || agent.attachments.preparing > 0 { attachedFiles }
                if let page = agent.attachedPage { attachment(page) }
                if isRemoteChat, !agent.attachedMentions.isEmpty || agent.loadingMentionKind != nil { attachedMentions }
                if isRemoteChat, let banner = agent.outboxBanner {
                    Button { showsOutbox = true } label: {
                        switch banner {
                        case .failed(let count):
                            Label(count == 1 ? "Couldn’t send to \(model.macName)" : "\(count) couldn’t send to \(model.macName)",
                                  systemImage: "exclamationmark.triangle")
                                .font(AuxFont.meta.weight(.medium))
                                .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                                .frame(minHeight: 44)
                                .padding(.horizontal, 12)
                        case .queued(let count):
                            Label(count == 1 ? "Queued for \(model.macName)" : "\(count) queued for \(model.macName)",
                                  systemImage: "tray.full")
                                .font(AuxFont.meta.weight(.medium))
                                .foregroundStyle(palette.ink)
                                .frame(minHeight: 44)
                                .padding(.horizontal, 12)
                        }
                    }
                    .buttonStyle(.plain)
                    .padding(.horizontal, 4)
                }
                // One row at rest; the field keeps its place when the controls join it, so focus never drops.
                HStack(spacing: 2) {
                    if resting { addMenu }
                    field
                        // Give the prompt first claim on the row, but let it shrink beside the fixed hit targets. A row
                        // wider than an upright phone's has room for a longer one.
                        .frame(maxWidth: resting ? min(promptWidth * 1.5, max(promptWidth, rowWidth - 230)) : nil)
                        .layoutPriority(resting ? 3 : 0)
                    if resting {
                        Spacer(minLength: 0)
                            .frame(height: 44)
                            .contentShape(.rect)
                            .onTapGesture { focused.wrappedValue = true }
                        if isRemoteChat { ComposerModelButton() } else { PhoneModelButton() }
                        trailingControls
                    }
                }
                .padding(.horizontal, resting ? 8 : 0)
                .frame(minHeight: resting ? 52 : nil)
                .onGeometryChange(for: CGFloat.self, of: { $0.size.width }) { rowWidth = $0 }
                if !resting { controls }
            }
            .readableGlass(palette, interactive: true, in: .rect(cornerRadius: 26, style: .continuous))
        }
        .sheet(isPresented: $showsOutbox) { RemoteOutboxSheet(session: agent.pendingOutbox.first?.session) }
        .sheet(item: $savedPromptScope) { scope in SavedPromptsSheet(scope: scope) }
        .sheet(isPresented: $comparing) { CompareSheet() }
        .frame(maxWidth: Layout.reading)
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
        .frame(maxWidth: .infinity)
        .animation(snappy, value: agent.attachedPage)
        .animation(snappy, value: agent.attachments.items.map(\.id))
        .animation(snappy, value: agent.attachedMentions)
        .animation(snappy, value: agent.loadingMentionKind)
        .animation(snappy, value: agent.attachments.notice)
        .animation(snappy, value: resting)
        .animation(snappy, value: canSend)
        .animation(snappy, value: showsStop)
        .animation(snappy, value: model.voice.isActive)
        .modifier(ComposerLifecycle(composer: self))
        #if DEBUG
        .task {
            if model.remote.isDemo, UserDefaults.standard.bool(forKey: "AuxCompareDemo") {
                try? await Task.sleep(for: .milliseconds(700))
                comparing = true
            }
        }
        #endif
    }

    /// At rest, with nothing typed or attached and the field not in use, the composer is one row: add, the field,
    /// the model, the microphone and Stop during a run. Typing opens the full card with access and send.
    private var resting: Bool {
        !focused.wrappedValue && agent.draft.isEmpty && dictation == nil && agent.attachedPage == nil
            && agent.attachments.items.isEmpty && agent.attachments.preparing == 0
            && agent.attachedMentions.isEmpty && agent.loadingMentionKind == nil && !typeSize.isAccessibilitySize
    }

    private var snappy: Animation { Motion.respectingReduceMotion(Motion.snappy, reduceMotion) }

    private var privateAnswer: Binding<String>? {
        guard isRemoteChat, let suspended = agent.pendingSuspension, suspended.questions.count == 1,
              let question = suspended.questions.first, question.secret, let scope = agent.questionScope(for: suspended) else { return nil }
        let drafts = agent.questionDrafts
        return Binding(get: { drafts.draft(scope).answer(question.id).typed }, set: { text in
            drafts.updateAnswer(question, in: scope) { $0.typed = text }
        })
    }

    @ViewBuilder private var field: some View {
        if let privateAnswer {
            SecureField("Your answer", text: privateAnswer, prompt: palette.prompt("Your answer"))
                .font(AuxFont.body)
                .foregroundStyle(palette.ink)
                .focused(focused)
                .accessibilityIdentifier("composer.field")
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .padding(.horizontal, resting ? 6 : 16)
                .padding(.top, resting ? 0 : 14)
                .padding(.bottom, resting ? 0 : 6)
                .submitLabel(.send)
                .onSubmit { send() }
        } else { ordinaryField }
    }

    private var ordinaryField: some View {
        TextField(placeholder, text: typedText, selection: $selection, prompt: palette.prompt(placeholder), axis: .vertical)
                    .font(AuxFont.body)
                    .foregroundStyle(palette.ink)
                    .tint(palette.ink)
                    .lineLimit(1...6)
                    .accessibilityIdentifier("composer.field")
                    .focused(focused)
                    .disabled(dictation != nil || agent.sendingProviderCommand)
                    .padding(.horizontal, resting ? 6 : 16)
                    .padding(.top, resting ? 0 : 14)
                    .padding(.bottom, resting ? 0 : 6)
                    .onChange(of: agent.draft) { _, value in
                        model.voice.dismissError()
                        let wantsPicker = !isRemoteChat && Self.endsWithAttachTrigger(value)
                        if wantsPicker {
                            attachPickerTriggeredByAt = true
                            if !showAttachPicker {
                                withAnimation(Motion.snappy) { showAttachPicker = true }
                            }
                        } else if attachPickerTriggeredByAt {
                            attachPickerTriggeredByAt = false
                            if showAttachPicker {
                                withAnimation(Motion.snappy) { showAttachPicker = false }
                            }
                        }
                    }
                    .syncsDraft($fieldText, with: presentedDraft, sync: $draftSync) { typed in
                        if dictation == nil { agent.fieldSaved(typed) }
                    }
                    .messageReturn(text: $fieldText, selection: $selection, focused: focused) {
                        if let suggestion = self.suggestions.first { insertSuggestion(suggestion) }
                        else if let mention = mentionQuery, let item = mentionItems(mention).first { pick(item, in: mention) }
                        else { send() }
                    }
    }

    /// What follows the composer through a chat's life: a new chat clears what was half done, and the sample Mac's
    /// demos start themselves.
    private struct ComposerLifecycle: ViewModifier {
        let composer: ChatComposer
        func body(content: Content) -> some View { composer.lifecycle(content) }
    }

    fileprivate func lifecycle(_ content: some View) -> some View {
        content
        .onChange(of: agent.chatID) {
            if dictation != nil { model.voice.cancel() }
            model.voice.dismissError()
            dictation = nil
            attachPickerTriggeredByAt = false
            showAttachPicker = false
        }
        .onChange(of: model.voice.isActive) { _, active in
            if !active { dictation = nil }
        }
        .task(id: "\(isRemoteChat)-\(agent.chatID ?? "new")-\(agent.remoteComposerProject()?.id ?? "")") {
            if isRemoteChat { await agent.refreshComposerCatalog() }
        }
        .task(id: symbolQuery) {
            guard let query = symbolQuery else { return }
            try? await Task.sleep(for: .milliseconds(220))
            guard !Task.isCancelled else { return }
            let results = await agent.searchCodeSymbols(query)
            guard !Task.isCancelled else { return }
            symbolSearch = SymbolSearch(query: query, results: results)
        }
        #if DEBUG
        .onAppear {
            TypingCheck.startIfRequested {
                if let session = agent.remoteSession { await agent.openRemote(session) }
            }
        }
        .task {
            // The project menu shows once the composer opens, so the worktree sheet's screenshot types a first line.
            if model.remote.isDemo, agent.remoteSession == nil, UserDefaults.standard.bool(forKey: "AuxWorktreeSheetDemo") {
                agent.draft = "Add sign in with Apple"
            }
        }
        .task(id: agent.chatID) {
            if model.remote.isDemo, isRemoteChat, agent.attachedMentions.isEmpty, UserDefaults.standard.bool(forKey: "AuxMentionsDemo") {
                agent.attachedMentions = [
                    ComposerMention(id: "diff:unstaged", kind: .diff, label: "@diff", detail: "3 files",
                                    content: "diff --git a/Sources/Onboarding.swift b/Sources/Onboarding.swift"),
                    ComposerMention(id: "console:recent", kind: .console, label: "@console", detail: "2 errors",
                                    content: "TypeError: Cannot read properties of undefined (reading 'user')"),
                ]
            }
        }
        .task(id: agent.activeProviderRuntime?.generation) {
            if model.remote.isDemo, agent.remoteSession?.id == "s4", agent.activeProviderRuntime != nil,
               UserDefaults.standard.bool(forKey: "AuxACPCommandsDemo") {
                agent.draft = "/review"
                focused.wrappedValue = true
            }
        }
        .task(id: agent.remoteSession?.id) {
            if model.remote.isDemo, agent.remoteSession != nil, !startedSavedPromptsDemo,
               UserDefaults.standard.bool(forKey: "AuxSavedPromptsDemo"), let scope = agent.promptScope {
                startedSavedPromptsDemo = true
                await agent.promptStash.seedDemo(in: scope)
                if UserDefaults.standard.bool(forKey: "AuxRestoreSavedPromptDemo"),
                   let report = agent.promptStash.prompts(in: scope).first(where: { !$0.files.isEmpty }) {
                    try? await agent.restoreStashedDraft(report.id, in: scope)
                } else {
                    savedPromptScope = scope
                }
            }
            if model.remote.isDemo, agent.remoteSession != nil, !startedDictationDemo,
               UserDefaults.standard.bool(forKey: "AuxDictationDemo"),
               ProcessInfo.processInfo.environment["AUX_VOICE_TEXT"] != nil, !model.voice.isActive {
                startedDictationDemo = true
                startDictation()
            }
        }
        #endif
        .photosPicker(isPresented: $pickingPhotos, selection: $pickedPhotos, maxSelectionCount: 6, matching: .images, preferredItemEncoding: .current)
        .onChange(of: pickedPhotos) { _, photos in
            guard !photos.isEmpty else { return }
            agent.attachments.add(photos: photos)
            pickedPhotos = []
        }
        .fileImporter(isPresented: $pickingFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { picked in
            if case .success(let files) = picked { agent.attachments.add(files: files) }
        }
    }

    // MARK: Controls

    @ViewBuilder
    private var controls: some View {
        Group {
            if isRemoteChat && typeSize.isAccessibilitySize {
                // Only add a second row when a text label actually fits on it; icon-only controls stay on one balanced row.
                ViewThatFits(in: .horizontal) {
                    remoteSingleRow(access: true, project: true)
                    remoteTwoRow(access: true, project: false)
                    remoteSingleRow(access: false, project: false)
                    remoteTwoRow(access: false, project: false)
                }
            } else {
                HStack(spacing: 2) {
                    addMenu
                    if isRemoteChat { remoteLeadingControls }
                    Spacer(minLength: 4)
                    if isRemoteChat { ComposerModelButton() } else { PhoneModelButton() }
                    trailingControls
                }
            }
        }
        .padding(.horizontal, 8)
        .padding(.bottom, 8)
    }

    private func remoteSingleRow(access: Bool, project: Bool) -> some View {
        HStack(spacing: 2) {
            addMenu
            leading(access: access, project: project)
            Spacer(minLength: 4)
            ComposerModelButton()
            trailingControls
        }
    }

    private func remoteTwoRow(access: Bool, project: Bool) -> some View {
        VStack(spacing: 2) {
            HStack(spacing: 2) {
                leading(access: access, project: project)
                Spacer(minLength: 4)
                ComposerModelButton()
            }
            HStack(spacing: 2) {
                addMenu
                Spacer(minLength: 4)
                trailingControls
            }
        }
    }

    private var showsStop: Bool {
        agent.isRunning || agent.isStopping || agent.attachments.isSending
    }

    private var trailingControls: some View {
        let answering = agent.pendingQuestion != nil || (isRemoteChat && agent.pendingSuspension != nil)
        let sends = canSend && (!agent.isRunning || answering || agent.canSteer)
        return HStack(spacing: showsStop ? 0 : 6) {
            if agent.sendingProviderCommand && !model.voice.isActive {
                ProgressView()
                    .controlSize(.small)
                    .frame(width: 44, height: 44)
                    .accessibilityLabel("Sending provider command")
            } else {
                micButton
            }
            if showsStop { stopButton }
            if sends && !model.voice.isActive {
                sendButton(steers: isRemoteChat && agent.isRunning && !answering)
            }
        }
        .fixedSize()
    }

    private var stopButton: some View {
        let uploading = agent.attachments.isSending
        let stopping = agent.isStopping && !uploading
        return Button {
            // A tap that began on Cancel Upload must not interrupt the reply if the upload just finished.
            guard uploading == agent.attachments.isSending, uploading || (agent.isRunning && !agent.isStopping) else { return }
            // The store owns upload cancellation and remote stop feedback.
            if !uploading && (!isRemoteChat || agent.remoteSession == nil) { Haptics.close() }
            agent.stop()
        } label: {
            ZStack {
                Circle().fill(palette.ink.opacity(palette.isDark ? 0.85 : 0.95))
                if stopping {
                    RemoteSpinner(color: palette.isDark ? Brand.night : Brand.paper, lineWidth: 1.5)
                        .frame(width: 14, height: 14)
                } else {
                    Image(systemName: "square.fill")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(palette.isDark ? Brand.night : Brand.paper)
                }
            }
            .frame(width: 32, height: 32)
            .frame(width: 44, height: 44)
            .contentShape(.circle)
        }
        .buttonStyle(.pressable)
        .pointerHighlight(in: .circle)
        .disabled(stopping)
        .accessibilityLabel(uploading ? "Cancel upload" : stopping ? "Stopping" : "Stop")
        .accessibilityHint(uploading ? "Returns the message and attachments to the composer." : "Stops the current reply.")
        .motionTransition(.scale.combined(with: .opacity))
    }

    static func endsWithAttachTrigger(_ value: String) -> Bool {
        guard value.hasSuffix("@") else { return false }
        let before = value.dropLast()
        return before.isEmpty || before.last?.isWhitespace == true
    }

    private var remoteLeadingControls: some View {
        // On a narrow phone the labels give way to their icons before anything is cut off.
        ViewThatFits(in: .horizontal) {
            leading(access: true, project: true)
            leading(access: true, project: false)
            leading(access: false, project: false)
        }
        .layoutPriority(1)
    }

    private func leading(access: Bool, project: Bool) -> some View {
        HStack(spacing: 2) {
            // The access menu works from the chat's last known access while its record loads (Plan waits for the
            // record in `canChangeRemotePlan`); only a Mac that can't be reached shows why instead.
            if !agent.knowsRemoteAccess, let reason = agent.remoteAccessUnavailableReason {
                ComposerLabel(symbol: "wifi.slash", title: reason, showsLabel: access)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("Access unavailable: \(reason)")
            } else {
                ComposerAccessMenu(showsLabel: access)
            }
            if agent.remoteSession == nil { ComposerProjectMenu(showsLabel: project) }
        }
        .fixedSize()
    }

    private var addMenu: some View {
        var actions: [UIMenuElement] = [
            UIAction(title: "Attach a Tab", image: UIImage(systemName: "square.on.square")) { _ in
                attachPickerTriggeredByAt = false
                withAnimation(Motion.snappy) { showAttachPicker = true }
            }
        ]
        if isRemoteChat, !(agent.pendingSuspension?.kind == .question && model.remote.features.contains(.questionEvidence)) {
            let availability: UIMenuElement.Attributes = agent.attachments.isSending || agent.sendingProviderCommand ? .disabled : []
            actions.append(UIAction(title: "Photo Library", image: UIImage(systemName: "photo.on.rectangle"), attributes: availability) { _ in
                pickingPhotos = true
            })
            actions.append(UIAction(title: "Choose Files", image: UIImage(systemName: "folder"), attributes: availability) { _ in
                pickingFiles = true
            })
        }
        if let scope = agent.promptScope {
            let items = [
                UIAction(title: "Save Draft", image: UIImage(systemName: "tray.and.arrow.down"),
                         attributes: agent.canStashDraft ? [] : [.disabled]) { _ in
                    Task {
                        do {
                            try await agent.stashDraft()
                            model.showToast("tray.and.arrow.down", "Draft saved")
                        } catch {
                            model.showToast("exclamationmark.triangle", error.localizedDescription)
                        }
                    }
                },
                UIAction(title: "Saved Prompts", image: UIImage(systemName: "tray.full")) { _ in
                    savedPromptScope = scope
                },
            ]
            actions.append(UIMenu(options: .displayInline, children: items))
        }
        if isRemoteChat, agent.remoteSession == nil, model.remote.models.count >= 2 {
            actions.append(UIMenu(options: .displayInline, children: [
                UIAction(title: "Compare Models", image: UIImage(systemName: "square.split.2x1")) { _ in comparing = true }
            ]))
        }
        return ComposerAddButton(menu: UIMenu(children: actions), tint: palette.inkSecondary)
            .frame(width: 32, height: 32)
    }

    private var suggestionRowHeight: CGFloat { max(44, skillLineHeight + 12) }

    private func suggestionList(_ suggestions: [Suggestion]) -> some View {
        let commands = suggestions.contains { $0.provider != nil || $0.command != nil || $0.agentCommand != nil || $0.mcpPrompt != nil }
        return suggestionPanel(lines: suggestions.map(\.lines.count), label: commands ? "Commands and Skills" : "Skills") {
            ForEach(suggestions) { suggestion in
                suggestionRow(symbol: suggestion.symbol, title: suggestion.title, lines: suggestion.lines,
                              loading: expandingPromptID == suggestion.id) {
                    insertSuggestion(suggestion)
                }
                .disabled(expandingPromptID != nil)
            }
        }
    }

    /// What an `@` attaches in a Mac chat, in the same slot and style as the `/` list.
    private func mentionList(_ query: MentionQuery) -> some View {
        let items = mentionItems(query)
        let note = mentionNote(query, empty: items.isEmpty)
        return suggestionPanel(lines: note == nil ? items.map { mentionRow($0).lines.count } : [0], label: "Mentions") {
            if let note {
                HStack(spacing: 8) {
                    if note.loading { ProgressView().controlSize(.small) }
                    Text(note.text)
                }
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkSecondary)
                .frame(maxWidth: .infinity, minHeight: suggestionRowHeight, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.vertical, 4)
                .accessibilityElement(children: .combine)
            } else {
                ForEach(items) { item in
                    let row = mentionRow(item)
                    suggestionRow(symbol: row.symbol, title: row.title, lines: row.lines) { pick(item, in: query) }
                }
            }
        }
    }

    /// What the mention list says when a search has nothing to pick yet.
    private func mentionNote(_ query: MentionQuery, empty: Bool) -> (text: String, loading: Bool)? {
        switch query.mode {
        case .kinds: return nil
        case .symbols:
            if query.query.isEmpty { return ("Type a name to search symbols", false) }
            if symbolSearch?.query != query.query { return ("Searching symbols…", true) }
            return empty ? ("No matching symbols", false) : nil
        case .resources:
            if agent.mcpResources.isEmpty { return ("No MCP resources in this chat", false) }
            return empty ? ("No matching resources", false) : nil
        }
    }

    /// The glass list above the composer that `/` and `@` share, sized to its rows up to a few at a time.
    private func suggestionPanel(lines: [Int], label: String, @ViewBuilder content: () -> some View) -> some View {
        let height = min(heightClass == .compact ? 96 : 160, lines.reduce(12) { total, count in
            total + suggestionRowHeight + 8 + CGFloat(count) * 14
        })
        return ScrollView {
            VStack(spacing: 0, content: content)
                .padding(6)
        }
        .frame(height: height)
        .scrollBounceBehavior(.basedOnSize)
        .glassEffect(.regular, in: .rect(cornerRadius: 20))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(label)
        .motionTransition(.move(edge: .bottom).combined(with: .opacity))
    }

    private func suggestionRow(symbol: String, title: String, lines: [String], loading: Bool = false,
                               action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Group {
                    if loading { ProgressView().controlSize(.small) } else { Image(systemName: symbol) }
                }
                .foregroundStyle(palette.inkSecondary)
                .frame(minWidth: 20)
                .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).foregroundStyle(palette.ink)
                    ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                        Text(line).font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
            }
            .font(AuxFont.callout)
            .frame(maxWidth: .infinity, minHeight: suggestionRowHeight, alignment: .leading)
            .padding(.horizontal, 16)
            .padding(.vertical, 4)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .pointerHighlight(in: .rect(cornerRadius: 12))
        .accessibilityElement(children: .combine)
        .accessibilityValue(loading ? "Loading" : "")
    }

    private func pick(_ item: MentionItem, in query: MentionQuery) {
        guard query.draft == fieldText else { return }
        switch item {
        case .kind(.symbols):
            replace(query.range, with: "@symbols ")
            Haptics.tick()
        case .kind(.mcp):
            replace(query.range, with: "@mcp ")
            Haptics.tick()
        case .kind(let kind):
            replace(query.range, with: "")
            Task { await agent.attachContextMention(kind) }
        case .tab:
            replace(query.range, with: "")
            attachPickerTriggeredByAt = false
            Haptics.tick()
            withAnimation(snappy) { showAttachPicker = true }
        case .symbol(let symbol):
            replace(query.range, with: "")
            Task { await agent.attachContextMention(.symbols, symbol: symbol) }
        case .resource(let resource):
            replace(query.range, with: "")
            Task { await agent.attachContextMention(.mcp, resource: resource) }
        }
    }

    /// Puts `inserted` where `range` was, dropping a doubled space when a token is taken out.
    private func replace(_ range: Range<String.Index>, with inserted: String) {
        let before = String(fieldText[..<range.lowerBound])
        var after = fieldText[range.upperBound...]
        if inserted.isEmpty, before.last?.isWhitespace ?? true, after.first?.isWhitespace == true { after = after.dropFirst() }
        place(before + inserted + after, caret: before.count + inserted.count)
    }

    private func insertSuggestion(_ suggestion: Suggestion) {
        if let provider = suggestion.provider, agent.activeProviderRuntime?.admit(provider) != true { return }
        guard suggestion.draft == fieldText, expandingPromptID == nil else { return }
        if let command = suggestion.agentCommand {
            place(command.body?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty ?? "/\(command.name) ")
            Haptics.tick()
            return
        }
        if let prompt = suggestion.mcpPrompt {
            expandingPromptID = suggestion.id
            Task {
                defer { expandingPromptID = nil }
                guard let text = await agent.expandMcpPrompt(prompt)?.nilIfEmpty, fieldText == suggestion.draft else { return }
                place(text)
                Haptics.tick()
            }
            return
        }
        if let command = suggestion.command {
            place(command + " ")
            Haptics.tick()
            return
        }
        let before = String(fieldText[..<suggestion.range.lowerBound])
        let after = fieldText[suggestion.range.upperBound...]
        let inserted = suggestion.provider.map { $0.token + " " } ?? "Use the \(suggestion.name) skill. "
        place(before + inserted + after, caret: before.count + inserted.count)
        if let provider = suggestion.provider { agent.selectProviderCommand(provider) }
        Haptics.tick()
    }

    /// Sets the field and the draft together with the caret `caret` characters in, or at the end.
    private func place(_ text: String, caret: Int? = nil) {
        agent.draft = text
        fieldText = text
        draftSync.placed(text)
        selection = TextSelection(insertionPoint: text.index(text.startIndex, offsetBy: caret ?? text.count))
    }

    /// The field's text, handed to the chat as each key lands, so a chat shown again, a composer built again or a send
    /// all have every key.
    private var typedText: Binding<String> {
        Binding {
            fieldText
        } set: { typed in
            fieldText = typed
            if dictation == nil { agent.noteTyped(typed) }
        }
    }

    /// The draft as the field shows it: while dictating, with what's heard so far after it.
    private var presentedDraft: String {
        guard let dictation, model.voice.isActive, !model.voice.transcript.isEmpty else { return agent.currentDraft }
        return dictation.appending(model.voice.transcript)
    }

    private var micButton: some View {
        VoiceButton(voice: model.voice, size: 32, minimumHitSize: 44) {
            if model.voice.isActive {
                model.voice.finish()
            } else {
                startDictation()
            }
        }
    }

    private func startDictation() {
        model.voice.dismissError()
        let privateAnswer = privateAnswer
        let captured = DictatedChatDraft(before: privateAnswer?.wrappedValue ?? agent.draft)
        let chat = agent.chatID
        dictation = captured
        focused.wrappedValue = false
        model.voice.start(vocabulary: model.chatVocabularyWords, taskHint: .dictation) { heard in
            guard agent.chatID == chat else { return }
            dictation = nil
            if let privateAnswer { privateAnswer.wrappedValue = captured.appending(heard) }
            else { place(captured.appending(heard)) }
        }
    }

    /// Sends the draft, or starts a swarm when it's `/swarm` and a task.
    private func send() {
        if privateAnswer != nil, let suspension = agent.pendingSuspension {
            agent.submitQuestions(suspension)
            return
        }
        let typed = agent.currentDraft
        if isRemoteChat, model.remote.features.contains(.chatGoals), agent.remoteSession == nil,
           RemoteGoalCommand(draft: typed) == .show {
            place("/goal ")
            focused.wrappedValue = true
            return
        }
        guard offersSwarm, agent.pendingSuspension == nil, agent.selectedProviderCommands.isEmpty, let task = Self.swarmTask(typed) else {
            agent.send()
            return
        }
        guard let task else {
            place("/swarm ")
            focused.wrappedValue = true
            return
        }
        agent.startSwarm(task, draft: typed)
    }

    /// The task in a `/swarm <task>` draft: nil when the draft isn't the command, an empty optional for `/swarm` alone.
    static func swarmTask(_ draft: String) -> String?? {
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.lowercased().hasPrefix("/swarm") else { return nil }
        let rest = trimmed.dropFirst("/swarm".count)
        if rest.isEmpty { return .some(nil) }
        guard let first = rest.first, first.isWhitespace else { return nil }
        let task = rest.trimmingCharacters(in: .whitespacesAndNewlines)
        return .some(task.isEmpty ? nil : task)
    }

    /// Send steers an active Mac chat. A long press queues the message instead.
    @ViewBuilder
    private func sendButton(steers: Bool) -> some View {
        if steers {
            Menu {
                SteerOrQueueItems()
            } label: {
                sendGlyph
            } primaryAction: {
                agent.send(followUp: .steer)
            }
            .menuStyle(.button)
            .buttonStyle(.pressable)
            .accessibilityLabel("Steer")
            .accessibilityHint("Sends it to the agent at its next step. Touch and hold to queue it for after this reply.")
            .accessibilityAction(named: "Queue for after this reply") { agent.send(followUp: .queue) }
            .motionTransition(.scale.combined(with: .opacity))
        } else {
            Button {
                send()
            } label: {
                sendGlyph
            }
            .buttonStyle(.pressable)
            .pointerHighlight(in: .circle)
            .accessibilityLabel(isRemoteChat && agent.outboxWaitingForMac ? "Queue for your Mac" : agent.isRunning && !isRemoteChat ? "Queue next message" : "Send")
            .motionTransition(.scale.combined(with: .opacity))
        }
    }

    private var sendGlyph: some View {
        // A fixed size: the arrow belongs to its 32pt circle at every text size.
        Image(systemName: "arrow.up")
            .font(.system(size: 16, weight: .bold))
            .foregroundStyle(palette.isDark ? Brand.night : Brand.paper)
            .frame(width: 32, height: 32)
            .background(palette.ink.opacity(palette.isDark ? 0.85 : 0.95), in: .circle)
            .frame(width: 44, height: 44)
            .contentShape(.circle)
    }

    // MARK: Files

    /// The photos and files going with the next message to the Mac, in a row that scrolls sideways when it's full.
    private var attachedFiles: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(agent.attachments.items) { item in
                    attachedFile(item)
                        .motionTransition(.scale(scale: 0.9).combined(with: .opacity))
                }
                if agent.attachments.preparing > 0 {
                    ProgressView()
                        .controlSize(.small)
                        .frame(width: 30, height: 30)
                        .background(palette.ink.opacity(0.06), in: .rect(cornerRadius: 10, style: .continuous))
                        .accessibilityLabel("Adding attachments")
                }
            }
            .padding(.horizontal, 10)
        }
        .scrollIndicators(.hidden)
        .padding(.top, 10)
    }

    private func attachedFile(_ item: PendingAttachment) -> some View {
        let sending = agent.attachments.isSending
        let size = Int64(item.size).formatted(.byteCount(style: .file))
        return HStack(spacing: 8) {
            Group {
                if let thumbnail = item.thumbnail {
                    Image(uiImage: thumbnail)
                        .resizable()
                        .scaledToFill()
                } else {
                    Image(systemName: item.isImage ? "photo" : "doc")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(palette.inkTertiary)
                }
            }
            .frame(width: 20, height: 20)
            .clipShape(.rect(cornerRadius: 5, style: .continuous))
            Text(item.name)
                .font(AuxFont.meta)
                .foregroundStyle(palette.ink)
                .lineLimit(1)
                .truncationMode(.middle)
                .frame(maxWidth: 170)
            Text(size)
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkTertiary)
                .lineLimit(1)
            Button {
                Haptics.tap()
                agent.attachments.remove(item.id)
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(palette.inkTertiary)
                    .frame(width: 44, height: 30)
                    .contentShape(.rect)
            }
            .accessibilityLabel("Remove \(item.name)")
            // The hit area is wider than the mark needs to look; it reaches over the gaps beside it.
            .padding(.leading, -10)
            .padding(.trailing, -6)
            // While it's going, Stop takes the whole message back; one file can't leave on its own.
            .opacity(sending ? 0 : 1)
            .disabled(sending)
        }
        .padding(.leading, 5)
        .frame(height: 30)
        .background(alignment: .leading) {
            // How much of it the Mac has, as a slightly deeper tint filling the chip.
            if sending {
                palette.ink.opacity(0.08)
                    .scaleEffect(x: item.progress, anchor: .leading)
                    .animation(.linear(duration: 0.2), value: item.progress)
            }
        }
        .background(palette.ink.opacity(0.06))
        .clipShape(.rect(cornerRadius: 10, style: .continuous))
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(item.name), \(size)")
        .accessibilityValue(sending ? "Sending, \(Int(item.progress * 100)) percent" : "")
    }

    // MARK: Attachment

    private func attachment(_ page: PageContext) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                if agent.pageReadState == .reading { ProgressView().controlSize(.small) }
                FaviconView(url: page.url, size: 16, cornerRadius: 4)
                Text(agent.pageReadState == .reading ? "Reading \(OmniboxInput.displayHost(page.url))…" : page.title.isEmpty ? OmniboxInput.displayHost(page.url) : page.title)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Button {
                    Haptics.tap()
                    agent.cancelPageRead()
                    withAnimation(Motion.snappy) { agent.attachedPage = nil }
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(palette.inkTertiary)
                        .frame(width: 24, height: 24)
                }
                .accessibilityLabel("Remove page")
            }
            .padding(.leading, 10)
            .padding(.trailing, 4)
            .frame(height: 30)
            .background(palette.ink.opacity(0.06), in: .rect(cornerRadius: 10, style: .continuous))
            if agent.pageReadState == .failed {
                Text("The link arrived, but its content couldn’t be read yet. Open it in Aux to check access, then retry.")
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
                HStack(spacing: 18) {
                    Button("Open Link", systemImage: "arrow.up.forward.app") {
                        model.sheet = nil
                        model.open(page.url)
                    }
                    Button("Retry", systemImage: "arrow.clockwise") {
                        agent.readSharedPage(at: page.url, prompt: agent.draft.nilIfEmpty)
                    }
                }
                .font(AuxFont.row)
                .foregroundStyle(palette.ink)
            }
        }
        .padding(.horizontal, 10)
        .padding(.top, 10)
        .motionTransition(.scale(scale: 0.9, anchor: .topLeading).combined(with: .opacity))
    }

    /// The `@` context going with the next message, in the attachment style, scrolling sideways when it's full.
    private var attachedMentions: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(agent.attachedMentions) { mention in
                    mentionChip(mention)
                        .motionTransition(.scale(scale: 0.9).combined(with: .opacity))
                }
                if let kind = agent.loadingMentionKind {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.mini)
                        Text("Adding \(kind.token)…")
                    }
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .padding(.horizontal, 10)
                    .frame(height: 30)
                    .background(palette.ink.opacity(0.06), in: .rect(cornerRadius: 10, style: .continuous))
                    .frame(height: 44)
                    .accessibilityElement(children: .combine)
                    .motionTransition(.opacity)
                }
            }
            .padding(.horizontal, 10)
        }
        .scrollIndicators(.hidden)
        .padding(.top, 3)
    }

    private func mentionChip(_ mention: ComposerMention) -> some View {
        HStack(spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: mention.kind.symbolName)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(palette.inkSecondary)
                    .accessibilityHidden(true)
                Text(mention.label)
                    .foregroundStyle(palette.ink)
                    .frame(maxWidth: 170)
                if let detail = mention.detail?.nilIfEmpty {
                    Text(detail)
                        .foregroundStyle(palette.inkTertiary)
                        .frame(maxWidth: 140)
                }
            }
            .font(AuxFont.meta)
            .lineLimit(1)
            .truncationMode(.middle)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel([mention.label, mention.kind.title, mention.detail].compactMap { $0?.nilIfEmpty }.joined(separator: ", "))
            Button {
                agent.removeMention(mention.id)
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(palette.inkTertiary)
                    .frame(width: 44, height: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove \(mention.label)")
            .padding(.leading, -10)
            .padding(.trailing, -6)
        }
        .padding(.leading, 10)
        .frame(height: 44)
        .background {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(palette.ink.opacity(0.06))
                .frame(height: 30)
        }
    }

    // MARK: Words

    private var placeholder: String {
        if model.voice.isActive { return "Listening…" }
        if agent.pendingQuestion != nil { return "Reply to Aux" }
        guard isRemoteChat else { return "Message Aux" }
        let name = agent.remoteAgentName
        if let suspension = agent.pendingSuspension {
            switch suspension.kind {
            case .question where suspension.questions.count == 1: return "Or type a custom answer"
            case .approval where suspension.approval?.allowsReply == true, .confirmation: return "Tell it what to do instead"
            default: break
            }
        }
        if agent.isRunning { return "Tell \(name) more" }
        return "Message \(name)"
    }

    private var canSend: Bool {
        guard agent.pageReadState != .reading else { return false }
        if isRemoteChat, !agent.attachments.isReady || agent.sendingProviderCommand || agent.changingRemotePlan || agent.changingGoal || agent.startingSwarm || agent.runningMoa { return false }
        if let privateAnswer { return !privateAnswer.wrappedValue.isEmpty }
        return !agent.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || (isRemoteChat && agent.canSendAttachmentsAlone)
    }
}

private struct ComposerAddButton: UIViewRepresentable {
    var menu: UIMenu
    var tint: Color

    func makeUIView(context: Context) -> UIButton {
        let button = UIButton(type: .system)
        button.setImage(UIImage(systemName: "plus", withConfiguration: UIImage.SymbolConfiguration(pointSize: 16, weight: .medium)), for: .normal)
        button.showsMenuAsPrimaryAction = true
        button.preferredMenuElementOrder = .fixed
        button.isPointerInteractionEnabled = true
        button.accessibilityLabel = "Add"
        return button
    }

    func updateUIView(_ button: UIButton, context: Context) {
        button.tintColor = UIColor(tint)
        button.menu = menu
    }
}

/// A plain control in the composer's foot: an icon, and a label when there's room, in the muted ink.
private struct ComposerLabel: View {
    var symbol: String
    var title: String
    var showsLabel = true
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: symbol)
                .font(.system(size: 14, weight: .medium))
            if showsLabel {
                // Whole or not at all: when it doesn't fit, the composer shows the icon alone instead.
                Text(title)
                    .font(AuxFont.meta)
                    .lineLimit(1)
                    .fixedSize()
            }
        }
        .foregroundStyle(palette.inkSecondary)
        .padding(.horizontal, showsLabel ? 8 : 6)
        .frame(minWidth: 32, minHeight: 32)
        .contentShape(.capsule)
        .pointerHighlight(in: .capsule)
    }
}

/// What the chat may do: read only, ask before acting, or act without asking, and plan mode for a new coding CLI chat.
private struct ComposerAccessMenu: View {
    var showsLabel: Bool
    @Environment(AppModel.self) private var model

    var body: some View {
        let session = model.agent.remoteSession
        let mode = session?.permissionMode ?? model.remote.newChat.access
        let agent = model.agent
        let planning = agent.remotePlanMode
        Menu {
            Picker("Access", selection: Binding(get: { mode }, set: { model.agent.setRemoteAccess($0) })) {
                ForEach(RemotePermissionMode.all) { option in
                    Label {
                        Text(option.title)
                        Text(option.detail)
                    } icon: {
                        Image(systemName: Self.symbol(option))
                    }
                    .tag(option)
                }
            }
            if agent.canChangeRemotePlan {
                Section {
                    Toggle(isOn: Binding(get: { planning }, set: { agent.setRemotePlanMode($0) })) {
                        Label("Plan Mode", systemImage: "list.clipboard")
                        Text("Plans first, and asks before it changes anything.")
                    }
                    .disabled(agent.changingRemotePlan)
                    if agent.canBuildRemotePlan {
                        Button {
                            agent.buildRemotePlan()
                        } label: {
                            Label("Build", systemImage: "play")
                        }
                        .disabled(agent.changingRemotePlan)
                    }
                }
            }
        } label: {
            ComposerLabel(symbol: planning ? "list.clipboard" : Self.symbol(mode), title: planning ? "Plan mode" : Self.label(mode), showsLabel: showsLabel)
        }
        .simultaneousGesture(TapGesture().onEnded { Haptics.tap() })
        .accessibilityLabel("Access: \(planning ? "Plan mode" : Self.label(mode))")
    }

    static func label(_ mode: RemotePermissionMode) -> String {
        switch mode {
        case .readOnly: "Read only"
        case .fullAccess: "Act without asking"
        default: "Ask before acting"
        }
    }

    static func symbol(_ mode: RemotePermissionMode) -> String {
        switch mode {
        case .readOnly: "book"
        case .fullAccess: "bolt"
        default: "checkmark.shield"
        }
    }
}

/// What the send button offers while the agent works: steer it now, or queue the message for after its reply.
struct SteerOrQueueItems: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Button("Steer Now", systemImage: "arrow.turn.down.right") { model.agent.send(followUp: .steer) }
        Button("Queue for After This Reply", systemImage: "text.line.last.and.arrowtriangle.forward") { model.agent.send(followUp: .queue) }
    }
}

/// The project (and optional new APFS worktree) a new Mac chat starts in.
private struct ComposerProjectMenu: View {
    var showsLabel: Bool
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var namingWorktree = false

    var body: some View {
        let id = model.remote.newChat.projectID
        let project = model.remote.project(id)
        let worktree = model.remote.newChat.worktreeBranch
        let name: String = {
            guard let base = project?.name else { return "No project" }
            if let worktree {
                return worktree.isEmpty ? "\(base) · new worktree" : "\(base) · \(worktree)"
            }
            return base
        }()
        Menu {
            Picker("Project", selection: Binding(get: { id }, set: { model.agent.setRemoteProject($0) })) {
                Text("No Project").tag(String?.none)
                ForEach(model.remote.sortedProjects.filter { !$0.archived }) { project in
                    if let ssh = model.remote.sshHost(forProjectID: project.id) {
                        Text("\(project.name) · \(ssh.host.name)").tag(Optional(project.id))
                    } else {
                        Text(project.name).tag(Optional(project.id))
                    }
                }
            }
            if id != nil {
                Section("Worktree") {
                    Button {
                        model.agent.setNewChatWorktree(branch: nil, base: nil)
                    } label: {
                        Label("Current Branch", systemImage: worktree == nil ? "checkmark" : "arrow.triangle.branch")
                    }
                    Button {
                        model.agent.setNewChatWorktree(branch: "", base: nil)
                    } label: {
                        Label("New Worktree (Auto)", systemImage: worktree == "" ? "checkmark" : "plus.square.on.square")
                    }
                    Button {
                        namingWorktree = true
                    } label: {
                        if let worktree, !worktree.isEmpty {
                            Label("Worktree: \(worktree)", systemImage: "checkmark")
                        } else {
                            Label("Named Worktree…", systemImage: "pencil")
                        }
                    }
                }
            }
        } label: {
            ComposerLabel(symbol: worktree != nil ? "arrow.triangle.branch" : "folder", title: name, showsLabel: showsLabel)
        }
        .simultaneousGesture(TapGesture().onEnded { Haptics.tap() })
        .accessibilityLabel("Project: \(name)")
        .sheet(isPresented: $namingWorktree) {
            NewWorktreeSheet(branch: worktree ?? "", base: model.remote.newChat.worktreeBase ?? "") { branch, base in
                model.agent.setNewChatWorktree(branch: branch, base: base)
            }
            .environment(\.palette, palette)
        }
        #if DEBUG
        .task {
            guard model.remote.isDemo, UserDefaults.standard.bool(forKey: "AuxWorktreeSheetDemo") else { return }
            try? await Task.sleep(for: .milliseconds(900))
            if !Task.isCancelled { namingWorktree = true }
        }
        #endif
    }
}

/// The model, as its provider's tile and short name; a tap opens the picker, with the effort and Fast mode.
struct ComposerModelButton: View {
    /// On Code's new-chat field: the model the next chat starts with.
    var forNewChat = false
    @State private var picking = false
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        let remote = model.remote
        let selection = model.agent.remoteComposerSelection(forNewChat: forNewChat)
        let policy = model.agent.remoteComposerProject(forNewChat: forNewChat)?.modelPolicy
        let current = remote.model(for: selection)
        let name = current?.shortName ?? selection?.modelId ?? "Default"
        let account = (selection?.provider).flatMap { RemoteProviders.isNamedCodex($0) ? remote.providerDisplayName($0) : nil }
        let provider = current?.provider ?? selection?.provider
        let label = account ?? name
        Button {
            Haptics.tap()
            picking = true
        } label: {
            ViewThatFits(in: .horizontal) {
                modelLabel(provider: provider, name: label, fast: selection?.fastMode == true)
                modelLabel(provider: provider, name: nil, fast: selection?.fastMode == true)
            }
            .padding(.horizontal, 7)
            .frame(minHeight: 32)
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .pointerHighlight(in: .capsule)
        .layoutPriority(2)
        .disabled(remote.models.isEmpty && policy?.hasRules != true)
        // A wide window drops the picker from the button; a phone keeps the sheet.
        .popover(isPresented: $picking) {
            ModelPicker(forNewChat: forNewChat)
                .environment(model)
                .environment(\.palette, palette)
                .frame(idealWidth: 400, idealHeight: 560)
                .presentationCompactAdaptation(.sheet)
        }
        .accessibilityLabel(account.map { "Model: \(name), \($0)" } ?? "Model: \(name)")
        #if DEBUG
        .task {
            guard remote.isDemo else { return }
            if UserDefaults.standard.bool(forKey: "AuxProjectModelDemo")
                || UserDefaults.standard.string(forKey: "AuxRemoteDemo") == "model-picker" { picking = true }
            if UserDefaults.standard.bool(forKey: "AuxACPOptionsDemo"), !forNewChat {
                try? await Task.sleep(for: .milliseconds(400))
                if !Task.isCancelled, model.agent.activeProviderRuntime != nil { picking = true }
            }
            if UserDefaults.standard.bool(forKey: "AuxNamedCodexDemo") {
                // Let the demo's initial chat and appearance settle before opening a sheet.
                try? await Task.sleep(for: .milliseconds(350))
                guard !Task.isCancelled else { return }
                if UserDefaults.standard.bool(forKey: "AuxNamedCodexTransferDemo"),
                   forNewChat || model.agent.remoteSession == nil { return }
                picking = true
            }
        }
        #endif
    }

    private func modelLabel(provider: String?, name: String?, fast: Bool) -> some View {
        HStack(spacing: 6) {
            if let provider {
                ProviderTile(provider: provider, size: 16)
            } else if name == nil {
                Image(systemName: "cpu").font(AuxFont.callout).foregroundStyle(palette.inkSecondary)
            }
            if let name {
                Text(name)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
                    .fixedSize()
            }
            if fast {
                Image(systemName: "bolt.fill").font(AuxFont.label).foregroundStyle(palette.inkSecondary)
            }
            Image(systemName: "chevron.down")
                .font(AuxFont.label.weight(.bold))
                .imageScale(.small)
                .foregroundStyle(palette.inkSecondary)
        }
    }
}

/// A chat on this device: the model it answers with, from the providers set up on it, drawn as a Mac chat's is: its
/// provider's tile and a chevron. A tap opens the same picker as Settings › AI.
struct PhoneModelButton: View {
    @State private var picking = false
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        let chosen = model.agent.effectiveModel
        Button {
            Haptics.tap()
            picking = true
        } label: {
            HStack(spacing: 6) {
                if let chosen { PhoneProviderTile(provider: chosen.provider, size: 16) }
                ViewThatFits(in: .horizontal) {
                    Text(chosen.map(Self.name) ?? "Choose model")
                        .font(AuxFont.meta)
                        .fixedSize()
                    if chosen == nil { Image(systemName: "cpu").font(AuxFont.callout) }
                    else { Color.clear.frame(width: 0, height: 0).accessibilityHidden(true) }
                }
                .foregroundStyle(palette.inkSecondary)
                Image(systemName: "chevron.down")
                    .font(AuxFont.label.weight(.bold))
                    .imageScale(.small)
                    .foregroundStyle(palette.inkSecondary)
            }
            .padding(.horizontal, 7)
            .frame(minHeight: 32)
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .pointerHighlight(in: .capsule)
        .popover(isPresented: $picking) {
            NavigationStack {
                ModelPickerView(role: .main)
                    .toolbar { ToolbarItem(placement: .topBarLeading) { Button(role: .close) { picking = false } } }
            }
            .environment(model)
            .environment(\.palette, palette)
            .frame(idealWidth: 400, idealHeight: 560)
            .presentationCompactAdaptation(.sheet)
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .accessibilityLabel("Model: \(chosen.map(Self.name) ?? "none")")
    }

    static func name(_ choice: AIModelChoice) -> String {
        choice.provider == .onDevice ? "Apple Intelligence" : choice.modelID.split(separator: "/").last.map(String.init) ?? choice.modelID
    }
}

/// A phone provider's tile: the brand's own for the API providers, and a quiet one with Apple's mark for on-device.
struct PhoneProviderTile: View {
    var provider: AIProviderKind
    var size: CGFloat = 16
    @Environment(\.palette) private var palette

    var body: some View {
        switch provider {
        case .onDevice:
            GlossTile(fill: nil, size: size) {
                Image(systemName: "apple.intelligence")
                    .font(.system(size: size * 0.62, weight: .semibold))
                    .foregroundStyle(palette.ink.opacity(0.8))
            }
        case .anthropic: ProviderTile(provider: "anthropic", size: size)
        case .openAI: ProviderTile(provider: "openai", size: size)
        case .gemini: ProviderTile(provider: "gemini", size: size)
        case .xai: ProviderTile(provider: "xai", size: size)
        case .openRouter: ProviderTile(provider: "openrouter", size: size)
        case .aiGateway: ProviderTile(provider: "aigateway", size: size)
        case .customOpenAI, .customAnthropic: ProviderTile(provider: "custom", size: size)
        }
    }
}


struct DictatedChatDraft {
    let before: String

    func appending(_ heard: String) -> String {
        guard !before.isEmpty, !heard.isEmpty else { return before + heard }
        return before + (before.last?.isWhitespace == true ? "" : " ") + heard
    }
}
