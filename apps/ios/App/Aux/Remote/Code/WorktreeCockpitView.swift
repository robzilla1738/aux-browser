import AuxRemote
import SwiftUI

struct OpenWorktreeCockpitAction {
    let run: () -> Void
    func callAsFunction() { run() }
}

extension EnvironmentValues {
    /// Opens the Worktree Cockpit over the workspace, so Code's header and title menu both reach it.
    @Entry var openWorktreeCockpit: OpenWorktreeCockpitAction?
}

/// Two of the Mac's chats at once: side by side on a wide iPad, one at a time behind a switcher on a phone. Each pane
/// follows its chat live, answers what it asks, and takes a message without leaving the cockpit.
struct WorktreeCockpitView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var panes: [String?] = [nil, nil]
    @State private var shownPane = 0
    @State private var startingTask = false

    /// The chats worth watching first: waiting on you, then working, then coding in a project, the latest first.
    private var candidates: [RemoteSession] {
        model.remote.sessions
            .filter { $0.archivedAt == nil && $0.parentID == nil && !$0.ephemeral }
            .sorted { (Self.rank($0), $1.lastActivity) < (Self.rank($1), $0.lastActivity) }
    }

    private static func rank(_ session: RemoteSession) -> Int {
        if session.needsYou { return 0 }
        if session.isWorking { return 1 }
        return session.projectID != nil ? 2 : 3
    }

    var body: some View {
        let choices = candidates
        NavigationStack {
            Group {
                if choices.isEmpty {
                    empty
                } else if sizeClass == .regular {
                    HStack(spacing: 0) {
                        pane(0, choices: choices)
                        Rectangle().fill(palette.hairline).frame(width: 0.5).ignoresSafeArea(edges: .bottom)
                        pane(1, choices: choices)
                    }
                } else {
                    pane(shownPane, choices: choices)
                        .id(shownPane)
                        .safeAreaBar(edge: .top, spacing: 0) {
                            Picker("Pane", selection: $shownPane) {
                                Text("Pane 1").tag(0)
                                Text("Pane 2").tag(1)
                            }
                            .pickerStyle(.segmented)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 6)
                        }
                }
            }
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle("Worktrees")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Haptics.open()
                        startingTask = true
                    } label: {
                        Image(systemName: "plus")
                    }
                    .accessibilityLabel("New worktree task")
                }
            }
        }
        .tint(palette.ink)
        .preferredColorScheme(palette.colorScheme)
        .sheet(isPresented: $startingTask) {
            NewWorktreeTaskSheet { projectID, branch, prompt in
                startingTask = false
                dismiss()
                model.remote.newChat.projectID = projectID
                model.agent.newChat(target: .mac)
                model.agent.setNewChatWorktree(branch: branch)
                model.showChat(prompt: prompt)
            }
            .environment(model)
            .environment(\.palette, palette)
        }
        .task(id: choices.map(\.id)) { fillPanes(from: choices) }
    }

    private func pane(_ index: Int, choices: [RemoteSession]) -> some View {
        CockpitPaneView(
            session: panes[index].flatMap { model.remote.session($0) },
            choices: choices,
            otherID: panes[1 - index],
            pick: { panes[index] = $0 },
            open: open
        )
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var empty: some View {
        VStack(spacing: 8) {
            Image(systemName: "rectangle.split.2x1")
                .font(.system(size: 30, weight: .light))
                .foregroundStyle(palette.inkTertiary)
                .accessibilityHidden(true)
            Text("No Mac Chats")
                .font(AuxFont.headline)
                .foregroundStyle(palette.ink)
            Text("Start a worktree task with +.")
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
        }
        .multilineTextAlignment(.center)
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    /// Keeps the chats picked, and gives an empty or gone pane the best chat the other isn't showing.
    private func fillPanes(from choices: [RemoteSession]) {
        let listed = Set(choices.map(\.id))
        for index in panes.indices {
            if let id = panes[index], listed.contains(id) { continue }
            panes[index] = choices.first { !panes.contains($0.id) }?.id
        }
    }

    private func open(_ session: RemoteSession) {
        guard let host = model.remote.host else { return }
        dismiss()
        model.open(InboxRow(session: session, host: host))
    }
}

/// One chat in the cockpit: which one, where it works, its latest turns, what it's waiting on, and a reply field.
private struct CockpitPaneView: View {
    let session: RemoteSession?
    let choices: [RemoteSession]
    let otherID: String?
    var pick: (String) -> Void
    var open: (RemoteSession) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var transcript = RemoteTranscript()
    @State private var loadedID: String?
    @State private var draft = ""
    @State private var sending = false
    @FocusState private var typing: Bool

    /// The latest turns: enough to follow along, and Open for the rest.
    private static let shownTurns = 16

    var body: some View {
        VStack(spacing: 0) {
            header
            if let session {
                feed(session)
            } else {
                Text("Choose a chat to follow.")
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let session { composer(session) }
        }
        .task(id: session.map { "\($0.id)|\($0.status.rawValue)|\($0.updatedAt?.timeIntervalSince1970 ?? 0)" }) {
            await follow()
        }
    }

    // MARK: Header

    private var header: some View {
        HStack(spacing: 8) {
            Menu {
                ForEach(choices) { choice in
                    Button { pick(choice.id) } label: {
                        Text(choice.displayTitle)
                        Text(subline(choice))
                        Image(systemName: choice.id == session?.id ? "checkmark" : Self.menuSymbol(choice))
                    }
                    .disabled(choice.id == otherID)
                }
            } label: {
                HStack(spacing: 10) {
                    if let session { statusMark(session) }
                    VStack(alignment: .leading, spacing: 1) {
                        HStack(spacing: 5) {
                            Text(session?.displayTitle ?? "Choose a Chat")
                                .font(AuxFont.row)
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)
                            Image(systemName: "chevron.down")
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(palette.inkSecondary)
                                .accessibilityHidden(true)
                        }
                        if let session, !subline(session).isEmpty {
                            Text(subline(session))
                                .font(AuxFont.meta)
                                .foregroundStyle(palette.inkSecondary)
                                .lineLimit(1)
                        }
                    }
                }
                .frame(minHeight: 44, alignment: .leading)
                .contentShape(.rect)
            }
            .menuOrder(.fixed)
            .buttonStyle(.plain)
            .simultaneousGesture(TapGesture().onEnded { Haptics.tap() })
            .accessibilityLabel("Chat: \(session?.displayTitle ?? "None")")
            .accessibilityValue(session.map(state) ?? "")
            .accessibilityHint("Choose which Mac chat this pane follows")
            Spacer(minLength: 0)
            if let session {
                Button {
                    Haptics.open()
                    open(session)
                } label: {
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .frame(width: 44, height: 44)
                        .glassEffect(.clear.interactive(), in: .circle)
                        .contentShape(.circle)
                }
                .buttonStyle(.plain)
                .pointerHighlight(in: .circle)
                .accessibilityLabel("Open")
                .accessibilityHint("Opens this chat full screen")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 4)
    }

    private func statusMark(_ session: RemoteSession) -> some View {
        Group {
            if session.needsYou {
                Circle().fill(RemoteTone.attention(palette.isDark)).frame(width: 8, height: 8)
            } else if session.isWorking {
                RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5).frame(width: 11, height: 11)
            } else {
                Circle().fill(palette.inkTertiary).frame(width: 6, height: 6)
            }
        }
        .frame(width: 12)
        .accessibilityHidden(true)
    }

    private static func menuSymbol(_ session: RemoteSession) -> String {
        session.needsYou ? "hand.raised" : session.isWorking ? "circle.dotted" : "bubble.left"
    }

    private func state(_ session: RemoteSession) -> String {
        session.needsYou ? "Needs you" : session.isWorking ? "Working" : "Idle"
    }

    /// The project, the folder it works in, and the model.
    private func subline(_ session: RemoteSession) -> String {
        let folder = session.cwd.map { URL(fileURLWithPath: $0).lastPathComponent }
        let project = model.remote.project(session.projectID)?.name
        return [project, folder == project ? nil : folder, model.remote.model(for: session.model)?.shortName]
            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    // MARK: Feed

    private func feed(_ session: RemoteSession) -> some View {
        let items = Array(transcript.items(live: session.isWorking).suffix(Self.shownTurns))
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                if loadedID != session.id {
                    LoadingSkeleton(.chat).padding(.top, 8)
                } else if items.isEmpty {
                    Text("No messages yet.")
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkTertiary)
                        .padding(.top, 8)
                }
                ForEach(items) { turn($0) }
                if session.needsYou, let suspension = session.suspension { needsYou(session, suspension) }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(maxWidth: Layout.reading)
            .frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.bottom)
        .scrollDismissesKeyboard(.interactively)
    }

    @ViewBuilder
    private func turn(_ item: RemoteChatItem) -> some View {
        switch item.role {
        case .user:
            Text(AgentStore.userDisplayText(of: item.text))
                .font(AuxFont.body)
                .foregroundStyle(palette.ink)
                .lineLimit(6)
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background(palette.ink.opacity(palette.isDark ? 0.1 : 0.06), in: .rect(cornerRadius: 18, style: .continuous))
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(.leading, 40)
        case .reply:
            VStack(alignment: .leading, spacing: 6) {
                if let step = item.steps.last(where: { !$0.isNote }) { latestStep(step) }
                if !item.text.isEmpty {
                    Text(Self.inline(item.text))
                        .font(AuxFont.body)
                        .foregroundStyle(palette.ink)
                        .lineLimit(14)
                        .textSelection(.enabled)
                }
                if let error = item.error {
                    Text(error)
                        .font(AuxFont.meta)
                        .foregroundStyle(RemoteTone.error(palette.isDark))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func latestStep(_ step: RemoteChatItem.Step) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Group {
                switch step.state {
                case .running: RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5).frame(width: 10, height: 10)
                case .ok: Image(systemName: "checkmark").foregroundStyle(palette.inkTertiary)
                case .failed: Image(systemName: "xmark").foregroundStyle(RemoteTone.error(palette.isDark))
                }
            }
            .font(.system(size: 10, weight: .semibold))
            .frame(width: 12)
            .accessibilityHidden(true)
            Text(step.summary)
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkSecondary)
                .lineLimit(1)
        }
        .accessibilityElement(children: .combine)
        .accessibilityValue(step.state == .running ? "Running" : step.state == .failed ? "Failed" : "Done")
    }

    private static func inline(_ text: String) -> AttributedString {
        (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text)
    }

    // MARK: Needs you

    private func needsYou(_ session: RemoteSession, _ suspension: RemoteSuspension) -> some View {
        let row = model.remote.host.map { InboxRow(session: session, host: $0) }
        let approval = RemoteApprovalText.title(suspension)
        let summary = approval.isEmpty ? (suspension.questions.first?.question ?? "Waiting for you") : approval
        return VStack(alignment: .leading, spacing: 10) {
            Label(session.badge ?? "Needs you", systemImage: "hand.raised")
                .font(AuxFont.meta.weight(.semibold))
                .foregroundStyle(RemoteTone.attention(palette.isDark))
            Text(summary)
                .font(suspension.kind == .approval ? AuxFont.code : AuxFont.callout)
                .foregroundStyle(palette.ink)
                .lineLimit(4)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                if let row, row.canApproveFromList || row.canDeclineFromList {
                    if row.canDeclineFromList {
                        Button("Decline") { model.decline(row) }
                            .buttonStyle(SecondaryButtonStyle(size: .compact))
                    }
                    if row.canApproveFromList {
                        Button("Allow") { model.approve(row) }
                            .buttonStyle(PrimaryButtonStyle(size: .compact))
                    }
                } else {
                    Button("Open to Answer") { open(session) }
                        .buttonStyle(SecondaryButtonStyle(size: .compact))
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(palette.card, in: .rect(cornerRadius: 20, style: .continuous))
        .accessibilityElement(children: .contain)
    }

    // MARK: Composer

    private func composer(_ session: RemoteSession) -> some View {
        let canSend = !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !sending
        return HStack(spacing: 0) {
            TextField(session.isWorking ? "Steer this chat…" : "Message this chat…", text: $draft)
                .font(AuxFont.body)
                .foregroundStyle(palette.ink)
                .focused($typing)
                .submitLabel(.send)
                .onSubmit { send(session) }
                .padding(.leading, 18)
                .frame(maxWidth: .infinity, minHeight: 52)
            Button { send(session) } label: {
                Image(systemName: "arrow.up")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(canSend ? (palette.isDark ? Brand.night : Brand.paper) : palette.inkTertiary)
                    .frame(width: 34, height: 34)
                    .background(Circle().fill(canSend ? palette.ink : palette.ink.opacity(0.08)))
                    .frame(width: 52, height: 52)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .accessibilityLabel(session.isWorking ? "Steer" : "Send")
        }
        .modifier(ComposerCapsule(expanded: typing))
        .padding(.horizontal, 16)
        .padding(.bottom, 10)
    }

    private func send(_ session: RemoteSession) {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let remote = model.remote
        guard !text.isEmpty, !sending else { return }
        if remote.isDemo {
            draft = ""
            transcript.appendLocalPrompt(text)
            Haptics.tap()
            return
        }
        guard let account = remote.account, let host = remote.host else {
            model.showToast("moon", "Your Mac can’t be reached right now")
            return
        }
        sending = true
        Task {
            defer { sending = false }
            do {
                if session.isWorking, host.state == .online {
                    // A working chat folds it into its run now, as the chat's own composer steers.
                    let socket = try await remote.client.chatSocket(host: host.id, session: session.id)
                    try await socket.admitMessage(text, steerWhenRunning: true)
                } else {
                    // Otherwise the outbox keeps it until the Mac takes it, offline or busy.
                    try remote.outbox.enqueue(text: text, attachments: [], account: account, host: host,
                                              session: session.id, chatTitle: session.displayTitle, newChat: nil)
                }
                draft = ""
                transcript.appendLocalPrompt(text)
                Haptics.tap()
            } catch {
                Haptics.error()
                model.showToast("exclamationmark.triangle", "Couldn’t send. \(error.localizedDescription)")
            }
        }
    }

    // MARK: Loading

    /// Loads the chat's messages, and keeps reading them while it works.
    private func follow() async {
        guard let id = session?.id else { return }
        if loadedID != id { transcript = RemoteTranscript() }
        repeat {
            let current = model.remote.session(id) ?? session
            let remote = model.remote
            var messages: [RemoteMessage]?
            if remote.isDemo {
                messages = RemoteDemo.messages(for: id)
            } else if let host = remote.host?.id {
                messages = try? await remote.client.messages(of: id, host: host)
            }
            guard !Task.isCancelled else { return }
            if let messages { transcript.load(messages, running: current?.isWorking == true) }
            loadedID = id
            guard current?.isWorking == true, !remote.isDemo else { return }
            try? await Task.sleep(for: .seconds(4))
        } while !Task.isCancelled
    }
}

/// Starts a new chat in its own worktree: the project, an optional branch name, and what to do.
private struct NewWorktreeTaskSheet: View {
    var start: (_ projectID: String, _ branch: String, _ prompt: String) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var projectID: String?
    @State private var branch = ""
    @State private var prompt = ""

    private var projects: [RemoteProject] { model.remote.sortedProjects.filter { !$0.archived } }
    private var trimmedPrompt: String { prompt.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            Form {
                Group {
                    Section {
                        if projects.isEmpty {
                            Text("Add a project on your Mac to start a worktree task.")
                                .font(AuxFont.callout)
                                .foregroundStyle(palette.inkSecondary)
                        } else {
                            Picker("Project", selection: $projectID) {
                                ForEach(projects) { Text($0.name).tag(Optional($0.id)) }
                            }
                            .pickerStyle(.menu)
                        }
                        TextField("Branch (optional)", text: $branch)
                            .font(AuxFont.code)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .frame(minHeight: 44)
                    } footer: {
                        Text("Leave the branch empty to name it from the task.")
                    }
                    Section("Task") {
                        TextField("What should it do?", text: $prompt, axis: .vertical)
                            .lineLimit(3...8)
                            .frame(minHeight: 44)
                    }
                }
                .themedRows()
            }
            .font(AuxFont.body)
            .foregroundStyle(palette.ink)
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette) }
            .navigationTitle("New Task")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Start") {
                        guard let projectID else { return }
                        Haptics.summon()
                        start(projectID, branch.trimmingCharacters(in: .whitespacesAndNewlines), trimmedPrompt)
                    }
                    .disabled(projectID == nil || trimmedPrompt.isEmpty)
                }
            }
        }
        .tint(palette.ink)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .onAppear {
            if projectID == nil { projectID = model.remote.newChat.projectID.flatMap { model.remote.project($0)?.id } ?? projects.first?.id }
        }
    }
}
