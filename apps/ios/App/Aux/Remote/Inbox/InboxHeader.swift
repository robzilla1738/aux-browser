import AuxRemote
import SwiftUI

/// Which chats Code lists: every Mac's, one Mac's, or this device's.
enum InboxScope: Hashable {
    case allMacs, mac(String), device
}

/// Code's title: the chats it lists, as a compact menu. It picks All Macs, one Mac (which new chats then go to) or this
/// device, and holds everything the Mac and account offer: pairing, renaming, adding and forgetting a Mac, refresh,
/// projects, Fast Actions, Aux Link and signing in or out.
struct InboxTitleMenu: View {
    var projectID: String?

    @Environment(AppModel.self) private var model
    @Environment(InboxState.self) private var inbox
    @Environment(\.palette) private var palette
    @Environment(\.openWorktreeCockpit) private var openWorktreeCockpit

    private var remote: RemoteStore { model.remote }
    private var hasSeveralMacs: Bool { remote.hosts.count > 1 }

    private func scopeButton(_ option: InboxScope, @ViewBuilder label: () -> some View) -> some View {
        Button(action: { select(option) }, label: label)
            .accessibilityAddTraits(scope == option ? .isSelected : [])
    }

    private var scope: InboxScope {
        if projectID == nil, model.settings.chatsOn == .phone { return .device }
        if hasSeveralMacs, inbox.allMacs, projectID == nil { return .allMacs }
        return .mac(remote.host?.id ?? "")
    }

    var body: some View {
        Menu {
            if remote.reachesMacs {
                // Buttons rather than a picker, because a menu shows a Mac's state as a subtitle only on a button.
                Section {
                    if hasSeveralMacs {
                        scopeButton(.allMacs) {
                            Text("All Macs")
                            Image(systemName: scope == .allMacs ? "checkmark" : "square.stack")
                        }
                    }
                    ForEach(remote.hosts) { mac in
                        scopeButton(.mac(mac.id)) {
                            Text(mac.name)
                            Text(remote.checkingConnection && mac.id == remote.host?.id
                                 ? MacHome.statusLine(remote) : MacHome.stateWord(mac))
                            Image(systemName: scope == .mac(mac.id) ? "checkmark" : Self.stateSymbol(mac))
                        }
                    }
                    scopeButton(.device) {
                        Text("This \(Device.kind)")
                        Image(systemName: scope == .device ? "checkmark" : Device.symbol)
                    }
                }
            } else {
                Picker("Chats", selection: Binding(get: { model.settings.chatsOn }, set: { place in select(place == .phone ? .device : .mac("")) })) {
                    Label("Your Mac", systemImage: "macbook").tag(AgentTarget.mac)
                    Label("This \(Device.kind)", systemImage: Device.symbol).tag(AgentTarget.phone)
                }
                .pickerStyle(.inline)
            }
            if scope != .device, remote.reachesMacs, !remote.sessions.isEmpty || hasSeveralMacs {
                Section {
                    Button("Select Chats", systemImage: "checkmark.circle") {
                        withAnimation(Motion.snappy) { inbox.beginSelecting() }
                    }
                }
            }
            macSection
            workSection
            accountSection
        } label: {
            label
        }
        .menuOrder(.fixed)
        .buttonStyle(.plain)
        .simultaneousGesture(TapGesture().onEnded { Haptics.tap() })
        .accessibilityLabel("Chats: \(title)")
        .accessibilityValue(subtitle ?? "")
        .accessibilityHint("Choose which chats show, and your Mac and account options")
    }

    // MARK: Label

    private var title: String {
        switch scope {
        case .device: "This \(Device.kind)"
        case .allMacs: "All Macs"
        case .mac: remote.reachesMacs ? remote.host?.name ?? "Your Mac" : "Your Mac"
        }
    }

    /// Said only when it matters: the project shown, Needs-you-only, or a Mac that isn't simply online.
    private var subtitle: String? {
        guard scope != .device, remote.reachesMacs else { return nil }
        if let projectID { return remote.project(projectID)?.name ?? model.dockPins.projectName(projectID) }
        if inbox.needsYouOnly { return "Needs you only" }
        if let host = remote.host, host.state == .online, !host.isLocal, remote.unreachableReason == nil,
           remote.feedState != .reconnecting {
            return nil
        }
        return MacHome.statusLine(remote)
    }

    private var label: some View {
        VStack(spacing: 0) {
            HStack(spacing: 5) {
                Text(title)
                    .font(AuxFont.headline)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(palette.inkSecondary)
            }
            if let subtitle {
                ViewThatFits(in: .horizontal) {
                    Text(subtitle).fixedSize()
                    if projectID == nil, !inbox.needsYouOnly, remote.host?.state == .offline, !remote.checkingConnection {
                        Text(MacHome.statusLine(remote, compact: true)).fixedSize()
                        Text("Offline")
                    } else {
                        Text(subtitle)
                    }
                }
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 16)
        .frame(minHeight: 44)
        .glassEffect(.clear.interactive(), in: .capsule)
        .contentShape(.capsule)
        // It sits between two header buttons; past this size it would push them off the screen.
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }

    static func stateSymbol(_ mac: RemoteHost) -> String {
        if mac.isLocal { return "wifi" }
        return switch mac.state {
        case .online: "macbook"
        case .offline: "wifi.slash"
        case .disabled: "circle.slash"
        }
    }

    // MARK: Sections

    @ViewBuilder
    private var macSection: some View {
        if remote.reachesMacs, let host = remote.host {
            Section(hasSeveralMacs ? host.name : "") {
                Button("Rename “\(host.name)”…", systemImage: "pencil") { onMac { inbox.renamingMac = host } }
                if host.isLocal {
                    Button("Forget This Mac…", systemImage: "minus.circle", role: .destructive) { onMac { inbox.forgettingMac = host } }
                }
                if !remote.isDemo, !remote.needsPairing {
                    Button("Pair Private Connection", systemImage: "lock.shield") { onMac { remote.pairingShown = true } }
                }
                Button("Refresh", systemImage: "arrow.clockwise") {
                    Task {
                        await remote.refresh(recheckPairing: true)
                        await remote.refreshSidebarChats()
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var workSection: some View {
        Section {
            if remote.isReady {
                Button("New Project…", systemImage: "folder.badge.plus") { onMac { inbox.showsNewProject = true } }
                Button("Fast Actions…", systemImage: "bolt.horizontal") { model.sheet = .playbooks }
                if let openWorktreeCockpit {
                    Button("Worktree Cockpit", systemImage: "rectangle.split.2x1") { onMac { openWorktreeCockpit() } }
                }
                if model.swarm.hasSwarms {
                    Button("Swarms…", systemImage: "person.3") { model.openSwarms() }
                }
            }
            if remote.reachesMacs, !remote.isDemo {
                Button("Add a Mac…", systemImage: "plus") { onMac { inbox.addingMac = true } }
            }
            if model.isPaired {
                Button("Aux Link (Developer)", systemImage: "point.3.connected.trianglepath.dotted") { model.sheet = .macLink }
            }
        }
    }

    @ViewBuilder
    private var accountSection: some View {
        Section(accountTitle) {
            if remote.isDemo {
                Button("Connect Your Mac…", systemImage: "macbook.and.iphone") { connectYourMac() }
                Button("Close Sample Mac", systemImage: "xmark.circle") { Task { await remote.signOut() } }
            } else if !remote.isSignedIn {
                Button("Sign In to Aux…", systemImage: "person.crop.circle") { onMac { remote.signInShown = true } }
            } else {
                Button("Sign Out", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) { onMac { inbox.confirmsSignOut = true } }
                Button("Delete Aux Account…", systemImage: "person.crop.circle.badge.xmark", role: .destructive) {
                    onMac { inbox.confirmsDeleteAccount = true }
                }
            }
        }
    }

    /// Who's signed in, and how this device reaches the Mac right now.
    private var accountTitle: String {
        if remote.isDemo { return "Sample Mac with made-up chats" }
        if remote.isSignedIn, let email = remote.user?.email { return remote.isReady ? "\(email) · \(remote.protection.label)" : email }
        if remote.reachesMacs { return remote.isReady ? "Not signed in · \(remote.protection.label)" : "Not signed in" }
        return ""
    }

    // MARK: Actions

    private func select(_ next: InboxScope) {
        Haptics.tick()
        switch next {
        case .device:
            model.settings.chatsOn = .phone
            if projectID != nil { model.go(to: .code) }
        case .allMacs:
            model.settings.chatsOn = .mac
            inbox.allMacs = true
            if projectID != nil { model.go(to: .code) }
        case .mac(let id):
            model.settings.chatsOn = .mac
            inbox.allMacs = false
            if !id.isEmpty, remote.selectedHostID != id { remote.selectedHostID = id }
        }
    }

    /// The Mac's sheets show over its chats, so an action picked while this device's chats show goes to the Mac's first.
    private func onMac(_ action: () -> Void) {
        if model.settings.chatsOn == .phone { model.settings.chatsOn = .mac }
        action()
    }

    private func connectYourMac() {
        Task {
            await remote.signOut()
            if remote.reachesMacs { remote.signInShown = true }
        }
    }
}

/// Code's project filter: the Mac's projects with how many chats each has open, the latest first, then New Project and
/// Needs-you-only. A project picked shows its chats alone; its pin and path are here too.
struct InboxFilterMenu: View {
    var projectID: String?

    @Environment(AppModel.self) private var model
    @Environment(InboxState.self) private var inbox
    @Environment(\.palette) private var palette
    @State private var restoring = false
    @AppStorage(InboxState.groupByDayKey) private var groupByDay = true

    private var remote: RemoteStore { model.remote }
    private var isFiltered: Bool { projectID != nil || inbox.needsYouOnly }

    var body: some View {
        let counts = remote.openChatCounts()
        let open = remote.sortedProjects.filter { !$0.archived }
        let recent = Array(open.sorted { ($0.lastActiveAt ?? .distantPast) > ($1.lastActiveAt ?? .distantPast) }.prefix(5))
        let rest = open.filter { project in !recent.contains { $0.id == project.id } }
        let archived = remote.sortedProjects.filter(\.archived)
        Menu {
            Section {
                Toggle(isOn: Binding(get: { inbox.needsYouOnly }, set: { on in
                    Haptics.tick()
                    withAnimation(Motion.snappy) { inbox.needsYouOnly = on }
                })) {
                    Label("Needs You Only", systemImage: "hand.raised")
                }
                Toggle(isOn: $groupByDay) {
                    Label("Group Recent by Day", systemImage: "calendar")
                }
            }
            Section(remote.hosts.count > 1 ? "Projects on \(remote.host?.name ?? "this Mac")" : "Projects") {
                Button { pick(nil) } label: {
                    Label("All Projects", systemImage: projectID == nil ? "checkmark" : "square.grid.2x2")
                }
                ForEach(recent) { project in projectButton(project, count: counts[project.id] ?? 0) }
                if !rest.isEmpty {
                    Menu("More Projects", systemImage: "folder") {
                        ForEach(rest.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }) { project in
                            projectButton(project, count: counts[project.id] ?? 0)
                        }
                    }
                }
                if !archived.isEmpty {
                    Menu("Archived Projects", systemImage: "archivebox") {
                        ForEach(archived) { project in projectButton(project, count: counts[project.id] ?? 0) }
                    }
                }
                if remote.isReady {
                    Button("New Project…", systemImage: "folder.badge.plus") { inbox.showsNewProject = true }
                }
            }
            if let projectID { projectSection(projectID) }
        } label: {
            Image(systemName: "line.3.horizontal.decrease")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(isFiltered ? (palette.isDark ? Brand.night : Brand.paper) : palette.ink)
                .frame(width: 44, height: 44)
                .background { if isFiltered { Circle().fill(palette.ink) } }
                .glassEffect(.clear.interactive(), in: .circle)
                .contentShape(.circle)
        }
        .menuOrder(.fixed)
        .pointerHighlight(in: .circle)
        .simultaneousGesture(TapGesture().onEnded { Haptics.tap() })
        .accessibilityLabel("Filter chats")
        .accessibilityValue([remote.project(projectID)?.name, inbox.needsYouOnly ? "Needs you only" : nil].compactMap { $0 }.joined(separator: ", "))
    }

    private func projectButton(_ project: RemoteProject, count: Int) -> some View {
        // A menu shows a second Text as the item's subtitle only when the texts sit directly in the label.
        Button { pick(project.id) } label: {
            Text(project.name)
            Text(count == 0 ? "No open chats" : count == 1 ? "1 open chat" : "\(count) open chats")
            Image(systemName: project.id == projectID ? "checkmark" : "folder")
        }
    }

    @ViewBuilder
    private func projectSection(_ id: String) -> some View {
        let name = remote.project(id)?.name ?? model.dockPins.projectName(id) ?? "Project"
        let pin = DockPin.project(id: id, name: name, host: remote.selectedHostID)
        Section(name) {
            Button("Browse Files", systemImage: "folder") {
                model.sheet = .code(.projectFiles(projectID: id, path: nil, line: nil))
            }
            Button(model.isPinned(pin) ? "Unpin from Dock" : "Pin to Dock", systemImage: model.isPinned(pin) ? "pin.slash" : "pin") {
                Haptics.tick()
                withAnimation(PinArrival.layout) { model.togglePin(pin) }
            }
            if remote.project(id)?.archived == true {
                Button(restoring ? "Restoring…" : "Restore Project", systemImage: "arrow.uturn.backward") { restore(id) }
                    .disabled(restoring)
            }
            if let path = remote.project(id)?.workspacePath {
                Button("Copy Path", systemImage: "doc.on.doc") {
                    UIPasteboard.general.string = path
                    Haptics.success()
                    model.showToast("doc.on.doc", "Copied")
                }
            }
        }
    }

    private func pick(_ id: String?) {
        Haptics.tick()
        guard id != projectID else { return }
        model.go(to: id.map { .project(id: $0) } ?? .code)
    }

    private func restore(_ id: String) {
        guard let host = remote.host?.id, !restoring else { return }
        restoring = true
        Task {
            do {
                try await remote.restoreProject(id, host: host)
                Haptics.success()
                model.showToast("arrow.uturn.backward", "Project restored")
            } catch {
                model.showToast("exclamationmark.triangle", "Couldn’t restore Project")
            }
            restoring = false
        }
    }
}

/// The header while choosing chats: Done, how many are chosen, and Select All.
struct InboxSelectHeader: View {
    var titleShift: CGFloat = 0
    @Environment(InboxState.self) private var inbox
    @Environment(\.palette) private var palette

    var body: some View {
        let all = inbox.listed.map(\.id)
        let allChosen = !all.isEmpty && Set(all).isSubset(of: inbox.selection)
        HStack(spacing: 10) {
            capsule("Done") { withAnimation(Motion.snappy) { inbox.endSelecting() } }
            ShiftedCenter(shift: titleShift) {
                Text(inbox.selection.isEmpty ? "Select Chats" : inbox.selection.count == 1 ? "1 Selected" : "\(inbox.selection.count) Selected")
                    .font(AuxFont.headline)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .contentTransition(.numericText())
                    .accessibilityAddTraits(.isHeader)
            }
            capsule(allChosen ? "Deselect All" : "Select All") {
                Haptics.tick()
                inbox.selection = allChosen ? [] : Set(all)
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }

    private func capsule(_ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(AuxFont.row)
                .foregroundStyle(palette.ink)
                .lineLimit(1)
                .padding(.horizontal, 16)
                .frame(minHeight: 44)
                .glassEffect(.clear.interactive(), in: .capsule)
                .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .pointerHighlight(in: .capsule)
    }
}
