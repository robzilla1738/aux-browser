import AuxCore
import AuxRemote
import SwiftUI

/// Code: one inbox of chats across every paired Mac, through Aux Remote Control. What needs you comes first, then what's
/// working, what you pinned, your thread groups and the rest; snoozed and settled chats wait behind one row at the end.
/// With a project, just that project's chats on its Mac. New chats start from the composer below.
struct MacHome: View {
    var projectID: String?
    var insets: EdgeInsets
    var gutter: CGFloat

    @Environment(AppModel.self) private var model
    @Environment(InboxState.self) private var inbox
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage(InboxState.groupByDayKey) private var groupByDay = true
    @State private var showsOutbox = false
    /// Why a scanned Mac couldn't be added.
    @State private var addProblem: String?
    @State private var deletingAccount = false
    @State private var arrival = 1.0
    /// Whether this screen is counted among those keeping the other Macs' chats fresh, so it counts once.
    @State private var keepsMacsFresh = false
    /// Pairing link currently being handled by `openPendingPairing()`, preventing duplicate concurrent `addMac` calls.
    @State private var handlingPairingURL: URL?

    private var remote: RemoteStore { model.remote }
    private var project: RemoteProject? { remote.project(projectID) }
    /// Rows name their Mac only when there's more than one to tell apart.
    private var showsMac: Bool { remote.hosts.count > 1 }
    private var listsAllMacs: Bool { projectID == nil && inbox.allMacs && showsMac }

    private var rows: [InboxRow] {
        guard let projectID else {
            return remote.inboxRows(allMacs: listsAllMacs, loaded: inbox.showsAllRecent ? remote.allChats ?? [] : [])
        }
        return remote.inboxRows(allMacs: false, loaded: remote.projectChats[projectID] ?? []).filter { $0.session.projectID == projectID }
    }

    var body: some View {
        @Bindable var remote = remote
        let rows = rows
        let shelves = InboxShelves(rows, needsYou: remote.inboxNeedsYouIDs,
                                   groupNames: Dictionary(remote.availableGroups.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first }))
        let listed = inbox.needsYouOnly ? shelves.needsYou : shelves.open
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                if remote.reachesMacs {
                    // A chat moving between shelves animates here, not the sign-in giving way to it, nor a reply's
                    // words changing a row. Changes that come in while a chat covers the list land as they are, so
                    // going back doesn't replay them as rows sliding about under the transition.
                    VStack(alignment: .leading, spacing: 22) { signedIn(rows, shelves: shelves) }
                        .animation(model.chatRoute == nil ? Motion.respectingReduceMotion(Motion.snappy, reduceMotion) : nil,
                                   value: Self.arrangement(listed))
                } else {
                    RemoteSignInView()
                }
            }
            .workspacePanel(expanded: false, inset: gutter)
            .padding(.top, insets.top)
            .padding(.bottom, insets.bottom)
            .frame(maxWidth: .infinity)
            // Signing in or out (a change the store makes unanimated), one screen gives way to the other: the one leaving
            // goes at once and the next fades in where it was, rather than the two crossfading over each other.
            .opacity(arrival)
            .onChange(of: remote.reachesMacs) {
                var cut = Transaction()
                cut.disablesAnimations = true
                withTransaction(cut) { arrival = 0 }
                Task { withAnimation(Motion.glide) { arrival = 1 } }
            }
        }
        .id(remote.reachesMacs)
        .scrollIndicators(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .scrollEdgeEffectStyle(.soft, for: .vertical)
        .refreshable {
            // Use the existing sidebar loop. A slow second Mac shouldn't hold
            // the refresh control open after the selected Mac has answered.
            await remote.refresh(recheckPairing: true)
            remote.refreshOtherMacsSoon()
        }
        #if DEBUG
        .onChange(of: remote.outbox.prompts, initial: true) { _, prompts in
            if remote.isDemo, UserDefaults.standard.bool(forKey: "AuxOutboxDemo"), !prompts.isEmpty { showsOutbox = true }
        }
        .task(id: remote.isDemo) { await showDemoState() }
        #endif
        .onPreferenceChange(ListedInboxRows.self) { rows in inbox.updateListed(rows) }
        .onAppear { keepFresh(true) }
        .onDisappear { keepFresh(false) }
        .onChange(of: remote.sidebarRefreshKey) { remote.refreshOtherMacsSoon() }
        .task(id: [inbox.query, remote.host?.id ?? "", listsAllMacs ? "all" : "selected"]) { await search() }
        .task { openPendingPairing() }
        .task { openRequiredPairing() }
        .onChange(of: remote.asksToPair) { _, _ in openRequiredPairing() }
        .onChange(of: remote.host?.id) { _, _ in
            inbox.showsAllRecent = false
            inbox.showsArchived = false
            openPendingPairing()
        }
        .onChange(of: model.privatePairingURL) { _, _ in openPendingPairing() }
        .onChange(of: remote.projects, initial: true) { _, projects in model.refreshPinnedProjectNames(projects) }
        .alert("Couldn’t Add That Mac", isPresented: Binding(get: { addProblem != nil }, set: { if !$0 { addProblem = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(addProblem ?? "")
        }
        .confirmationDialog("Forget \(inbox.forgettingMac?.name ?? "this Mac") on this \(Device.kind)?",
                            isPresented: Binding(get: { inbox.forgettingMac != nil }, set: { if !$0 { inbox.forgettingMac = nil } }),
                            titleVisibility: .visible) {
            Button("Forget Mac", role: .destructive) {
                if let mac = inbox.forgettingMac { Task { await remote.forgetLocalMac(mac) } }
            }
        } message: {
            Text("This \(Device.kind) stops reaching it until you pair again. Its chats stay on the Mac; remove this \(Device.kind) there in Aux › Settings › Developers.")
        }
        .confirmationDialog("Sign out of Aux on this \(Device.kind)?",
                            isPresented: Binding(get: { inbox.confirmsSignOut }, set: { inbox.confirmsSignOut = $0 }), titleVisibility: .visible) {
            Button("Sign Out", role: .destructive) { Task { await remote.signOut() } }
        } message: {
            Text("Your chats stay on your Mac.")
        }
        .alert("Delete your Aux account?", isPresented: Binding(get: { inbox.confirmsDeleteAccount }, set: { inbox.confirmsDeleteAccount = $0 })) {
            Button("Cancel", role: .cancel) {}
            Button("Delete Account", role: .destructive) { deleteAccount() }
                .disabled(deletingAccount)
        } message: {
            Text("This deletes \(remote.user?.email ?? "your account") and everything it syncs, and signs out every Mac and device that uses it. What’s stored on each device stays there. This can’t be undone.")
        }
        .sheet(isPresented: $showsOutbox) { RemoteOutboxSheet() }
        .sheet(isPresented: Binding(get: { inbox.showsNewProject }, set: { inbox.showsNewProject = $0 })) {
            NewProjectSheet()
                .environment(model)
                .environment(\.palette, palette)
        }
        .sheet(isPresented: Binding(get: { inbox.addingMac }, set: { inbox.addingMac = $0 })) {
            PairingScanSheet { model.privatePairingURL = $0 }
                .environment(\.palette, palette)
        }
        .sheet(isPresented: $remote.signInShown) {
            NavigationStack {
                ScrollView {
                    RemoteSignInView()
                        .frame(maxWidth: Layout.panel)
                        .padding(.horizontal, 22)
                        .padding(.vertical, 12)
                        .frame(maxWidth: .infinity)
                }
                .scrollDismissesKeyboard(.interactively)
                .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
                .toolbar { ToolbarItem(placement: .topBarLeading) { Button(role: .close) { remote.signInShown = false } } }
            }
            .environment(model)
            .environment(\.palette, palette)
            .presentationDetents([.large])
            .presentationCornerRadius(34)
        }
        .onChange(of: remote.isSignedIn) { _, signedIn in if signedIn { remote.signInShown = false } }
        .sheet(isPresented: $remote.pairingShown) {
            if let host = remote.host {
                @Bindable var model = model
                PrivatePairingView(client: remote.client, host: host, isRequired: remote.needsPairing, pendingLink: $model.privatePairingURL) { remote.paired() }
                    .environment(model)
                    .environment(\.palette, palette)
            }
        }
        .onChange(of: remote.pairingShown) { _, showing in
            if !showing { Task { await remote.refresh() } }
        }
    }

    /// Which chats are listed and on which shelf, without what they say: what the list animates.
    private static func arrangement(_ rows: [InboxRow]) -> [String] {
        rows.map { row in
            let chat = row.session
            return "\(row.id) \(chat.needsYou) \(chat.isWorking) \(chat.pinned) \(chat.isSettledLifecycle) \(chat.isSnoozed) \(chat.groupID ?? "")"
        }
    }

    private func keepFresh(_ on: Bool) {
        guard on != keepsMacsFresh else { return }
        keepsMacsFresh = on
        remote.sidebar(shown: on)
    }

    /// A Mac's pairing code, scanned here or opened from the Camera: that Mac comes on screen and pairs, beside the other
    /// Macs. One on another Aux account says so instead. A Mac that offers only a pairing with itself pairs that way, and
    /// one that offers the account while this device isn't signed in goes to sign-in, which offers that Mac alone too.
    private func openPendingPairing() {
        guard remote.reachesMacs, !remote.isDemo, !remote.pairingShown,
              let pending = model.privatePairingURL, handlingPairingURL != pending else { return }
        let invitation = try? RemotePairingInvitation(url: pending)
        if invitation?.isThisMacOnly == false, !remote.isSignedIn {
            remote.signInShown = true
            return
        }
        let thisMacOnly = invitation?.isThisMacOnly == true
        if thisMacOnly { model.privatePairingURL = nil }
        handlingPairingURL = pending
        Task {
            defer { if handlingPairingURL == pending { handlingPairingURL = nil } }
            if let problem = await remote.addMac(pending) {
                if model.privatePairingURL == pending { model.privatePairingURL = nil }
                addProblem = problem
            } else if !thisMacOnly, model.privatePairingURL == pending {
                remote.pairingShown = true
            }
        }
    }

    /// The Mac just turned this device away: pairing opens once, without being asked for.
    private func openRequiredPairing() {
        if remote.takePairingPrompt() { remote.pairingShown = true }
    }

    private func search() async {
        let query = inbox.query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else {
            inbox.result = InboxSearchResult()
            inbox.searchPending = false
            return
        }
        inbox.searchPending = true
        // What's already here answers at once; every Mac's own search follows.
        inbox.result.rows = RemoteStore.matching(rows, term: query)
        do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
        let found = await remote.searchInbox(query, allMacs: listsAllMacs)
        guard !Task.isCancelled else { return }
        inbox.result = found
        inbox.searchPending = false
    }

    private func deleteAccount() {
        deletingAccount = true
        Task {
            defer { deletingAccount = false }
            do {
                try await remote.deleteAccount()
                model.showToast("checkmark.circle", "Aux account deleted")
            } catch {
                Haptics.error()
                model.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    #if DEBUG
    /// Screenshot states for the inbox (`-AuxInboxDemo search|select|resting|needs-you`).
    private func showDemoState() async {
        guard remote.isDemo, let state = UserDefaults.standard.string(forKey: "AuxInboxDemo") else { return }
        try? await Task.sleep(for: .milliseconds(300))
        switch state {
        case "search":
            inbox.beginSearch()
            inbox.query = UserDefaults.standard.string(forKey: "AuxInboxQuery") ?? "sign"
        case "select":
            inbox.beginSelecting()
            inbox.selection = Set(inbox.listed.prefix(3).map(\.id))
        case "resting":
            inbox.showsResting = true
        case "needs-you":
            inbox.needsYouOnly = true
        default:
            break
        }
    }
    #endif

    // MARK: Signed in

    @ViewBuilder
    private func signedIn(_ rows: [InboxRow], shelves: InboxShelves) -> some View {
        if projectID == nil, !remote.outbox.forAccount(remote.account).isEmpty || remote.outbox.storageProblem != nil {
            Button { showsOutbox = true } label: {
                Label("Outbox", systemImage: "tray.full")
                    .font(AuxFont.callout.weight(.medium))
                    .foregroundStyle(palette.ink)
                    .frame(minHeight: 44)
            }
            .buttonStyle(.plain)
        }
        if case .pairing(let name) = remote.localPairing {
            localPairingBanner(name)
        }
        if let host = remote.host, remote.needsPairing {
            notice("lock", "Pair this \(Device.kind) with \(host.name) to see its chats.")
            if let reason = remote.pairingProblem {
                Label(reason, systemImage: "exclamationmark.circle")
                    .font(AuxFont.callout)
                    .foregroundStyle(RemoteTone.error(palette.isDark))
            }
            Button("Pair This Mac") { remote.pairingShown = true }
                .buttonStyle(PrimaryButtonStyle())
        } else if let host = remote.host {
            switch host.state {
            case .online:
                EmptyView()
            case .offline where remote.checkingConnection:
                // A transient offline card here would move cached rows out from under the first tap.
                EmptyView()
            case .offline:
                notice("wifi.slash", host.isLocal
                       ? "Can’t reach \(host.name). Check that Aux is open on your Mac and both devices are on the same network."
                       : "Can’t reach \(host.name). Check that Aux is open and signed in on your Mac.")
                if remote.uncertainPairingHost == host.id {
                    Button("Pair This Mac") { remote.pairingShown = true }
                        .buttonStyle(PrimaryButtonStyle())
                }
                if let saved = remote.chatListDate, !rows.isEmpty {
                    Text("Chats saved \(saved, style: .relative) ago")
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                }
            case .disabled:
                notice("switch.2", "Remote Control is off on \(host.name). Turn it on in Aux › Settings › Developers.")
            }
            if remote.isReady, !remote.hasLoadedChats, rows.isEmpty, remote.problem == nil {
                LoadingSkeleton(.inbox, count: 5)
                    .accessibilityLabel("Loading chats from \(host.name)")
            } else if inbox.searching {
                searchResults(inbox.result.displayedRows(live: rows, projectID: projectID))
            } else {
                shelfSections(shelves)
            }
            if let projectID {
                Color.clear.frame(height: 0)
                    .task(id: projectID) { await remote.loadProjectChats(projectID) }
            }
        } else if remote.hasLoaded {
            notice("macbook", "On your Mac, sign in to Aux as \(remote.user?.email ?? "you"), then turn on Remote Control in Settings › Developers.")
        } else {
            LoadingSkeleton(.inbox, count: 5).padding(.top, 10)
        }
        if let problem = remote.problem {
            Label(problem, systemImage: "exclamationmark.triangle")
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
        }
        if remote.isDemo { sampleFooter }
    }

    static func stateWord(_ mac: RemoteHost) -> String {
        if mac.isLocal { return "This \(Device.kind) only" }
        return switch mac.state {
        case .online: "Online"
        case .offline: "Offline"
        case .disabled: "Remote Control off"
        }
    }

    static func shortPath(_ path: String) -> String {
        var parts = path.split(separator: "/").map(String.init)
        if parts.count >= 2, parts[0] == "Users" { parts = ["~"] + parts.dropFirst(2) }
        let lead = parts.first == "~" ? "" : "/"
        guard parts.count > 4 else { return lead + parts.joined(separator: "/") }
        return lead + ([parts[0], parts[1], "…"] + parts.suffix(2)).joined(separator: "/")
    }

    /// How the Mac on screen stands, in a few words: "Offline · relay last seen 5 minutes ago", "Reconnecting…".
    static func statusLine(_ remote: RemoteStore, compact: Bool = false) -> String {
        guard let host = remote.host else { return remote.hasLoaded ? "No Mac on this account yet" : "Looking for your Mac…" }
        if remote.checkingConnection { return "Connecting…" }
        if host.state == .offline, let seen = host.lastSeenAt {
            if compact { return "Offline · relay \(seen.formatted(.relative(presentation: .numeric, unitsStyle: .abbreviated)))" }
            return "Offline · relay last seen \(seen.formatted(.relative(presentation: .named)))"
        }
        if let reason = remote.unreachableReason { return reason }
        if host.isLocal { return remote.problem == nil ? "On your network · this \(Device.kind) only" : "Not on this network" }
        return remote.feedState == .reconnecting ? "Reconnecting…" : "Online"
    }

    // MARK: Shelves

    @ViewBuilder
    private func shelfSections(_ shelves: InboxShelves) -> some View {
        let recentLimit = InboxShelves.previewCount
        shelf("Needs you", shelves.needsYou)
        if inbox.needsYouOnly {
            if shelves.needsYou.isEmpty { needsNothing }
        } else {
            if projectID == nil, !model.swarm.activeSwarms.isEmpty { SwarmHomeSection() }
            shelf("Working", shelves.working)
            shelf("Pinned", shelves.pinned)
            ForEach(shelves.groups) { group in shelf(group.name, group.rows, key: "group.\(group.id)") }
            recentSections(shelves)
            if projectID == nil, inbox.showsAllRecent {
                if remote.allChatsLoading && remote.allChats == nil {
                    loadingRow("Loading all chats…")
                } else if let problem = remote.allChatsProblem {
                    retryRow(problem) { Task { await remote.loadAllChats() } }
                }
            }
            if shelves.recent.count > recentLimit || (projectID == nil && remote.sessions.count >= 100) || inbox.showsAllRecent {
                textButton(inbox.showsAllRecent ? "Show Fewer" : "Show All") {
                    inbox.showsAllRecent.toggle()
                    if inbox.showsAllRecent, projectID == nil { Task { await remote.loadAllChats() } }
                }
            }
            // Reviews waiting on you, then other tools' sessions: filled by their own views.
            CodeHomeReviewSlot(projectID: projectID)
            CodeHomeOtherToolsSlot(projectID: projectID)
            resting(shelves)
            if let project, project.archived, let host = remote.host?.id { archivedProject(project.id, host: host) }
            if shelves.isEmpty, remote.isReady, remote.hasLoadedChats {
                emptyChats(project?.archived == true ? "Restore this Project to start new chats." :
                           projectID == nil ? "Chats from here and your Mac show up in both." : "Start one below.")
            }
        }
    }

    private func recentSections(_ shelves: InboxShelves) -> some View {
        TimelineView(.everyMinute) { clock in
            let groups = shelves.recentGroups(byDay: groupByDay, showAll: inbox.showsAllRecent, now: clock.date)
            VStack(alignment: .leading, spacing: 22) {
                if let unread = groups.first, unread.id == "unread" { shelf(unread.name, unread.rows) }
                if projectID == nil, !inbox.selecting { InboxProjectFolders(allMacs: listsAllMacs, query: "") }
                ForEach(groups.filter { $0.id != "unread" }) { group in shelf(group.name, group.rows) }
            }
        }
    }

    @ViewBuilder
    private func shelf(_ title: String, _ rows: [InboxRow], key: String? = nil, isArchived: Bool = false) -> some View {
        if !rows.isEmpty {
            FoldableSection(title, count: rows.count, key: key ?? projectID.map { "project.\($0)" } ?? "inbox",
                            filtered: inbox.needsYouOnly || projectID != nil) {
                CardRows(items: rows) { row in
                    InboxRowView(row: row, showsMac: showsMac && projectID == nil, showsProject: projectID == nil, isArchived: isArchived)
                }
                .preference(key: ListedInboxRows.self, value: isArchived ? [] : rows)
            }
            .onAppear(perform: SpeedMarks.rows)
        }
    }

    /// Snoozed and Settled wait behind one row, with Archived past them.
    @ViewBuilder
    private func resting(_ shelves: InboxShelves) -> some View {
        let parts = [shelves.snoozed.isEmpty ? nil : "Snoozed \(shelves.snoozed.count)",
                     shelves.settled.isEmpty ? nil : "Settled \(shelves.settled.count)"].compactMap { $0 }
        let canShowArchived = projectID == nil && remote.isReady && remote.hasLoadedChats
        if !parts.isEmpty || canShowArchived {
            Button {
                Haptics.tick()
                withAnimation(Motion.snappy) { inbox.showsResting.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "tray")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(palette.inkSecondary)
                    Text(parts.isEmpty ? "Archived" : parts.joined(separator: " · "))
                        .font(AuxFont.row)
                        .foregroundStyle(palette.inkSecondary)
                        .monospacedDigit()
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(palette.inkTertiary)
                        .rotationEffect(.degrees(inbox.showsResting ? 0 : -90))
                }
                .padding(.horizontal, 22)
                .frame(minHeight: 48)
                .workspaceCard(cornerRadius: 16)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityValue(inbox.showsResting ? "Expanded" : "Collapsed")
            .accessibilityHint(inbox.showsResting ? "Hides snoozed, settled and archived chats" : "Shows snoozed, settled and archived chats")
            if inbox.showsResting {
                shelf("Snoozed", shelves.snoozed)
                shelf("Settled", shelves.settled)
                if canShowArchived, !inbox.selecting { archived }
            }
        }
    }

    /// Archived chats on the Mac on screen, read from it when asked for, to open or restore.
    @ViewBuilder
    private var archived: some View {
        if inbox.showsArchived {
            if let chats = remote.archivedChats, let host = remote.host {
                if chats.isEmpty {
                    emptyChats("Chats you archive show up here.")
                } else {
                    shelf("Archived", chats.sorted(by: InboxOrder.sessions).map { InboxRow(session: $0, host: host) }, isArchived: true)
                }
            } else if remote.archivedChatsLoading {
                loadingRow("Loading archived chats…")
            }
            if let problem = remote.archivedChatsProblem {
                retryRow(problem) { Task { await remote.loadArchivedChats() } }
            }
        }
        textButton(inbox.showsArchived ? "Hide Archived Chats"
                   : showsMac ? "Show Archived Chats on \(remote.host?.name ?? "This Mac")" : "Show Archived Chats") {
            inbox.showsArchived.toggle()
            if inbox.showsArchived { Task { await remote.loadArchivedChats() } }
        }
    }

    private var needsNothing: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Nothing needs you")
                .font(AuxFont.headline)
                .foregroundStyle(palette.ink)
            Button("Show All Chats") { withAnimation(Motion.snappy) { inbox.needsYouOnly = false } }
                .buttonStyle(SecondaryButtonStyle(size: .compact))
        }
    }

    // MARK: Search

    @ViewBuilder
    private func searchResults(_ matches: [InboxRow]) -> some View {
        let query = inbox.query.trimmingCharacters(in: .whitespacesAndNewlines)
        if projectID == nil, !inbox.selecting, !query.isEmpty {
            InboxProjectFolders(allMacs: listsAllMacs, query: query)
        }
        if query.isEmpty {
            Text(listsAllMacs ? "Titles and messages on every Mac." : "Titles and messages on \(remote.host?.name ?? "your Mac").")
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
        } else if matches.isEmpty {
            if inbox.searchPending {
                loadingRow("Searching…")
            } else {
                Text("No chats match “\(query)”.")
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
            }
        } else {
            CardRows(items: matches) { row in
                InboxRowView(row: row, showsMac: showsMac && projectID == nil, showsProject: projectID == nil)
            }
            .preference(key: ListedInboxRows.self, value: matches)
            if inbox.searchPending { loadingRow(listsAllMacs ? "Searching every Mac…" : "Searching this Mac…") }
        }
        if !query.isEmpty, !inbox.result.titleOnlyMacs.isEmpty {
            Label(Self.titleOnlyNote(inbox.result.titleOnlyMacs), systemImage: "info.circle")
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    static func titleOnlyNote(_ macs: [String]) -> String {
        let names = macs.formatted(.list(type: .and))
        return "\(names) \(macs.count == 1 ? "searches" : "search") chat titles only. Update Aux there to search what chats say."
    }

    // MARK: Pieces

    private var sampleFooter: some View {
        let note = Text("A sample Mac with made-up chats.").foregroundStyle(palette.inkSecondary)
        let connect = Button("Connect Your Mac") {
            Task {
                await remote.signOut()
                if remote.reachesMacs { remote.signInShown = true }
            }
        }
        .foregroundStyle(palette.ink)
        .fontWeight(.semibold)
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) { note; connect }
            VStack(spacing: 2) { note; connect }
        }
        .font(AuxFont.meta)
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity, minHeight: 44)
    }

    private func archivedProject(_ id: String, host: String) -> some View {
        HStack(spacing: 12) {
            Label("This Project is archived.", systemImage: "archivebox")
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
            Spacer(minLength: 0)
            Button("Restore") {
                Task {
                    do {
                        try await remote.restoreProject(id, host: host)
                        Haptics.success()
                        model.showToast("arrow.uturn.backward", "Project restored")
                    } catch {
                        model.showToast("exclamationmark.triangle", "Couldn’t restore Project")
                    }
                }
            }
            .buttonStyle(SecondaryButtonStyle(size: .compact))
        }
        .padding(14)
        .workspaceCard(cornerRadius: 16)
    }

    private func textButton(_ title: String, action: @escaping () -> Void) -> some View {
        Button(title) {
            Haptics.tap()
            withAnimation(Motion.snappy) { action() }
        }
        .font(AuxFont.row)
        .foregroundStyle(palette.inkSecondary)
        .padding(.top, -10)
        .frame(maxWidth: .infinity, minHeight: 44)
    }

    private func loadingRow(_ label: String) -> some View {
        HStack(spacing: 10) {
            RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5)
                .frame(width: 15, height: 15)
            Text(label)
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
    }

    private func retryRow(_ message: String, retry: @escaping () -> Void) -> some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10))
            : AnyLayout(HStackLayout(spacing: 12))
        return layout {
            Label(message, systemImage: "exclamationmark.triangle")
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
                .fixedSize(horizontal: false, vertical: true)
            if !typeSize.isAccessibilitySize { Spacer(minLength: 8) }
            Button("Try Again") {
                Haptics.tap()
                retry()
            }
            .font(AuxFont.row)
            .foregroundStyle(palette.ink)
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .frame(minHeight: 36)
            .background(palette.ink.opacity(palette.isDark ? 0.12 : 0.08), in: .capsule)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .workspaceCard(cornerRadius: 16)
    }

    private func localPairingBanner(_ name: String) -> some View {
        let footerLayout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10))
            : AnyLayout(HStackLayout(spacing: 12))
        return VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: "macbook.and.iphone")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(palette.inkSecondary)
                    .frame(width: 22)
                Text("Choose Allow on \(name) to pair it with this \(Device.kind) only. Keep both on the same network.")
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            footerLayout {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Waiting for your Mac…")
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                }
                if !typeSize.isAccessibilitySize { Spacer(minLength: 8) }
                Button("Cancel") {
                    Haptics.tap()
                    remote.cancelLocalPairing()
                }
                .font(AuxFont.row)
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .frame(minHeight: 36)
                .background(palette.ink.opacity(palette.isDark ? 0.12 : 0.08), in: .capsule)
            }
        }
        .padding(16)
        .workspaceCard()
    }

    private func emptyChats(_ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("No chats yet")
                .font(AuxFont.headline)
                .foregroundStyle(palette.ink)
            Text(detail)
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func notice(_ symbol: String, _ text: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: symbol)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(palette.inkSecondary)
                .frame(width: 22)
            Text(text)
                .font(AuxFont.callout)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(16)
        .workspaceCard()
    }
}

/// The last chip in a Projects row: a new Project, beside the ones there are.
struct NewProjectChip: View {
    var action: () -> Void
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 19, style: .continuous)
        Button {
            Haptics.tap()
            action()
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "plus")
                    .font(.system(size: 13, weight: .semibold))
                    .frame(width: 18, height: 18)
                Text("New Project")
                    .font(AuxFont.row)
                    .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                    .multilineTextAlignment(.leading)
            }
            .foregroundStyle(palette.inkSecondary)
            .padding(.leading, 10)
            .padding(.trailing, 14)
            .padding(.vertical, 8)
            .frame(minHeight: 38)
            .overlay(shape.strokeBorder(palette.ink.opacity(palette.isDark ? 0.14 : 0.12), style: StrokeStyle(lineWidth: 1, dash: [3, 3])))
            .contentShape(shape)
        }
        .buttonStyle(.pressable)
        .pointerHighlight(in: shape)
    }
}

/// A project's mark: a folder in outline, like every symbol in the dock and sidebar; a little heavier when it's the screen
/// you're on, as they are.
struct ProjectGlyph: View {
    var size: CGFloat = 22
    var selected = false

    var body: some View {
        Image(systemName: "folder")
            .font(.system(size: size * 0.86, weight: selected ? .semibold : .medium))
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

extension View {
    /// A solid card in the Space's ink, for lists in scrolling content.
    func workspaceCard(cornerRadius: CGFloat = 22) -> some View {
        modifier(WorkspaceCard(cornerRadius: cornerRadius))
    }
}

private struct WorkspaceCard: ViewModifier {
    var cornerRadius: CGFloat
    @Environment(\.palette) private var palette

    func body(content: Content) -> some View {
        content.background(palette.workspaceCardFill, in: .rect(cornerRadius: cornerRadius, style: .continuous))
    }
}

extension AuxPalette {
    /// A workspace card's fill: the Space's ink, faint.
    var workspaceCardFill: Color { ink.opacity(isDark ? 0.07 : 0.05) }
}

extension [DockPin] {
    /// The name a pinned project was saved with, for while its Mac is away.
    func projectName(_ id: String?) -> String? {
        guard let id else { return nil }
        for case .project(let pinned, let name, _) in self where pinned == id { return name }
        return nil
    }
}

/// One of the Mac's tabs: tap to open it here.
struct MacTabRow: View {
    var tab: RemoteMacTab
    var space: String?
    var open: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: open) {
            HStack(spacing: 12) {
                AsyncImage(url: tab.faviconURL) { phase in
                    if let image = phase.image {
                        image.resizable().scaledToFit()
                    } else {
                        Image(systemName: "globe").font(.system(size: 14, weight: .medium)).foregroundStyle(palette.inkSecondary)
                    }
                }
                .frame(width: 20, height: 20)
                .frame(width: 28, height: 28)
                .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(tab.title)
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    Text([space, tab.url.host()].compactMap { $0 }.joined(separator: " · "))
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 8)
                Image(systemName: "arrow.up.forward")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.inkTertiary)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 54)
            .contentShape(.rect)
        }
        .buttonStyle(.pressable)
        .accessibilityElement(children: .combine)
        .accessibilityHint("Opens it here")
        .contextMenu {
            Button("Copy Link", systemImage: "link") { UIPasteboard.general.url = tab.url }
            ShareLink(item: tab.url) { Label("Share", systemImage: "square.and.arrow.up") }
        }
    }
}

/// A routine on the Mac, with Run now for the ones that run there.
struct RemoteRoutineRow: View {
    var routine: RemoteRoutine
    var run: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: routine.isPaused ? "pause.circle" : "clock.arrow.circlepath")
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(palette.inkSecondary)
                .frame(width: 28, height: 28)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(routine.name)
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .lineLimit(2)
                Text(detail)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            if routine.canRunHere {
                Button("Run", action: run)
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 34)
                    .background(palette.ink.opacity(0.08), in: .capsule)
                    .accessibilityLabel("Run \(routine.name) now")
            }
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 54)
        .accessibilityElement(children: .combine)
    }

    private var detail: String {
        if let elsewhere = routine.runsOn, routine.readOnly { return "Runs on \(elsewhere)" }
        if routine.readOnly { return "Runs on another Mac" }
        if routine.isPaused { return "Paused" }
        if let next = routine.nextRunAt { return "Next \(next.formatted(.relative(presentation: .named)))" }
        return "Runs when you start it"
    }
}

/// Connecting this device: scan the Mac's pairing code, then one Allow on the Mac signs it in and pairs it. A Mac whose
/// code doesn't name its account (658 or earlier) gets the email and a code to confirm first.
struct RemoteSignInView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @AppStorage("remote.email") private var email = ""
    @FocusState private var emailFocused: Bool
    @State private var scanning = false

    private var remote: RemoteStore { model.remote }
    private var macName: String { remote.invitation?.hostName ?? "your Mac" }

    var body: some View {
        Group {
            if case .pairing(let name) = remote.localPairing {
                RemoteAllowView(macName: name, thisMacOnly: true)
                    .motionTransition(.opacity.combined(with: .offset(y: 12)))
            } else {
                signInSteps
            }
        }
        .animation(Motion.snappy, value: remote.localPairing)
    }

    private var signInSteps: some View {
        Group {
            switch remote.signIn {
            case .waiting(let request) where request.pairing:
                RemoteAllowView(macName: macName, request: request)
                    .motionTransition(.opacity.combined(with: .offset(y: 12)))
            case .waiting(let request):
                RemoteCodeView(request: request, pairsWith: remote.invitation?.hostName)
                    .motionTransition(.opacity.combined(with: .offset(y: 12)))
            case .pairing:
                RemoteAllowView(macName: macName)
                    .transition(.opacity)
            default:
                Group { if remote.signsInByEmail { form } else { connect } }
                    .transition(.opacity)
            }
        }
        .animation(Motion.snappy, value: remote.signIn)
        .animation(Motion.snappy, value: remote.signsInByEmail)
        // A pairing link opened from the Camera or another app lands here while signed out.
        .task(id: model.privatePairingURL) {
            guard let url = model.privatePairingURL else { return }
            model.privatePairingURL = nil
            remote.connect(url)
        }
        .sheet(isPresented: $scanning) {
            PairingScanSheet { remote.connect($0) }
                .environment(\.palette, palette)
        }
    }

    private var failure: String? {
        if case .failed(let message) = remote.signIn { message }
        else if case .failed(let message) = remote.localPairing { message }
        else { nil }
    }

    private var connect: some View {
        let requesting = remote.signIn == .requesting
        return VStack(alignment: .leading, spacing: 24) {
            intro("Connect your Mac")

            VStack(alignment: .leading, spacing: 14) {
                SectionLabel(text: "On your Mac")
                step(1, "Open Aux › Settings › Developers.")
                step(2, "Turn on Remote Control and choose Pair phone.")
                step(3, "Scan its code here, then choose Allow on the Mac.")
                Text("A Mac that isn’t signed in to Aux pairs with this \(Device.kind) only, with no account, while both are on the same Wi-Fi, LAN or tailnet.")
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            VStack(spacing: 12) {
                Button { scanning = true } label: {
                    ZStack {
                        Label(failure == nil ? "Scan Pairing Code" : "Scan Again", systemImage: "qrcode.viewfinder").opacity(requesting ? 0 : 1)
                        if requesting { ProgressView().tint(palette.isDark ? Brand.night : Brand.paper) }
                    }
                }
                .buttonStyle(PrimaryButtonStyle())
                .disabled(requesting)
                failureLabel
                Button("Paste Link", systemImage: "doc.on.clipboard") {
                    remote.pasteLink()
                }
                .buttonStyle(SecondaryButtonStyle())
                .disabled(requesting)
                QuietButton(title: "Sign in with email instead") { remote.signsInByEmail = true }
                    .disabled(requesting)
            }

            Button("Try a Sample Mac") { remote.loadDemo("sample") }
                .buttonStyle(SecondaryButtonStyle())
                .accessibilityHint("Shows the Mac features with made-up chats, without signing in")
        }
        .padding(.top, 8)
    }

    private var form: some View {
        let requesting = remote.signIn == .requesting
        return VStack(alignment: .leading, spacing: 24) {
            intro("Sign in with email", remote.invitation.map { "\($0.hostName) needs a code first, then this \(Device.kind) pairs on its own." }
                  ?? "For a Mac on Aux 658 or earlier.")

            VStack(spacing: 12) {
                TextField("Email for your Aux account", text: $email, prompt: palette.prompt("Email for your Aux account"))
                    .font(AuxFont.body)
                    .foregroundStyle(palette.ink)
                    .textContentType(.username)
                    .keyboardType(.emailAddress)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.continue)
                    .focused($emailFocused)
                    .onSubmit(submit)
                    .padding(.horizontal, 18)
                    .padding(.vertical, 10)
                    .frame(minHeight: 54)
                    .glassEffect(.clear.interactive(), in: .capsule)
                    .disabled(requesting)
                Button(action: submit) {
                    ZStack {
                        Text("Continue").opacity(requesting ? 0 : 1)
                        if requesting { ProgressView().tint(palette.isDark ? Brand.night : Brand.paper) }
                    }
                }
                .buttonStyle(PrimaryButtonStyle())
                .disabled(!isValid || requesting)
                .opacity(isValid ? 1 : 0.45)
                failureLabel
                QuietButton(title: "Scan a Pairing Code Instead") { remote.cancelSignIn(startOver: true) }
            }

            VStack(alignment: .leading, spacing: 14) {
                SectionLabel(text: "On your Mac")
                step(1, "Sign in to Aux with the same account.")
                step(2, "Turn on Remote Control in Settings › Developers.")
                step(3, "Confirm this \(Device.kind) under Sign-in requests in Settings › Account, with the code you’ll see next.")
            }
        }
        .padding(.top, 8)
    }

    private func intro(_ title: String, _ text: String? = nil) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Image(systemName: "macbook.and.iphone")
                .font(.system(size: 28, weight: .light))
                .foregroundStyle(palette.ink)
                .frame(width: 64, height: 64)
                .glassEffect(.regular, in: .rect(cornerRadius: 20, style: .continuous))
            Text(title)
                .font(AuxFont.display)
                .displayTracking()
                .foregroundStyle(palette.ink)
            if let text {
                Text(text)
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    @ViewBuilder
    private var failureLabel: some View {
        if let failure {
            Label(failure, systemImage: "exclamationmark.circle")
                .font(AuxFont.callout)
                .foregroundStyle(RemoteTone.error(palette.isDark))
                .frame(maxWidth: .infinity, alignment: .leading)
                .transition(.opacity)
        }
    }

    private func step(_ number: Int, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text("\(number)")
                .font(AuxFont.meta)
                .monospacedDigit()
                .foregroundStyle(palette.ink)
                .frame(width: 22, height: 22)
                .background(palette.ink.opacity(0.08), in: .circle)
                .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
            Text(text)
                .font(AuxFont.callout)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var trimmedEmail: String { email.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var isValid: Bool {
        let parts = trimmedEmail.split(separator: "@")
        return parts.count == 2 && parts[1].contains(".") && !parts[0].isEmpty
    }

    private func submit() {
        guard isValid, remote.signIn != .requesting else { return }
        emailFocused = false
        email = trimmedEmail
        remote.beginSignIn(email: trimmedEmail)
    }
}

/// A plain text action under a screen's buttons.
private struct QuietButton: View {
    var title: String
    var action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button(title, action: action)
            .font(AuxFont.row)
            .foregroundStyle(palette.inkSecondary)
            .frame(maxWidth: .infinity, minHeight: 44)
    }
}

/// How long a sign-in request has left, ticking each second.
private struct SignInCountdown: View {
    var expiresAt: Date
    var expired: String
    @Environment(\.palette) private var palette

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let left = Int(expiresAt.timeIntervalSince(context.date).rounded(.down))
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(left > 0 ? "Waiting for your Mac · \(left / 60):\(String(format: "%02d", left % 60))" : expired)
                    .font(AuxFont.meta)
                    .monospacedDigit()
                    .foregroundStyle(palette.inkSecondary)
            }
        }
    }
}

/// Waiting on the Mac's one Allow, which signs this device in and pairs it; then connecting to that Mac on its own.
private struct RemoteAllowView: View {
    var macName: String
    /// The sign-in the Mac is asked to allow; nil once it's allowed and this device is pairing.
    var request: RemoteSignInRequest?
    /// Pairing with that Mac only, with no sign-in: the Mac's Allow is all there is.
    var thisMacOnly = false
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var showsRescan = false

    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            VStack(alignment: .leading, spacing: 12) {
                Text(request == nil && !thisMacOnly ? "Connecting to \(macName)" : "Allow this \(Device.kind) on your Mac")
                    .font(AuxFont.display)
                    .displayTracking()
                    .foregroundStyle(palette.ink)
                Text(thisMacOnly ? "Choose Allow on \(macName). It pairs with this \(Device.kind) only, with no Aux account, and connects while both are on the same network."
                     : request.map { "Choose Allow on \(macName) when Aux asks about “\($0.deviceName)”." }
                     ?? "Keep Aux open on your Mac while they pair.")
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            VStack(spacing: 16) {
                Image(systemName: "macbook.and.iphone")
                    .font(.system(size: 34, weight: .light))
                    .foregroundStyle(palette.ink)
                if let request {
                    SignInCountdown(expiresAt: request.expiresAt, expired: "This request expired")
                } else {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text(thisMacOnly ? "Waiting for your Mac…" : "Pairing…")
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkSecondary)
                    }
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 24)
            .padding(.horizontal, 16)
            .glassEffect(.regular, in: .rect(cornerRadius: 26, style: .continuous))

            VStack(alignment: .leading, spacing: 8) {
                if request != nil {
                    // The Mac asks only while its Pair a phone dialog shows the code that was scanned. Closed, expired or
                    // shown anew, it never asks, and no code confirms this request: a new scan is the way on.
                    if showsRescan {
                        Text("Aux on \(macName) asks only while its Pair a phone dialog shows the code you scanned. Choose Pair phone again in Aux › Settings › Developers there, then cancel here and scan its new code.")
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.inkSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                            .transition(.opacity)
                    } else {
                        QuietButton(title: "Not asked on your Mac?") { withAnimation(Motion.snappy) { showsRescan = true } }
                    }
                    // The same code pairs with that Mac alone, without the account.
                    QuietButton(title: "Pair with \(macName) Only, Without Signing In") { model.remote.pairScannedMacOnly() }
                }
                QuietButton(title: "Cancel") {
                    if thisMacOnly {
                        model.remote.cancelLocalPairing()
                    } else {
                        model.remote.cancelSignIn(startOver: true)
                    }
                }
            }
            if request != nil || thisMacOnly {
                Text("Only allow a request you just made from this \(Device.kind).")
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkTertiary)
            }
        }
        .padding(.top, 8)
    }
}

/// The code to confirm on the Mac, drawn like the Mac's own eight boxes, 4 + 4.
private struct RemoteCodeView: View {
    var request: RemoteSignInRequest
    /// The Mac whose pairing code was scanned, which this device pairs with once the code is confirmed.
    var pairsWith: String?
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            VStack(alignment: .leading, spacing: 12) {
                Text("Confirm on your Mac")
                    .font(AuxFont.display)
                    .displayTracking()
                    .foregroundStyle(palette.ink)
                Text("On your Mac, open Aux › Settings › Account. Under Sign-in requests, choose Confirm next to “\(request.deviceName)” and enter this code. "
                     + (pairsWith.map { "Then this \(Device.kind) pairs with \($0) on its own." } ?? "Then pair this \(Device.kind) with the code from Pair phone."))
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            VStack(spacing: 16) {
                SignInCode(userCode: request.userCode)
                SignInCountdown(expiresAt: request.expiresAt, expired: "This code expired")
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 24)
            .padding(.horizontal, 16)
            .glassEffect(.regular, in: .rect(cornerRadius: 26, style: .continuous))

            VStack(spacing: 12) {
                Button {
                    UIPasteboard.general.string = request.userCode
                    Haptics.success()
                    model.showToast("doc.on.doc", "Code copied")
                } label: {
                    Label("Copy Code", systemImage: "doc.on.doc")
                }
                .buttonStyle(SecondaryButtonStyle())
                QuietButton(title: "Use a Different Email") { model.remote.cancelSignIn() }
            }

            Text("Only confirm a code you just asked for from this \(Device.kind).")
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkTertiary)
        }
        .padding(.top, 8)
    }
}

/// A sign-in code drawn like the Mac's own eight boxes, 4 + 4.
private struct SignInCode: View {
    var userCode: String
    @Environment(\.palette) private var palette

    var body: some View {
        let letters = Array(userCode.filter { $0 != "-" })
        HStack(spacing: 6) {
            ForEach(Array(letters.prefix(4).enumerated()), id: \.offset) { box($0.element) }
            Capsule().fill(palette.inkTertiary).frame(width: 10, height: 2).padding(.horizontal, 2)
            ForEach(Array(letters.dropFirst(4).enumerated()), id: \.offset) { box($0.element) }
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Code \(letters.map(String.init).joined(separator: " "))")
    }

    private func box(_ character: Character) -> some View {
        Text(String(character))
            .font(.custom("GeistMono-Medium", size: 26, relativeTo: .title))
            .minimumScaleFactor(0.5)
            .lineLimit(1)
            .foregroundStyle(palette.ink)
            .frame(maxWidth: 40)
            .frame(minHeight: 54)
            .background(palette.ink.opacity(palette.isDark ? 0.08 : 0.06), in: .rect(cornerRadius: 11, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(palette.hairline, lineWidth: 0.5))
    }
}

/// Lays its children out in rows, wrapping to the next row when one is full.
struct FlowLayout: SwiftUI.Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = arrange(subviews, width: proposal.width ?? .infinity)
        let height = rows.last.map { $0.y + $0.height } ?? 0
        let width = rows.map(\.width).max() ?? 0
        return CGSize(width: proposal.width ?? width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for row in arrange(subviews, width: bounds.width) {
            var x = bounds.minX
            for index in row.items {
                let size = measuredSize(subviews[index], maxWidth: bounds.width)
                subviews[index].place(at: CGPoint(x: x, y: bounds.minY + row.y), proposal: ProposedViewSize(width: min(size.width, bounds.width), height: size.height))
                x += min(size.width, bounds.width) + spacing
            }
        }
    }

    private func measuredSize(_ subview: LayoutSubview, maxWidth: CGFloat) -> CGSize {
        let natural = subview.sizeThatFits(.unspecified)
        guard maxWidth.isFinite, natural.width > maxWidth else { return natural }
        return subview.sizeThatFits(ProposedViewSize(width: maxWidth, height: nil))
    }

    private struct Row {
        var items: [Int] = []
        var y: CGFloat = 0
        var width: CGFloat = 0
        var height: CGFloat = 0
    }

    private func arrange(_ subviews: Subviews, width: CGFloat) -> [Row] {
        var rows: [Row] = []
        var row = Row()
        for index in subviews.indices {
            let size = measuredSize(subviews[index], maxWidth: width)
            let itemWidth = min(size.width, width)
            if !row.items.isEmpty, row.width + spacing + itemWidth > width {
                rows.append(row)
                row = Row(y: row.y + row.height + spacing)
            }
            row.width += (row.items.isEmpty ? 0 : spacing) + itemWidth
            row.height = max(row.height, size.height)
            row.items.append(index)
        }
        if !row.items.isEmpty { rows.append(row) }
        return rows
    }
}

/// Pure Space filter & selection rules for `MacTabsSheet`, kept unit-testable.
enum MacTabsSpaceFilter {
    /// Spaces shown as selectable chips in the top picker: loaded Spaces with open tabs, plus the currently selected
    /// Space if it dropped to 0 tabs mid-session so the filter doesn't jump under the user's finger.
    static func pickerSpaces(from allSpaces: [RemoteMacSpace], activeSelection: String?) -> [RemoteMacSpace] {
        allSpaces.filter { space in
            guard space.isLoaded else { return false }
            return !space.tabs.isEmpty || (activeSelection != nil && space.id == activeSelection)
        }
    }

    /// Resolves the initial selected Space when opening `MacTabsSheet` or switching Macs:
    /// 1. Explicit persisted `"__all__"` → `nil` (`All`)
    /// 2. Persisted Space ID that currently has open tabs → that Space ID
    /// 3. First open with no persisted choice → Mac Space matching phone's active Space ID if it has open tabs, else `nil` (`All`).
    static func initialSelection(
        spaces: [RemoteMacSpace],
        rememberedChoice: String?,
        phoneActiveSpaceID: String?
    ) -> String? {
        let openSpaceIDs = Set(spaces.filter { $0.isLoaded && !$0.tabs.isEmpty }.map(\.id))
        if let rememberedChoice {
            if rememberedChoice == RemoteStore.allMacTabSpacesChoice { return nil }
            return openSpaceIDs.contains(rememberedChoice) ? rememberedChoice : nil
        }
        if let phoneActiveSpaceID, openSpaceIDs.contains(phoneActiveSpaceID) {
            return phoneActiveSpaceID
        }
        return nil
    }
}

/// The Mac's open tabs, by Space, with a pinned Space picker at the top: the active tab of each Space first.
struct MacTabsSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var selectedSpaceID: String?
    @State private var initializedOwner: MacSpaceOwner?
    @State private var sheetWidth: CGFloat = 0

    private var hostID: String { model.remote.host?.id ?? "" }
    private var macName: String { model.remote.host?.name ?? "Your Mac" }
    private var allSpaces: [RemoteMacSpace] { model.remote.macSpaces }
    private var otherTabs: [RemoteMacTab] { model.remote.macInventory?.otherTabs ?? [] }
    private var loadedWithTabs: [RemoteMacSpace] { allSpaces.filter { $0.isLoaded && !$0.tabs.isEmpty } }
    private var unloadedSpaces: [RemoteMacSpace] { allSpaces.filter { !$0.isLoaded } }
    private var pickerSpaces: [RemoteMacSpace] { MacTabsSpaceFilter.pickerSpaces(from: allSpaces, activeSelection: selectedSpaceID) }
    private var showsPicker: Bool { pickerSpaces.count >= 2 || (!pickerSpaces.isEmpty && !otherTabs.isEmpty) }
    private var selectedSpace: RemoteMacSpace? {
        guard let selectedSpaceID else { return nil }
        return pickerSpaces.first { $0.id == selectedSpaceID }
    }
    private var visibleSpaces: [RemoteMacSpace] {
        if let selectedSpace { return [selectedSpace] }
        return loadedWithTabs
    }
    private var totalTabCount: Int { loadedWithTabs.reduce(otherTabs.count) { $0 + $1.tabs.count } }

    var body: some View {
        NavigationStack {
            ScrollViewReader { scrollProxy in
                VStack(spacing: 0) {
                    if showsPicker {
                        MacTabSpacePicker(
                            spaces: pickerSpaces,
                            totalTabCount: totalTabCount,
                            selection: Binding(
                                get: { selectedSpace?.id },
                                set: { next in selectSpace(next, scrollProxy: scrollProxy) }
                            ),
                            horizontalMargin: max(20, (sheetWidth - Layout.panel) / 2)
                        )
                    }

                    ScrollView {
                        VStack(alignment: .leading, spacing: 22) {
                            if let selectedSpace, selectedSpace.tabs.isEmpty {
                                Text("No tabs are open in \(selectedSpace.displayName).")
                                    .font(AuxFont.callout)
                                    .foregroundStyle(palette.inkSecondary)
                                    .padding(.top, 4)
                            } else if visibleSpaces.isEmpty && otherTabs.isEmpty && (selectedSpaceID != nil || unloadedSpaces.isEmpty) {
                                listStatus
                            } else {
                                ForEach(visibleSpaces) { space in
                                    VStack(alignment: .leading, spacing: 10) {
                                        if selectedSpace == nil, (loadedWithTabs.count > 1 || !unloadedSpaces.isEmpty || !otherTabs.isEmpty) {
                                            macSpaceSectionHeader(space)
                                        }
                                        MacTabEntries(entries: space.entries, open: open)
                                            .padding(.vertical, 4)
                                            .workspaceCard()
                                    }
                                }

                                if selectedSpace == nil {
                                    if !otherTabs.isEmpty {
                                        Text("Other Tabs")
                                            .font(AuxFont.row)
                                            .foregroundStyle(palette.inkSecondary)
                                            .accessibilityAddTraits(.isHeader)
                                        MacTabEntries(entries: otherTabs.map(RemoteMacSpace.Entry.tab), open: open)
                                            .padding(.vertical, 4)
                                            .workspaceCard()
                                    }
                                    ForEach(unloadedSpaces) { space in
                                        VStack(alignment: .leading, spacing: 10) {
                                            macSpaceSectionHeader(space)
                                            HStack(spacing: 10) {
                                                Image(systemName: "macbook")
                                                    .font(.system(size: 14, weight: .medium))
                                                    .foregroundStyle(palette.inkTertiary)
                                                    .accessibilityHidden(true)
                                                Text("Open \(space.displayName) on \(macName) to see its tabs.")
                                                    .font(AuxFont.callout)
                                                    .foregroundStyle(palette.inkSecondary)
                                                    .fixedSize(horizontal: false, vertical: true)
                                            }
                                            .padding(.horizontal, 14)
                                            .padding(.vertical, 12)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                            .workspaceCard()
                                        }
                                    }
                                }
                            }

                            if !model.remote.isReady, (!loadedWithTabs.isEmpty || !unloadedSpaces.isEmpty || !otherTabs.isEmpty) {
                                Text("Saved from \(macName) · Offline")
                                    .font(AuxFont.meta)
                                    .foregroundStyle(palette.inkTertiary)
                                    .frame(maxWidth: .infinity, alignment: .center)
                                    .padding(.top, 4)
                            }
                        }
                        .frame(maxWidth: Layout.panel, alignment: .leading)
                        .padding(.horizontal, 20)
                        .padding(.top, showsPicker ? 6 : 12)
                        .padding(.bottom, 16)
                        .frame(maxWidth: .infinity)
                        .id("macTabsTop")
                    }
                    .animation(Motion.respectingReduceMotion(Motion.fade, reduceMotion), value: selectedSpace?.id)
                    .refreshable { await model.remote.refreshMacTabs() }
                }
                .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
                .onGeometryChange(for: CGFloat.self, of: { $0.size.width }) { sheetWidth = $0 }
                .navigationTitle("On \(macName)")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .topBarLeading) { Button(role: .close) { dismiss() } } }
                .task(id: model.remote.spaceOwner) {
                    if initializedOwner != model.remote.spaceOwner { selectedSpaceID = nil }
                    applyInitialSelectionIfNeeded()
                    await model.remote.refreshMacTabs()
                    applyInitialSelectionIfNeeded()
                }
                .onChange(of: allSpaces) { _, _ in
                    if initializedOwner != model.remote.spaceOwner {
                        applyInitialSelectionIfNeeded()
                    } else if let current = selectedSpaceID, !allSpaces.contains(where: { $0.id == current && $0.isLoaded }) {
                        selectedSpaceID = nil
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .tint(palette.ink)
    }

    private func macSpaceSectionHeader(_ space: RemoteMacSpace) -> some View {
        HStack(spacing: 7) {
            SpaceIcon(macSpace: space, palette: palette, size: 15)
            Text(space.displayName)
                .font(AuxFont.row)
                .foregroundStyle(palette.inkSecondary)
                .lineLimit(1)
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    private func selectSpace(_ next: String?, scrollProxy: ScrollViewProxy) {
        guard next != selectedSpaceID else { return }
        Haptics.tick()
        withAnimation(Motion.respectingReduceMotion(Motion.fade, reduceMotion)) {
            selectedSpaceID = next
            scrollProxy.scrollTo("macTabsTop", anchor: .top)
        }
        if !hostID.isEmpty {
            model.remote.rememberMacTabSpaceChoice(next, for: hostID)
        }
    }

    private func applyInitialSelectionIfNeeded() {
        guard !allSpaces.isEmpty else { return }
        guard let owner = model.remote.spaceOwner, initializedOwner != owner else { return }
        initializedOwner = owner
        #if DEBUG
        if let debugSpace = UserDefaults.standard.string(forKey: "AuxMacTabSpace") {
            if debugSpace == RemoteStore.allMacTabSpacesChoice || debugSpace == "all" {
                selectedSpaceID = nil
            } else if let match = allSpaces.first(where: { $0.id == debugSpace || $0.displayName.caseInsensitiveCompare(debugSpace) == .orderedSame }),
                      match.isLoaded {
                selectedSpaceID = match.id
            }
            return
        }
        #endif
        let remembered = hostID.isEmpty ? nil : model.remote.rememberedMacTabSpaceChoice(for: hostID)
        selectedSpaceID = MacTabsSpaceFilter.initialSelection(
            spaces: allSpaces,
            rememberedChoice: remembered,
            phoneActiveSpaceID: model.activeRemoteSpace?.id
        )
    }

    @ViewBuilder private var listStatus: some View {
        let remote = model.remote
        if remote.isReady, let problem = remote.macTabsProblem {
            Text(problem)
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
            if remote.macOffersExtras {
                Button("Try Again") { Task { await remote.refreshMacTabs() } }
            }
        } else if remote.isReady, !remote.loadedMacTabs {
            LoadingSkeleton(.rows, count: 4)
                .accessibilityLabel("Loading Mac tabs")
        } else {
            Text(remote.isReady ? "No tabs are open on your Mac." : "Your Mac’s tabs show here while it’s online.")
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
        }
    }

    private func open(_ tab: RemoteMacTab) {
        Haptics.open()
        dismiss()
        model.open(tab.url)
    }
}

/// Pinned Space selector at the top of `MacTabsSheet`: matches `SegmentedChips` (32pt visual height inside a 44pt
/// hit target, conditional edge fades when overflowing), swapping to a full-width Menu at accessibility text sizes.
private struct MacTabSpacePicker: View {
    let spaces: [RemoteMacSpace]
    let totalTabCount: Int
    @Binding var selection: String?
    var horizontalMargin: CGFloat

    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var thumb
    @ScaledMetric(relativeTo: .subheadline) private var maxChipTitleWidth: CGFloat = 160
    @ScaledMetric(relativeTo: .headline) private var menuIconSize: CGFloat = 18
    @ScaledMetric(relativeTo: .caption) private var menuChevronSize: CGFloat = 12
    @State private var fadesLeading = false
    @State private var fadesTrailing = false

    private var selectedChoice: String { selection ?? RemoteStore.allMacTabSpacesChoice }
    private var selectedSpace: RemoteMacSpace? { spaces.first { $0.id == selection } }

    var body: some View {
        if typeSize.isAccessibilitySize {
            accessibilityMenu
                .padding(.horizontal, horizontalMargin)
                .padding(.vertical, 6)
        } else {
            scrollingStrip
        }
    }

    private var accessibilityMenu: some View {
        Menu {
            Picker("Space", selection: Binding(
                get: { selectedChoice },
                set: { selection = $0 == RemoteStore.allMacTabSpacesChoice ? nil : $0 }
            )) {
                Text("All (\(totalTabCount))").tag(RemoteStore.allMacTabSpacesChoice)
                ForEach(spaces) { space in
                    Text("\(space.displayName) (\(space.tabs.count))").tag(space.id)
                }
            }
        } label: {
            HStack(spacing: 8) {
                if let space = selectedSpace {
                    SpaceIcon(macSpace: space, palette: palette, size: menuIconSize)
                }
                Text(selectedSpace.map { "Space: \($0.displayName)" } ?? "Space: All")
                    .font(AuxFont.headline)
                    .foregroundStyle(palette.ink)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                Text("\(selectedSpace?.tabs.count ?? totalTabCount)")
                    .font(AuxFont.meta)
                    .monospacedDigit()
                    .foregroundStyle(palette.inkSecondary)
                Image(systemName: "chevron.down")
                    .font(.system(size: menuChevronSize, weight: .semibold))
                    .foregroundStyle(palette.inkTertiary)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .background(palette.ink.opacity(palette.isDark ? 0.1 : 0.07), in: .rect(cornerRadius: 14, style: .continuous))
            .contentShape(.rect(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(selectedSpace.map { "Space: \($0.displayName), \($0.tabs.count) \($0.tabs.count == 1 ? "tab" : "tabs")" } ?? "Space: All, \(totalTabCount) \(totalTabCount == 1 ? "tab" : "tabs")")
    }

    private var scrollingStrip: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 0) {
                    chipButton(
                        id: RemoteStore.allMacTabSpacesChoice,
                        title: "All",
                        count: totalTabCount,
                        space: nil
                    )
                    ForEach(spaces) { space in
                        chipButton(
                            id: space.id,
                            title: space.displayName,
                            count: space.tabs.count,
                            space: space
                        )
                    }
                }
                .padding(2)
                .background(palette.ink.opacity(palette.isDark ? 0.1 : 0.07), in: .capsule)
                .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: selectedChoice)
                .padding(.vertical, 6)
            }
            .contentMargins(.horizontal, horizontalMargin, for: .scrollContent)
            .contentMargins(.vertical, 0, for: .scrollContent)
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            .fixedSize(horizontal: false, vertical: true)
            .onScrollGeometryChange(for: ScrollOverflow.self) { geo in
                let maxOffset = max(0, geo.contentSize.width - geo.visibleRect.width)
                let offset = geo.contentOffset.x + geo.contentInsets.leading
                return ScrollOverflow(
                    leading: maxOffset > 2 && offset > 2,
                    trailing: maxOffset > 2 && offset < maxOffset - 2
                )
            } action: { _, overflow in
                if fadesLeading != overflow.leading { fadesLeading = overflow.leading }
                if fadesTrailing != overflow.trailing { fadesTrailing = overflow.trailing }
            }
            .mask {
                HStack(spacing: 0) {
                    if fadesLeading {
                        LinearGradient(colors: [.clear, .black], startPoint: .leading, endPoint: .trailing)
                            .frame(width: 16)
                    }
                    Color.black
                    if fadesTrailing {
                        LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing)
                            .frame(width: 16)
                    }
                }
            }
            .onAppear {
                if selectedChoice != RemoteStore.allMacTabSpacesChoice {
                    proxy.scrollTo(selectedChoice, anchor: nil)
                }
            }
            .onChange(of: selectedChoice) { _, id in
                withAnimation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion)) {
                    proxy.scrollTo(id, anchor: nil)
                }
            }
            .accessibilityRepresentation {
                Picker("Space", selection: Binding(
                    get: { selectedChoice },
                    set: { selection = $0 == RemoteStore.allMacTabSpacesChoice ? nil : $0 }
                )) {
                    Text("All, \(totalTabCount) \(totalTabCount == 1 ? "tab" : "tabs")")
                        .tag(RemoteStore.allMacTabSpacesChoice)
                    ForEach(spaces) { space in
                        Text("\(space.displayName), \(space.tabs.count) \(space.tabs.count == 1 ? "tab" : "tabs")")
                            .tag(space.id)
                    }
                }
                .pickerStyle(.segmented)
            }
        }
    }

    private struct ScrollOverflow: Equatable {
        var leading: Bool
        var trailing: Bool
    }

    private func chipButton(id: String, title: String, count: Int, space: RemoteMacSpace?) -> some View {
        let isSelected = selectedChoice == id
        let tabWord = count == 1 ? "tab" : "tabs"
        return Button {
            guard !isSelected else { return }
            selection = space?.id
        } label: {
            HStack(spacing: 6) {
                if let space {
                    SpaceIcon(macSpace: space, palette: palette, size: 15)
                }
                Text(title)
                    .font(isSelected ? AuxFont.headline : AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: space == nil ? nil : maxChipTitleWidth, alignment: .leading)
                Text("\(count)")
                    .font(AuxFont.meta)
                    .monospacedDigit()
                    .foregroundStyle(palette.inkSecondary)
            }
            .padding(.horizontal, 12)
            .frame(minWidth: 44, minHeight: 32)
            .background {
                if isSelected {
                    if reduceMotion {
                        Capsule()
                            .fill(palette.isDark ? Color.white.opacity(0.16) : .white)
                            .shadow(color: .black.opacity(palette.isDark ? 0 : 0.08), radius: 3, y: 1)
                    } else {
                        Capsule()
                            .fill(palette.isDark ? Color.white.opacity(0.16) : .white)
                            .shadow(color: .black.opacity(palette.isDark ? 0 : 0.08), radius: 3, y: 1)
                            .matchedGeometryEffect(id: "macTabsSpaceThumb", in: thumb)
                    }
                }
            }
            .padding(.vertical, 6)
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .padding(.vertical, -6)
        .id(id)
        .accessibilityLabel("\(title), \(count) \(tabWord)")
    }
}


private struct MacTabEntries: View {
    let entries: [RemoteMacSpace.Entry]
    let open: (RemoteMacTab) -> Void

    @Environment(\.palette) private var palette
    @State private var collapsed: Set<String> = []

    var body: some View {
        VStack(spacing: 0) {
            ForEach(entries) { entry in
                switch entry {
                case .tab(let tab):
                    MacTabRow(tab: tab, space: nil) { open(tab) }
                case .folder(let folder, let children):
                    DisclosureGroup(isExpanded: Binding(get: { !collapsed.contains(folder.id) }, set: { expanded in
                        if expanded { collapsed.remove(folder.id) } else { collapsed.insert(folder.id) }
                    })) {
                        MacTabEntries(entries: children, open: open)
                    } label: {
                        Label(folder.title, systemImage: "folder")
                            .font(AuxFont.row)
                            .foregroundStyle(palette.ink)
                            .frame(minHeight: 48, alignment: .leading)
                    }
                    .tint(palette.inkSecondary)
                    .padding(.horizontal, 14)
                }
            }
        }
    }
}
