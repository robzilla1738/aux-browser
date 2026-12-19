import AuxRemote
import Foundation

/// The screens the dock moves between. Code and Browse are always on the dock; the rest live in
/// More and can be pinned beside them.
enum Screen: Hashable, Codable {
    /// Every chat with the agent, on your Mac or this device: what needs you, what's working, and the rest by day.
    case code
    /// This Space's tabs.
    case browse
    /// Everything else, to open or pin.
    case more
    /// One of the Mac's projects: its chats, and new chats in it.
    case project(id: String)
}

/// Something in More that isn't a screen of its own: it opens a sheet or starts something.
enum Tool: String, Codable, CaseIterable, Identifiable {
    case macTabs, playbooks, swarm, routines, widgets, bookmarks, history, extensions, privateTab, speak, settings

    var id: String { rawValue }

    var title: String {
        switch self {
        case .macTabs: "Mac Tabs"
        case .playbooks: "Fast Actions"
        case .swarm: "Swarms"
        case .widgets: "Widgets"
        case .routines: "Routines"
        case .bookmarks: "Bookmarks"
        case .history: "History"
        case .extensions: "Extensions"
        case .privateTab: "Private Tab"
        case .speak: "Say It"
        case .settings: "Settings"
        }
    }

    var symbol: String {
        switch self {
        case .macTabs: "macbook"
        case .playbooks: "bolt.horizontal"
        case .swarm: "person.3"
        case .widgets: "rectangle.3.group"
        case .routines: "clock.badge.checkmark"
        case .bookmarks: "book"
        case .history: "clock.arrow.circlepath"
        case .extensions: "puzzlepiece.extension"
        case .privateTab: "eye.slash"
        case .speak: "waveform"
        case .settings: "gearshape"
        }
    }
}

/// An item pinned to the dock, between Browse and More.
enum DockPin: Hashable, Codable, Identifiable {
    case tool(Tool)
    /// A Mac project, with its name when pinned so the dock can label it while the Mac is away, and the Mac it's on:
    /// an account can have several, and a project belongs to one.
    case project(id: String, name: String, host: String?)

    var id: String {
        switch self {
        case .tool(let tool): "tool:\(tool.rawValue)"
        case .project(let id, _, let host): "project:\(host.map { "\($0):" } ?? "")\(id)"
        }
    }

    var title: String {
        switch self {
        case .tool(let tool): tool.title
        case .project(_, let name, _): name
        }
    }

    static let defaults: [DockPin] = []

    /// The same tool, or the same project on the same Mac. A project pinned before pins knew their Mac matches it on any.
    func isSame(as other: DockPin) -> Bool {
        switch (self, other) {
        case (.project(let a, _, let hostA), .project(let b, _, let hostB)):
            a == b && (hostA == nil || hostB == nil || hostA == hostB)
        default:
            id == other.id
        }
    }
}

/// A chat shown full screen inside the workspace rather than in a sheet.
struct ChatRoute: Hashable, Identifiable {
    var id = UUID()
    var chatID: String?
    var prompt: String?
}

/// Something the keyboard asks of the workspace, which carries it out: only it knows whether the sidebar is a drawer
/// or a column just now, and whether the drawer is open.
struct WorkspaceRequest: Equatable {
    enum Kind {
        /// Show the sidebar, or hide it.
        case toggleSidebar
        /// Show the sidebar with its search field ready to type in.
        case searchChats
        /// Escape: close the drawer if it's open, otherwise the chat.
        case back
    }

    var id = UUID()
    var kind: Kind
}

extension AppModel {
    /// The pins the dock and sidebar show. A pinned Swarms waits unseen while the Mac has no swarm (on another Mac, say).
    var dockPins: [DockPin] { swarm.hasSwarms ? settings.dockPins : settings.dockPins.filter { $0 != .tool(.swarm) } }

    /// Whether More offers a tool now: the Mac's only while a Mac is reachable, and Swarms once the Mac has a swarm.
    func offers(_ tool: Tool) -> Bool {
        switch tool {
        case .macTabs, .playbooks: remote.reachesMacs
        case .swarm: remote.reachesMacs && swarm.hasSwarms
        default: true
        }
    }

    func isPinned(_ pin: DockPin) -> Bool { settings.dockPins.contains { $0.isSame(as: pin) } }

    func togglePin(_ pin: DockPin) {
        if isPinned(pin) {
            settings.dockPins.removeAll { $0.isSame(as: pin) }
        } else if dockPins.count >= Dock.maxPins {
            Haptics.error()
            showToast("pin", "The dock is full. Unpin something first.")
        } else {
            settings.dockPins.append(pin)
        }
    }

    /// Keeps a pinned project's name current with the Mac's.
    func refreshPinnedProjectNames(_ projects: [RemoteProject]) {
        let renamed = settings.dockPins.map { pin -> DockPin in
            guard case .project(let id, let name, let host) = pin, host == nil || host == remote.selectedHostID,
                  let project = projects.first(where: { $0.id == id }), project.name != name else { return pin }
            return .project(id: id, name: project.name, host: host ?? remote.selectedHostID)
        }
        if renamed != settings.dockPins { settings.dockPins = renamed }
    }

    /// The account's chosen Mac changed: its chat and a project of the old Mac's give way to the new Mac's chats.
    func macChanged() {
        agent.macChanged()
        if case .project = settings.screen { settings.screen = .code }
    }

    /// A pin for one of the current Mac's projects.
    func pin(for project: RemoteProject) -> DockPin {
        .project(id: project.id, name: project.name, host: remote.selectedHostID)
    }

    /// Opens a project, on the Mac it belongs to.
    func openProject(_ id: String, host: String? = nil) {
        if let host, host != remote.selectedHostID, remote.hosts.contains(where: { $0.id == host }) {
            remote.selectedHostID = host
        }
        go(to: .project(id: id))
    }

    /// Moves to a screen from anywhere: closes the browser, any sheet and an open chat first.
    func go(to screen: Screen) {
        clearPendingSheetAfterBrowser()
        clearActiveSharedAsk()
        sheet = nil
        if presentedTabID != nil { hideBrowser() }
        if search != nil { endSearch() }
        chatRoute = nil
        if settings.screen != screen { settings.screen = screen }
    }

    /// Opens a chat. Over the browser it comes up as a sheet so the page stays where it is;
    /// everywhere else it takes the whole screen, with Back to where you were.
    func showChat(chatID: String? = nil, prompt: String? = nil) {
        if presentedTabID != nil {
            sheet = .agent(chatID: chatID, prompt: prompt)
            return
        }
        sheet = nil
        if search != nil { endSearch() }
        if let route = chatRoute, route.chatID == chatID, prompt == nil { return }
        chatRoute = ChatRoute(chatID: chatID, prompt: prompt)
    }

    /// Whether a chat is on screen, as a sheet or full screen.
    var chatIsOpen: Bool {
        if case .agent = sheet { return true }
        return chatRoute != nil
    }

    /// The chat on screen, by the ID its list knows it by, so the sidebar can mark its row.
    var openChatID: String? { chatIsOpen ? agent.chatID : nil }

    /// Whether a chat is what the keyboard would close: the sheet over a page, or the full-screen chat with nothing
    /// over it.
    var chatIsInFront: Bool {
        guard hasCompletedOnboarding else { return false }
        if case .agent = sheet { return true }
        return chatRoute != nil && workspaceIsInFront
    }

    /// Whether the workspace is what you're looking at: set up, with no page, sheet or search over it.
    var workspaceIsInFront: Bool {
        hasCompletedOnboarding && presentedTabID == nil && sheet == nil && search == nil
    }

    /// Closes the chat in front, back to where it was opened from.
    func closeChat() {
        if case .agent = sheet { sheet = nil } else { chatRoute = nil }
    }

    /// Escape in a chat: a step back. Over a page that closes the chat; in the workspace the drawer may be open over
    /// the chat, and goes first.
    func backFromChat() {
        if case .agent = sheet { sheet = nil } else { workspaceRequest = WorkspaceRequest(kind: .back) }
    }

    /// A new chat where Code is set to, in the Project you're looking at if it belongs to that Mac or this device.
    func newChat() {
        Haptics.summon()
        if case .project(let id) = settings.screen {
            if remote.project(id)?.archived != true { remote.newChat.projectID = id }
            agent.newChat(target: .mac)
        } else if settings.chatsOn == .phone {
            agent.newChat(target: .phone)
            if let openID = UserDefaults.standard.string(forKey: PhoneChats.openProjectKey), localProject(openID) != nil {
                agent.phoneProjectID = openID
            }
        } else if remote.canPrepareChat {
            agent.newChat(target: .mac)
        } else {
            agent.newChat()
        }
        showChat()
    }

    func perform(_ tool: Tool) {
        Haptics.open()
        switch tool {
        case .macTabs: sheet = .macTabs
        case .playbooks: sheet = .playbooks
        case .swarm: sheet = .swarm(swarmID: nil)
        case .widgets: sheet = .widgets
        case .routines: sheet = .routines(focus: nil)
        case .bookmarks: sheet = .library(history: false)
        case .history: sheet = .library(history: true)
        case .extensions: sheet = .extensions
        case .privateTab: beginPrivateTab()
        case .speak: beginSearch(listen: true)
        case .settings: sheet = .settings
        }
    }
}

extension AppModel {
    /// Use a separate session so setup never consumes an existing composer draft.
    func setupOnMac(_ prompt: String) async {
        guard let owner = remote.spaceOwner, let host = remote.host, !remote.isDemo else { return }
        do {
            let session = try await askMac(prompt, account: owner.account, host: host, project: nil)
            guard remote.spaceOwner == owner else { return }
            if let session {
                await remote.openChat(session.id, host: owner.host, requiredAccount: owner.account)
            } else {
                showToast("clock", "Queued for \(host.name)")
            }
        } catch {
            guard remote.spaceOwner == owner else { return }
            showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }
}
