import AuxCore
import AuxRemote
import SwiftUI

/// A chat over the browser: the page stays put underneath.
struct AgentSheet: View {
    var initialChatID: String?
    var initialPrompt: String?

    var body: some View {
        NavigationStack {
            AgentConversation(initialChatID: initialChatID, initialPrompt: initialPrompt, inSheet: true)
        }
        .presentationDetents([.large])
        .presentationSizing(.page)
        .sheetChrome()
        .presentationBackground(.clear)
    }
}

/// Chat with the agent, on the phone with your own key or on the Mac's agent. Full screen in the
/// workspace, or in a sheet over the browser.
struct AgentConversation: View {
    var initialChatID: String?
    var initialPrompt: String?
    var inSheet = false

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOverEnabled
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.keyboardIsUp) private var keyboardIsUp
    @FocusState private var composerFocused: Bool
    @State private var showAttachPicker = false
    #if DEBUG
    @State private var capturingMenu: String?
    #endif
    @State private var atBottom = true
    /// The question just asked, held at the top while its reply writes below it.
    @State private var pinnedUserID: String?
    @State private var questionTop: CGFloat?
    @State private var pinnedText: String?
    @State private var position = ScrollPosition(idType: String.self)
    /// Whether you've scrolled this chat yourself since it opened.
    @State private var touched = false
    @State private var visibleMessages: [String] = []
    /// Height of every row, including the jump controls, before adding space for a growing reply.
    @State private var rowsHeight: CGFloat = 0
    @State private var viewportHeight: CGFloat = 0
    @State private var renaming = false
    @State private var showsDetails = false
    /// The transcript stays hidden until it's at the place you left it, so it never opens and then jumps.
    @State private var placed = false
    /// Whether the transcript is taller than the room it has, as last laid out.
    @State private var overflows = false
    @State private var lastScroll: (distance: CGFloat, time: TimeInterval)?
    @State private var reviewingSubjectChanges: RemoteSession?
    @State private var previewClearance = EdgeInsets()
    @State private var announcements = RunAnnouncements()

    var body: some View {
        @Bindable var agent = model.agent
        ZStack {
            SpaceBackdrop(palette: palette, lit: true)
            if agent.messages.isEmpty && agent.activeProviderQuestions.isEmpty {
                if agent.openingTranscript {
                    LoadingSkeleton(.chat)
                        .padding(.horizontal, 20)
                        .padding(.top, Self.topGap)
                        .frame(maxWidth: Layout.reading + 40, maxHeight: .infinity, alignment: .top)
                        .safeAreaPadding(previewClearance)
                        .accessibilityLabel("Loading chat")
                } else {
                    EmptyChat()
                        .disabled(agent.pageReadState == .reading)
                }
            } else {
                // As safe area, not padding: a live picture taller than the room left (a phone on its side) never
                // pushes the chat past the screen and its bars out of place.
                messages
                    .safeAreaPadding(previewClearance)
            }
        }
        .overlay {
            if showsLiveWindow, model.agent.target == .mac, let host = model.remote.host?.id, let session = model.agent.remoteSession {
                let agent = model.agent
                RemoteLiveWindow(client: model.remote.client, host: host, sessionID: session.id,
                                 prefer: { await MainActor.run { agent.liveViewKind } }, transcriptClearance: $previewClearance,
                                 running: agent.isRunning,
                                 preferredKind: agent.liveViewKind, supportsStream: model.remote.features.contains(.liveViewStream), demo: model.remote.isDemo)
                    .id("\(host)/\(session.id)")
                    // Faded, not removed, while there's no room: its picture keeps streaming for when the keyboard goes.
                    .opacity(typingWithoutRoom ? 0 : 1)
                    .allowsHitTesting(!typingWithoutRoom)
                    .animation(.easeOut(duration: 0.18), value: typingWithoutRoom)
            }
        }
        .safeAreaBar(edge: .top, spacing: 0) {
            VStack(spacing: 0) {
                if agent.target == .mac, let subject = agent.codeSubject, let session = agent.remoteSession,
                   !typingWithoutRoom, !answeringWithoutRoom {
                    ScrollView(.horizontal) {
                        RemoteCodeSubjectChip(subject: subject, openChanges: {
                            reviewingSubjectChanges = session
                        }, openURL: { url in
                            model.sheet = nil
                            model.open(url)
                        })
                        .padding(.horizontal, 20)
                    }
                    .scrollIndicators(.hidden)
                    .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                    // Match the inbox bars at large type sizes.
                    .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                    .frame(maxWidth: Layout.reading + 40, alignment: .leading)
                    .padding(.top, 4)
                    .padding(.bottom, 6)
                    .frame(maxWidth: .infinity)
                }
                // A chat that's part of a swarm links to its board.
                if agent.target == .mac, let session = agent.remoteSession, !session.ephemeral, model.swarm.hasSwarms {
                    SwarmChatStrip(sessionID: session.id)
                }
            }
        }
        .safeAreaBar(edge: .bottom, spacing: 0) {
            VStack(spacing: 6) {
                if agent.target == .mac, agent.justAnsweredNeedsYou, !agent.nextNeedsYouSessions.isEmpty {
                    NextNeedsYouPill(remaining: agent.nextNeedsYouSessions.count) {
                        Task { await agent.jumpToNextNeedsYou() }
                    }
                    .motionTransition(.move(edge: .bottom).combined(with: .opacity))
                }
                if !typingWithoutRoom, !answeringWithoutRoom, let session = agent.remoteSession,
                   let host = model.remote.host?.id, agent.isViewingRemoteChat(session.id, host: host), let goal = session.goal {
                    ChatGoalStrip(goal: goal)
                        .id(goal.id)
                }
                ChatComposer(focused: $composerFocused, showAttachPicker: $showAttachPicker)
                // Full screen, the workspace's dock stays under the chat, a size smaller; this keeps its room. It steps
                // aside for the keyboard, as the dock does. Typing on a hardware keyboard, there's none, so both stay.
                if !inSheet, !keyboardIsUp {
                    Color.clear.frame(height: Dock.height(compact: true)).allowsHitTesting(false)
                }
            }
            // The bar's own soft scroll edge (scrollEdgeEffectStyle on the transcript) softens what passes under the
            // composer; a band of material here showed as a lighter line across the screen.
            .animation(Motion.snappy, value: keyboardIsUp)
            .animation(Motion.snappy, value: agent.justAnsweredNeedsYou)
        }
        .sheet(isPresented: $renaming) {
            ChatTextSheet(title: "Rename Chat", placeholder: "Title", initial: model.agent.chatTitle) { title in
                Haptics.tick()
                if model.agent.target == .phone {
                    model.agent.renameLocal(to: title)
                } else if let session = model.agent.remoteSession {
                    model.remote.rename(model.remote.session(session.id) ?? session, to: title)
                }
            }
            .environment(\.palette, palette)
        }
        .environment(\.focusComposer, { composerFocused = true })
        #if DEBUG
        .task(id: agent.remoteSession?.id) {
            guard model.remote.isDemo, agent.remoteSession != nil else { return }
            let defaults = UserDefaults.standard
            try? await Task.sleep(for: .milliseconds(900))
            guard !Task.isCancelled else { return }
            if defaults.bool(forKey: "AuxRenameDemo") { renaming = true }
            if defaults.bool(forKey: "AuxArchiveDemo") { model.archiveOpenChat() }
            if defaults.bool(forKey: "AuxDraftDemo") { agent.draft = "Use the warmer grey on the second screen"; composerFocused = true }
            if let menu = MenuCaptureSheet<EmptyView>.requested, ["message", "send"].contains(menu) { capturingMenu = menu }
        }
        .sheet(isPresented: Binding(get: { capturingMenu != nil }, set: { if !$0 { capturingMenu = nil } })) {
            Group {
                if capturingMenu == "send" {
                    MenuCaptureSheet(title: "Send") { SteerOrQueueItems() }
                } else if let message = model.agent.messages.last(where: { $0.role == .user }) {
                    MenuCaptureSheet(title: "Message") { MessageMenu(message: message) {} }
                }
            }
            .environment(model)
            .environment(\.palette, palette)
        }
        #endif
        .toolbar { toolbar }
        // A sub-agent's chat goes back to the chat that started it, not out of chats.
        .navigationBarBackButtonHidden(model.agent.isSubagentChat)
        .navigationBarTitleDisplayMode(.inline)
        .environment(\.openURL, OpenURLAction { url in
            if url.scheme == "aux-cite" {
                return .handled
            }
            if agent.target == .mac, let local = RemoteDevelopmentPreview.macPreviewURL(url) {
                Task { await agent.openMacLocalLink(local) }
                return .handled
            }
            model.sheet = nil
            model.open(url)
            return .handled
        })
        .sheet(item: $agent.activePairedPreview) { route in
            PairedPreviewSheet(route: route)
                .environment(model)
                .environment(\.palette, palette)
        }
        .sheet(item: $reviewingSubjectChanges) { session in
            RemoteChangesSheet(session: session)
                .environment(model)
                .environment(\.palette, palette)
        }
        .task(id: previewRefreshKey) {
            guard previewRefreshKey != nil else { return }
            var delay = Duration.seconds(8)
            while !Task.isCancelled {
                let answered = await agent.refreshDevelopmentPreviews()
                guard agent.isRunning || agent.followingDevelopmentPreview || !agent.devServers.isEmpty else { return }
                // A Mac that didn't answer is asked less often, up to a minute apart, until it does.
                delay = answered ? .seconds(8) : min(delay * 2, .seconds(60))
                try? await Task.sleep(for: delay)
            }
        }
        .task {
            if agent.messages.isEmpty, !agent.targetIsChosen {
                await model.settleMacLink()
                // A chat opened while the link settled has already picked where it runs.
                if agent.messages.isEmpty, !agent.targetIsChosen {
                    agent.target = agent.routesToMac ? .mac : .phone
                }
            }
            if let prompt = initialPrompt, agent.messages.isEmpty {
                agent.send(prompt)
            }
        }
        .onChange(of: speechSnapshot, initial: true) { _, snapshot in
            guard let spoken = announcements.next(snapshot, mode: model.settings.runAnnouncements, now: ProcessInfo.processInfo.systemUptime) else { return }
            var text = AttributedString(spoken.text)
            text.accessibilitySpeechAnnouncementPriority = spoken.urgent ? .high : .low
            AccessibilityNotification.Announcement(text).post()
        }
        .onDisappear { model.voice.cancel() }
        .onChange(of: agent.canUseMac) {
            guard agent.messages.isEmpty, !agent.isRunning, !agent.targetIsChosen else { return }
            withAnimation(Motion.bouncy) { agent.target = agent.routesToMac ? .mac : .phone }
        }
    }

    private var showsLiveWindow: Bool {
        #if DEBUG
        if model.remote.isDemo, UserDefaults.standard.bool(forKey: "AuxQuestionEvidenceDemo")
            || UserDefaults.standard.string(forKey: "AuxRemoteDemo")?.hasPrefix("async-question") == true { return false }
        #endif
        return true
    }

    private var speechSnapshot: RunAnnouncements.Snapshot? {
        guard voiceOverEnabled, scenePhase == .active else { return nil }
        return model.agent.announcementSnapshot(mode: model.settings.runAnnouncements, account: model.remote.account, mac: model.remote.host?.id)
    }

    /// What the chat's dev servers and previews are read again for: a run, a followed preview or a server still going.
    private var previewRefreshKey: String? {
        let features = model.remote.features
        guard scenePhase == .active, let session = model.agent.remoteSession, let host = model.remote.host?.id,
              !features.isDisjoint(with: [.codeReview, .tailscalePreviews, .pairedPreviews]) else { return nil }
        return "\(host)/\(session.id)/\(model.agent.isRunning)/\(model.agent.followingDevelopmentPreview)/\(features.contains(.pairedPreviews))"
    }

    private var messages: some View {
        let agent = model.agent
        let runningSubagents = agent.subagentSteps.count { step in
            step.subagent?.sessionID.flatMap { agent.subagentPreviews[$0] }?.isWorking ?? (step.state == .running)
        }
        let held = model.heldInOpenChat.count
        // Jump disappears at the bottom. Only the persistent controls need room below the last message.
        let needsClusterRoom = !typingWithoutRoom && (held > 0 || runningSubagents > 0)
        return ScrollView {
            // Laid out in full, not lazily: a transcript holds a page of turns plus what you load above it, and a lazy
            // stack guesses unseen rows from seen ones. At large text one long reply makes those guesses wildly wrong,
            // so its end (where a chat opens and the jump button goes) lands short of the last turn or past it.
            VStack(alignment: .leading, spacing: 30) {
                if model.agent.hasEarlierRemoteHistory {
                    Button {
                        Task { await showEarlierMessages() }
                    } label: {
                        Label(model.agent.loadingEarlierHistory ? "Loading Earlier Messages…" : "Load Earlier Messages", systemImage: "arrow.up")
                            .font(AuxFont.meta.weight(.medium))
                            .foregroundStyle(palette.inkSecondary)
                            .frame(minHeight: 44)
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.plain)
                    .disabled(model.agent.loadingEarlierHistory)
                    .id(Self.earlierID)
                }
                ForEach(model.agent.messages) { message in
                    MessageView(message: message) {
                        revealQuestionActions(id: message.id)
                    }
                        .onGeometryChange(for: CGFloat?.self) { [pinnedUserID, id = message.id] geometry in
                            guard id == pinnedUserID else { return nil }
                            return geometry.frame(in: .named(TranscriptSpace.rows)).minY
                        } action: { top in
                            if message.id == pinnedUserID { questionTop = top }
                        }
                        .id(message.id)
                        .onAppear { if message.id == model.agent.messages.last?.id { SpeedMarks.drawn(model.agent.chatID) } }
                        .motionTransition(.asymmetric(insertion: .opacity.combined(with: .offset(y: 12)), removal: .opacity))
                }
                if let session = turnChangesSession, let last = model.agent.messages.last {
                    TurnChangesCard(session: session, turn: last.id)
                }
                ForEach(model.agent.activeProviderQuestions) { question in
                    RemoteProviderQuestionCard(question: question) { revealQuestionActions(id: question.id) }
                        .id(question.id)
                }
                if model.agent.target == .mac, let retry = model.agent.remoteCLIStatus?.retry {
                    RetryLine(retry: retry)
                }
            }
            .scrollTargetLayout()
            .coordinateSpace(name: TranscriptSpace.rows)
            .frame(maxWidth: Layout.reading)
            .padding(.horizontal, 20)
            .padding(.bottom, needsClusterRoom ? 60 : 16)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { rowsHeight = $0 }
            // Give the new question a viewport immediately, independent of the
            // changing height of the reply. Only real content counts as unread.
            .frame(minHeight: turnFloor, alignment: .top)
            .frame(maxWidth: .infinity)
        }
        // A margin, not padding, so a question rising to the top stops this far under the header too.
        .contentMargins(.top, Self.topGap, for: .scrollContent)
        .scrollDismissesKeyboard(.interactively)
        .scrollEdgeEffectStyle(.soft, for: .vertical)
        .scrollPosition($position)
        .opacity(placed ? 1 : 0)
        .defaultScrollAnchor(.top, for: .alignment)
        // A fitting transcript always starts under the header. Follow the end only when opening
        // overflowing history. Sending a question or scrolling by hand takes over from that point.
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .defaultScrollAnchor(followsHistory ? .bottom : .top, for: .sizeChanges)
        .onScrollPhaseChange { _, phase in
            // Keep the room below the question. Dropping it here would pull the
            // transcript away from the finger at the start of a drag.
            if phase == .interacting { touched = true }
        }
        .onScrollTargetVisibilityChange(idType: String.self, threshold: 0.01) { visibleMessages = $0 }
        // Earlier messages load ahead of a scroll toward the top: within a screen of it, or a second away at the
        // speed you're moving, so a fling up never stops at the edge to wait.
        .onScrollGeometryChange(for: CGFloat.self) { geometry in
            geometry.contentOffset.y + geometry.contentInsets.top
        } action: { _, distance in
            let now = ProcessInfo.processInfo.systemUptime
            defer { lastScroll = (distance, now) }
            guard touched, model.agent.hasEarlierRemoteHistory, !model.agent.loadingEarlierHistory,
                  let last = lastScroll, distance < last.distance else { return }
            let speed = (last.distance - distance) / max(now - last.time, 1.0 / 120)
            if distance < max(viewportHeight, 80) || distance / speed < 1 {
                Task { await showEarlierMessages() }
            }
        }
        .onScrollGeometryChange(for: TranscriptViewport.self) { geometry in
            // ScrollGeometry's container already excludes the live preview, bars and keyboard.
            // Subtracting those insets again can make different split-view heights all look like zero.
            let height = geometry.containerSize.height
            // The content's height too: what arrives or settles after opening (a turn's changes, rows sizing at large
            // text) keeps an untouched transcript at its end.
            return TranscriptViewport(width: geometry.containerSize.width, height: height, content: geometry.contentSize.height.rounded(),
                                      insets: geometry.contentInsets, overflows: geometry.contentSize.height > height + 1)
        } action: { previous, viewport in
            viewportHeight = viewport.height
            overflows = viewport.overflows
            // On the next turn, not inside this update: scrolling here changes the geometry again in the same frame,
            // and SwiftUI drops that second update, so the last of a settling layout would never be followed.
            Task {
                if !touched, let pinnedUserID, previous.height != viewport.height || previous.width != viewport.width {
                    if TranscriptPlacement.lostRoomForTurn(from: previous.height, to: viewport.height,
                                                            questionTop: questionTop, rowsHeight: rowsHeight) {
                        releaseQuestion()
                        position.scrollTo(edge: .bottom)
                    } else {
                        position.scrollTo(id: pinnedUserID, anchor: .top)
                    }
                } else {
                    placeTranscript()
                }
            }
        }
        .onChange(of: verticalSizeClass) { _, size in
            // A short reply visible in portrait can land under Stop when the phone rotates.
            guard size == .compact, atBottom, !touched else { return }
            releaseQuestion()
            position.scrollTo(edge: .bottom)
        }
        // Placed and shown only in an active scene (TranscriptPlacement says why).
        .task(id: TranscriptPlacement(chat: model.agent.chatID, active: scenePhase == .active)) {
            guard scenePhase == .active else { return }
            placeTranscript()
            await Task.yield()
            placed = true
        }
        // The keyboard lifts the transcript only when you're reading its end; anywhere else it stays put.
        .onChange(of: keyboardIsUp) { _, up in
            guard up, atBottom else { return }
            withAnimation(Motion.snappy) { position.scrollTo(edge: .bottom) }
        }
        .onChange(of: previewClearance.bottom) { old, new in
            // A manual scroll back to the end still follows the preview. A pinned question owns its own placement.
            guard new > old, touched, atBottom, pinnedUserID == nil else { return }
            withAnimation(Motion.snappy) { position.scrollTo(edge: .bottom) }
        }
        .onDisappear { rememberPlace(in: model.agent.chatID) }
        // The room held under a new question isn't more to read: with the reply's end in sight, there's nothing below.
        .onScrollGeometryChange(for: Bool.self) { [rowsHeight] geometry in
            geometry.visibleRect.maxY - geometry.contentInsets.bottom >= rowsHeight - 6
        } action: { _, bottom in
            atBottom = bottom
        }
        .onChange(of: model.agent.pendingSend, initial: true) { _, send in
            guard send != nil, let question = model.agent.messages.last(where: { $0.role == .user }) else { return }
            touched = false
            questionTop = nil
            pinnedText = question.text
            pinnedUserID = question.id
            model.agent.pendingSend = nil
        }
        // Wait for the new row's coordinate before targeting it. A scroll
        // against the previous content height stops short and then jumps.
        .onChange(of: questionTop) { _, top in
            guard top != nil, !touched, let pinnedUserID else { return }
            position.scrollTo(id: pinnedUserID, anchor: .top)
        }
        // The Mac moves a live turn into saved history under a permanent row ID on completion.
        .onChange(of: model.agent.messages.last(where: { $0.role == .user })?.id) { _, _ in
            guard let pinnedUserID, let question = model.agent.messages.last(where: { $0.role == .user }),
                  question.id != pinnedUserID else { return }
            guard question.text == pinnedText, !model.agent.messages.contains(where: { $0.id == pinnedUserID }) else {
                releaseQuestion()
                return
            }
            // Keep the reserved space through the ID swap.
            self.pinnedUserID = question.id
        }
        .task(id: blockingQuestionMessageID) {
            guard let id = blockingQuestionMessageID, !touched else { return }
            releaseQuestion()
            await Task.yield()
            guard !Task.isCancelled else { return }
            position.scrollTo(id: id, anchor: .bottom)
        }
        .onChange(of: model.agent.chatID) { old, _ in
            // The Mac assigning the first prompt its session ID is still the same conversation.
            guard old != nil else { return }
            rememberPlace(in: old)
            releaseQuestion()
            touched = false
            placed = false
        }
        .overlay(alignment: .bottom) {
            if !typingWithoutRoom {
                ChatCluster(runningSubagents: runningSubagents, held: held, showsJump: showsJump) {
                    releaseQuestion()
                    withAnimation(Motion.glide) { position.scrollTo(edge: .bottom) }
                }
            }
        }
    }

    /// A phone on its side with the keyboard up has room for the header and the composer and nothing between: the
    /// chips, the floating controls and the live picture step aside, as the dock does, and come back with the keyboard down.
    private var typingWithoutRoom: Bool {
        verticalSizeClass == .compact && keyboardIsUp
    }

    /// On its side, a phone has no room for the chips over an approval or a question: they'd cover its answers, so they
    /// step aside until it's answered. The header's Changes still opens the same.
    private var answeringWithoutRoom: Bool {
        verticalSizeClass == .compact && model.agent.pendingSuspension != nil
    }

    /// Puts an untouched transcript where it opens.
    private func placeTranscript() {
        guard followsHistory else { return }
        switch TranscriptPlacement.target(remembered: ChatReadPlaces.place(in: model.agent.chatID), placed: placed,
                                          messageIDs: model.agent.messages.lazy.map(\.id), overflows: overflows) {
        case .remembered(let id):
            // Back where you left it, which counts as your own scroll: new replies don't pull it away.
            touched = true
            position.scrollTo(id: id, anchor: .top)
        case .end:
            // The content's own end, insets included; a lazy row's estimated place can leave it short of that.
            position.scrollTo(edge: .bottom)
        case .top:
            position.scrollTo(edge: .top)
        }
    }

    /// Where you were in a chat as you leave it: the first message in sight, or nothing when you were at its end.
    private func rememberPlace(in chat: String?) {
        guard let chat else { return }
        let visible = Set(visibleMessages)
        let top = atBottom ? nil : model.agent.messages.first { visible.contains($0.id) }?.id
        ChatReadPlaces.remember(top, in: chat)
    }

    /// The chat whose last turn's changes show at its end: a Mac chat in a project, once the turn is done.
    private var turnChangesSession: RemoteSession? {
        let agent = model.agent
        // A turn waiting on an approval or an answer hasn't ended yet.
        guard agent.target == .mac, agent.usesRemote, !agent.isRunning, !agent.isSubagentChat, agent.pendingSuspension == nil,
              let record = agent.remoteSession,
              let last = agent.messages.last, last.role == .assistant, !last.isStreaming else { return nil }
        let session = model.remote.session(record.id) ?? record
        return RemoteChangesSheet.isAvailable(for: session, features: model.remote.features) ? session : nil
    }

    private var blockingQuestionMessageID: String? {
        model.agent.messages.last { $0.suspension?.kind == .question }?.id
    }

    private func revealQuestionActions(id: String) {
        releaseQuestion()
        withAnimation(Motion.glide) { position.scrollTo(id: id, anchor: .bottom) }
    }

    private func showEarlierMessages() async {
        guard !model.agent.loadingEarlierHistory else { return }
        let chat = model.agent.chatID
        let visible = Set(visibleMessages)
        let anchor = model.agent.messages.first { visible.contains($0.id) }?.id ?? model.agent.messages.first?.id
        guard await model.agent.loadEarlierRemoteHistory() else { return }
        await Task.yield()
        guard model.agent.chatID == chat, let anchor, model.agent.messages.contains(where: { $0.id == anchor }) else { return }
        position.scrollTo(id: anchor, anchor: .top)
    }

    private struct TranscriptViewport: Equatable {
        let width: CGFloat
        let height: CGFloat
        let content: CGFloat
        // The composer and navigation bar can settle after the content's final
        // measurement. The offset needs to respect their actual positions.
        let insets: EdgeInsets
        let overflows: Bool
    }

    private var followsHistory: Bool {
        !touched && pinnedUserID == nil && model.agent.pendingSend == nil
    }

    private enum TranscriptSpace { case rows }

    private func releaseQuestion() {
        pinnedUserID = nil
        pinnedText = nil
        questionTop = nil
    }

    private var turnFloor: CGFloat? {
        TranscriptPlacement.turnFloor(viewport: viewportHeight, questionTop: questionTop)
    }

    /// Air between the header and the first message, and above a question as it rises to the top.
    static let topGap: CGFloat = 22
    private static let earlierID = "earlier"

    /// The jump button floats over the transcript, so it shows only when there's more to read below, never over a
    /// card that's waiting on you: one in sight is answered where it is, and scrolling on brings its last choice clear.
    private var showsJump: Bool {
        guard !atBottom, model.agent.messages.count > 1, let last = model.agent.messages.last else { return false }
        let waits = last.suspension != nil || last.approval != nil || last.question != nil
        return !(waits && visibleMessages.contains(last.id))
    }
    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        if model.agent.isSubagentChat {
            ToolbarItem(placement: .topBarLeading) {
                ParentChatButton()
            }
        } else if inSheet {
            ToolbarItem(placement: .topBarLeading) {
                ChatsMenu()
            }
        }
        ToolbarItem(placement: .principal) {
            if model.agent.messages.isEmpty, model.isPaired || model.remote.reachesMacs {
                TargetPicker()
            } else if model.agent.target == .mac, model.agent.usesRemote {
                Button {
                    Haptics.open()
                    showsDetails = true
                } label: {
                    RemoteChatTitle()
                }
                .buttonStyle(.plain)
                .contextMenu { chatTitleActions }
                .accessibilityHint("Shows the chat’s details. Touch and hold for more.")
            } else {
                HStack(spacing: 8) {
                    AgentOrb(look: model.agentIdentity.look, size: 22, isWorking: model.agent.isRunning)
                    Text(model.agent.chatTitle.isEmpty ? "Aux" : model.agent.chatTitle)
                        .font(AuxFont.headline)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                }
                .padding(.horizontal, 14)
                .frame(height: 44)
                .frame(maxWidth: sizeClass == .regular ? 340 : 220)
                .contentShape(.capsule)
                .glassEffect(.clear, in: .capsule)
                .accessibilityElement(children: .combine)
            }
        }
        // Changes and the code tools, then ⋯ with what you do to the chat and its details.
        if !model.agent.messages.isEmpty || !model.agent.chatDevServers.isEmpty {
            ToolbarItem(placement: .topBarTrailing) {
                ChatHeaderControls(showsDetails: $showsDetails, rename: beginRename)
            }
        }
    }

    @ViewBuilder
    private var chatTitleActions: some View {
        if let reading = model.selectedLiveActivity(), reading.phase.ongoing,
           model.agentLiveActivities.isAvailable {
            if !model.settings.liveActivities {
                Button("Enable Live Activities", systemImage: "waveform") {
                    model.settings.liveActivities = true
                    followActivity(reading.destination, following: true)
                }
            } else if model.agentLiveActivities.isFollowing(reading.destination) {
                Button("End Live Activity", systemImage: "waveform.slash") {
                    followActivity(reading.destination, following: false)
                }
            } else {
                Button("Start Live Activity", systemImage: "waveform") {
                    followActivity(reading.destination, following: true)
                }
            }
        }
        if !model.agent.chatTitle.isEmpty {
            Button("Copy Chat Title", systemImage: "document.on.document") {
                UIPasteboard.general.string = model.agent.chatTitle
            }
        }
        if let session = model.agent.remoteSession, !session.ephemeral, session.parentID == nil {
            Button("Rename Chat", systemImage: "pencil", action: beginRename)
        }
    }

    private func beginRename() {
        renaming = true
    }

    private func followActivity(_ destination: AgentLiveActivities.Destination, following: Bool) {
        let input = model.liveActivityInput(foreground: scenePhase == .active)
        model.agentLiveActivities.setFollowing(following, destination: destination, input: input)
    }
}

/// A new chat: the pressed-in Aux mark, as the desktop's empty chat shows it, and where the chat runs. No
/// suggestions; the composer is the way in.
private struct EmptyChat: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.verticalSizeClass) private var verticalSizeClass

    var body: some View {
        VStack(spacing: 18) {
            IdleMark(size: verticalSizeClass == .compact ? 56 : 76)
            Text(subtitle)
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 40)
                .contentTransition(.opacity)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(.bottom, 40)
    }

    private var isRemoteMac: Bool { model.agent.target == .mac && model.agent.usesRemote }

    private var subtitle: String {
        if model.agent.pageReadState == .reading { return "Reading the shared link with your Aux browser session." }
        if model.agent.pageReadState == .failed { return "Your link is attached. Check access or retry reading it below." }
        if isRemoteMac {
            let host = model.remote.host?.name ?? "your Mac"
            if let project = model.remote.project(model.remote.newChat.projectID) { return "\(project.name) on \(host)" }
            return "On \(host)"
        }
        if model.agent.target == .mac { return "On \(model.link.pairedMac?.name ?? "your Mac")" }
        if model.agent.attachedPage != nil { return "Ask about the page you’re on." }
        if model.isPaired && !model.agent.canUseMac { return "\(model.link.pairedMac?.name ?? "Your Mac") is away, so this \(Device.kind) answers." }
        return "On this \(Device.kind)"
    }
}

private struct MessageView: View {
    let message: DisplayMessage
    let revealQuestionActions: () -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.openURL) private var openURL
    @State private var showsReplyDetails = false
    @State private var editing = false

    private func showActivity(_ turnID: String) -> some View {
        Button {
            Task { await model.agent.loadActivity(turnID) }
        } label: {
            Label(model.agent.loadingActivity(turnID) ? "Loading Activity…" : "Show Activity", systemImage: "list.bullet.indent")
                .font(AuxFont.meta.weight(.medium))
                .foregroundStyle(palette.inkSecondary)
                .frame(minHeight: 44)
        }
        .buttonStyle(.plain)
        .disabled(model.agent.loadingActivity(turnID))
    }

    var body: some View {
        let isPinned = model.agent.isMessagePinned(message)
        let isExcluded = model.agent.isMessageExcluded(message)
        if message.role == .user {
            HStack {
                Spacer(minLength: 48)
                VStack(alignment: .trailing, spacing: 6) {
                    ContextMarks(message: message, pinned: isPinned, excluded: isExcluded)
                    ForEach(message.attachments) { SentAttachment(attachment: $0) }
                    if let turnID = message.historyTurnID { showActivity(turnID) }
                    if !message.text.isEmpty {
                        Text(message.text)
                            .font(AuxFont.body)
                            .foregroundStyle(palette.ink)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 11)
                            .background(palette.ink.opacity(0.1), in: .rect(cornerRadius: 22, style: .continuous))
                            .opacity(isExcluded ? 0.48 : 1)
                            .contentShape(.contextMenuPreview, .rect(cornerRadius: 22, style: .continuous))
                            .contextMenu { MessageMenu(message: message) { editing = true } }
                            .accessibilityHint("Touch and hold to edit, rewind, fork, quote or copy")
                    }
                }
            }
            #if DEBUG
            .task {
                guard model.remote.isDemo, UserDefaults.standard.bool(forKey: "AuxEditMessageDemo"),
                      message.id == model.agent.messages.last(where: { $0.role == .user })?.id else { return }
                try? await Task.sleep(for: .milliseconds(900))
                if !Task.isCancelled { editing = true }
            }
            #endif
            .sheet(isPresented: $editing) {
                ChatTextSheet(title: "Edit Message", placeholder: "Message", initial: message.text, multiline: true,
                              footer: "The chat goes back to this message and runs again from it.") { text in
                    Task { await model.agent.editRemoteMessage(message.id, to: text) }
                }
                .environment(\.palette, palette)
            }
        } else {
            VStack(alignment: .leading, spacing: 16) {
                ContextMarks(message: message, pinned: isPinned, excluded: isExcluded)
                // Sub-agents stay above the answer even once the steps fold away.
                let subagents = message.steps.filter { $0.subagent != nil }
                let steps = message.steps.filter { $0.subagent == nil }
                if !subagents.isEmpty {
                    SubagentGroup(steps: subagents)
                }
                // Keep failures, running steps and evidence visible. Fold
                // successful steps once the answer begins.
                if model.settings.messageDetails.contains(.work) || message.text.isEmpty ||
                    message.verifyEvidence != nil || steps.contains(where: { $0.state != .ok }) {
                    activity(steps)
                }

                ForEach(steps.compactMap(\.mcpApp)) { result in
                    McpAppResultRow(result: result)
                }

                // Once there are steps or sub-agents, their live line says "Thinking" between them.
                if message.text.isEmpty && message.isStreaming && steps.isEmpty && subagents.isEmpty {
                    ThinkingDots()
                } else if !message.text.isEmpty {
                    MarkdownText(text: message.text, citations: message.citations, isStreaming: message.isStreaming)
                        .opacity(isExcluded ? 0.48 : 1)
                        .contextMenu {
                            if !message.isStreaming {
                                MessageMenu(message: message) { editing = true }
                            }
                            if hasDetails {
                                Button("Reply Details", systemImage: "info.circle") { showsReplyDetails = true }
                            }
                        } preview: {
                            replyPreview
                        }
                        .accessibilityActions {
                            if hasDetails {
                                Button("Reply Details") { showsReplyDetails = true }
                            }
                        }
                        .environment(\.openURL, OpenURLAction { url in
                            guard url.scheme == "aux-cite", let index = Int(url.host() ?? ""),
                                  let source = message.citations.first(where: { $0.id == index }) else {
                                openURL(url)
                                return .handled
                            }
                            Haptics.tap()
                            openURL(source.url)
                            return .handled
                        })
                }

                if let scope = RemoteGeneratedImageScope.active(in: model) {
                    ForEach(message.generatedImages) { image in
                        RemoteGeneratedImageTile(receipt: image, scope: scope)
                    }
                    .id(scope)
                }

                if !message.isStreaming, !message.text.isEmpty, !message.citations.isEmpty {
                    SourcesRow(citations: message.citations)
                        .transition(.opacity)
                }

                if let approval = message.approval {
                    ApprovalCard(approval: approval)
                        .motionTransition(.scale(scale: 0.95).combined(with: .opacity))
                }

                if let question = message.question {
                    if let answer = question.answer {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Image(systemName: "arrow.turn.down.right")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(palette.inkTertiary)
                            Text(answer.isEmpty ? "\(question.text) Done." : "\(question.text) \(answer)")
                                .font(AuxFont.callout)
                                .foregroundStyle(palette.inkSecondary)
                        }
                    } else {
                        QuestionPrompt(question: question, compact: true)
                            .motionTransition(.scale(scale: 0.95).combined(with: .opacity))
                    }
                }

                if let suspension = message.suspension {
                    RemoteSuspensionCard(suspension: suspension, revealQuestionActions: revealQuestionActions)
                        .motionTransition(.scale(scale: 0.95).combined(with: .opacity))
                }

                // What went wrong, in the reply's own quiet words, with the way to fix it when there is one.
                if let error = message.error {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(error)
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.inkSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                        if error.contains("Settings › AI") {
                            Button("Open AI Settings") {
                                model.sheet = .settings
                            }
                            .font(AuxFont.row)
                            .foregroundStyle(palette.ink)
                        }
                    }
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(palette.ink.opacity(palette.isDark ? 0.06 : 0.04), in: .rect(cornerRadius: 18, style: .continuous))
                }

                // The run used all its steps and summed up; it carries on from there when asked.
                if message.reachedStepLimit, !message.isStreaming, message.id == model.agent.messages.last?.id {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Stopped after \(AgentStore.stepLimit) steps to check in.")
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.inkSecondary)
                        Button("Continue") { model.agent.send("Continue where you left off.") }
                            .font(AuxFont.row)
                            .foregroundStyle(palette.ink)
                    }
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(palette.ink.opacity(palette.isDark ? 0.06 : 0.04), in: .rect(cornerRadius: 18, style: .continuous))
                }

                if !message.text.isEmpty || message.isStreaming {
                    ReplyDetails(message: message)
                        .transition(.opacity)
                }
            }
            .sheet(isPresented: $showsReplyDetails) {
                NavigationStack {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 16) {
                            ForEach(MessageDetail.information, id: \.self) { detail in
                                if let value = MessageDetail.summary(message, showing: [detail]) {
                                    LabeledContent {
                                        Text(verbatim: value).monospacedDigit().foregroundStyle(palette.ink)
                                    } label: {
                                        Text(detail.title).foregroundStyle(palette.inkSecondary)
                                    }
                                    .font(AuxFont.callout)
                                }
                            }
                            activity(message.steps.filter { $0.subagent == nil })
                        }
                        .frame(maxWidth: Layout.reading, alignment: .leading)
                        .padding(20)
                    }
                    .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
                    .navigationTitle("Reply Details")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button(role: .close) { showsReplyDetails = false }
                        }
                    }
                }
                .environment(\.palette, palette)
                .presentationDetents([.medium, .large])
                .usesFullWidth()
            }
        }
    }

    private var hasDetails: Bool {
        message.telemetry != nil || message.remoteTimestampMs != nil || message.historyTurnID != nil ||
            message.verifyEvidence != nil || message.steps.contains { $0.subagent == nil }
    }

    @ViewBuilder private func activity(_ steps: [DisplayMessage.Step]) -> some View {
        if !steps.isEmpty || message.verifyEvidence != nil || (message.isStreaming && !message.steps.isEmpty) {
            StepsView(steps: steps, verifyEvidence: message.verifyEvidence, isWorking: message.isStreaming && message.text.isEmpty)
        } else if let turnID = message.historyTurnID {
            showActivity(turnID)
        }
    }

    private var replyPreview: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(verbatim: String(message.text.prefix(while: { !$0.isNewline })))
                .font(AuxFont.body)
                .foregroundStyle(palette.ink)
                .lineLimit(3)
            if let summary = MessageDetail.summary(message, showing: Set(MessageDetail.information)) {
                Text(verbatim: summary)
                    .font(AuxFont.meta).monospacedDigit()
                    .foregroundStyle(palette.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(18)
        .frame(maxWidth: 340, alignment: .leading)
        .background(palette.background)
    }
}

/// Whether a message is pinned into the model's context or left out of it, in quiet ink above the message. Nothing
/// shows for a message that's neither; a tap on Excluded puts the message back.
private struct ContextMarks: View {
    let message: DisplayMessage
    let pinned: Bool
    let excluded: Bool
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        if pinned || excluded {
            HStack(spacing: 12) {
                if pinned {
                    Label("Pinned", systemImage: "pin.fill")
                        .foregroundStyle(palette.inkSecondary)
                        .frame(minHeight: 24)
                }
                if excluded {
                    Button {
                        Haptics.tick()
                        Task { await model.agent.toggleMessageExclude(message) }
                    } label: {
                        Label("Excluded from context", systemImage: "eye.slash")
                            .foregroundStyle(palette.inkTertiary)
                            .frame(minHeight: 44)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Includes this message in context again")
                }
            }
            .font(AuxFont.label)
            .labelStyle(ContextMarkLabel())
        }
    }
}

private struct ContextMarkLabel: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 4) {
            configuration.icon.imageScale(.small)
            configuration.title
        }
    }
}

private struct ApprovalCard: View {
    let approval: LinkApproval
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        SuspensionCardFrame(badge: "Approval") {
            Text("Allow Aux to do this action?")
                .font(AuxFont.headline)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            VStack(alignment: .leading, spacing: 4) {
                Text(approval.title)
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                if !approval.detail.isEmpty {
                    Text(approval.detail)
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Button("Allow") { model.agent.respond(to: approval, allow: true) }
                    .buttonStyle(RemoteChoiceStyle(prominent: true))
                Button("Deny") { model.agent.respond(to: approval, allow: false) }
                    .buttonStyle(RemoteChoiceStyle())
            }
        }
    }
}
/// What the agent did for a reply. While it works: "Working for 12s", what it has done so far folded into one line
/// with the sites' icons, and under it only the step it's on, each new one rising into its place. Once it's done, a
/// one-line recap. Either opens to every step. Neutral ink throughout.
struct StepsView: View {
    let steps: [DisplayMessage.Step]
    var verifyEvidence: RemoteVerifyEvidence? = nil
    var isWorking: Bool
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expanded = false
    @State private var expandedOutputs: Set<String> = []
    @State private var activeSubscriptions: Set<String> = []
    /// What the live line shows. It follows `live`, but holds a step's words a moment before falling back to
    /// "Thinking", so a run of quick steps (a Mac's clicks) reads as one steady line instead of flickering.
    @State private var shown: LiveLine?

    private struct LiveLine: Equatable {
        var text: String
        var running: Bool
    }

    /// The step it's on, or "Thinking" between steps. A note has its own row.
    private var live: LiveLine {
        guard let step = steps.last(where: { $0.state == .running }) else { return LiveLine(text: "Thinking", running: false) }
        return LiveLine(text: step.summary.isEmpty ? step.name : step.summary, running: true)
    }

    /// The step it's on while it works: the running one, or a note it's just written. Everything else is folded into
    /// one line; between steps, that line and the thinking below it say enough.
    private var current: DisplayMessage.Step? {
        steps.last { $0.state == .running } ?? steps.last.flatMap { $0.name == DisplayMessage.Step.note ? $0 : nil }
    }
    private var done: [DisplayMessage.Step] { steps.filter { $0.id != current?.id } }

    private var visibleLiveOutputs: Set<String> {
        guard expanded, !expandedOutputs.isEmpty else { return [] }
        return Set(steps.compactMap { step in
            step.state == .running && expandedOutputs.contains(step.id) && step.supportsLiveOutput ? step.id : nil
        })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            if expanded {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(steps) { step in
                        row(step)
                            .motionTransition(.opacity.combined(with: .offset(y: -4)))
                    }
                    if let verifyEvidence {
                        verifyChecksView(verifyEvidence)
                            .motionTransition(.opacity.combined(with: .offset(y: -4)))
                    }
                }
                .padding(.leading, 2)
                .motionTransition(.opacity)
            } else if isWorking {
                if done.contains(where: { $0.name != DisplayMessage.Step.note }) {
                    folded(done)
                }
                if let current, current.name == DisplayMessage.Step.note {
                    row(current)
                        .id(current.id)
                        .padding(.leading, 2)
                        .motionTransition(.asymmetric(insertion: .opacity.combined(with: .offset(y: 8)), removal: .opacity))
                } else if let current, current.supportsLiveOutput {
                    Button {
                        Haptics.tick()
                        expandedOutputs.insert(current.id)
                        expanded = true
                    } label: {
                        liveRow(live, showsDisclosure: true)
                            .frame(minHeight: 44)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Show live output")
                } else {
                    liveRow(shown ?? live)
                }
            }
        }
        .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: steps.map(\.id))
        .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: expanded)
        .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: expandedOutputs)
        .onChange(of: visibleLiveOutputs, initial: true) { _, visible in
            updateSubscriptions(visible)
        }
        .onDisappear { updateSubscriptions([]) }
        // The answer takes over in one step: the working lines go and the recap shows without crossfading over
        // the first words, which fade in by themselves.
        .transaction(value: isWorking) { $0.animation = nil }
        .task(id: live) {
            let next = live
            if !next.running, shown?.running == true {
                try? await Task.sleep(for: .milliseconds(900))
                guard !Task.isCancelled else { return }
            }
            shown = next
        }
        #if DEBUG
        .task(id: steps.last(where: \.supportsLiveOutput)?.id) {
            if UserDefaults.standard.bool(forKey: "AuxLiveOutputDemo"), let step = steps.last(where: \.supportsLiveOutput) {
                expanded = true
                expandedOutputs.insert(step.id)
            }
        }
        .task {
            if verifyEvidence != nil, UserDefaults.standard.bool(forKey: "AuxVerifyExpanded") {
                expanded = true
            }
        }
        #endif
    }

    private func updateSubscriptions(_ visible: Set<String>) {
        for id in activeSubscriptions.subtracting(visible) {
            model.agent.setToolOutputSubscribed(id, subscribed: false)
        }
        for id in visible.subtracting(activeSubscriptions) {
            model.agent.setToolOutputSubscribed(id, subscribed: true)
        }
        activeSubscriptions = visible
    }

    private func verifyChecksView(_ evidence: RemoteVerifyEvidence) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: evidence.passed ? "checkmark.shield" : "exclamationmark.shield")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(evidence.passed ? palette.inkSecondary : RemoteTone.error(palette.isDark))
                    .accessibilityHidden(true)
                Text(evidence.compactLabel)
                    .font(AuxFont.meta.weight(.medium))
                    .foregroundStyle(palette.ink)
                if evidence.durationMs > 0 {
                    Text(Self.formatDuration(evidence.durationMs))
                        .font(AuxFont.meta)
                        .monospacedDigit()
                        .foregroundStyle(palette.inkTertiary)
                }
            }
            ForEach(evidence.checks) { check in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: check.passed ? "checkmark" : "xmark")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(check.passed ? palette.inkSecondary : RemoteTone.error(palette.isDark))
                        .frame(width: 14)
                        .accessibilityLabel(check.passed ? "Passed" : "Failed")
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(check.command)
                                .font(AuxFont.code)
                                .foregroundStyle(palette.ink)
                                .lineLimit(2)
                            if check.durationMs > 0 {
                                Text(Self.formatDuration(check.durationMs))
                                    .font(AuxFont.label)
                                    .monospacedDigit()
                                    .foregroundStyle(palette.inkTertiary)
                            }
                        }
                        if !check.summary.isEmpty {
                            Text(check.summary)
                                .font(AuxFont.meta)
                                .foregroundStyle(palette.inkSecondary)
                                .lineLimit(check.passed ? 2 : 6)
                                .fixedSize(horizontal: false, vertical: true)
                        } else if !check.passed, let code = check.exitCode {
                            Text("Exit code \(code)")
                                .font(AuxFont.meta)
                                .foregroundStyle(RemoteTone.error(palette.isDark))
                        }
                    }
                }
                .accessibilityElement(children: .combine)
            }
        }
        .padding(10)
        .background(palette.ink.opacity(palette.isDark ? 0.05 : 0.035), in: .rect(cornerRadius: 12, style: .continuous))
    }

    private static func formatDuration(_ ms: Int) -> String {
        if ms < 1_000 { return "\(ms)ms" }
        let seconds = Double(ms) / 1_000
        return seconds < 10 ? String(format: "%.1fs", seconds) : "\(Int(seconds.rounded()))s"
    }

    /// One line that stays put while the steps change under it: only its words change, and only when they differ.
    private func liveRow(_ line: LiveLine, showsDisclosure: Bool = false) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Group {
                if line.running {
                    RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5)
                        .frame(width: 12, height: 12)
                        .transition(.opacity)
                }
            }
            .frame(width: 16)
            Text(line.text)
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
                .lineLimit(2)
                .contentTransition(.opacity)
                .shimmering(true)
                .frame(maxWidth: .infinity, alignment: .leading)
            if showsDisclosure { outputChevron(expanded: false) }
        }
        .padding(.leading, 2)
        .animation(reduceMotion ? nil : Motion.fade, value: line)
        .accessibilityElement(children: .combine)
    }

    private var header: some View {
        Button {
            Haptics.tick()
            expanded.toggle()
        } label: {
            HStack(spacing: 6) {
                if isWorking {
                    Group {
                        if let started = (model.agent.target == .mac && model.agent.usesRemote) ? model.agent.remoteWorkingSince : model.agent.localWorkingSince {
                            TimelineView(.periodic(from: started, by: 1)) { clock in
                                Text("Working for \(Elapsed.text(clock.date.timeIntervalSince(started)))")
                                    .monospacedDigit()
                            }
                        } else {
                            Text("Working…")
                        }
                    }
                    .shimmering(true)
                } else {
                    SiteStack(steps: steps)
                    if !steps.isEmpty {
                        Text(Self.recap(steps))
                            .lineLimit(1)
                    }
                    if let verifyEvidence {
                        if !steps.isEmpty {
                            Text("·")
                                .foregroundStyle(palette.inkTertiary)
                        }
                        Image(systemName: verifyEvidence.passed ? "checkmark.shield" : "exclamationmark.shield")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(verifyEvidence.passed ? palette.inkSecondary : RemoteTone.error(palette.isDark))
                            .accessibilityHidden(true)
                        Text(verifyEvidence.compactLabel)
                            .lineLimit(1)
                            .foregroundStyle(verifyEvidence.passed ? palette.inkSecondary : RemoteTone.error(palette.isDark))
                    }
                }
                if !isWorking || steps.count > 1 || verifyEvidence != nil {
                    Image(systemName: expanded ? "chevron.down" : "chevron.forward")
                        .font(.system(size: 10, weight: .semibold))
                }
            }
            .font(AuxFont.callout)
            .foregroundStyle(palette.inkSecondary)
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityHint(expanded ? "Hide steps" : "Show steps")
    }

    /// What's done so far while it works, as one quiet line.
    private func folded(_ steps: [DisplayMessage.Step]) -> some View {
        HStack(spacing: 8) {
            SiteStack(steps: steps)
            Text(Self.recap(steps))
                .lineLimit(1)
                .contentTransition(.opacity)
        }
        .font(AuxFont.callout)
        .foregroundStyle(palette.inkTertiary)
        .padding(.leading, 2)
    }

    @ViewBuilder
    private func row(_ step: DisplayMessage.Step) -> some View {
        if step.name == DisplayMessage.Step.note {
            Text(step.summary)
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
                .lineLimit(4)
                .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                if step.supportsLiveOutput || step.output != nil {
                    Button {
                        Haptics.tick()
                        expandedOutputs.formSymmetricDifference([step.id])
                    } label: {
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            stepLabel(step)
                            outputChevron(expanded: expandedOutputs.contains(step.id))
                        }
                        .frame(minHeight: 44)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityValue(expandedOutputs.contains(step.id) ? "Output expanded" : "Output collapsed")
                    .accessibilityHint(expandedOutputs.contains(step.id) ? "Hides the output" : "Shows the output")
                } else {
                    stepLabel(step)
                }
                if let url = step.url {
                    Button {
                        Haptics.tap()
                        if model.agent.target == .mac, RemoteDevelopmentPreview.macPreviewURL(url) != nil {
                            Task { await model.agent.openMacLocalLink(url) }
                            return
                        }
                        model.sheet = nil
                        if let tab = model.agentTabs.last(where: { $0.url == url }) { model.show(tab.id) } else { model.open(url) }
                    } label: {
                        Text("Show")
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.ink)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                }
            }
            .contextMenu {
                if let detail = step.detail {
                    Button("Copy", systemImage: "doc.on.doc") {
                        copy(detail)
                    }
                }
                if let output = step.output {
                    Button("Copy Output", systemImage: "doc.on.doc") { copy(output) }
                }
            }
            if expandedOutputs.contains(step.id) { outputWell(step) }
        }
    }

    @ViewBuilder
    private func stepLabel(_ step: DisplayMessage.Step) -> some View {
        marker(step)
        Text(step.summary.isEmpty ? step.name : step.summary)
            .font(AuxFont.callout)
            .foregroundStyle(palette.inkSecondary)
            .lineLimit(2)
            .shimmering(step.state == .running)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func outputChevron(expanded: Bool) -> some View {
        Image(systemName: expanded ? "chevron.down" : "chevron.forward")
            .font(AuxFont.label)
            .foregroundStyle(palette.inkTertiary)
            .accessibilityHidden(true)
    }

    private func outputWell(_ step: DisplayMessage.Step) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    if let command = step.detail, !command.isEmpty {
                        Text(command)
                            .font(AuxFont.code)
                            .lineLimit(2)
                    }
                    let bytes = step.outputTotalBytes ?? step.output?.utf8.count
                    let size = bytes.map { ByteCountFormatter.string(fromByteCount: Int64($0), countStyle: .file) } ?? "Output"
                    Text(step.outputTruncated ? "\(size) · truncated" : size)
                        .font(AuxFont.meta)
                }
                .foregroundStyle(palette.inkSecondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                Button {
                    if let output = step.output { copy(output) }
                } label: {
                    Image(systemName: "doc.on.doc")
                        .font(AuxFont.callout)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .foregroundStyle(palette.inkSecondary)
                .disabled(step.output?.isEmpty != false)
                .accessibilityLabel("Copy Output")
            }
            if let output = step.output, !output.isEmpty {
                let body = Text(verbatim: output)
                    .font(AuxFont.code)
                    .foregroundStyle(palette.ink)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                ViewThatFits(in: .vertical) {
                    body.fixedSize(horizontal: false, vertical: true)
                    ScrollViewReader { proxy in
                        ScrollView {
                            body.id("output")
                        }
                        .defaultScrollAnchor(step.state == .running ? .bottom : .top, for: .initialOffset)
                        .onChange(of: output) {
                            if step.state == .running { proxy.scrollTo("output", anchor: .bottom) }
                        }
                    }
                }
                .frame(maxHeight: 220)
            } else {
                HStack(spacing: 8) {
                    if step.state == .running { RemoteSpinner(color: palette.inkTertiary, lineWidth: 1.5).frame(width: 12, height: 12) }
                    Text(step.state == .running ? "Waiting for output…" : "No output received")
                }
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkSecondary)
                .accessibilityElement(children: .combine)
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 2)
        .padding(.bottom, 12)
        .background(palette.ink.opacity(palette.isDark ? 0.05 : 0.035), in: .rect(cornerRadius: 12, style: .continuous))
        .motionTransition(.opacity.combined(with: .offset(y: -4)))
    }

    private func copy(_ text: String) {
        UIPasteboard.general.string = text
        Haptics.success()
    }

    /// Show failures once, without repeating the tool's diagnostic in the answer.
    @ViewBuilder
    private func marker(_ step: DisplayMessage.Step) -> some View {
        Group {
            if step.state == .running {
                RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5)
                    .frame(width: 12, height: 12)
            } else if step.state == .failed {
                Image(systemName: "exclamationmark.circle")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(RemoteTone.error(palette.isDark))
                    .accessibilityLabel("Step failed")
            } else if let site = step.site {
                FaviconView(url: site, size: 14, cornerRadius: 3.5)
            } else {
                Image(systemName: Self.symbol(for: step.name))
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(palette.inkTertiary)
            }
        }
        .frame(width: 16)
    }

    static func symbol(for name: String) -> String {
        switch name {
        case "search_web": "magnifyingglass"
        case "read_page", "current_page": "doc.text"
        case "list_tabs": "square.stack"
        case "search_history": "clock.arrow.circlepath"
        case "open_tab": "plus.square.on.square"
        case "open_url": "safari"
        case "use_current_tab": "hand.point.up.left"
        case "page_state": "eye"
        case "click": "hand.tap"
        case "type_text": "keyboard"
        case "choose_option": "list.bullet"
        case "scroll": "arrow.up.and.down"
        case "press_key": "return"
        case "go_back": "chevron.backward"
        case "go_forward": "chevron.forward"
        case "switch_tab": "rectangle.on.rectangle"
        case "close_tab": "xmark.square"
        case "remember_site_tip": "lightbulb"
        case "answer_dialog": "text.bubble"
        case "find_text": "text.magnifyingglass"
        case "wait": "hourglass"
        case "ask_user": "person.fill.questionmark"
        case "run_command": "terminal"
        case "edit_file": "pencil"
        case "write_file": "square.and.pencil"
        case "read_file": "doc.text"
        case "search_files": "magnifyingglass"
        case "list_files": "folder"
        case "update_plan": "checklist"
        case "delegate", "manage_agents": "arrow.triangle.branch"
        case "use_page": "cursorarrow.rays"
        case "use_mac": "macbook"
        case "simulator": "iphone"
        case "pull_request": "arrow.triangle.branch"
        case "issue": "exclamationmark.circle"
        case "routine_update": "clock.arrow.circlepath"
        case "workflow": "list.bullet.rectangle"
        case "background_command": "terminal"
        case "generate_image": "photo"
        case "memory": "brain"
        case "settings": "gearshape"
        case "get_time": "clock"
        default: "wrench.and.screwdriver"
        }
    }

    /// "Searched the web, opened amazon.com" from the steps that worked. What didn't work isn't counted here; the reply
    /// says what the agent couldn't do, and the steps underneath show it.
    static func recap(_ steps: [DisplayMessage.Step]) -> String {
        let tools = steps.filter { $0.name != DisplayMessage.Step.note }
        let worked = tools.filter { $0.state == .ok }
        func count(_ names: Set<String>) -> Int { worked.filter { names.contains($0.name) }.count }
        func plural(_ n: Int, _ word: String) -> String { "\(n) \(word)\(n == 1 ? "" : "s")" }
        var parts: [String] = []
        if count(["search_web"]) > 0 { parts.append("searched the web") }
        let sites = worked.filter { $0.name == "open_url" }
        let hosts = Array(Set(sites.compactMap { $0.site.map(OmniboxInput.displayHost) }))
        if hosts.count == 1, sites.count == 1 { parts.append("opened \(hosts[0])") } else if !sites.isEmpty { parts.append("opened \(plural(sites.count, "site"))") }
        if sites.isEmpty, count(["use_page"]) > 0 { parts.append("worked in the browser") }
        let pages = count(["read_page", "current_page"])
        if pages > 0 { parts.append("read \(plural(pages, "page"))") }
        if count(["use_mac"]) > 0 { parts.append("used your Mac") }
        if count(["simulator"]) > 0 { parts.append("used the simulator") }
        if count(["list_tabs"]) > 0 { parts.append("checked your tabs") }
        if count(["search_history"]) > 0 { parts.append("looked through your history") }
        if count(["memory"]) > 0 { parts.append("checked memory") }
        if count(["settings"]) > 0 { parts.append("checked settings") }
        let opened = count(["open_tab"])
        if opened > 0 { parts.append("opened \(plural(opened, "tab"))") }
        let files = count(["read_file"])
        if files > 0 { parts.append("read \(plural(files, "file"))") }
        if count(["search_files", "list_files"]) > 0 { parts.append("searched the code") }
        let changed = count(["edit_file", "write_file"])
        if changed > 0 { parts.append("changed \(plural(changed, "file"))") }
        let commands = count(["run_command"])
        if commands > 0 { parts.append("ran \(plural(commands, "command"))") }
        if count(["background_command"]) > 0 { parts.append("worked with background commands") }
        if count(["pull_request"]) > 0 { parts.append("worked with pull requests") }
        if count(["issue"]) > 0 { parts.append("worked with issues") }
        if count(["routine_update"]) > 0 { parts.append("updated routines") }
        let workflows = count(["workflow"])
        if workflows > 0 { parts.append("ran \(plural(workflows, "workflow"))") }
        let images = count(["generate_image"])
        if images > 0 { parts.append("generated \(plural(images, "image"))") }
        if count(["update_plan"]) > 0 { parts.append("updated the plan") }
        let handed = count(["delegate"])
        if handed > 0 { parts.append("handed off \(plural(handed, "task"))") }
        let known: Set<String> = ["search_web", "read_page", "current_page", "list_tabs", "search_history", "open_tab", "open_url", "use_page", "use_mac",
                                  "read_file", "search_files", "list_files", "edit_file", "write_file", "run_command", "update_plan", "delegate",
                                  "manage_agents", "ask_user", "get_time", "simulator", "background_command", "pull_request", "issue",
                                  "routine_update", "workflow", "generate_image", "memory", "settings"]
        let other = worked.filter { !known.contains($0.name) }.count
        if other > 0 { parts.append(parts.isEmpty ? plural(other, "step") : "\(other) more step\(other == 1 ? "" : "s")") }
        guard let first = parts.first else { return tools.isEmpty ? "Thought it through" : plural(tools.count, "step").capitalizedFirst }
        return ([first.capitalizedFirst] + parts.dropFirst().prefix(2)).joined(separator: ", ")
    }
}

/// The pages an answer cites, each a button that opens it in Aux: easier to reach than the small numbers in the text,
/// which open the same pages.
private struct SourcesRow: View {
    let citations: [Citation]
    @State private var showAll = false
    @Environment(\.openURL) private var openURL
    @Environment(\.palette) private var palette

    /// One per site, in the order they're numbered.
    private var sources: [Citation] {
        var seen = Set<String>()
        return citations.sorted { $0.id < $1.id }.filter { seen.insert(OmniboxInput.displayHost($0.url)).inserted }
    }

    var body: some View {
        let all = sources
        let visible = showAll ? all : Array(all.prefix(8))
        let hiddenCount = max(0, all.count - visible.count)
        FlowLayout(spacing: 6) {
            ForEach(visible) { source in
                Button {
                    Haptics.tap()
                    openURL(source.url)
                } label: {
                    HStack(spacing: 6) {
                        FaviconView(url: source.url, size: 14, cornerRadius: 3.5)
                        Text(OmniboxInput.displayHost(source.url))
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkSecondary)
                            .lineLimit(1)
                    }
                    .padding(.leading, 8)
                    .padding(.trailing, 11)
                    .frame(minHeight: 30)
                    .padding(.vertical, 2)
                    .background(palette.ink.opacity(palette.isDark ? 0.08 : 0.06), in: .capsule)
                    .contentShape(.capsule)
                }
                .buttonStyle(.pressable)
                .accessibilityLabel("Open \(OmniboxInput.displayHost(source.url))")
            }
            if hiddenCount > 0 {
                Button {
                    Haptics.tick()
                    withAnimation(Motion.snappy) { showAll = true }
                } label: {
                    Text("+\(hiddenCount) more")
                        .font(AuxFont.meta.weight(.medium))
                        .foregroundStyle(palette.inkSecondary)
                        .padding(.horizontal, 11)
                        .frame(minHeight: 30)
                        .padding(.vertical, 2)
                        .background(palette.ink.opacity(palette.isDark ? 0.08 : 0.06), in: .capsule)
                        .contentShape(.capsule)
                }
                .buttonStyle(.pressable)
                .accessibilityLabel("Show \(hiddenCount) more sources")
            }
        }
    }
}

/// The sites a reply read, as a few small icons overlapping, newest on top. Nothing when it read none.
private struct SiteStack: View {
    let steps: [DisplayMessage.Step]
    @Environment(\.palette) private var palette

    private var sites: [URL] {
        var seen = Set<String>()
        return Array(steps.reversed().compactMap(\.site).filter { seen.insert(OmniboxInput.displayHost($0)).inserted }.prefix(3).reversed())
    }

    var body: some View {
        let sites = sites
        if !sites.isEmpty {
            HStack(spacing: -5) {
                ForEach(sites, id: \.self) { site in
                    FaviconView(url: site, size: 14, cornerRadius: 4)
                        .padding(1.5)
                        .background(palette.background, in: .rect(cornerRadius: 5.5, style: .continuous))
                }
            }
            .accessibilityHidden(true)
        }
    }
}

private extension String {
    var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}

/// Before the first word: "Thinking", with the light passing through it, as the desktop's working lines do.
struct ThinkingDots: View {
    @Environment(\.palette) private var palette

    var body: some View {
        Text("Thinking")
            .font(AuxFont.callout)
            .foregroundStyle(palette.inkSecondary)
            .shimmering(true)
            .padding(.vertical, 2)
            .accessibilityLabel("Thinking")
    }
}

/// Run on this device or on the Mac agent.
private struct TargetPicker: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Namespace private var pill

    var body: some View {
        HStack(spacing: 2) {
            option(.mac, "Mac", "macbook")
            option(.phone, Device.kind, Device.symbol)
        }
        .padding(3)
        .glassEffect(.clear, in: .capsule)
        // The iPad bar keeps the first width it measures and would cut "Mac" short.
        .fixedSize()
    }

    private func option(_ target: AgentTarget, _ title: String, _ symbol: String) -> some View {
        let selected = model.agent.target == target
        let enabled = target == .phone || model.agent.canUseMac
        return Button {
            guard !selected, enabled else { return }
            Haptics.tick()
            withAnimation(Motion.bouncy) {
                model.agent.newChat(page: model.agent.attachedPage, target: target)
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: symbol).font(.system(size: 12, weight: .semibold))
                Text(title).font(AuxFont.meta)
            }
            .foregroundStyle(selected ? (palette.isDark ? Brand.night : Brand.paper) : palette.ink.opacity(enabled ? 0.8 : 0.35))
            .padding(.horizontal, 12)
            .frame(height: 30)
            .background {
                if selected {
                    Capsule().fill(palette.ink).matchedGeometryEffect(id: "pill", in: pill)
                }
            }
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

private struct ChatsMenu: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Menu {
            Button("New Chat", systemImage: "square.and.pencil") { model.agent.newChat() }
            if model.agent.usesRemote, !model.remote.sessions.isEmpty {
                Section("On \(model.remote.host?.name ?? "your Mac")") {
                    ForEach((model.remote.needsYou + model.remote.pinned + model.remote.recent).prefix(12)) { session in
                        Button {
                            Task { await model.agent.openRemote(session) }
                        } label: {
                            Label(session.displayTitle, systemImage: symbol(for: session))
                        }
                    }
                    Button("All Mac Chats", systemImage: "macbook") { model.go(to: .code) }
                }
            }
            if let macChats = model.macSnapshot?.chats, !macChats.isEmpty, model.isPaired {
                Section("On \(model.link.pairedMac?.name ?? "Mac")") {
                    ForEach(macChats.sorted { $0.updatedAt > $1.updatedAt }.prefix(12)) { chat in
                        Button {
                            Task { await model.agent.openMac(chat) }
                        } label: {
                            Label(chat.title, systemImage: symbol(for: chat.status))
                        }
                    }
                }
            }
            if !model.localChats.isEmpty {
                Section("On this \(Device.kind)") {
                    ForEach(model.localChats.prefix(20)) { chat in
                        Button(chat.title) { model.agent.openLocal(chat) }
                    }
                    if model.localChats.count > 20 {
                        Button("All Chats on This \(Device.kind)", systemImage: "list.bullet") { model.go(to: .code) }
                    }
                }
            }
        } label: {
            Image(systemName: "clock.arrow.circlepath")
        }
        .simultaneousGesture(TapGesture().onEnded { Haptics.tap() })
        .accessibilityLabel("Chats")
    }

    private func symbol(for session: RemoteSession) -> String {
        if session.needsYou { return session.suspension?.kind == .question ? "questionmark.bubble" : "hand.raised" }
        if session.isWorking { return "circle.dotted" }
        if session.unread { return "circle.fill" }
        return "bubble.left"
    }

    private func symbol(for status: ChatStatus) -> String {
        switch status {
        case .working: "circle.dotted"
        case .needsApproval: "hand.raised"
        case .unread: "circle.fill"
        case .idle: "bubble.left"
        }
    }
}

/// Attach one of your open tabs as context, from typing @.
struct AttachPicker: View {
    var close: () -> Void
    var onPick: (PageContext) -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var selectedTabID: UUID?

    var body: some View {
        let tabs = model.agentTabs.filter { $0.url != nil }
        HStack(spacing: 8) {
            if tabs.isEmpty {
                Text("No open tabs to attach")
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkTertiary)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(tabs) { tab in
                            Button {
                                Haptics.tap()
                                selectedTabID = tab.id
                            } label: {
                                HStack(spacing: 6) {
                                    FaviconView(url: tab.url, size: 16, cornerRadius: 4)
                                    Text(tab.title).lineLimit(1).frame(maxWidth: 140)
                                }
                                .font(AuxFont.meta)
                                .foregroundStyle(palette.ink)
                                .padding(.horizontal, 12)
                                .frame(minHeight: 44)
                                .glassEffect(.clear.interactive(), in: .capsule)
                            }
                            .buttonStyle(.pressable)
                        }
                    }
                }
                .scrollClipDisabled()
            }
            Button(action: close) {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.inkSecondary)
                    .frame(width: 44, height: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close tab picker")
        }
        .task(id: selectedTabID) {
            guard let id = selectedTabID, let tab = model.tab(id), let url = tab.url else { return }
            let session = model.session(for: tab)
            _ = session.makeWebView()
            let page = await session.pageContext() ?? PageContext(url: url, title: tab.title, text: "")
            guard !Task.isCancelled, model.tab(id) != nil else { return }
            onPick(page)
        }
    }
}

/// A coding CLI waiting to try again, as a line of the transcript: "Retrying 2/5 in 5s".
private struct RetryLine: View {
    var retry: RemoteCLIStatus.Retry
    @Environment(\.palette) private var palette

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { _ in
            Label {
                Text(text).lineLimit(2)
            } icon: {
                Image(systemName: "arrow.clockwise")
            }
            .font(AuxFont.callout)
            .foregroundStyle(palette.inkSecondary)
        }
        .accessibilityElement(children: .combine)
    }

    private var text: String {
        var head = "Retrying"
        if let max = retry.maxAttempts { head += " \(retry.attempt)/\(max)" }
        if let at = retry.retryAt, at > .now { head += " in \(Elapsed.text(at.timeIntervalSinceNow.rounded(.up)))" }
        return retry.message.isEmpty ? head : "\(head) · \(retry.message)"
    }
}
