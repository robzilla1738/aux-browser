import AuxCore
import AuxRemote
import SwiftUI
import UIKit
import UserNotifications
import WidgetKit

/// The way to your Mac: an Aux account signed in from the Mac's pairing code with one Allow there (or a code
/// confirmed on an older Mac), the account's Macs, and their chats; and Macs paired with this device only, with no
/// account, on their own network. Everything goes through Aux Remote Control, the same calls the desktop's own
/// `aux` CLI uses.
@MainActor
@Observable
final class RemoteStore {
    enum FeedState { case polling, live, reconnecting }

    struct SidebarChatGroup: Identifiable {
        let host: RemoteHost
        let chats: [RemoteSession]
        var id: String { host.id }
    }

    struct SidebarRefreshKey: Equatable {
        let account: String
        let onlineHosts: [String]
    }

    struct FeedReconnect {
        private var attempt = 0
        mutating func reset() { attempt = 0 }

        mutating func delay(online: Bool, busy: Bool) -> Duration {
            let delays = online && busy ? [4, 8, 15] : [5, 10, 20, 40, 60]
            defer { attempt = min(attempt + 1, 4) }
            return .seconds(delays[min(attempt, delays.count - 1)])
        }
    }

    enum SignIn: Equatable {
        case idle
        case requesting
        case waiting(RemoteSignInRequest)
        /// Signed in; pairing with the Mac whose code this device scanned.
        case pairing
        case failed(String)
    }

    /// What a new chat on the Mac starts with. A nil model means the Mac's own default.
    struct NewChat: Codable, Equatable, Sendable {
        var projectID: String?
        private(set) var model: RemoteModelSelection?
        private var modelProjectID: String
        private var modelHostID: String?
        /// The project’s model when the new chat leaves model choice to the Mac.
        private var projectDefault: RemoteModelSelection?
        var access: RemotePermissionMode = .auto
        /// A Mac chat can start in plan mode on any engine.
        var planMode = false
        /// Optional APFS worktree branch when starting a coding chat (`nil` = current branch, `""` = auto-named worktree).
        var worktreeBranch: String? = nil
        /// Optional base branch for the new worktree (`nil` = repository default/current).
        var worktreeBase: String? = nil

        init(projectID: String? = nil, model: RemoteModelSelection? = nil, access: RemotePermissionMode = .auto,
             planMode: Bool = false, worktreeBranch: String? = nil, worktreeBase: String? = nil) {
            self.projectID = projectID
            self.model = model
            modelProjectID = projectID ?? ""
            self.access = access
            self.planMode = planMode
            self.worktreeBranch = worktreeBranch
            self.worktreeBase = worktreeBase
        }

        /// Tolerates missing keys so a new choice never resets the others.
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            projectID = try c.decodeIfPresent(String.self, forKey: .projectID)
            model = try? c.decodeIfPresent(RemoteModelSelection.self, forKey: .model)
            modelProjectID = try c.decodeIfPresent(String.self, forKey: .modelProjectID) ?? projectID ?? ""
            modelHostID = try c.decodeIfPresent(String.self, forKey: .modelHostID)
            projectDefault = try? c.decodeIfPresent(RemoteModelSelection.self, forKey: .projectDefault)
            access = (try? c.decodeIfPresent(RemotePermissionMode.self, forKey: .access)) ?? .auto
            planMode = try c.decodeIfPresent(Bool.self, forKey: .planMode) ?? false
            worktreeBranch = try c.decodeIfPresent(String.self, forKey: .worktreeBranch)
            worktreeBase = try c.decodeIfPresent(String.self, forKey: .worktreeBase)
        }

        var wantsWorktree: Bool { projectID != nil && worktreeBranch != nil }

        static func worktreeBranchName(requested: String?, prompt: String, fallbackID: String = UUID().uuidString) -> String {
            let trimmed = requested?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !trimmed.isEmpty { return trimmed }
            let words = prompt
                .lowercased()
                .components(separatedBy: CharacterSet.alphanumerics.inverted)
                .filter { !$0.isEmpty }
                .prefix(5)
                .joined(separator: "-")
            let slug = String(words.prefix(36)).trimmingCharacters(in: CharacterSet(charactersIn: "-"))
            if !slug.isEmpty { return "aux/\(slug)" }
            return "aux/task-\(String(fallbackID.prefix(6)).lowercased())"
        }

        mutating func chooseModel(_ selection: RemoteModelSelection?, host: String? = nil) {
            model = selection
            modelProjectID = projectID ?? ""
            modelHostID = host
        }

        func request(using policy: RemoteProject.ModelPolicy?, host: String?, models: [RemoteModel] = []) -> Self {
            var choice = self
            if let preferred = policy?.preferred, let model = models.first(where: { $0.matches(preferred) }) {
                // Project policy supplies an identity. Mac admission chooses that model's first supported effort.
                let level = model.thinkingLevels.contains(preferred.thinkingLevel) ? preferred.thinkingLevel : model.thinkingLevels.first
                choice.projectDefault = model.selection(thinkingLevel: level)
            } else {
                choice.projectDefault = policy?.preferred
            }
            if let policy, policy.hasRules, let model,
               modelProjectID != (projectID ?? "") || (modelHostID != nil && modelHostID != host) || !policy.allows(model.provider) {
                choice.model = nil
            }
            if let selection = choice.model, let model = models.first(where: { $0.matches(selection) }) {
                choice.model = model.selection(thinkingLevel: selection.thinkingLevel, fast: selection.fastMode)
            }
            return choice
        }

        var resolvedModel: RemoteModelSelection? { model ?? projectDefault }
    }

    private(set) var user: RemoteUser? {
        didSet {
            guard user?.id != oldValue?.id else { return }
            deletedChatsByHost = [:]
            sidebarChatsByHost = [:]
            catalogsByHost = [:]
            activitySessions = [:]
            activityRequests = [:]
            sessions = []
            resetSecondaryChatLists()
            if user != nil {
                outbox.recoverOnlineHosts(hosts)
                ensureOutboxRunning()
            }
        }
    }
    private(set) var signIn: SignIn = .idle
    /// Signing in with an email and code, for a Mac whose pairing code doesn't carry its account, instead of Connect your Mac.
    var signsInByEmail = false
    /// The pairing code scanned while signed out. This device pairs with it as soon as the sign-in goes through.
    private(set) var invitation: RemotePairingInvitation?
    /// Why pairing right after the sign-in didn't go through. Pair This Mac is the way on.
    private(set) var pairingProblem: String?
    private(set) var hosts: [RemoteHost] = [] {
        didSet { if hosts != oldValue { outbox.hostsChanged(from: oldValue, to: hosts) } }
    }
    /// The Macs paired with this device only, without an Aux account. They're listed after the account's, signed in or not.
    private(set) var localMacs: [RemoteHost] = []
    /// Pairing with a Mac only, with no sign-in, is under way or just failed.
    private(set) var localPairing: LocalPairing?
    enum LocalPairing: Equatable {
        case pairing(String)
        case failed(String)
    }
    /// The Mac's chats as last listed. The lists screens show are sorted once per change (`arrange`), not on every read.
    private(set) var sessions: [RemoteSession] = [] { didSet { arrange() } }
    /// Each other online Mac's chats as last read, by Mac; the Code inbox and the sidebar list them beside this Mac's.
    private(set) var sidebarChatsByHost: [String: [RemoteSession]] = [:]
    private struct CatalogSnapshot {
        var projects: [RemoteProject]
        let models: [RemoteModel]
        let features: Set<RemoteFeature>
        let missing: CatalogFields
        let loadedAt: Date?
    }
    private var catalogsByHost: [String: CatalogSnapshot] = [:]
    /// Followed chats offscreen, including child chats outside the Mac's root list.
    private var activitySessions: [AgentLiveActivities.Destination: RemoteSession] = [:]
    @ObservationIgnored private var activityRequests: [String: UUID] = [:]
    /// Chats waiting on you, pinned, and the rest, newest first; a sub-agent's chat shows under its parent instead.
    private(set) var needsYou: [RemoteSession] = []
    private(set) var pinned: [RemoteSession] = []
    private(set) var recent: [RemoteSession] = []
    private(set) var working: [RemoteSession] = []
    private(set) var settledSessions: [RemoteSession] = []
    private(set) var snoozedSessions: [RemoteSession] = []
    private(set) var groupedSessions: [(id: String, name: String, sessions: [RemoteSession])] = []
    private(set) var ungroupedRecent: [RemoteSession] = []
    private(set) var lifecycle: RemoteLifecycleSnapshot?
    private(set) var sshInventory = RemoteSshInventory()
    private(set) var compiledPlaybooks: [RemoteCompiledPlaybook] = []
    private(set) var activePlaybookProgress: [String: RemotePlaybookRunProgress] = [:]
    private(set) var handoffTargets: [RemoteHandoffTarget] = []
    private(set) var routeStatus: RemoteRouteStatus?
    private(set) var tailscaleStatus: RemoteTailscaleStatus?
    private(set) var projects: [RemoteProject] = []
    private(set) var models: [RemoteModel] = []
    /// What the Mac on screen offers beyond the base protocol; the screens ask for those things only then.
    private(set) var features: Set<RemoteFeature> = []
    /// False until the first look at the account's Macs, so screens don't flash "no Mac".
    private(set) var hasLoaded = false
    /// A remembered Mac has no current reachability verdict until its first listing finishes. This affects
    /// presentation only. Cached rows stay usable and live work still requires a reachable Mac.
    private var checkingRestoredHost: String?
    var checkingConnection: Bool {
        guard let host, host.state == .offline, !needsPairing else { return false }
        return checkingRestoredHost == host.id
    }
    private var listedChatHost: String?
    private var chatListDates: [String: Date] = [:]
    var chatListDate: Date? { host.flatMap { chatListDates[$0.id] } }
    var hasLoadedChats: Bool { host.map { listedChatHost == $0.id } ?? false }
    private(set) var isRefreshing = false
    private(set) var feedState: FeedState = .polling
    private(set) var protection: RemoteProtection = .standardRelay
    /// Why the last refresh failed, in words for the person.
    private(set) var problem: String?
    /// A fallback host can change during discovery without a write to selectedHostID.
    /// Only expose the snapshot captured for this account and Mac.
    private var publishedTabs: MacSpaceInventory?
    var spaceOwner: MacSpaceOwner? {
        guard let account, let host else { return nil }
        return MacSpaceOwner(account: account, host: host.id)
    }
    var macInventory: MacSpaceInventory? {
        guard let publishedTabs, publishedTabs.owner == spaceOwner, !needsPairing else { return nil }
        return publishedTabs
    }
    var macSpaces: [RemoteMacSpace] { macInventory?.spaces ?? [] }

    func migrateLegacySpaces() async {
        guard !isDemo, let app, app.stateRecovery == nil else { return }
        let owners = await tabsCache.uniqueOwners()
        guard !isDemo else { return }
        app.migrateLegacySpaces(owners)
    }

    /// The Mac's bookmarks, grouped by Space, persisted locally so they remain available offline.
    private(set) var macBookmarkSpaces: [RemoteBookmarkSpace] = []
    private(set) var macBookmarksCanWrite = false
    private(set) var macBookmarksSyncedAt: Date?
    private(set) var macBookmarksLoading = false
    private(set) var macBookmarksProblem: String?
    /// False once the Mac turns down bookmark sync: its Aux is older than Spaces export.
    private(set) var macOffersBookmarks = true
    private var demoAgentInstructions = RemoteAgentInstructions()
    private var demoPlaybooks = RemoteDemo.playbooks
    private(set) var loadedMacTabs = false
    private(set) var macTabsSyncedAt: Date?
    private(set) var macTabsProblem: String?
    private(set) var macRoutines: [RemoteRoutine] = []
    private(set) var skills: [RemoteSkill] = []
    /// False once the Mac turns down its tabs and routines: its Aux is from before the phone could ask.
    private(set) var macOffersExtras = true
    /// Aux took this device's push token and can deliver the Mac's alerts, so the app doesn't post its own as well.
    private(set) var alertsFromMac = false
    /// The Mac that turned this phone away until it pairs: never paired, or the Mac dropped the pairing it had.
    private(set) var pairingRequiredHostID: String? {
        didSet { if pairingRequiredHostID == nil { asksToPair = false } }
    }
    /// The Mac's screen has yet to open pairing for this refusal. It opens it once; after that the screen's own
    /// Pair This Mac button is the way in.
    private(set) var asksToPair = false
    /// Pairing is on screen, from the Mac menu or because the Mac asked for it.
    var pairingShown = false
    /// Signing in is on screen over the Macs paired with this device only.
    var signInShown = false

    var selectedHostID: String? {
        didSet {
            guard selectedHostID != oldValue else { return }
            UserDefaults.standard.set(selectedHostID, forKey: Keys.host)
            generation += 1
            refreshTask?.task.cancel()
            for index in hosts.indices where hosts[index].sealedReachable { hosts[index].sealedReachable = false }
            if oldValue != nil {
                // A project belongs to one Mac; the next new chat picks from this one's.
                newChat.projectID = nil
                app?.macChanged()
            }
            sessionEvents?.close()
            feedRetry?.cancel()
            recoveryTask?.cancel()
            recoveryTask = nil
            stopEventTick()
            feedState = .polling
            protection = .standardRelay
            pairingRequiredHostID = nil
            sessions = host.flatMap { sidebarChatsByHost[$0.id] } ?? []
            switchCatalog(from: activeCatalogHostID ?? oldValue, to: host?.id)
            clearExtras()
            if !isDemo, let account, let nextHost = host?.id {
                let gen = generation
                Task {
                    await restoreChatPreviews(account: account, host: nextHost, generation: gen)
                    await restoreCachedCatalog(account: account, host: nextHost, generation: gen)
                    await restoreCachedBookmarks(account: account, host: nextHost, generation: gen)
                    await restoreCachedMacTabs(account: account, host: nextHost, generation: gen)
                }
            }
            Task { await refresh() }
        }
    }

    var newChat: NewChat {
        didSet { UserDefaults.standard.set(try? JSONEncoder().encode(newChat), forKey: Keys.newChat) }
    }

    private(set) var outbox: RemoteOutbox
    @ObservationIgnored private var outboxTask: Task<Void, Never>?
    @ObservationIgnored private var outboxTaskID: UUID?
    @ObservationIgnored private var outboxActive = false
    @ObservationIgnored private let pathMonitor = RemoteNetworkPathMonitor()
    @ObservationIgnored private var needsForegroundRecovery = false
    @ObservationIgnored private var inactiveSince: ContinuousClock.Instant?
    @ObservationIgnored private var recoveryTask: Task<Void, Never>?
    @ObservationIgnored private var lastQuotaWidgetSync: Date?
    @ObservationIgnored let client: RemoteControl
    @ObservationIgnored private weak var app: AppModel?
    @ObservationIgnored private var signInTask: Task<Void, Never>?
    @ObservationIgnored private var localPairingTask: Task<String?, Never>?
    @ObservationIgnored private var localPairingToken: UUID?
    private struct Refresh {
        let id = UUID()
        let generation: Int
        let task: Task<Void, Never>
    }
    @ObservationIgnored private var refreshTask: Refresh?
    /// What the phone last saw of its Macs, which it draws before they answer.
    @ObservationIgnored let cache: MacCache
    @ObservationIgnored private let bookmarksCache: MacBookmarksCache
    @ObservationIgnored private let tabsCache: MacTabsCache
    @ObservationIgnored private var tabsRefresh: Refresh?
    @ObservationIgnored private var bookmarksRefresh: Refresh?
    @ObservationIgnored private var pairingWatch: Task<Void, Never>?
    @ObservationIgnored private var eventRefreshTask: Task<Void, Never>?
    @ObservationIgnored private var eventRefreshPending = false
    /// Listed chats' newest records from the event stream, folded into the list on the tick, by chat.
    // A delayed list or feed row cannot undo a confirmed deletion. The account
    // owns this map, just like its per-host sidebar, and archive/Undo never enter it.
    @ObservationIgnored private var deletedChatsByHost: [String: Set<String>] = [:]
    @ObservationIgnored private var pendingRecords: [String: RemoteSession] = [:]
    /// Each chat's transcript revision as its records last said; a change means the Mac rewound or cleared it.
    @ObservationIgnored private var transcriptRevisions: [String: Int] = [:]
    @ObservationIgnored private var sessionEvents: RemoteSessionEvents?
    @ObservationIgnored private var feedRetry: Task<Void, Never>?
    /// The pause between refreshes of the other Macs' chats, cut short when the sidebar comes up.
    @ObservationIgnored private var otherMacsPause: Task<Void, Never>?
    /// A refresh of the other Macs was asked for while one ran; the loop goes again instead of pausing.
    @ObservationIgnored private var otherMacsDue = false
    /// How many sidebars are on screen (the iPad's column and the drawer can overlap as one replaces the other). While
    /// any is, the other Macs' chats are kept fresher and the account's Macs looked up again.
    @ObservationIgnored private var sidebarsShown = 0
    private var sidebarShown: Bool { sidebarsShown > 0 }

    /// A sidebar came on screen or left it.
    func sidebar(shown: Bool) {
        sidebarsShown = max(0, sidebarsShown + (shown ? 1 : -1))
        if shown, sidebarsShown == 1 { refreshOtherMacsSoon() }
    }
    private struct CatalogFields: OptionSet {
        let rawValue: Int
        static let projects = Self(rawValue: 1 << 0)
        static let models = Self(rawValue: 1 << 1)
        static let features = Self(rawValue: 1 << 2)
        static let all: Self = [.projects, .models, .features]
    }
    @ObservationIgnored private var catalogMissing: CatalogFields = .all
    @ObservationIgnored private var activeCatalogHostID: String?
    @ObservationIgnored private var catalogLoadedAt: Date?
    @ObservationIgnored private var catalogTask: Task<Void, Never>?
    @ObservationIgnored private var catalogRequest: UUID?
    @ObservationIgnored private var catalogSuspended = false
    @ObservationIgnored private var catalogWaiting = false
    @ObservationIgnored private let catalogSleep: @Sendable (Duration) async throws -> Void
    @ObservationIgnored private var starting: Task<Void, Never>?
    /// The first screen has what it shows from this device, so the launch screen can go: the Mac's chats as last seen,
    /// or nothing to wait for.
    private(set) var hasRestored = false
    var launchReady: Bool { isDemo || hasRestored }
    /// The time iOS gives Aux in the background to keep its connections for a quick return, and when it began.
    @ObservationIgnored private var backgroundGrace: (task: UIBackgroundTaskIdentifier, end: Task<Void, Never>, since: ContinuousClock.Instant)?
    /// How long a Mac's connection stays open after Aux leaves the screen, for a glance at another app or the switcher.
    static let backgroundGraceLength: Duration = .seconds(25)
    /// Callers waiting for the account's Macs to be looked up, which the feed needs before it can open.
    @ObservationIgnored private var hostWaiters: [CheckedContinuation<Void, Never>] = []
    @ObservationIgnored private var pushRegistration: Task<Void, Never>?
    /// The push token Aux holds for this sign-in, so the same one isn't handed over on every return to the app.
    private struct PushSubscription: Equatable {
        var token: Data
        var kinds: Set<RemotePushKind>
        var preferences: RemotePushPreferences
    }
    @ObservationIgnored private var pushToken: Data?
    @ObservationIgnored private var registeredPush: PushSubscription?
    /// Confirm cards' screenshots for the Mac on screen. The cache lets the oldest go past its limit or when memory runs short.
    @ObservationIgnored private let files: NSCache<NSString, NSData> = {
        let cache = NSCache<NSString, NSData>()
        cache.totalCostLimit = 32 * 1024 * 1024
        return cache
    }()
    /// Bumped when the account changes, so a refresh that was in flight can't write the old one's
    /// Macs and chats back, or sign out the new one.
    @ObservationIgnored private var generation = 0 {
        didSet { pairingEvidenceFloor = .now; uncertainPairingHost = nil; checkingRestoredHost = nil }
    }
    @ObservationIgnored private var pairingEvidenceFloor: ContinuousClock.Instant = .now
    private(set) var uncertainPairingHost: String?
    /// Screenshots and UI checks: canned data, no network.
    @ObservationIgnored private(set) var isDemo = false
    /// The real Mac and new-chat choices, put back when the sample Mac closes.
    @ObservationIgnored private var beforeDemo: (host: String?, newChat: NewChat)?
    /// The sample Mac's running dev servers, by chat; Stop takes one away.
    @ObservationIgnored var demoDevServers: [String: [RemoteDevServer]] = [:]
    /// The sample Mac's chats as `sessions.get` would give them; its list holds only their rows, as a Mac's does.
    @ObservationIgnored private(set) var demoRecords: [String: RemoteSession] = [:]
    @ObservationIgnored private(set) var demoTranscripts: [String: [RemoteMessage]] = [:]
    @ObservationIgnored private var demoTurns: [String: Task<Void, Never>] = [:]

    private enum Keys {
        static let host = "remote.host"
        static let newChat = "remote.newChat"
        static let hostNames = "remote.hostNames"
        static let lastMacs = "remote.lastMacs"
        static let macTabSpaces = "remote.macTabSpaces"
    }

    nonisolated static let allMacTabSpacesChoice = "__all__"
    /// Persisted Mac Tabs Space picker choice per host ID (`allMacTabSpacesChoice` for explicit All, else Space ID).
    private var selectedMacTabSpaceByHost: [String: String] = UserDefaults.standard.dictionary(forKey: Keys.macTabSpaces) as? [String: String] ?? [:]

    func rememberedMacTabSpaceChoice(for hostID: String) -> String? {
        guard let account else { return nil }
        let key = MacSpaceOwner(account: account, host: hostID).key
        return selectedMacTabSpaceByHost[key] ?? selectedMacTabSpaceByHost[hostID]
    }

    func rememberMacTabSpaceChoice(_ spaceID: String?, for hostID: String) {
        guard let account else { return }
        let key = MacSpaceOwner(account: account, host: hostID).key
        let stored = spaceID ?? Self.allMacTabSpacesChoice
        guard selectedMacTabSpaceByHost[key] != stored else { return }
        selectedMacTabSpaceByHost[key] = stored
        if !isDemo {
            UserDefaults.standard.set(selectedMacTabSpaceByHost, forKey: Keys.macTabSpaces)
        }
    }

    private struct RememberedMacs: Codable {
        struct Mac: Codable {
            let id: String
            let name: String
            let enabled: Bool
            /// An older saved online bit is intentionally ignored. Presence expires on launch.
            var lastSeenAt: Date?
        }
        let account: String
        let macs: [Mac]
    }

    private func rememberMacs(for account: String) {
        let saved = RememberedMacs(account: account, macs: hosts.filter { !$0.isLocal }.map {
            .init(id: $0.id, name: $0.macName, enabled: $0.remoteControlEnabled, lastSeenAt: $0.lastSeenAt)
        })
        UserDefaults.standard.set(try? JSONEncoder().encode(saved), forKey: Keys.lastMacs)
    }

    private func rememberedMacs(for account: String) -> [RemoteHost] {
        guard let data = UserDefaults.standard.data(forKey: Keys.lastMacs),
              let saved = try? JSONDecoder().decode(RememberedMacs.self, from: data),
              saved.account == account else { return [] }
        return named(saved.macs.map {
            var host = RemoteHost(id: $0.id, deviceName: $0.name, remoteControlEnabled: $0.enabled, online: false, lastSeenAt: $0.lastSeenAt)
            host.awaitingConfirmation = true
            return host
        })
    }

    /// What the person calls each Mac on this device, by its id.
    private var hostNames: [String: String] = UserDefaults.standard.dictionary(forKey: Keys.hostNames) as? [String: String] ?? [:]

    /// The account's Macs, each under the person's name for it.
    private func named(_ hosts: [RemoteHost]) -> [RemoteHost] { hosts.map { $0.named(hostNames[$0.id]) } }

    /// Calls a Mac by another name on this device; a blank name, or the Mac's own, goes back to the Mac's.
    func rename(_ host: RemoteHost, to name: String) {
        let renamed = host.named(name)
        if let nickname = renamed.nickname { hostNames[host.id] = nickname } else { hostNames[host.id] = nil }
        UserDefaults.standard.set(hostNames, forKey: Keys.hostNames)
        withAnimation(Motion.snappy) {
            localMacs = named(localMacs)
            hosts = named(hosts)
        }
        Haptics.success()
    }

    /// The account's Macs as listed, then the ones paired with this device only.
    private func withLocalMacs(_ accountMacs: [RemoteHost]) -> [RemoteHost] {
        accountMacs.filter { !$0.isLocal } + localMacs
    }

    /// Reads the Macs paired with this device only from the Keychain, and lists them.
    private func loadLocalMacs() async {
        let paired = (try? await client.localPairedHosts()) ?? []
        let macs = named(paired.map { RemoteHost(id: $0.relayHostID, deviceName: $0.hostName, online: false) })
        guard macs != localMacs else { return }
        localMacs = macs
        if !isDemo { hosts = withLocalMacs(hosts) }
    }

    /// Pairs with the Mac a link names, that Mac only and with no sign-in, on its own network; then it's on screen.
    /// → why it couldn't, or nil.
    @discardableResult
    func pairLocally(_ invitation: RemotePairingInvitation) async -> String? {
        if case .pairing = localPairing { return nil }
        localPairingTask?.cancel()
        let token = UUID()
        localPairingToken = token
        withAnimation(Motion.snappy) { localPairing = .pairing(invitation.hostName) }
        let task = Task<String?, Never> {
            do {
                let id = try await client.pairLocalConnection(invitation, phoneName: UIDevice.current.name)
                try Task.checkCancellation()
                await loadLocalMacs()
                try Task.checkCancellation()
                guard localPairingToken == token else { return nil }
                Haptics.success()
                withAnimation(Motion.snappy) { localPairing = nil }
                signInShown = false
                hasLoaded = true
                if pairingRequiredHostID == id { pairingRequiredHostID = nil }
                if selectedHostID == id {
                    generation += 1
                    refreshTask?.task.cancel()
                    await refresh(recheckPairing: true)
                } else { selectedHostID = id }
                return nil
            } catch {
                guard localPairingToken == token else { return nil }
                let cancelled = error is CancellationError || Task.isCancelled
                if !cancelled { Haptics.error() }
                let message = cancelled ? nil : error.localizedDescription
                withAnimation(Motion.snappy) { localPairing = message.map(LocalPairing.failed) }
                return message
            }
        }
        localPairingTask = task
        let result = await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            task.cancel()
        }
        if localPairingToken == token {
            localPairingTask = nil
            localPairingToken = nil
        }
        return result
    }

    /// Cancels an in-flight local-only pairing attempt.
    func cancelLocalPairing() {
        localPairingToken = nil
        localPairingTask?.cancel()
        localPairingTask = nil
        if case .pairing = localPairing {
            withAnimation(Motion.snappy) { localPairing = nil }
        }
    }

    /// Forgets a Mac paired with this device only. The Mac keeps its side until it's removed there.
    func forgetLocalMac(_ host: RemoteHost) async {
        guard host.isLocal else { return }
        do { try await client.forgetLocalPairing(host.id) } catch {
            app?.showToast("exclamationmark.triangle", error.localizedDescription)
            return
        }
        Haptics.close()
        let wasCurrentHost = self.host?.id == host.id
        sidebarChatsByHost[host.id] = nil
        catalogsByHost[host.id] = nil
        Task {
            await cache.clear(host: host.id)
            await bookmarksCache.clear(host: host.id)
            await tabsCache.clear(host: host.id)
        }
        if let account { selectedMacTabSpaceByHost[MacSpaceOwner(account: account, host: host.id).key] = nil }
        selectedMacTabSpaceByHost[host.id] = nil
        if !isDemo {
            UserDefaults.standard.set(selectedMacTabSpaceByHost, forKey: Keys.macTabSpaces)
        }
        withAnimation(Motion.snappy) {
            localMacs.removeAll { $0.id == host.id }
            hosts.removeAll { $0.id == host.id }
        }
        if selectedHostID == host.id {
            selectedHostID = hosts.first?.id
        } else if wasCurrentHost {
            generation += 1
            sessionEvents?.close()
            feedRetry?.cancel()
            recoveryTask?.cancel()
            recoveryTask = nil
            stopEventTick()
            feedState = .polling
            protection = .standardRelay
            pairingRequiredHostID = nil
            sessions = self.host.flatMap { sidebarChatsByHost[$0.id] } ?? []
            switchCatalog(from: host.id, to: self.host?.id)
            clearExtras()
            if !isDemo, let account, let nextHost = self.host?.id {
                let gen = generation
                Task {
                    await restoreChatPreviews(account: account, host: nextHost, generation: gen)
                    await restoreCachedCatalog(account: account, host: nextHost, generation: gen)
                    await restoreCachedBookmarks(account: account, host: nextHost, generation: gen)
                    await restoreCachedMacTabs(account: account, host: nextHost, generation: gen)
                }
            }
            Task { await refresh() }
        }
    }

    /// A Mac's pairing code scanned or opened while signed in: that Mac comes on screen, ready to pair. → why it can't,
    /// or nil. A Mac on another Aux account isn't listed here; it says which account it's on.
    func addMac(_ url: URL) async -> String? {
        guard let invitation = try? RemotePairingInvitation(url: url) else { return RemoteSealError.invalidInvitation.localizedDescription }
        // A Mac that offers only a pairing with itself pairs that way, beside the account's Macs.
        guard let id = invitation.relayHostID else { return await pairLocally(invitation) }
        if !hosts.contains(where: { $0.id == id }) { await refresh() }
        guard hosts.contains(where: { $0.id == id }) else {
            if let email = invitation.email, let mine = user?.email, email.caseInsensitiveCompare(mine) != .orderedSame {
                return "\(invitation.hostName) is signed in to Aux as \(email). Sign it in as \(mine) to add it here."
            }
            return "\(invitation.hostName) isn’t on your Aux account yet. On it, turn on Remote Control in Aux › Settings › Developers, then scan again."
        }
        selectedHostID = id
        return nil
    }

    init(client: RemoteControl = RemoteControl(
             store: KeychainRemoteCredentialStore(service: AuxIdentity.namespace + ".remote"),
             pairStore: RemotePairStore(service: AuxIdentity.namespace + ".remote.sealed")
         ),
         bookmarksCache: MacBookmarksCache = MacBookmarksCache(),
         tabsCache: MacTabsCache = MacTabsCache(),
         outbox: RemoteOutbox = RemoteOutbox(),
         cache: MacCache = MacCache(),
         catalogSleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        self.client = client
        self.bookmarksCache = bookmarksCache
        self.tabsCache = tabsCache
        self.outbox = outbox
        self.cache = cache
        self.catalogSleep = catalogSleep
        let pickedHost = UserDefaults.standard.string(forKey: Keys.host)
        // Off the main actor, which is busy drawing the first frame until `start` runs.
        Task.detached(priority: .userInitiated) { await cache.prefetch(host: pickedHost) }
        selectedHostID = pickedHost
        newChat = UserDefaults.standard.data(forKey: Keys.newChat).flatMap { try? JSONDecoder().decode(NewChat.self, from: $0) } ?? NewChat()
        bindOutbox()
    }

    private func bindOutbox() {
        outbox.onWake = { [weak self] in self?.ensureOutboxRunning() }
    }

    func attach(to app: AppModel) {
        self.app = app
        pairingWatch?.cancel()
        pairingWatch = Task { [weak self, client] in
            for await notice in client.pairingNotices {
                guard let self, self.host?.id == notice.host else { continue }
                await self.refreshTask?.task.value
                self.receivePairingNotice(host: notice.host, account: notice.account, started: notice.started, confirmed: notice.confirmed)
            }
        }
    }

    /// Only a refusal from this selection, after its last successful connection, can change its pairing state.
    func receivePairingNotice(host id: String, account: String?, started: ContinuousClock.Instant, confirmed: Bool) {
        guard !isDemo, host?.id == id, account == user?.id, started >= pairingEvidenceFloor, !needsPairing else { return }
        if confirmed {
            pairingRequired(by: id)
        } else {
            uncertainPairingHost = id
            expireReply(from: id, disconnected: true)
        }
    }

    // MARK: State

    var isSignedIn: Bool { user != nil }

    /// Whose Macs these are, as what's kept for them is scoped: the Aux account signed in, else the Macs paired with
    /// this device only.
    var account: String? { user?.id ?? (localMacs.isEmpty ? nil : RemoteControl.localAccount) }
    /// Remote Control has a Mac to reach: signed in, or paired with a Mac on its own.
    var reachesMacs: Bool { account != nil }

    /// The Mac chats go to: the one picked, else the first that's ready.
    var host: RemoteHost? {
        hosts.first { $0.id == selectedHostID }
            ?? hosts.first { $0.id == listedChatHost && $0.awaitingConfirmation }
            ?? hosts.first { $0.state == .online } ?? hosts.first
    }

    var sidebarRefreshKey: SidebarRefreshKey? {
        account.map { .init(account: $0, onlineHosts: hosts.filter { $0.state == .online }.map(\.id).sorted()) }
    }

    var sidebarChatGroups: [SidebarChatGroup] {
        guard account != nil else { return [] }
        let selected = host?.id
        let available = hosts.filter { $0.remoteControlEnabled }.sorted { a, b in
            if a.id == selected { return b.id != selected }
            if b.id == selected { return false }
            let order = a.name.localizedStandardCompare(b.name)
            return order == .orderedSame ? a.id < b.id : order == .orderedAscending
        }
        return available.compactMap { host in
            let chats = host.id == selected ? sessions : sidebarChatsByHost[host.id] ?? []
            let roots = chats.filter { $0.parentID == nil && $0.archivedAt == nil }.sorted(by: InboxOrder.sessions)
            return roots.isEmpty ? nil : .init(host: host, chats: roots)
        }
    }

    /// Every online Mac's chats waiting on the person, not only the Mac currently on screen.
    /// Why the selected Mac can't take anything from here right now, in Code's words; nil when it can.
    var unreachableReason: String? {
        switch host?.state {
        case .online where needsPairing: "Not paired with this \(Device.kind)"
        case .online, nil: nil
        case .disabled: "Remote Control is off"
        case .offline: "Offline"
        }
    }

    var needsYouAcrossMacs: [RemoteSession] {
        sidebarChatGroups.flatMap { group in group.chats.filter(\.needsYou) }
    }

    /// Select the origin before opening the chat so every request uses its Mac's paired route.
    func selectSidebarChatHost(_ id: String) -> Bool {
        guard account != nil, id != pairingRequiredHostID,
              hosts.contains(where: { $0.id == id && $0.remoteControlEnabled &&
                  ($0.state == .online || sidebarChatsByHost[id]?.isEmpty == false) }) else { return false }
        if host?.id != id { selectedHostID = id }
        return true
    }

    /// The Mac on screen only acts for phones it paired, and this one isn't. Every screen shows Pair this Mac instead of its chats.
    var needsPairing: Bool { pairingRequiredHostID != nil && host?.id == pairingRequiredHostID }

    /// Signed in, with a Mac that's on and taking requests.
    var isReady: Bool { host?.state == .online && !needsPairing }
    var canPrepareChat: Bool { isReady || (!isDemo && reachesMacs && host != nil && !needsPairing) }
    var canOpenOnMac: Bool { isReady && macOffersExtras }
    var canSaveBookmarksToMac: Bool { isReady && macBookmarksCanWrite && !macBookmarkSpaces.isEmpty }

    private func arrange() {
        let chats = sessions.filter { $0.parentID == nil && $0.archivedAt == nil }.sorted(by: InboxOrder.sessions)
        settledSessions = chats.filter(\.isSettledLifecycle)
        snoozedSessions = chats.filter { $0.isSnoozed && !$0.isSettledLifecycle }
        let active = chats.filter { !$0.isSettledLifecycle && !$0.isSnoozed }
        let serverNeedsIDs = Set(lifecycle?.needsYou.map(\.sessionID) ?? [])
        needsYou = active.filter { $0.needsYou || serverNeedsIDs.contains($0.id) }
        let needsIDs = Set(needsYou.map(\.id))
        pinned = active.filter { $0.pinned && !needsIDs.contains($0.id) }
        recent = active.filter { !$0.pinned && !needsIDs.contains($0.id) }
        working = active.filter(\.isWorking)

        let nonWorkingRecent = recent.filter { !$0.isWorking }
        let groupNamesByID = Dictionary(
            (lifecycle?.groups ?? []).map { ($0.id, $0.name) },
            uniquingKeysWith: { first, _ in first }
        )
        var byGroup: [String: [RemoteSession]] = [:]
        var ungrouped: [RemoteSession] = []
        for chat in nonWorkingRecent {
            if let groupID = chat.groupID?.nilIfEmpty {
                byGroup[groupID, default: []].append(chat)
            } else {
                ungrouped.append(chat)
            }
        }
        groupedSessions = byGroup.map { id, members in
            let name = members.compactMap(\.groupName).first(where: { !$0.isEmpty }) ?? groupNamesByID[id] ?? "Group"
            return (id: id, name: name, sessions: members)
        }.sorted { lhs, rhs in
            InboxOrder.groups(lhs.sessions[0], rhs.sessions[0], names: (lhs.name, rhs.name))
        }
        ungroupedRecent = ungrouped
    }

    var availableGroups: [(id: String, name: String)] {
        var map: [String: String] = [:]
        for group in lifecycle?.groups ?? [] {
            map[group.id] = group.name
        }
        for chat in sessions {
            if let gid = chat.groupID?.nilIfEmpty, map[gid] == nil {
                map[gid] = chat.groupName?.nilIfEmpty ?? "Group"
            }
        }
        return map.map { (id: $0.key, name: $0.value) }
            .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    func sshHost(forProjectID id: String?) -> (host: RemoteSshHostProfile, binding: RemoteSshProjectBinding)? {
        guard let id else { return nil }
        return sshInventory.host(forProject: id)
    }

    /// Chats beyond the live list's newest 100, read when a screen asks: every chat (Show All), one project's, and
    /// the archived ones. The live list's rows win, since they're current.
    private(set) var allChats: [RemoteSession]?
    private(set) var allChatsLoading = false
    private(set) var allChatsProblem: String?
    private(set) var projectChats: [String: [RemoteSession]] = [:]
    private(set) var archivedChats: [RemoteSession]?
    private(set) var archivedChatsLoading = false
    private(set) var archivedChatsProblem: String?

    private func resetSecondaryChatLists() {
        allChats = nil
        allChatsLoading = false
        allChatsProblem = nil
        projectChats = [:]
        archivedChats = nil
        archivedChatsLoading = false
        archivedChatsProblem = nil
    }

    /// Root chats from the live list and `loaded`, each once in inbox order.
    func merged(_ loaded: [RemoteSession]) -> [RemoteSession] {
        let live = Set(sessions.map(\.id))
        return (sessions + loaded.filter { !live.contains($0.id) })
            .filter { $0.parentID == nil }
            .sorted(by: InboxOrder.sessions)
    }

    func loadAllChats() async {
        guard let host = host?.id, isReady else { return }
        if isDemo {
            allChats = sessions
            allChatsProblem = nil
            return
        }
        let generation = generation
        allChatsLoading = true
        allChatsProblem = nil
        defer { if self.generation == generation, self.host?.id == host { allChatsLoading = false } }
        do {
            let all = try await client.allSessions(host: host)
            guard !Task.isCancelled, self.generation == generation, self.host?.id == host else { return }
            allChats = survivingChats(all, host: host)
        } catch is CancellationError {
            return
        } catch {
            guard self.generation == generation, self.host?.id == host else { return }
            allChatsProblem = error.localizedDescription
        }
    }

    func loadProjectChats(_ id: String) async {
        guard let host = host?.id, isReady, !isDemo else { return }
        let generation = generation
        do {
            let chats = try await client.allSessions(host: host, projectIDs: [id])
            guard !Task.isCancelled, self.generation == generation, self.host?.id == host else { return }
            projectChats[id] = survivingChats(chats, host: host)
        } catch {
            return
        }
    }

    func loadArchivedChats() async {
        guard let host = host?.id, isReady else { return }
        if isDemo {
            if archivedChats == nil { archivedChats = [] }
            archivedChatsProblem = nil
            return
        }
        let generation = generation
        archivedChatsLoading = true
        archivedChatsProblem = nil
        defer { if self.generation == generation, self.host?.id == host { archivedChatsLoading = false } }
        do {
            let chats = try await client.allSessions(host: host, archived: .only)
            guard !Task.isCancelled, self.generation == generation, self.host?.id == host else { return }
            archivedChats = survivingChats(chats, host: host)
        } catch is CancellationError {
            return
        } catch {
            guard self.generation == generation, self.host?.id == host else { return }
            archivedChatsProblem = error.localizedDescription
        }
    }

    func session(_ id: String) -> RemoteSession? { sessions.first { $0.id == id } }
    func project(_ id: String?) -> RemoteProject? { id.flatMap { id in projects.first { $0.id == id } } }
    var newChatRequest: NewChat {
        newChat.request(using: project(newChat.projectID)?.modelPolicy, host: host?.id, models: models)
    }

    func chooseNewChatModel(_ model: RemoteModelSelection?) {
        newChat.chooseModel(model, host: host?.id)
    }

    func model(for selection: RemoteModelSelection?) -> RemoteModel? { models.first { $0.matches(selection) } }

    func modelUsage(host: String, period: RemoteModelUsageReport.Period,
                    project: RemoteModelUsageReport.ProjectFilter) async throws -> RemoteModelUsageReport {
        guard host == self.host?.id, isReady, features.contains(.modelUsageReport) else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to refresh its model usage.")
        }
        #if DEBUG
        if isDemo, let demo = RemoteDemo.modelUsage(period: period, project: project) { return demo }
        #endif
        return try await client.modelUsage(host: host, period: period, project: project)
    }

    func providerDisplayName(_ provider: String) -> String {
        models.first { $0.provider == provider }?.providerDisplayName ?? RemoteProviders.name(for: provider)
    }

    // MARK: Home Screen Quota Widget Sync

    /// Merges live `cliStatus.limits` from an open coding chat into the App Group widget cache.
    func syncQuotaToWidget(cliStatus status: RemoteCLIStatus, hostID: String) {
        guard !isDemo, !status.limits.isEmpty, let providerID = status.provider?.nilIfEmpty else { return }
        let matchedHost = hosts.first { $0.id == hostID } ?? host
        let hostName = matchedHost?.name ?? "Your Mac"
        let provider = SubscriptionQuotaSnapshot.Provider(
            id: providerID,
            displayName: Self.widgetProviderName(providerID, fallback: providerDisplayName(providerID)),
            observedAt: .now,
            windows: status.limits.map {
                SubscriptionQuotaSnapshot.Window(id: $0.id, label: $0.label, usedPercent: $0.usedPercent, resetsAt: $0.resetsAt)
            }
        )
        SubscriptionQuotaCache.shared.merge(hostID: hostID, hostName: hostName, hostOnline: matchedHost?.state == .online, provider: provider)
        WidgetCenter.shared.reloadTimelines(ofKind: SubscriptionQuotaWidgetKind.id)
    }

    /// Merges all observed provider windows from a `models.usageReport` into the App Group widget cache.
    func syncQuotaToWidget(report: RemoteModelUsageReport, hostID: String) {
        guard !isDemo, !report.windows.isEmpty else { return }
        let matchedHost = hosts.first { $0.id == hostID } ?? host
        let hostName = matchedHost?.name ?? "Your Mac"
        let providers = report.windows.compactMap { window -> SubscriptionQuotaSnapshot.Provider? in
            guard !window.limits.isEmpty else { return nil }
            return SubscriptionQuotaSnapshot.Provider(
                id: window.provider,
                displayName: Self.widgetProviderName(window.provider, fallback: providerDisplayName(window.provider)),
                observedAt: window.observedAt,
                windows: window.limits.map {
                    SubscriptionQuotaSnapshot.Window(id: $0.id, label: $0.label, usedPercent: $0.usedPercent, resetsAt: $0.resetsAt)
                }
            )
        }
        guard !providers.isEmpty else { return }
        SubscriptionQuotaCache.shared.mergeReport(hostID: hostID, hostName: hostName, hostOnline: matchedHost?.state == .online, providers: providers)
        lastQuotaWidgetSync = .now
        WidgetCenter.shared.reloadTimelines(ofKind: SubscriptionQuotaWidgetKind.id)
    }

    private func syncQuotaHostStatus(_ host: RemoteHost) {
        guard !isDemo else { return }
        if SubscriptionQuotaCache.shared.updateHostStatus(hostID: host.id, hostName: host.name, online: host.state == .online) != nil {
            WidgetCenter.shared.reloadTimelines(ofKind: SubscriptionQuotaWidgetKind.id)
        }
    }

    private func refreshQuotaWidgetIfNeeded(host hostID: String, generation: Int) {
        guard !isDemo else { return }
        if let last = lastQuotaWidgetSync, Date.now.timeIntervalSince(last) < 300 { return }
        lastQuotaWidgetSync = .now
        Task { [weak self, client] in
            guard let report = try? await client.modelUsage(host: hostID, period: .week, project: .all) else { return }
            guard !Task.isCancelled, let self, self.generation == generation, self.host?.id == hostID else { return }
            self.syncQuotaToWidget(report: report, hostID: hostID)
        }
    }

    private static func widgetProviderName(_ id: String, fallback: String) -> String {
        let lower = id.lowercased()
        if lower == "claude-code" || lower == "anthropic" { return "Claude" }
        if lower == "openai-codex" || lower == "openai" || RemoteProviders.isNamedCodex(id) { return "Codex" }
        return fallback
    }

    /// Projects most recently worked in first.
    var sortedProjects: [RemoteProject] {
        projects.sorted { ($0.lastActiveAt ?? .distantPast) > ($1.lastActiveAt ?? .distantPast) }
    }

    /// Agent CLIs first (they're how you code from here), then the Mac's other models, by provider.
    var modelGroups: [(provider: String, models: [RemoteModel])] {
        let grouped = Dictionary(grouping: models, by: \.provider)
        let order = models.map(\.provider).reduce(into: [String]()) { if !$0.contains($1) { $0.append($1) } }
        return order
            .sorted { RemoteProviders.isAgentCLI($0) && !RemoteProviders.isAgentCLI($1) }
            .map { ($0, grouped[$0] ?? []) }
    }

    static var deviceName: String { "Aux on \(Device.kind)" }

    // MARK: Signing in

    /// A pairing code scanned or pasted while signed out. A Mac that names its account in it answers the sign-in and the
    /// pairing with one Allow; an older one gets the email and code first. Either way this device then pairs with it.
    func connect(_ url: URL?) {
        guard signIn != .pairing else { return }
        if case .failed = localPairing { localPairing = nil }
        guard let invitation = url.flatMap({ try? RemotePairingInvitation(url: $0) }) else {
            return refuse(RemoteSealError.invalidInvitation.localizedDescription)
        }
        // A Mac that offers only a pairing with itself pairs with no sign-in at all.
        if invitation.isThisMacOnly {
            signIn = .idle
            Task { await pairLocally(invitation) }
            return
        }
        self.invitation = invitation
        if let email = invitation.email {
            beginSignIn(email: email)
        } else {
            withAnimation(Motion.snappy) {
                signsInByEmail = true
                signIn = .idle
            }
        }
    }

    /// Paste Link: what the clipboard holds, told apart from a damaged link. Checking for strings or URLs doesn't ask to
    /// paste; reading does, and comes back empty if pasting isn't allowed.
    func pasteLink() {
        let board = UIPasteboard.general
        guard board.hasURLs || board.hasStrings else {
            return refuse("Copy the pairing link from Pair phone on your Mac first, or scan its code.")
        }
        guard let text = board.url?.absoluteString ?? board.string else {
            return refuse("Aux couldn’t read the clipboard. Allow pasting when asked, or scan the code.")
        }
        connect(URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)))
    }

    private func refuse(_ message: String) {
        Haptics.error()
        withAnimation(Motion.snappy) { signIn = .failed(message) }
    }

    func beginSignIn(email: String) {
        signInTask?.cancel()
        Haptics.tap()
        signIn = .requesting
        problem = nil
        let invitation = invitation
        // Sealed for the Mac only when its code named this very account: an older Mac can't open it, and a code kept while
        // another email was typed belongs to another account. Those sign in with the code shown instead.
        let sealsFor = invitation?.email == email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ? invitation : nil
        signInTask = Task {
            do {
                let request = try await client.startSignIn(email: email, deviceName: Self.deviceName, pairing: sealsFor)
                withAnimation(Motion.snappy) { signIn = .waiting(request) }
                let user = try await client.finishSignIn(request)
                if let invitation { try await pair(invitation) }
                // The Mac it just paired with is on screen the moment this device shows as signed in, never a moment of
                // no Mac on the account while its list loads.
                let hosts = try? await client.hosts()
                // Signed out or switched to the sample Mac meanwhile: nothing of this sign-in shows.
                try Task.checkCancellation()
                Haptics.success()
                // Not animated here: the Mac's screen hands over from these steps itself (MacHome), in one fade.
                if let hosts {
                    self.hosts = withLocalMacs(named(hosts))
                    hasLoaded = true
                }
                self.user = user
                self.invitation = nil
                signsInByEmail = false
                signIn = .idle
                await refresh()
                guard !Task.isCancelled else { return }
                await enableAlerts(ask: true)
            } catch is CancellationError {
                return
            } catch {
                Haptics.error()
                withAnimation(Motion.snappy) {
                    // A declined or expired Allow used up the scanned code; an email sign-in keeps it for the next try.
                    if !signsInByEmail { self.invitation = nil }
                    signIn = .failed(error.localizedDescription)
                }
            }
        }
    }

    /// Signed in: pairs with the scanned Mac before its chats load, so it never turns this device away first. A pairing
    /// that fails leaves the Mac waiting on Pair This Mac, with the reason.
    private func pair(_ invitation: RemotePairingInvitation) async throws {
        guard let hostID = invitation.relayHostID else { return }
        withAnimation(Motion.snappy) { signIn = .pairing }
        selectedHostID = hostID
        do {
            try await client.pairPrivateConnection(invitation, cloudHostID: hostID, phoneName: UIDevice.current.name)
        } catch {
            // A pairing cut short by cancelling can end in another error, such as a cancelled request.
            if error is CancellationError || Task.isCancelled { throw CancellationError() }
            pairingRequiredHostID = hostID
            pairingProblem = error.localizedDescription
        }
    }

    /// Signed out with a scanned code that also offers the account: pairs with that Mac only instead, with no sign-in.
    func pairScannedMacOnly() {
        guard let invitation else { return }
        cancelSignIn(startOver: true)
        Task { await pairLocally(invitation) }
    }

    /// Stops the sign-in under way. `startOver` also lets go of a scanned code and goes back to Connect your Mac.
    func cancelSignIn(startOver: Bool = false) {
        signInTask?.cancel()
        signInTask = nil
        if case .waiting(let request) = signIn, !isDemo {
            Task { await client.cancelSignIn(request) }
        }
        withAnimation(Motion.snappy) {
            if startOver {
                invitation = nil
                signsInByEmail = false
            }
            signIn = .idle
        }
    }

    func signOut() async {
        Haptics.close()
        if !isDemo { await client.signOut() }
        clear()
    }

    /// Deletes the Aux account on every device. Throws, keeping the sign-in, if Aux refuses.
    func deleteAccount() async throws {
        if !isDemo { try await client.deleteAccount() }
        Haptics.close()
        clear()
    }

    private func clear() {
        if isDemo { clearDemoTurns() }
        if let account = user?.id {
            app?.agent.clearPreviewAlerts(account: account)
            if !isDemo {
                Task {
                    await cache.clear(account: account)
                    await bookmarksCache.clear(account: account)
                    await tabsCache.clear(account: account)
                }
            }
        }
        signInTask?.cancel()
        cancelLocalPairing()
        sessionEvents?.close()
        feedRetry?.cancel()
        recoveryTask?.cancel()
        recoveryTask = nil
        sessionEvents = nil
        stopEventTick()
        feedState = .polling
        protection = .standardRelay
        pairingRequiredHostID = nil
        pairingProblem = nil
        signIn = .idle
        signsInByEmail = false
        invitation = nil
        user = nil
        // Macs paired with this device only don't go with the account.
        hosts = isDemo ? [] : localMacs
        sessions = []
        projects = []
        models = []
        features = []
        catalogsByHost = [:]
        activeCatalogHostID = nil
        catalogLoadedAt = nil
        catalogMissing = .all
        stopOutbox()
        clearExtras()
        alertsFromMac = false
        pushRegistration?.cancel()
        pushRegistration = nil
        pushToken = nil
        registeredPush = nil
        // Nothing of the account that just left stays on the icon or Home Screen widget.
        Task { try? await UNUserNotificationCenter.current().setBadgeCount(0) }
        if !isDemo {
            SubscriptionQuotaCache.shared.clear()
            WidgetCenter.shared.reloadTimelines(ofKind: SubscriptionQuotaWidgetKind.id)
        }
        lastQuotaWidgetSync = nil
        #if DEBUG
        if isDemo, UserDefaults.standard.bool(forKey: "AuxOutboxDemo") {
            outbox = RemoteOutbox()
            bindOutbox()
        }
        #endif
        isDemo = false
        generation += 1
        if let beforeDemo {
            self.beforeDemo = nil
            selectedHostID = beforeDemo.host
            newChat = beforeDemo.newChat
        }
        outbox.recoverOnlineHosts(hosts)
        ensureOutboxRunning()
    }

    private func clearExtras() {
        listedChatHost = nil
        chatListDates.removeAll()
        stopCatalogRefresh()
        tabsRefresh?.task.cancel()
        tabsRefresh = nil
        bookmarksRefresh?.task.cancel()
        bookmarksRefresh = nil
        publishedTabs = nil
        macBookmarkSpaces = []
        macBookmarksCanWrite = false
        macBookmarksSyncedAt = nil
        macBookmarksLoading = false
        macBookmarksProblem = nil
        macOffersBookmarks = true
        loadedMacTabs = false
        macTabsSyncedAt = nil
        macTabsProblem = nil
        macRoutines = []
        skills = []
        macOffersExtras = true
        lifecycle = nil
        sshInventory = RemoteSshInventory()
        compiledPlaybooks = []
        activePlaybookProgress = [:]
        handoffTargets = []
        routeStatus = nil
        tailscaleStatus = nil
        files.removeAllObjects()
        transcriptRevisions = [:]
        resetSecondaryChatLists()
    }

    private func rememberCatalog(for hostID: String?) {
        guard let hostID else { return }
        activeCatalogHostID = hostID
        catalogsByHost[hostID] = CatalogSnapshot(projects: projects, models: models, features: features,
                                                 missing: catalogMissing, loadedAt: catalogLoadedAt)
    }

    private func switchCatalog(from previousHostID: String?, to hostID: String?) {
        if let previousHostID, previousHostID != hostID { rememberCatalog(for: previousHostID) }
        activeCatalogHostID = hostID
        guard let hostID, let cached = catalogsByHost[hostID] else {
            projects = []
            models = []
            features = []
            catalogLoadedAt = nil
            catalogMissing = .all
            return
        }
        projects = cached.projects
        models = cached.models
        features = cached.features
        catalogLoadedAt = cached.loadedAt
        catalogMissing = cached.missing
    }

    private func stopCatalogRefresh() {
        catalogTask?.cancel()
        catalogTask = nil
        catalogRequest = nil
        catalogWaiting = false
    }

    func suspendCatalog() {
        catalogSuspended = true
        stopCatalogRefresh()
    }

    // MARK: Keeping current

    /// Picks up a sign-in kept from last time and draws what this device last saw of its Macs: the selected Mac's chats
    /// and catalog, and the chat left open. Connecting to that Mac starts here too, before anything asks it. Every caller
    /// waits for the one start.
    func start() async {
        guard !isDemo else { return }
        if let starting { return await starting.value }
        let task = Task { await restore() }
        starting = task
        await task.value
    }

    private func restore() async {
        defer {
            hasRestored = true
            SpeedMarks.restored()
        }
        let saved = await client.user
        await loadLocalMacs()
        guard !isDemo else { return }
        user = saved
        Task { await migrateLegacySpaces() }
        hosts = withLocalMacs(saved.map { rememberedMacs(for: $0.id) } ?? [])
        if let account, let host {
            if host.remoteControlEnabled { checkingRestoredHost = host.id }
            if !needsPairing { await client.prewarm(host: host.id) }
            // Decode the three independent caches concurrently. Publish the visible destination first.
            let generation = generation
            let browse = app?.settings.screen == .browse
            async let tabs = tabsCache.load(account: account, host: host.id)
            async let bookmarks = bookmarksCache.load(account: account, host: host.id)
            async let previews = cache.chats(account: account, host: host.id)
            if browse { publishTabs(await tabs, account: account, host: host.id, generation: generation) }
            await restoreChatPreviews(account: account, host: host.id, generation: generation, rows: previews)
            await restoreCachedCatalog(account: account, host: host.id, generation: generation)
            guard self.generation == generation, self.account == account, self.host?.id == host.id else { return }
            await reopenLastChat(account: account, host: host.id)
            if !browse { publishTabs(await tabs, account: account, host: host.id, generation: generation) }
            publishBookmarks(await bookmarks, account: account, host: host.id, generation: generation)
        }
        if saved != nil {
            Task { await enableAlerts(ask: false) }
        } else {
            hasLoaded = true
        }
    }

    /// The chat left open when Aux last went away opens again from this device's copy, while the Mac is asked for it.
    private func reopenLastChat(account: String, host: String) async {
        guard !isDemo, let open = await cache.openChat(account: account), open.host == host else { return }
        var row = sessions.first { $0.id == open.chat }
        let opening = await cache.opening(of: open.chat, account: account, host: host)
        if row == nil { row = opening?.record }
        if row == nil { row = await cache.chats(account: account, host: host).first { $0.id == open.chat } }
        guard let row, !isDemo,
              let app, app.hasCompletedOnboarding, !app.chatIsOpen, self.account == account, self.host?.id == host else { return }
        app.showChat(chatID: row.id)
        // Launch waits only for the chat as this device kept it; the Mac's copy follows without holding the screen.
        guard await app.agent.showRemote(row, cached: opening) else { return }
        Task { await app.agent.catchUpRemote(row) }
    }

    /// Notes the Mac chat on screen as Aux leaves it, or that none is, for the next launch.
    func noteOpenChat() {
        guard !isDemo, let app, let account else { return }
        let open = app.chatIsOpen ? app.agent.openMacChat : nil
        Task { await cache.setOpenChat(open, account: account) }
    }

    /// The Mac on screen's projects, models and features as last read, drawn until the Mac's answer replaces them: what
    /// it lacks stays marked missing, so it's still asked for.
    private func restoreCachedCatalog(account: String, host: String, generation: Int) async {
        guard catalogLoadedAt == nil, models.isEmpty, projects.isEmpty,
              let cached = await cache.catalog(account: account, host: host) else { return }
        guard generation == self.generation, self.account == account, self.host?.id == host,
              catalogLoadedAt == nil, models.isEmpty, projects.isEmpty else { return }
        projects = cached.projects
        models = cached.models
        features = Set(cached.features.compactMap(RemoteFeature.init(rawValue:)))
    }

    /// The Mac's screen is opening pairing for the refusal it was asked about; false when there is none to open.
    func takePairingPrompt() -> Bool {
        defer { asksToPair = false }
        return asksToPair && needsPairing
    }

    /// This device just paired with the Mac on screen: its chats come back without waiting for the next poll.
    func paired() {
        guard let host, pairingRequiredHostID == host.id || uncertainPairingHost == host.id else { return }
        generation += 1
        refreshTask?.task.cancel()
        pairingRequiredHostID = nil
        pairingProblem = nil
        feedRetry?.cancel()
        outbox.hostRecovered(host.id)
        Task { await refresh() }
    }

    /// One refresh at a time; callers that arrive mid-refresh wait for that one. A Mac waiting on pairing is
    /// left alone unless `recheckPairing` asks it again, as the person does by refreshing.
    /// `chatsOnly` is for a change the Mac announced in its chats: the account's Macs are as they were.
    func refresh(recheckPairing: Bool = false, chatsOnly: Bool = false) async {
        guard !isDemo else { return }
        if recheckPairing { feedRetry?.cancel() }
        if let existing = refreshTask, existing.generation == generation {
            await existing.task.value
            guard !Task.isCancelled, existing.generation == generation, recheckPairing else { return }
            if needsPairing {
                if refreshTask?.id == existing.id { refreshTask = nil }
                return await refresh(recheckPairing: true)
            }
            if let host, host.state == .online { refreshCatalog(host: host.id, force: true) }
            return
        }
        refreshTask?.task.cancel()
        let task = Task { await load(recheckPairing: recheckPairing, chatsOnly: chatsOnly) }
        let request = Refresh(generation: generation, task: task)
        refreshTask = request
        await task.value
        if refreshTask?.id == request.id { refreshTask = nil }
    }

    /// The other Macs' chats, for the sidebar and the app icon's count, while Aux is on screen: the one loop that refreshes
    /// them. The selected Mac uses its live feed and its own cache, so a slow other Mac can't delay either. While the sidebar
    /// shows they're asked every 20 seconds and the account's Macs looked up again; otherwise every 30.
    private func keepOtherMacsFresh() async {
        while !Task.isCancelled {
            otherMacsDue = false
            if sidebarShown { await rediscoverMacs() }
            await refreshSidebarChats()
            if otherMacsDue { continue }
            let pause = Task { _ = try? await Task.sleep(for: .seconds(sidebarShown ? 20 : 30)) }
            otherMacsPause = pause
            await withTaskCancellationHandler { await pause.value } onCancel: { pause.cancel() }
            otherMacsPause = nil
        }
    }

    /// Refreshes the other Macs' chats now, as when a Mac comes online while the sidebar shows.
    func refreshOtherMacsSoon() {
        otherMacsDue = true
        otherMacsPause?.cancel()
    }

    private func rediscoverMacs() async {
        guard !isDemo, let account = user?.id, !hosts.isEmpty, refreshTask == nil else { return }
        // Keep showing the last device list if discovery is temporarily unavailable.
        guard let found = try? await client.hosts(), !Task.isCancelled, user?.id == account, refreshTask == nil else { return }
        let discovered = withLocalMacs(named(found))
        guard discovered != hosts else { return }
        applyDiscoveredHosts(discovered)
        rememberMacs(for: account)
    }

    /// A Mac's projects: the live catalog for the Mac on screen, another's as last read.
    func projects(on hostID: String) -> [RemoteProject] {
        hostID == host?.id ? projects : catalogsByHost[hostID]?.projects ?? []
    }

    /// Whether a Mac searches what its chats say (true) or only their titles (false); nil until its features are known.
    func searchesChatText(on hostID: String) -> Bool? {
        if hostID == host?.id, !catalogMissing.contains(.features) { return features.contains(.chatSearch) }
        guard let cached = catalogsByHost[hostID], !cached.missing.contains(.features) else { return nil }
        return cached.features.contains(.chatSearch)
    }

    /// Full-text chat search across every online Mac, keyed by host. Cached rows remain the local/title fallback.
    func searchSidebarChats(query: String) async -> [String: [RemoteSession]] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !isDemo, let account, !term.isEmpty else { return [:] }
        let selectedID = host?.id
        let online = hosts.filter { $0.state == .online }.map { host -> (id: String, cachedFeatures: Set<RemoteFeature>?) in
            let known: Set<RemoteFeature>? = if host.id == selectedID, !catalogMissing.contains(.features) {
                features
            } else if let cached = catalogsByHost[host.id], !cached.missing.contains(.features) {
                cached.features
            } else {
                nil
            }
            return (host.id, known)
        }
        let found = await withTaskGroup(of: (String, [RemoteSession]?).self) { group in
            for entry in online {
                group.addTask { [client] in
                    do {
                        let capabilities: Set<RemoteFeature>
                        if let cached = entry.cachedFeatures {
                            capabilities = cached
                        } else {
                            capabilities = try await client.features(host: entry.id)
                        }
                        if capabilities.contains(.chatSearch) {
                            // The Mac's full-text search returns its best 200 at most.
                            let ids = try await client.searchChats(host: entry.id, query: term, limit: 200)
                            let rows = try await client.previews(of: ids, host: entry.id)
                            let byID = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
                            return (entry.id, ids.compactMap { byID[$0] })
                        }
                        return (entry.id, try await client.allSessions(host: entry.id, query: term))
                    }
                    catch where RemoteControl.needsPairing(error) { return (entry.id, []) }
                    catch { return (entry.id, nil) }
                }
            }
            var results: [String: [RemoteSession]] = [:]
            for await (id, chats) in group {
                if let chats { results[id] = chats }
            }
            return results
        }
        guard !Task.isCancelled, self.account == account else { return [:] }
        return found.reduce(into: [:]) { $0[$1.key] = survivingChats($1.value, host: $1.key) }
    }

    /// The other online Macs' chats for the one list across Macs: first as this device kept them, so their rows show
    /// at once, then as each Mac lists them now, kept again for next time.
    func refreshSidebarChats() async {
        guard !isDemo, let account else { return }
        let selected = host?.id
        let generation = generation
        let remoteHosts = hosts.filter { $0.id != selected && $0.remoteControlEnabled && ($0.online || $0.isLocal) }.map(\.id)
        var restored = false
        let cachedHosts = hosts.filter { $0.id != selected && $0.remoteControlEnabled }.map(\.id)
        for id in cachedHosts where sidebarChatsByHost[id] == nil {
            let kept = await cache.chats(account: account, host: id)
            guard !Task.isCancelled, self.account == account, self.generation == generation else { return }
            if !kept.isEmpty, sidebarChatsByHost[id] == nil, id != host?.id {
                sidebarChatsByHost[id] = survivingChats(kept, host: id)
                restored = true
            }
        }
        if restored { showNeedsYouOnIcon() }
        await withTaskGroup(of: (String, [RemoteSession]?, Bool).self) { group in
            for id in remoteHosts {
                group.addTask { [client] in
                    do {
                        let listing = try await client.sessionListing(host: id)
                        return (id, listing.rows, listing.sealed)
                    }
                    catch where RemoteControl.needsPairing(error) { return (id, [], false) }
                    catch { return (id, nil, false) }
                }
            }
            var changed = false
            for await (id, chats, sealed) in group {
                guard !Task.isCancelled, self.account == account, self.generation == generation else { return }
                guard id != host?.id, let index = hosts.firstIndex(where: { $0.id == id && $0.remoteControlEnabled }) else { continue }
                if hosts[index].isLocal {
                    // A local-only host has no relay presence. Its session listing always uses the paired route.
                    if hosts[index].sealedReachable != sealed { hosts[index].sealedReachable = sealed }
                }
                if hosts[index].awaitingConfirmation != (chats == nil) {
                    hosts[index].awaitingConfirmation = chats == nil
                }
                guard let chats, sidebarChatsByHost[id] != chats else { continue }
                sidebarChatsByHost[id] = survivingChats(chats, host: id)
                changed = true
                await cache.saveChats(chats, account: account, host: id)
            }
            if changed { showNeedsYouOnIcon() }
        }
    }

    var hasReachableOutbox: Bool {
        guard !isDemo, let account else { return false }
        return outbox.hasReachablePrompts(account: account, hosts: hosts)
    }

    static let staleInactiveRecoveryThreshold: Duration = .seconds(15)

    /// Returns `true` when returning to `.active` should race the existing socket against a fresh dial:
    /// always after real backgrounding, or after a prolonged `.inactive` pause (e.g. lock screen / app switcher)
    /// without firing on quick Notification Center, Control Center, or Face ID interruptions.
    static func shouldRecoverOnForeground(wasBackgrounded: Bool, inactiveFor: Duration?) -> Bool {
        if wasBackgrounded { return true }
        guard let inactiveFor else { return false }
        return inactiveFor >= staleInactiveRecoveryThreshold
    }

    /// Aux left the screen. Its connections stay open for `backgroundGraceLength`, so coming back from a glance at
    /// another app finds them as they were; then the idle ones close. The chat on screen is noted for the next launch.
    func enterBackground() {
        noteOpenChat()
        endBackgroundGrace()
        guard !isDemo else { return }
        let grace = Self.backgroundGraceLength
        let task = UIApplication.shared.beginBackgroundTask(withName: "Keep Mac connections") { [weak self, client] in
            // iOS wants its time back sooner: the idle connections close now, as with no grace at all.
            MainActor.assumeIsolated { self?.endBackgroundGrace() }
            Task { await client.suspend() }
        }
        let end = Task { [weak self, client] in
            await client.suspend(grace: grace)
            try? await Task.sleep(for: grace)
            guard !Task.isCancelled else { return }
            self?.endBackgroundGrace()
        }
        backgroundGrace = (task, end, .now)
    }

    private func endBackgroundGrace() {
        guard let grace = backgroundGrace else { return }
        backgroundGrace = nil
        grace.end.cancel()
        UIApplication.shared.endBackgroundTask(grace.task)
    }

    /// Drives the outbox directly while Aux is in the foreground instead of relying on SwiftUI `Bool` task diffing.
    func setForeground(_ active: Bool) {
        outboxActive = active
        if active {
            let inactiveDuration = inactiveSince.map { $0.duration(to: ContinuousClock.now) }
            let resuming = Self.shouldRecoverOnForeground(wasBackgrounded: needsForegroundRecovery, inactiveFor: inactiveDuration)
            // Back within the grace, the connections iOS let Aux keep are used as they are.
            let withinGrace = backgroundGrace.map { $0.since.duration(to: .now) < Self.backgroundGraceLength } ?? false
            endBackgroundGrace()
            needsForegroundRecovery = false
            inactiveSince = nil
            startNetworkPathMonitor()
            outbox.recoverOnlineHosts(hosts)
            ensureOutboxRunning()
            if resuming {
                recoverActiveConnection(networkChanged: false, withinGrace: withinGrace)
            } else if !isDemo {
                Task { [client] in _ = await client.resumeForeground() }
            }
        } else {
            needsForegroundRecovery = true
            inactiveSince = nil
            pathMonitor.stop()
            recoveryTask?.cancel()
            recoveryTask = nil
            stopOutbox()
        }
    }

    /// Records when Aux entered `.inactive` without arming a dial for transient overlays (Notification Center,
    /// Control Center, Face ID); only prolonged inactivity or actual backgrounding triggers foreground socket racing.
    func noteSceneInactive() {
        if inactiveSince == nil { inactiveSince = ContinuousClock.now }
    }

    private func startNetworkPathMonitor() {
        guard !isDemo else { return }
        pathMonitor.start { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.recoverActiveConnection(networkChanged: true)
            }
        }
    }

    /// Races a probe on the current sealed socket against a fresh connection after foreground resume or a
    /// network handoff (Wi-Fi ↔ Cellular, VPN/Tailscale), eliminating multi-second dead-TCP stalls.
    /// `withinGrace`: back from the background before its grace ran out, when channels that still take calls need no probe.
    func recoverActiveConnection(networkChanged: Bool, withinGrace: Bool = false) {
        guard !isDemo, outboxActive, account != nil else {
            if !networkChanged, !isDemo { Task { [client] in _ = await client.resumeForeground() } }
            return
        }
        guard let host, !needsPairing else {
            if !networkChanged { Task { [client] in _ = await client.resumeForeground() } }
            return
        }
        let hostID = host.id
        let generation = generation
        guard host.state == .online else {
            feedRetry?.cancel()
            Task {
                if !networkChanged { _ = await client.resumeForeground() }
                guard generation == self.generation, self.host?.id == hostID else { return }
                await refresh()
            }
            return
        }
        recoveryTask?.cancel()
        recoveryTask = Task { [weak self, client] in
            // Coming back to the screen ends the background grace either way.
            let kept = networkChanged ? false : await client.resumeForeground()
            if kept, withinGrace {
                guard !Task.isCancelled, let self, self.generation == generation, self.host?.id == hostID else { return }
                if self.feedState != .live { self.feedRetry?.cancel() }
                return
            }
            let outcome = await client.recoverChannel(host: hostID, networkChanged: networkChanged)
            guard !Task.isCancelled, let self, self.generation == generation, self.host?.id == hostID else { return }
            if let outcome {
                self.protection = outcome.route
                if outcome.replacedSocket {
                    self.sessionEvents?.close()
                    self.feedRetry?.cancel()
                    self.outbox.hostRecovered(hostID)
                    self.ensureOutboxRunning()
                    self.app?.agent.wakeRemoteIfReconnecting()
                } else if self.feedState != .live {
                    self.feedRetry?.cancel()
                }
            } else if networkChanged {
                self.expireReply(from: hostID, disconnected: true)
                self.feedRetry?.cancel()
                self.app?.agent.wakeRemoteIfReconnecting()
            }
        }
    }

    func ensureOutboxRunning() {
        guard outboxActive, outboxTask == nil, hasReachableOutbox else { return }
        let token = UUID()
        outboxTaskID = token
        outboxTask = Task { [weak self] in
            guard let self else { return }
            await self.sendOutbox(ownedBy: token)
            guard self.outboxTaskID == token else { return }
            self.outboxTask = nil
            // If a prompt arrived or a host came online as the loop exited, restart immediately with zero gap.
            if self.outboxActive, self.hasReachableOutbox { self.ensureOutboxRunning() }
        }
    }

    private func stopOutbox() {
        outboxTaskID = nil
        outboxTask?.cancel()
        outboxTask = nil
        outbox.cancelActiveDeliveries()
    }

    /// The phone can be suspended between attempts. The outbox will pick up persisted sends when Aux is active again.
    func sendOutbox() async {
        await sendOutbox(ownedBy: nil)
    }

    private func sendOutbox(ownedBy token: UUID?) async {
        defer {
            if token == nil || outboxTaskID == token {
                outbox.cancelActiveDeliveries()
            }
        }
        while !Task.isCancelled, hasReachableOutbox {
            if let token, outboxTaskID != token { return }
            await outbox.flush(account: account, hosts: hosts, client: client, liveChat: { [weak self] item in
                self?.app?.agent.liveOutboxChat(item)
            }) { [weak self] item, session in
                Task {
                    guard let self, self.account == item.account, self.host?.id == item.host else { return }
                    await self.app?.agent.outboxAdmitted(item, session: session)
                    await self.refresh(chatsOnly: true)
                }
            }
            await outbox.waitForDelivery(account: account, hosts: hosts)
        }
    }

    /// While Aux is active, follow Mac chat changes live. A Mac without the event socket retains
    /// the older polling cadence until a socket becomes available.
    func keepFresh() async {
        catalogSuspended = false
        await start()
        let otherMacs = Task { await keepOtherMacsFresh() }
        defer { otherMacs.cancel() }
        let clock = ContinuousClock()
        var reconnect = FeedReconnect()
        /// Refusals in a row for the minute's stream opens, so each waits a little longer (`RemoteError.retryDelay`).
        var refusals = 0
        var watchedGeneration = generation
        while !Task.isCancelled {
            // The list loads alongside the feed, which waits only for the account's Macs to be looked up.
            let refreshing = Task { await refresh() }
            await hostsLookedUp(while: refreshing)
            if watchedGeneration != generation {
                watchedGeneration = generation
                reconnect.reset()
            }
            guard !Task.isCancelled else { break }
            guard !isDemo, account != nil, let host, host.state == .online, !needsPairing else {
                if !isDemo { feedState = .polling }
                await waitToReconnect(after: reconnect.delay(online: false, busy: false))
                continue
            }
            let hostID = host.id
            var linkedAt: ContinuousClock.Instant?
            var receivedEvent = false
            var failure: (any Error)?
            do {
                let socket = try await client.sessionEvents(host: hostID)
                let route = await client.route(host: hostID)
                guard !Task.isCancelled, watchedGeneration == generation, self.host?.id == hostID else {
                    socket.close()
                    continue
                }
                protection = route
                sessionEvents = socket
                feedState = .live
                linkedAt = clock.now
                for try await event in socket.events {
                    guard !Task.isCancelled, watchedGeneration == generation, self.host?.id == hostID else { break }
                    switch event {
                    case .widgetsChanged:
                        break  // The gallery subscribes separately while visible.
                    case .ready:
                        // A fresh snapshot after the listener is installed closes the gap after the initial paint.
                        scheduleEventRefresh(host: hostID, generation: watchedGeneration)
                    case .changed:
                        receivedEvent = true
                        scheduleEventRefresh(host: hostID, generation: watchedGeneration)
                    case .deleted(let id):
                        receivedEvent = true
                        handleRemoteDeletion(id, host: hostID)
                    case .child(let record):
                        guard !wasDeleted(record.id, host: hostID) else { continue }
                        app?.agent.remoteChildArrived(record, host: hostID)
                    case .updated(let record, let revision):
                        receivedEvent = true
                        guard !wasDeleted(record.id, host: hostID) else { continue }
                        app?.agent.remoteRecordArrived(record, host: hostID)
                        // A listed chat's record says all its row can show, except its reply after a rewind or Clear and
                        // after its status changes (which has its own event). One the list doesn't hold yet takes a fresh list.
                        // The newest record is folded either way, after a fetch the tick makes for those.
                        let rewound = transcriptRevisions.updateValue(revision, forKey: record.id).map { $0 != revision } ?? (revision > 0)
                        let listed = sessions.contains(where: { $0.id == record.id })
                        if listed { pendingRecords[record.id] = record }
                        if rewound || !listed { eventRefreshPending = true }
                        startEventTick(host: hostID, generation: watchedGeneration)
                    case .playbookRun(let progress):
                        receivedEvent = true
                        activePlaybookProgress[progress.runID] = progress
                        if progress.status == "ok" || progress.status == "healed" || progress.status == "failed" {
                            Task { await refreshCompiledPlaybooks() }
                        }
                    case .canvasUpdated(let event):
                        receivedEvent = true
                        app?.agent.handleCanvasUpdated(event, host: hostID)
                    case .error(let message): throw RemoteError(code: "EVENT_BUS", message: message)
                    }
                }
            } catch is CancellationError {
                if Task.isCancelled { break }
            } catch {
                // A Mac without this stream still gets refreshed on the next attempt.
                failure = error
            }
            sessionEvents?.close()
            sessionEvents = nil
            stopEventTick()
            forgetRecordFields()
            guard !Task.isCancelled else { break }
            if watchedGeneration != generation || self.host?.id != hostID { continue }
            if linkedAt != nil { expireReply(from: hostID, disconnected: true) }
            let stayedConnected = linkedAt.map { $0.duration(to: clock.now) >= .seconds(30) } ?? false
            if stayedConnected { reconnect.reset() }
            feedState = receivedEvent || stayedConnected ? .reconnecting : .polling
            let busy = sessions.contains { $0.isWorking || $0.needsYou }
            // One the relay refused for the minute's stream opens waits a while, longer each time it's refused again.
            let refused = (failure as? RemoteError)?.retryDelay(attempt: refusals)
            refusals = refused == nil ? 0 : refusals + 1
            await waitToReconnect(after: max(reconnect.delay(online: true, busy: busy), refused ?? .zero))
        }
        sessionEvents?.close()
        sessionEvents = nil
        stopEventTick()
        feedState = .polling
    }

    /// Returns once the refresh under way has looked up the account's Macs, or has ended.
    private func hostsLookedUp(while refreshing: Task<Void, Never>) async {
        await withCheckedContinuation { continuation in
            hostWaiters.append(continuation)
            Task {
                await refreshing.value
                resumeHostWaiters()
            }
        }
    }

    private func resumeHostWaiters() {
        let waiters = hostWaiters
        hostWaiters = []
        for waiter in waiters { waiter.resume() }
    }

    private func waitToReconnect(after delay: Duration) async {
        let pause = Task { _ = try? await Task.sleep(for: delay) }
        feedRetry = pause
        await withTaskCancellationHandler { await pause.value } onCancel: { pause.cancel() }
        feedRetry = nil
    }

    func wasDeleted(_ id: String, host: String) -> Bool {
        deletedChatsByHost[host]?.contains(id) == true
    }

    private func survivingChats(_ chats: [RemoteSession], host: String) -> [RemoteSession] {
        guard let deleted = deletedChatsByHost[host] else { return chats }
        return chats.filter { !deleted.contains($0.id) }
    }

    func handleRemoteDeletion(_ id: String, host hostID: String) {
        deletedChatsByHost[hostID, default: []].insert(id)
        sidebarChatsByHost[hostID]?.removeAll { $0.id == id }
        if self.host?.id == hostID {
            pendingRecords[id] = nil
            transcriptRevisions[id] = nil
            sessions.removeAll { $0.id == id }
            allChats?.removeAll { $0.id == id }
            for key in Array(projectChats.keys) { projectChats[key]?.removeAll { $0.id == id } }
            archivedChats?.removeAll { $0.id == id }
        }
        showNeedsYouOnIcon()
        if let account {
            Task { await cache.forget(chat: id, account: account, host: hostID) }
        }
        app?.agent.remoteChatDeleted(id, host: hostID)
    }

    private func scheduleEventRefresh(host: String, generation: Int) {
        eventRefreshPending = true
        startEventTick(host: host, generation: generation)
    }

    /// Every 750 ms while events come: the list fetched again if one asked for that, then the listed chats' newest
    /// records folded in. A record that lands while a fetch is out is folded after it, so an older list can't undo it.
    private func startEventTick(host: String, generation: Int) {
        guard eventRefreshTask == nil else { return }
        eventRefreshTask = Task {
            repeat {
                try? await Task.sleep(for: .milliseconds(750))
                guard !Task.isCancelled, generation == self.generation, self.host?.id == host else { break }
                if let current = refreshTask, current.generation == generation {
                    await current.task.value
                    if refreshTask?.id == current.id { refreshTask = nil }
                    guard !Task.isCancelled, generation == self.generation, self.host?.id == host else { break }
                }
                if eventRefreshPending {
                    eventRefreshPending = false
                    await refresh(chatsOnly: true)
                    guard !Task.isCancelled, generation == self.generation, self.host?.id == host else { break }
                }
                let records = pendingRecords
                pendingRecords = [:]
                fold(records.values)
            } while eventRefreshPending || !pendingRecords.isEmpty
            if !Task.isCancelled { eventRefreshTask = nil }
        }
    }

    /// Rows keep what records told them (tool state, queues) only while the live feed keeps those current.
    private func forgetRecordFields() {
        let rows = sessions.map(\.listRow)
        if rows != sessions { sessions = rows }
    }

    private func stopEventTick() {
        eventRefreshTask?.cancel()
        eventRefreshTask = nil
        eventRefreshPending = false
        pendingRecords = [:]
    }

    /// The client reports every call and stream a Mac refuses for want of pairing. The first one for the Mac on
    /// screen stops the app asking it and, if the person is in the middle of something, takes them to pairing.
    private func pairingRequired(by hostID: String) {
        guard !isDemo, let account, host?.id == hostID, pairingRequiredHostID != hostID else { return }
        uncertainPairingHost = nil
        expireReply(from: hostID)
        sidebarChatsByHost[hostID] = nil
        app?.agent.clearPreviewAlerts(account: account, host: hostID)
        sessionEvents?.close()
        feedState = .polling
        problem = nil
        withAnimation(Motion.snappy) {
            pairingRequiredHostID = hostID
            sessions = []
            listedChatHost = nil
            publishedTabs = nil
            loadedMacTabs = false
            macTabsSyncedAt = nil
            macTabsProblem = nil
            macBookmarkSpaces = []
            macBookmarksCanWrite = false
            macBookmarksSyncedAt = nil
            macBookmarksProblem = nil
        }
        Task {
            await bookmarksCache.clear(host: hostID)
            await tabsCache.clear(host: hostID)
        }
        asksToPair = true
        showNeedsYouOnIcon()
        app?.showPairing()
    }

    private func expireReply(from id: String, disconnected: Bool = false) {
        if checkingRestoredHost == id { checkingRestoredHost = nil }
        guard let index = hosts.firstIndex(where: { $0.id == id }) else { return }
        hosts[index].sealedReachable = false
        hosts[index].awaitingConfirmation = disconnected
        syncQuotaHostStatus(hosts[index])
    }

    private func load(recheckPairing: Bool, chatsOnly: Bool = false) async {
        guard let account, !isDemo else { return }
        let generation = generation
        isRefreshing = true
        defer {
            if generation == self.generation {
                isRefreshing = false
                hasLoaded = true
            }
        }
        // The selected Mac's chats are asked for alongside the account's Macs rather than after them: a Mac is almost
        // always where it was. Keep the evidence of a sealed response tied to this request.
        let early: (host: String, chats: Task<(rows: [RemoteSession], sealed: Bool), any Error>)? = host.flatMap { host in
            guard host.remoteControlEnabled, recheckPairing || !needsPairing else { return nil }
            return (host.id, Task { [client] in try await client.sessionListing(host: host.id) })
        }
        var discoveryFailure: (any Error)?
        var requestedHost = early?.host
        defer { early?.chats.cancel() }
        do {
            if !chatsOnly || hosts.isEmpty {
                // The account's Macs come from Aux; the ones paired with this device only are this device's own.
                if let user {
                    do {
                        let found = withLocalMacs(named(try await client.hosts()))
                        guard !Task.isCancelled, generation == self.generation, self.account == account else { return }
                        applyDiscoveredHosts(found)
                        rememberMacs(for: user.id)
                    } catch {
                        guard !(error is CancellationError), (error as? RemoteError)?.isSignedOut != true,
                              !Task.isCancelled, generation == self.generation, early != nil else { throw error }
                        discoveryFailure = error
                    }
                } else {
                    applyDiscoveredHosts(localMacs)
                }
            }
            if host?.state == .online { resumeHostWaiters() }
            if let host, !needsPairing, macBookmarkSpaces.isEmpty {
                await restoreCachedBookmarks(account: account, host: host.id, generation: generation)
                guard !Task.isCancelled, generation == self.generation, self.host?.id == host.id else { return }
            }
            if let host, !needsPairing, macInventory == nil {
                await restoreCachedMacTabs(account: account, host: host.id, generation: generation)
                guard !Task.isCancelled, generation == self.generation, self.host?.id == host.id else { return }
            }
            if let host, host.state != .online { syncQuotaHostStatus(host) }
            guard let host, host.remoteControlEnabled, recheckPairing || !needsPairing else {
                sessionEvents?.close()
                problem = nil
                return
            }
            if host.state == .offline, !host.online, early?.host != host.id {
                // The first discovery on this installation may find a paired Mac before it has a remembered row.
                let paired = try? await client.pairedPrivateHost(host.id)
                guard !Task.isCancelled, generation == self.generation, self.account == account, self.host?.id == host.id else { return }
                guard paired != nil else { sessionEvents?.close(); problem = nil; return }
            }
            if self.sessions.isEmpty, listedChatHost != host.id {
                await restoreChatPreviews(account: account, host: host.id, generation: generation)
                guard !Task.isCancelled, generation == self.generation, self.host?.id == host.id else { return }
            }
            // The catalog loads alongside the chats.
            requestedHost = host.id
            if host.state == .online { refreshCatalog(host: host.id, force: recheckPairing) }
            let reply = if let early, early.host == host.id {
                try await withTaskCancellationHandler { try await early.chats.value } onCancel: { early.chats.cancel() }
            } else {
                try await client.sessionListing(host: host.id)
            }
            guard !Task.isCancelled, generation == self.generation, self.account == account, self.host?.id == host.id,
                  let index = hosts.firstIndex(where: { $0.id == host.id && $0.remoteControlEnabled }) else { return }
            if let discoveryFailure, !reply.sealed { throw discoveryFailure }
            pairingEvidenceFloor = .now
            uncertainPairingHost = nil
            if checkingRestoredHost == host.id { checkingRestoredHost = nil }
            if hosts[index].awaitingConfirmation { hosts[index].awaitingConfirmation = false }
            if hosts[index].sealedReachable != reply.sealed { hosts[index].sealedReachable = reply.sealed }
            guard hosts[index].state == .online else { sessionEvents?.close(); problem = nil; return }
            if host.state != .online {
                syncQuotaHostStatus(hosts[index])
                refreshCatalog(host: host.id, force: recheckPairing)
                resumeHostWaiters()
            }
            chatListDates[host.id] = .now
            let listed = reply.rows
            // Only the live feed keeps what records told rows current; without it a row is what the list says.
            let known = feedState == .live ? Dictionary(self.sessions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first }) : [:]
            let sessions = survivingChats(listed, host: host.id).map { row in known[row.id].map(row.keepingRecordFields) ?? row }
            guard !Task.isCancelled, generation == self.generation, self.host?.id == host.id else { return }
            if pairingRequiredHostID == host.id { pairingRequiredHostID = nil }
            // Most refreshes find nothing new: leave the lists alone then, so nothing redraws or re-sorts. A change lands
            // as it is; the lists animate only what moves (`MacHome.arrangement`), so a busy Mac never sets every row
            // animating under a finger that's scrolling.
            if sessions != self.sessions {
                self.sessions = sessions
            }
            for row in sessions where row.status.isSettled {
                outbox.chatSettled(row.id, host: host.id, account: account)
            }
            listedChatHost = host.id
            if sidebarChatsByHost[host.id] != sessions { sidebarChatsByHost[host.id] = sessions }
            Task {
                guard self.account == account else { return }
                await cache.saveChats(sessions, account: account, host: host.id)
            }
            problem = nil
            showNeedsYouOnIcon()
            let route = await client.route(host: host.id)
            if generation == self.generation, self.host?.id == host.id { protection = route }
        } catch let error as RemoteError where error.isSignedOut {
            guard generation == self.generation else { return }
            clear()
            problem = error.localizedDescription
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, generation == self.generation, self.host?.id == requestedHost else { return }
            if let requestedHost {
                if RemoteControl.needsPairing(error) { pairingRequired(by: requestedHost) }
                else {
                    if (error as? RemoteSealError) == .unconfirmedPairing { uncertainPairingHost = requestedHost }
                    expireReply(from: requestedHost, disconnected: true)
                }
            }
            // Offline has its own status and recovery instructions.
            problem = host?.state == .offline || RemoteControl.needsPairing(error) ? nil : error.localizedDescription
        }
    }

    private func applyDiscoveredHosts(_ directory: [RemoteHost]) {
        var discovered = directory
        let selected = host?.id
        for index in discovered.indices where discovered[index].remoteControlEnabled {
            guard let known = hosts.first(where: { $0.id == discovered[index].id }) else { continue }
            discovered[index].awaitingConfirmation = known.awaitingConfirmation
            if known.isLocal || known.id == selected { discovered[index].sealedReachable = known.sealedReachable }
        }
        guard discovered != hosts else { return }
        let previousHost = host?.id
        let wasOnline = host?.state == .online
        withAnimation(Motion.snappy) { hosts = discovered }
        if let selected = host { syncQuotaHostStatus(selected) }
        if !wasOnline, host?.state == .online { feedRetry?.cancel() }
        if host?.id != previousHost || host?.remoteControlEnabled == false { checkingRestoredHost = nil }
        if host?.id != previousHost {
            if previousHost != nil {
                pairingEvidenceFloor = .now
                uncertainPairingHost = nil
                app?.macChanged()
                sessionEvents?.close()
                feedRetry?.cancel()
            }
            sessions = host.flatMap { sidebarChatsByHost[$0.id] } ?? []
            switchCatalog(from: previousHost, to: host?.id)
            clearExtras()
            if !isDemo, let account, let nextHost = host?.id {
                let gen = generation
                Task {
                    await restoreChatPreviews(account: account, host: nextHost, generation: gen)
                    await restoreCachedCatalog(account: account, host: nextHost, generation: gen)
                    await restoreCachedBookmarks(account: account, host: nextHost, generation: gen)
                    await restoreCachedMacTabs(account: account, host: nextHost, generation: gen)
                }
            }
        }
    }

    private func restoreCachedMacTabs(account: String, host: String, generation: Int) async {
        publishTabs(await tabsCache.load(account: account, host: host), account: account, host: host, generation: generation)
    }

    private func publishTabs(_ cached: MacTabsCache.Entry?, account: String, host: String, generation: Int) {
        guard let cached, !Task.isCancelled, generation == self.generation, self.account == account,
              self.host?.id == host, macInventory == nil, !needsPairing else { return }
        publishedTabs = MacSpaceInventory(owner: MacSpaceOwner(account: account, host: host), rows: cached.spaces)
        macTabsSyncedAt = cached.syncedAt
    }

    private func restoreCachedBookmarks(account: String, host: String, generation: Int) async {
        publishBookmarks(await bookmarksCache.load(account: account, host: host), account: account, host: host, generation: generation)
    }

    private func publishBookmarks(_ cached: MacBookmarksCache.Entry?, account: String, host: String, generation: Int) {
        guard let cached, !Task.isCancelled, generation == self.generation, self.account == account,
              self.host?.id == host, macBookmarkSpaces.isEmpty, !needsPairing else { return }
        macBookmarkSpaces = cached.snapshot.spaces
        macBookmarksCanWrite = cached.snapshot.canWrite
        macBookmarksSyncedAt = cached.syncedAt
    }

    private func restoreChatPreviews(account: String, host: String, generation: Int, rows: [RemoteSession]? = nil) async {
        let restored = if let rows { rows } else { await cache.chats(account: account, host: host) }
        let saved = await cache.listSavedAt(account: account, host: host)
        guard !Task.isCancelled, generation == self.generation, self.account == account,
              self.host?.id == host, sessions.isEmpty, listedChatHost != host, !needsPairing else { return }
        if !restored.isEmpty {
            chatListDates[host] = saved
            sessions = survivingChats(restored, host: host)
            sidebarChatsByHost[host] = sessions
        }
    }

    private func refreshCatalog(host: String, force: Bool) {
        guard !catalogSuspended else { return }
        if force, catalogWaiting { stopCatalogRefresh() }
        guard catalogTask == nil, force || (catalogLoadedAt.map { $0.timeIntervalSinceNow < -300 } ?? true) else { return }
        if force || catalogLoadedAt != nil { catalogMissing = .all }
        let request = UUID()
        let generation = generation
        catalogRequest = request
        catalogTask = Task {
            defer {
                if catalogRequest == request {
                    catalogTask = nil
                    catalogRequest = nil
                    catalogWaiting = false
                }
            }
            let delays = [2, 10, 30, 60]
            var attempt = 0
            async let extras: Void = refreshExtras()
            while !Task.isCancelled, catalogRequest == request, self.host?.id == host, self.host?.state == .online {
                if await loadCatalog(host: host, generation: generation) { break }
                guard !Task.isCancelled, catalogRequest == request else { return }
                catalogWaiting = true
                do { try await catalogSleep(.seconds(delays[attempt])) } catch { return }
                if catalogRequest == request { catalogWaiting = false }
                attempt = min(attempt + 1, delays.count - 1)
            }
            await extras
        }
    }

    /// Projects and models change rarely, so they're fetched every few minutes, not every refresh.
    private func loadCatalog(host: String, generation: Int) async -> Bool {
        let missing = catalogMissing
        async let projects = missing.contains(.projects) ? try? await client.projects(host: host, retrying: false) : nil
        async let models = missing.contains(.models) ? try? await client.models(host: host, retrying: false) : nil
        async let features = missing.contains(.features) ? try? await client.features(host: host, retrying: false) : nil
        let (fetchedProjects, fetchedModels, fetchedFeatures) = await (projects, models, features)
        guard !Task.isCancelled, generation == self.generation, self.host?.id == host else { return false }
        if let fetchedProjects {
            self.projects = fetchedProjects
            catalogMissing.remove(.projects)
            if let id = newChat.projectID, !fetchedProjects.contains(where: { $0.id == id && !$0.archived }) { newChat.projectID = nil }
        }
        if let fetchedModels {
            self.models = fetchedModels
            catalogMissing.remove(.models)
            if let model = newChat.model, !fetchedModels.isEmpty, !fetchedModels.contains(where: { $0.matches(model) }) {
                newChat.chooseModel(nil)
            }
        }
        if let fetchedFeatures {
            self.features = fetchedFeatures
            catalogMissing.remove(.features)
            Task { await refreshMacBookmarks() }
            if fetchedFeatures.contains(.modelUsageReport) {
                refreshQuotaWidgetIfNeeded(host: host, generation: generation)
            }
        }
        let complete = catalogMissing.isEmpty
        catalogLoadedAt = complete ? .now : nil
        rememberCatalog(for: host)
        if complete, let account {
            let catalog = MacCache.Catalog(projects: self.projects, models: self.models, features: self.features.map(\.rawValue).sorted())
            Task { await cache.saveCatalog(catalog, account: account, host: host) }
        }
        return complete
    }

    /// Restores an archived Project on its Mac and keeps that host's catalog honest even if the user switched Macs.
    func restoreProject(_ project: String, host: String) async throws {
        if !isDemo { try await client.unarchiveProject(project, host: host) }
        if self.host?.id == host {
            if let index = projects.firstIndex(where: { $0.id == project }) {
                projects[index].archived = false
                rememberCatalog(for: host)
            } else {
                refreshCatalog(host: host, force: true)
            }
        } else if var cached = catalogsByHost[host], let index = cached.projects.firstIndex(where: { $0.id == project }) {
            cached.projects[index].archived = false
            catalogsByHost[host] = cached
        }
    }

    // MARK: New Projects

    /// Cloning a GitHub link needs a Mac that lets a phone clone (Mac builds with `project-clone-v1`).
    var canCloneProjects: Bool { isDemo || features.contains(.projectClone) }

    /// Makes a Project on the Mac and lists it at once, most recently used.
    func createProject(name: String, color: RemoteProjectColor, location: RemoteProjectLocation, host: String) async throws -> RemoteProject {
        var project: RemoteProject
        if isDemo {
            try await Task.sleep(for: .milliseconds(700))
            let id = RemoteProject.id(for: name)
            let folder = if case .folder(let path) = location { path } else { "/Users/demo/Aux/projects/\(id)" }
            project = RemoteProject(id: id, name: name.trimmingCharacters(in: .whitespacesAndNewlines), color: color.rawValue, workspacePath: folder)
        } else {
            project = try await client.createProject(name: name, color: color, location: location, host: host)
        }
        project.lastActiveAt = .now
        list(project, host: host)
        return project
    }

    func planProjectClone(_ link: String, host: String) async throws -> RemoteClonePlan {
        guard isDemo else { return try await client.planProjectClone(link, host: host) }
        try await Task.sleep(for: .milliseconds(600))
        let name = URL(string: link.trimmingCharacters(in: .whitespacesAndNewlines))?.pathComponents.dropFirst(2).first ?? "repository"
        let id = RemoteProject.id(for: name)
        return RemoteClonePlan(id: UUID().uuidString, name: name, projectID: id, destination: "/Users/demo/Aux/projects/\(id)", targetKind: "branch", targetName: "main")
    }

    /// Clones a planned link into a new Project and lists it; nil when it was cancelled.
    func cloneProject(_ plan: RemoteClonePlan, host: String) async throws -> RemoteProject? {
        if isDemo {
            try await Task.sleep(for: .seconds(2))
            let project = RemoteProject(id: plan.projectID, name: plan.name, workspacePath: plan.destination, lastActiveAt: .now)
            list(project, host: host)
            return project
        }
        guard let id = try await client.cloneProject(plan, host: host) else { return nil }
        // The Mac made it with its own name and folder: read them back rather than guess.
        let fetched = try? await client.projects(host: host)
        var project = fetched?.first { $0.id == id } ?? RemoteProject(id: id, name: plan.name, workspacePath: plan.destination)
        project.lastActiveAt = .now
        list(project, host: host)
        return project
    }

    func cancelProjectClone(_ plan: RemoteClonePlan, host: String) async {
        guard !isDemo else { return }
        try? await client.cancelProjectClone(plan, host: host)
    }

    private func list(_ project: RemoteProject, host: String) {
        guard self.host?.id == host else { return }
        projects.removeAll { $0.id == project.id }
        projects.append(project)
        rememberCatalog(for: host)
    }

    func saveDictationVocabulary(_ words: [String], project: String, account: String, host: String) async throws {
        guard self.account == account, self.host?.id == host else { throw CancellationError() }
        let saved = isDemo ? words : try await client.setDictationVocabulary(words, project: project, host: host)
        guard self.account == account, self.host?.id == host else { throw CancellationError() }
        if let index = projects.firstIndex(where: { $0.id == project }) {
            projects[index].dictationVocabulary = saved
            rememberCatalog(for: host)
        }
    }

    var instructionsSyncKey: String? {
        guard let account, let hostID = host?.id else { return nil }
        return "\(account)/\(hostID)"
    }

    func readAgentInstructions(account: String, host: String) async throws -> RemoteAgentInstructions {
        guard self.account == account, self.host?.id == host else { throw CancellationError() }
        if isDemo { return demoAgentInstructions }
        let loaded = try await client.agentInstructions(host: host)
        guard self.account == account, self.host?.id == host else { throw CancellationError() }
        return loaded
    }

    func saveAgentInstructions(_ instructions: RemoteAgentInstructions, text: String, account: String, host: String) async throws {
        guard self.account == account, self.host?.id == host else { throw CancellationError() }
        if isDemo {
            demoAgentInstructions = RemoteAgentInstructions(preamble: instructions.preamble, body: text.trimmingCharacters(in: .whitespacesAndNewlines))
            return
        }
        try await client.saveAgentInstructions(instructions, text: text, host: host)
    }

    /// The app icon counts every connected Mac's chats waiting on you, as the desktop's Dock badge does.
    private func showNeedsYouOnIcon() {
        guard Notifier.shared.isAllowed else { return }
        let count = needsYouAcrossMacs.count
        Task { try? await UNUserNotificationCenter.current().setBadgeCount(count) }
    }

    // MARK: Chats

    /// Folds a chat's latest stored record into the list, keeping what only the list knows (`RemoteSession.updated(by:)`).
    /// When `host` is given and isn't the selected Mac, updates only that Mac's sidebar cache.
    func upsert(_ session: RemoteSession, host hostID: String? = nil) {
        guard !session.ephemeral else { return }
        if let id = hostID ?? host?.id, wasDeleted(session.id, host: id) { return }
        if let hostID, self.host?.id != hostID {
            upsertSidebarCache(session, host: hostID)
            showNeedsYouOnIcon()
            return
        }
        if isDemo, session.knowsToolState { demoRecords[session.id] = session }
        if session.archivedAt != nil {
            if sessions.contains(where: { $0.id == session.id }) {
                sessions.removeAll { $0.id == session.id }
                if let currentHost = self.host?.id { sidebarChatsByHost[currentHost] = sessions }
            }
            if var archived = archivedChats {
                if let index = archived.firstIndex(where: { $0.id == session.id }) {
                    archived[index] = archived[index].updated(by: session)
                } else {
                    archived.insert(session, at: 0)
                }
                archivedChats = archived
            }
            showNeedsYouOnIcon()
            return
        }
        if sessions.contains(where: { $0.id == session.id }) {
            fold([session])
        } else {
            sessions.insert(session, at: 0)
            if let currentHost = self.host?.id { sidebarChatsByHost[currentHost] = sessions }
            foldSecondaryCaches([session])
        }
        archivedChats?.removeAll { $0.id == session.id }
        showNeedsYouOnIcon()
    }

    private func upsertSidebarCache(_ session: RemoteSession, host hostID: String) {
        var cached = sidebarChatsByHost[hostID] ?? []
        if session.archivedAt != nil {
            cached.removeAll { $0.id == session.id }
        } else if let index = cached.firstIndex(where: { $0.id == session.id }) {
            cached[index] = cached[index].updated(by: session)
        } else {
            cached.insert(session, at: 0)
        }
        sidebarChatsByHost[hostID] = cached
    }

    /// Stored records folded into the rows they belong to, as one change to the lists.
    private func fold(_ records: some Collection<RemoteSession>) {
        var rows = sessions
        for record in records {
            if record.status.isSettled, let host, let account {
                outbox.chatSettled(record.id, host: host.id, account: account)
            }
            guard let index = rows.firstIndex(where: { $0.id == record.id }) else { continue }
            rows[index] = rows[index].updated(by: record)
        }
        if rows != sessions {
            sessions = rows
            if let host { sidebarChatsByHost[host.id] = rows }
        }
        foldSecondaryCaches(records)
    }

    private func foldSecondaryCaches(_ records: some Collection<RemoteSession>) {
        if var all = allChats {
            var changed = false
            for record in records {
                if let index = all.firstIndex(where: { $0.id == record.id }) {
                    let row = all[index].updated(by: record)
                    if row != all[index] {
                        all[index] = row
                        changed = true
                    }
                }
            }
            if changed { allChats = all }
        }
        for key in Array(projectChats.keys) {
            guard var list = projectChats[key] else { continue }
            var changed = false
            for record in records {
                if let index = list.firstIndex(where: { $0.id == record.id }) {
                    let row = list[index].updated(by: record)
                    if row != list[index] {
                        list[index] = row
                        changed = true
                    }
                }
            }
            if changed { projectChats[key] = list }
        }
    }

    /// Records sample playbacks even when their chat isn't the one on screen.
    func recordDemoTurn(_ record: RemoteSession, messages: [RemoteMessage]) {
        guard isDemo, let index = sessions.firstIndex(where: { $0.id == record.id }) else { return }
        demoRecords[record.id] = record
        demoTranscripts[record.id] = messages
        sessions[index] = record.listRow
        if let host { sidebarChatsByHost[host.id] = sessions }
    }

    func finishDemoTurn(_ id: String, after delay: Duration, perform: @escaping @MainActor () -> Void) {
        cancelDemoTurn(id)
        demoTurns[id] = Task {
            do { try await Task.sleep(for: delay) } catch { return }
            guard !Task.isCancelled, isDemo else { return }
            demoTurns[id] = nil
            perform()
        }
    }

    func cancelDemoTurn(_ id: String) {
        demoTurns.removeValue(forKey: id)?.cancel()
    }

    private func clearDemoTurns() {
        demoTurns.values.forEach { $0.cancel() }
        demoTurns.removeAll()
        demoTranscripts.removeAll()
        demoRecords.removeAll()
    }

    func activitySession(_ id: String, host: String) -> RemoteSession? {
        let current = self.host?.id == host ? session(id) : nil
        if let current, current.parentID == nil { return current }
        guard let account else { return nil }
        return activitySessions[.mac(account: account, host: host, chat: id)]
            ?? current
            ?? sidebarChatsByHost[host]?.first { $0.id == id }
    }

    func retainActivityChild(_ session: RemoteSession, on hostID: String) {
        guard session.parentID != nil, host?.id == hostID, let account else { return }
        let destination = AgentLiveActivities.Destination.mac(account: account, host: hostID, chat: session.id)
        if app?.agentLiveActivities.tracked.contains(destination) == true, activitySessions[destination] != session {
            activitySessions[destination] = session
        }
    }

    func refreshActivitySessions(_ destinations: Set<AgentLiveActivities.Destination>) async {
        guard !isDemo, let account, let active = app?.agentLiveActivities.tracked else { return }
        for key in activitySessions.keys where !active.contains(key) { activitySessions[key] = nil }
        var byHost: [String: [String]] = [:]
        for destination in destinations {
            guard case .mac(let owner, let host, let chat) = destination, owner == account else { continue }
            byHost[host, default: []].append(chat)
        }
        let request = UUID()
        defer {
            for host in byHost.keys where activityRequests[host] == request { activityRequests[host] = nil }
        }
        await withTaskGroup(of: (String, [RemoteSession]?).self) { group in
            for (host, chats) in byHost {
                activityRequests[host] = request
                group.addTask { [client] in (host, try? await client.previews(of: chats, host: host)) }
            }
            for await (host, result) in group {
                guard !Task.isCancelled, self.account == account, let tracked = app?.agentLiveActivities.tracked else { return }
                guard let result, activityRequests[host] == request else { continue }
                let sessions = Dictionary(result.map { ($0.id, $0) }, uniquingKeysWith: { _, newest in newest })
                for id in byHost[host, default: []] {
                    let key = AgentLiveActivities.Destination.mac(account: account, host: host, chat: id)
                    guard tracked.contains(key) else { continue }
                    if let session = sessions[id] {
                        if activitySessions[key] != session { activitySessions[key] = session }
                    } else if var removed = activitySession(id, host: host), !removed.status.isSettled {
                        removed.status = .aborted
                        activitySessions[key] = removed
                    }
                }
            }
        }
    }

    func setPinned(_ session: RemoteSession, _ pinned: Bool, host hostID: String? = nil) {
        Haptics.tick()
        change(session.id, host: hostID) { $0.pinned = pinned }
        run(undo: { $0.pinned = !pinned }, id: session.id, host: hostID) { client, host in
            try await client.update(session.id, host: host, pinned: pinned)
        }
    }

    /// Opening a chat reads it, quietly.
    func markRead(_ session: RemoteSession) {
        guard session.unread else { return }
        change(session.id) { $0.unread = false }
        run(undo: { $0.unread = true }, id: session.id) { client, host in
            try await client.markRead(session.id, host: host)
        }
    }

    func setUnread(_ session: RemoteSession, _ unread: Bool, host hostID: String? = nil) {
        Haptics.tick()
        change(session.id, host: hostID) { $0.unread = unread }
        run(undo: { $0.unread = !unread }, id: session.id, host: hostID) { client, host in
            if unread {
                try await client.markUnread(session.id, host: host)
            } else {
                try await client.markRead(session.id, host: host)
            }
        }
    }

    func rename(_ session: RemoteSession, to title: String, host hostID: String? = nil) {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty, title != session.title else { return }
        let old = session.title
        change(session.id, host: hostID) { $0.title = title }
        run(undo: { $0.title = old }, id: session.id, host: hostID) { client, host in
            try await client.update(session.id, host: host, title: title)
        }
    }

    /// Archives a chat on its Mac (`host`, else the one on screen). `announces` shows the toast with Undo; a bulk action
    /// passes false and says it once for all of them.
    func archive(_ session: RemoteSession, host hostID: String? = nil, announces: Bool = true) {
        Haptics.close()
        let targetHost = hostID ?? host?.id
        let isCurrent = targetHost == host?.id
        let hadInSessions = isCurrent ? sessions.contains { $0.id == session.id } : sidebarChatsByHost[targetHost ?? ""]?.contains { $0.id == session.id } ?? false
        let hadInAllChats = isCurrent && allChats?.contains { $0.id == session.id } ?? false
        let matchingProjects = isCurrent ? projectChats.compactMap { $0.value.contains { $0.id == session.id } ? $0.key : nil } : []
        var archivedSession = session
        archivedSession.archivedAt = archivedSession.archivedAt ?? .now
        withAnimation(Motion.snappy) {
            if isCurrent {
                sessions.removeAll { $0.id == session.id }
                allChats?.removeAll { $0.id == session.id }
                for key in Array(projectChats.keys) { projectChats[key]?.removeAll { $0.id == session.id } }
                if var archived = archivedChats {
                    archived.removeAll { $0.id == session.id }
                    archived.insert(archivedSession, at: 0)
                    archivedChats = archived
                }
            }
            if let targetHost { sidebarChatsByHost[targetHost]?.removeAll { $0.id == session.id } }
        }
        if isDemo { demoRecords[session.id] = archivedSession }
        showNeedsYouOnIcon()
        if announces {
            app?.showToast("archivebox", "Chat archived") { [weak self] in self?.unarchive(archivedSession, host: targetHost) }
        }
        guard !isDemo, let host = targetHost else { return }
        Task {
            do { try await client.archive(session.id, host: host) } catch {
                guard !(error is CancellationError) else { return }
                restoreArchiveRollback(session, host: host, inSessions: hadInSessions, inAllChats: hadInAllChats, projectIDs: matchingProjects)
                app?.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    func unarchive(_ session: RemoteSession, host hostID: String? = nil) {
        Haptics.success()
        let targetHost = hostID ?? host?.id
        let isCurrent = targetHost == host?.id
        let hadInArchived = isCurrent && archivedChats?.contains { $0.id == session.id } ?? false
        var restored = session
        restored.archivedAt = nil
        withAnimation(Motion.snappy) {
            if isCurrent {
                archivedChats?.removeAll { $0.id == session.id }
                if !sessions.contains(where: { $0.id == restored.id }) { sessions.insert(restored, at: 0) }
                if var all = allChats, !all.contains(where: { $0.id == restored.id }) {
                    all.insert(restored, at: 0)
                    allChats = all
                }
                if let pid = restored.projectID, var list = projectChats[pid], !list.contains(where: { $0.id == restored.id }) {
                    list.insert(restored, at: 0)
                    projectChats[pid] = list
                }
            }
            if let targetHost { upsertSidebarCache(restored, host: targetHost) }
        }
        if isDemo { demoRecords[restored.id] = restored }
        showNeedsYouOnIcon()
        app?.showToast("arrow.uturn.backward", "Chat restored")
        guard !isDemo, let host = targetHost else { return }
        Task {
            do { try await client.unarchive(session.id, host: host) } catch {
                guard !(error is CancellationError) else { return }
                rollbackUnarchive(session, host: host, inArchived: hadInArchived)
                app?.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    /// Deletes a Mac chat with a moment to take it back. It's archived at once, so it leaves every list and no refresh
    /// brings it back; the Mac deletes it once the Undo toast has gone. Undo unarchives it.
    func delete(_ session: RemoteSession, host hostID: String? = nil) {
        let targetHost = hostID ?? host?.id
        archive(session, host: targetHost, announces: false)
        app?.showToast("trash", "Chat deleted") { [weak self] in self?.unarchive(session, host: targetHost) }
        guard !isDemo, let host = targetHost, let account else { return }
        Task { [weak self] in
            try? await Task.sleep(for: AppModel.undoWindow)
            guard let self, self.account == account, self.sidebarChatsByHost[host]?.contains(where: { $0.id == session.id }) != true,
                  !(self.host?.id == host && self.sessions.contains { $0.id == session.id }) else { return }
            do {
                try await self.client.deleteSession(session.id, host: host)
                await self.cache.forget(chat: session.id, account: account, host: host)
                guard self.account == account else { return }
                if self.host?.id == host { self.archivedChats?.removeAll { $0.id == session.id } }
                self.handleRemoteDeletion(session.id, host: host)
            } catch {
                guard self.account == account, !(error is CancellationError) else { return }
                self.app?.showToast("exclamationmark.triangle", "The chat stayed in Archived: \(error.localizedDescription)")
            }
        }
    }

    private func restoreArchiveRollback(_ session: RemoteSession, host: String, inSessions: Bool, inAllChats: Bool, projectIDs: [String]) {
        if inSessions { upsertSidebarCache(session, host: host) }
        guard self.host?.id == host else {
            showNeedsYouOnIcon()
            return
        }
        withAnimation(Motion.snappy) {
            archivedChats?.removeAll { $0.id == session.id }
            if inSessions, !sessions.contains(where: { $0.id == session.id }) { sessions.insert(session, at: 0) }
            if inAllChats, var all = allChats, !all.contains(where: { $0.id == session.id }) {
                all.insert(session, at: 0)
                allChats = all
            }
            for pid in projectIDs {
                if var list = projectChats[pid], !list.contains(where: { $0.id == session.id }) {
                    list.insert(session, at: 0)
                    projectChats[pid] = list
                }
            }
        }
        showNeedsYouOnIcon()
    }

    private func rollbackUnarchive(_ session: RemoteSession, host: String, inArchived: Bool) {
        sidebarChatsByHost[host]?.removeAll { $0.id == session.id }
        guard self.host?.id == host else {
            showNeedsYouOnIcon()
            return
        }
        withAnimation(Motion.snappy) {
            sessions.removeAll { $0.id == session.id }
            allChats?.removeAll { $0.id == session.id }
            if let pid = session.projectID { projectChats[pid]?.removeAll { $0.id == session.id } }
            if inArchived, var archived = archivedChats, !archived.contains(where: { $0.id == session.id }) {
                archived.insert(session, at: 0)
                archivedChats = archived
            }
        }
        showNeedsYouOnIcon()
    }

    private func change(_ id: String, host hostID: String? = nil, _ edit: (inout RemoteSession) -> Void) {
        let targetHost = hostID ?? host?.id
        if let targetHost, var sidebar = sidebarChatsByHost[targetHost], let index = sidebar.firstIndex(where: { $0.id == id }) {
            edit(&sidebar[index])
            sidebarChatsByHost[targetHost] = sidebar
        }
        guard hostID == nil || self.host?.id == hostID else { return }
        withAnimation(Motion.snappy) {
            if let index = sessions.firstIndex(where: { $0.id == id }) { edit(&sessions[index]) }
            if var all = allChats, let index = all.firstIndex(where: { $0.id == id }) {
                edit(&all[index])
                allChats = all
            }
            for key in Array(projectChats.keys) {
                if var list = projectChats[key], let index = list.firstIndex(where: { $0.id == id }) {
                    edit(&list[index])
                    projectChats[key] = list
                }
            }
            if var archived = archivedChats, let index = archived.firstIndex(where: { $0.id == id }) {
                edit(&archived[index])
                archivedChats = archived
            }
        }
        if isDemo, var record = demoRecords[id] {
            edit(&record)
            demoRecords[id] = record
        }
    }

    /// Sends a change the list already shows, and puts it back if the Mac says no.
    private func run(undo: @escaping (inout RemoteSession) -> Void, id: String, host hostID: String? = nil,
                     _ call: @escaping (RemoteControl, String) async throws -> Void) {
        guard !isDemo, let host = hostID ?? host?.id else { return }
        Task {
            do { try await call(client, host) } catch {
                change(id, host: host, undo)
                app?.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    // MARK: Alerts from the Mac

    /// Asks for notifications (when `ask`) and hands this device's push token to Aux. Without
    /// permission it stays quiet; the Mac's alerts would never show anyway.
    func enableAlerts(ask: Bool) async {
        guard isSignedIn, !isDemo else { return }
        if ask {
            guard await Notifier.shared.requestIfNeeded() else { return }
        } else {
            await Notifier.shared.refreshStatus()
            guard Notifier.shared.isAllowed else { return }
        }
        UIApplication.shared.registerForRemoteNotifications()
    }

    func didRegister(pushToken: Data) {
        guard isSignedIn, !isDemo else { return }
        self.pushToken = pushToken
        updateNotificationPreferences()
    }

    func updateNotificationPreferences() {
        guard let account = user?.id, !isDemo, let pushToken, let settings = app?.settings else { return }
        let kinds = settings.macNotificationKinds, preferences = settings.macNotificationPreferences
        let subscription = PushSubscription(token: pushToken, kinds: kinds, preferences: preferences)
        let previous = pushRegistration
        guard previous != nil || subscription != registeredPush else { return }
        previous?.cancel()
        // Wait for a superseded request before applying the new selection to the same device token.
        pushRegistration = Task {
            await previous?.value
            guard !Task.isCancelled, user?.id == account else { return }
            // Tried again, further apart each time: one failed call shouldn't leave the Mac's alerts off until the next launch.
            for delay in [0, 5, 30, 120, 600] {
                try? await Task.sleep(for: .seconds(delay))
                guard !Task.isCancelled, user?.id == account else { return }
                do {
                    let registration = try await client.registerPush(token: pushToken, environment: PushEnvironment.current, kinds: kinds, preferences: preferences,
                                                                         alertCategories: Notifier.Category.fromMac.map(\.rawValue))
                    guard !Task.isCancelled, user?.id == account else { return }
                    registeredPush = subscription
                    pushRegistration = nil
                    alertsFromMac = registration.delivering
                    return
                } catch {
                    guard !Task.isCancelled, user?.id == account else { return }
                    alertsFromMac = false
                }
            }
            pushRegistration = nil
        }
    }

    /// An alert's chat: switches to its Mac if needed, then opens it. A chat this device knows opens at once, drawn from
    /// its copy while the Mac is asked; only one it has never seen waits for the Mac.
    func openChat(_ id: String, host: String, requiredAccount: String? = nil) async {
        guard let app, !isDemo else { return }
        SpeedMarks.open(id)
        // From a cold launch the Macs aren't loaded yet, and the chat screen needs its Mac.
        await start()
        guard requiredAccount == nil || account == requiredAccount else { return }
        if !hosts.contains(where: { $0.id == host }) { await refresh() }
        guard requiredAccount == nil || account == requiredAccount, let account else { return }
        if selectedHostID != host, hosts.contains(where: { $0.id == host }) { selectedHostID = host }
        guard self.host?.id == host else { return }
        var known = sessions.first { $0.id == id } ?? sidebarChatsByHost[host]?.first { $0.id == id }
        var opening: MacChatOpening?
        if known == nil {
            opening = await cache.opening(of: id, account: account, host: host)
            known = opening?.record
            if known == nil { known = await cache.chats(account: account, host: host).first { $0.id == id } }
        }
        if let known {
            guard self.account == account, self.host?.id == host else { return }
            return await show(known, host: host, in: app, cached: opening)
        }
        do {
            let session = try await client.session(id, host: host)
            guard self.account == account, self.host?.id == host else { return }
            upsert(session, host: host)
            await show(session, host: host, in: app)
        } catch {
            if (error as? RemoteError)?.code == "NOT_FOUND" {
                if self.account == account { handleRemoteDeletion(id, host: host) }
            }
            if requiredAccount == nil || account == requiredAccount {
                app.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    private func show(_ chat: RemoteSession, host: String, in app: AppModel, cached: MacChatOpening? = nil) async {
        guard !wasDeleted(chat.id, host: host) else { return }
        if app.presentedTabID != nil { app.hideBrowser() }
        app.showChat(chatID: chat.id, prompt: nil)
        if !app.agent.isViewingRemoteChat(chat.id, host: host) { await app.agent.openRemote(chat, cached: cached) }
    }

    /// An approval answered without opening the chat: from its alert, or a swipe on its row. The chat on screen answers
    /// through its own card; otherwise the Mac is asked for the chat's current approval first, so an approval already
    /// answered elsewhere isn't answered twice. True once the Mac has the answer.
    @discardableResult
    func answer(_ suspensionID: String, in sessionID: String, host: String, decision: RemoteApprovalDecision) async -> Bool {
        guard let app else { return false }
        if isDemo { return answerDemo(suspensionID, in: sessionID, decision: decision) }
        // Answered from a cold launch, the sign-in kept from last time isn't picked up yet.
        await start()
        if app.agent.isViewingRemoteChat(sessionID, host: host), app.agent.pendingSuspension?.id == suspensionID {
            app.agent.answerApproval(suspensionID, decision: decision)
            return true
        }
        do {
            let session = try await client.session(sessionID, host: host)
            guard let suspension = session.suspension, suspension.id == suspensionID, suspension.isOpen else { return false }
            guard let response = suspension.quickAnswer(decision, chatMode: session.permissionMode) else {
                // An Allow the card wouldn't offer: say why, rather than send one the Mac's store refuses.
                if let refusal = suspension.approval(chatMode: session.permissionMode)?.refusal {
                    Notifier.shared.post(id: "agent.\(sessionID).unanswered", title: "Not allowed from here", body: refusal,
                                         category: .question, info: ["sessionId": sessionID, "host": host])
                }
                return false
            }
            try await client.resolve(suspension, in: sessionID, host: host, with: response)
            var answered = session
            answered.suspension?.isOpen = false
            answered.status = .running
            upsert(answered, host: host)
            Notifier.shared.cancelCardAlerts(forMacChat: sessionID)
            return true
        } catch let error as RemoteError where error.code == "NOT_FOUND" || error.code == "CONFLICT" {
            return false
        } catch {
            Notifier.shared.post(id: "agent.\(sessionID).unanswered", title: "Couldn’t answer your Mac", body: "Open the chat to answer it there.",
                                 category: .question, info: ["sessionId": sessionID, "host": host])
            return false
        }
    }

    /// The sample Mac takes an answer at once and carries on working.
    private func answerDemo(_ suspensionID: String, in sessionID: String, decision: RemoteApprovalDecision) -> Bool {
        guard var session = session(sessionID), session.suspension?.id == suspensionID else { return false }
        session.suspension = nil
        session.status = decision == .decline ? .idle : .running
        upsert(session)
        return true
    }

    /// Submits a quick answer to an open question card straight from the inbox without opening the full chat.
    @discardableResult
    func answerQuestion(_ suspensionID: String, in sessionID: String, host: String,
                        answers: [RemoteSuspensionResponse.QuestionAnswer]) async -> Bool {
        guard let app, !answers.isEmpty else { return false }
        if isDemo {
            guard var session = session(sessionID), session.suspension?.id == suspensionID else { return false }
            let questions = session.suspension?.questions ?? []
            let summary = answers.enumerated().map { index, item in
                let isSecret = questions.indices.contains(index) && questions[index].secret
                return isSecret ? "••••••" : item.answer
            }.joined(separator: ", ")
            session.suspension = nil
            session.status = .idle
            session.previewText = "Answered: \(summary)"
            upsert(session)
            return true
        }
        await start()
        let response = RemoteSuspensionResponse.answersWithEvidence(answers)
        if app.agent.isViewingRemoteChat(sessionID, host: host), let pending = app.agent.pendingSuspension, pending.id == suspensionID {
            app.agent.respond(to: pending, with: response)
            return true
        }
        do {
            let session = try await client.session(sessionID, host: host)
            guard let suspension = session.suspension, suspension.id == suspensionID, suspension.isOpen,
                  suspension.kind == .question else { return false }
            try await client.resolve(suspension, in: sessionID, host: host, with: response)
            var answered = session
            answered.suspension?.isOpen = false
            answered.status = .running
            upsert(answered, host: host)
            Notifier.shared.cancelCardAlerts(forMacChat: sessionID)
            return true
        } catch {
            return false
        }
    }

    /// Cancels an open question card from the inbox (interrupting the waiting run, matching the chat card's Cancel).
    @discardableResult
    func cancelQuestion(_ suspensionID: String, in sessionID: String, host: String) async -> Bool {
        guard let app else { return false }
        if isDemo {
            guard var session = session(sessionID), session.suspension?.id == suspensionID else { return false }
            session.suspension = nil
            session.status = .interrupted
            upsert(session)
            return true
        }
        await start()
        if app.agent.isViewingRemoteChat(sessionID, host: host), let pending = app.agent.pendingSuspension, pending.id == suspensionID {
            app.agent.cancelQuestions(pending)
            return true
        }
        do {
            try await client.interrupt(sessionID, host: host)
            if var existing = session(sessionID) {
                existing.suspension = nil
                existing.status = .interrupted
                upsert(existing, host: host)
            }
            Notifier.shared.cancelCardAlerts(forMacChat: sessionID)
            return true
        } catch {
            return false
        }
    }

    // MARK: What else the Mac offers

    /// The selected Mac’s open tabs. Every caller shares an in-flight list, including search and the agent.
    func refreshMacTabs() async {
        guard !isDemo, let account, let host, !needsPairing else { return }
        let generation = generation, id = host.id
        if macInventory == nil {
            await restoreCachedMacTabs(account: account, host: id, generation: generation)
            guard !Task.isCancelled, generation == self.generation, self.account == account, self.host?.id == id, !needsPairing else { return }
        }
        guard host.state == .online, macOffersExtras else { return }
        if let request = tabsRefresh, request.generation == generation {
            await request.task.value
            return
        }
        tabsRefresh?.task.cancel()
        let task = Task {
            do {
                let spaces = try await client.macTabs(host: id, includingUnassigned: true)
                guard !Task.isCancelled, generation == self.generation, self.account == account, self.host?.id == id, !needsPairing else { return }
                let now = Date.now
                withAnimation(Motion.snappy) {
                    publishedTabs = MacSpaceInventory(owner: MacSpaceOwner(account: account, host: id), rows: spaces)
                    macTabsSyncedAt = now
                }
                loadedMacTabs = true
                macTabsProblem = nil
                await tabsCache.save(spaces, syncedAt: now, account: account, host: id)
            } catch is CancellationError {
            } catch {
                guard !Task.isCancelled, generation == self.generation, self.account == account, self.host?.id == id, !needsPairing else { return }
                if let failure = error as? RemoteError, failure.isUnsupported {
                    macOffersExtras = false
                    macTabsProblem = "Update Aux on \(host.name) to see its open tabs."
                } else {
                    macTabsProblem = "Couldn’t load tabs from \(host.name)."
                }
            }
        }
        let request = Refresh(generation: generation, task: task)
        tabsRefresh = request
        await task.value
        if tabsRefresh?.id == request.id { tabsRefresh = nil }
    }

    /// The selected Mac’s Space bookmarks. Cached persistently in Application Support so they stay readable offline.
    func refreshMacBookmarks(force: Bool = false) async {
        guard !isDemo, let account, let host, !needsPairing else { return }
        let generation = generation, id = host.id
        if macBookmarkSpaces.isEmpty {
            await restoreCachedBookmarks(account: account, host: id, generation: generation)
            guard !Task.isCancelled, generation == self.generation, self.host?.id == id else { return }
        }
        guard host.state == .online else {
            macBookmarksProblem = nil
            return
        }
        guard macOffersBookmarks || force else { return }
        if let request = bookmarksRefresh, request.generation == generation {
            await request.task.value
            return
        }
        bookmarksRefresh?.task.cancel()
        let task = Task {
            macBookmarksLoading = true
            defer {
                if self.generation == generation, self.host?.id == id {
                    macBookmarksLoading = false
                }
            }
            do {
                let useLegacy = !catalogMissing.contains(.features) && !features.contains(.bookmarksSync)
                let fetched = try await client.macBookmarks(host: id, useLegacyExport: useLegacy)
                guard !Task.isCancelled, generation == self.generation, self.host?.id == id else { return }
                let previousByID = Dictionary(macBookmarkSpaces.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
                let mergedSpaces = fetched.spaces.map { space -> RemoteBookmarkSpace in
                    if !space.complete, space.isEmpty, let cached = previousByID[space.id], !cached.isEmpty {
                        var kept = cached
                        kept.name = space.name
                        kept.icon = space.icon
                        kept.isolated = space.isolated
                        kept.sync = space.sync
                        kept.complete = false
                        return kept
                    }
                    return space
                }
                let mergedSnapshot = RemoteBookmarksSnapshot(
                    exportRevision: fetched.exportRevision,
                    spaces: mergedSpaces,
                    canWrite: fetched.canWrite
                )
                let now = Date.now
                withAnimation(Motion.snappy) {
                    macBookmarkSpaces = mergedSpaces
                    macBookmarksCanWrite = fetched.canWrite
                    macBookmarksSyncedAt = now
                    macOffersBookmarks = true
                    macBookmarksProblem = nil
                }
                await bookmarksCache.save(mergedSnapshot, syncedAt: now, account: account, host: id)
            } catch is CancellationError {
            } catch {
                guard !Task.isCancelled, generation == self.generation, self.host?.id == id else { return }
                if let failure = error as? RemoteError, failure.isUnsupported {
                    macOffersBookmarks = false
                    macBookmarksCanWrite = false
                    macBookmarksProblem = "Update Aux on \(host.name) to sync its bookmarks."
                } else if let failure = error as? RemoteError, failure.code == "BROWSER_NOT_READY" {
                    macBookmarksProblem = "Open Aux on \(host.name) to sync its bookmarks."
                } else {
                    macBookmarksProblem = "Couldn’t sync bookmarks from \(host.name)."
                }
            }
        }
        let request = Refresh(generation: generation, task: task)
        bookmarksRefresh = request
        await task.value
        if bookmarksRefresh?.id == request.id { bookmarksRefresh = nil }
    }

    /// Saves a web bookmark directly into a Space (or folder) on the paired Mac and refreshes the local snapshot.
    /// Returns `true` when the Mac queued the write as deferred (for example while an isolated Space loads).
    @discardableResult
    func addMacBookmark(spaceID: String, root: RemoteBookmarkRoot? = nil, parentID: String? = nil, title: String, url: URL) async throws -> Bool {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = trimmed.isEmpty ? (url.host() ?? url.absoluteString) : trimmed
        if isDemo {
            let newID = UUID().uuidString.lowercased()
            mutateDemoBookmarks(spaceID: spaceID) { space in
                let targetRoot = root ?? space.defaultRoot
                let node = RemoteBookmarkNode(id: newID, kind: .url, root: targetRoot, parentID: parentID, title: label, url: url)
                Self.insertDemoNode(node, into: &space, root: targetRoot, parentID: parentID)
            }
            return false
        }
        guard let host = host?.id, isReady, macBookmarksCanWrite else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to save bookmarks there.")
        }
        let result = try await client.addMacBookmark(host: host, spaceID: spaceID, root: root, parentID: parentID, title: label, url: url)
        await refreshMacBookmarks(force: true)
        return result.deferred
    }

    /// Creates a bookmark folder in a Space (or inside another folder) on the paired Mac.
    /// Returns `true` when the Mac queued the write as deferred.
    @discardableResult
    func addMacBookmarkFolder(spaceID: String, root: RemoteBookmarkRoot? = nil, parentID: String? = nil, title: String) async throws -> Bool {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw RemoteError(code: "BAD_REQUEST", message: "Enter a folder name.")
        }
        if isDemo {
            let newID = UUID().uuidString.lowercased()
            mutateDemoBookmarks(spaceID: spaceID) { space in
                let targetRoot = root ?? space.defaultRoot
                let node = RemoteBookmarkNode(id: newID, kind: .folder, root: targetRoot, parentID: parentID, title: trimmed, children: [])
                Self.insertDemoNode(node, into: &space, root: targetRoot, parentID: parentID)
            }
            return false
        }
        guard let host = host?.id, isReady, macBookmarksCanWrite else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to create bookmark folders there.")
        }
        let result = try await client.addMacBookmarkFolder(host: host, spaceID: spaceID, root: root, parentID: parentID, title: trimmed)
        await refreshMacBookmarks(force: true)
        return result.deferred
    }

    /// Renames a synced Mac bookmark or folder. Returns `true` when the Mac queued the edit as deferred.
    @discardableResult
    func renameMacBookmark(_ node: RemoteBookmarkNode, to title: String) async throws -> Bool {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = trimmed.isEmpty ? node.displayTitle : trimmed
        if isDemo {
            withAnimation(Motion.snappy) {
                macBookmarkSpaces = macBookmarkSpaces.map { Self.mapDemoSpace($0) { Self.renameDemoNode($0, id: node.id, title: label) } }
                macBookmarksSyncedAt = .now
            }
            return false
        }
        guard let host = host?.id, isReady, macBookmarksCanWrite, node.isEditable else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to rename bookmarks there.")
        }
        let result = try await client.renameMacBookmark(host: host, id: node.id, title: label)
        await refreshMacBookmarks(force: true)
        return result.deferred
    }

    /// Removes a synced Mac bookmark or folder (and any nested items). Returns `true` when the Mac queued the edit as deferred.
    @discardableResult
    func removeMacBookmark(_ node: RemoteBookmarkNode) async throws -> Bool {
        if isDemo {
            withAnimation(Motion.snappy) {
                macBookmarkSpaces = macBookmarkSpaces.map { Self.mapDemoSpace($0) { Self.removeDemoNode($0, id: node.id) } }
                macBookmarksSyncedAt = .now
            }
            return false
        }
        guard let host = host?.id, isReady, macBookmarksCanWrite, node.isEditable else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to remove bookmarks there.")
        }
        let result = try await client.removeMacBookmark(host: host, id: node.id)
        await refreshMacBookmarks(force: true)
        return result.deferred
    }

    /// Verified Computer Use playbooks saved on the selected Mac.
    func computerPlaybooks() async throws -> [RemoteComputerPlaybook] {
        if isDemo { return demoPlaybooks }
        guard let host = host?.id, isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to view its playbooks.")
        }
        return try await client.computerPlaybooks(host: host)
    }

    /// Removes one saved Computer Use playbook on the selected Mac.
    func forgetComputerPlaybook(_ id: String) async throws {
        if isDemo {
            demoPlaybooks.removeAll { $0.id == id }
            return
        }
        guard let host = host?.id, isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to remove playbooks.")
        }
        try await client.forgetComputerPlaybook(id, host: host)
    }

    // MARK: Mac & Agent CLI Updates

    /// The installer may keep running after switching Macs or signing out. Only
    /// deliver its result or error to Settings for the selection that requested it.
    func updateResponse<Value: Sendable>(_ request: @MainActor () async throws -> Value) async throws -> Value {
        let account = account, hostID = host?.id, generation = generation
        let response: Result<Value, Error>
        do { response = .success(try await request()) }
        catch { response = .failure(error) }
        guard !Task.isCancelled, self.generation == generation, self.account == account, host?.id == hostID else {
            throw CancellationError()
        }
        return try response.get()
    }

    /// Inspects Aux browser version, Homebrew Cask state, and installed agent CLIs on the selected Mac.
    func updatesStatus(refresh: Bool = false) async throws -> RemoteUpdatesStatus {
        if isDemo {
            var snapshot = RemoteUpdatesStatus(
                daemonVersion: "1.0.0",
                checkedAt: .now,
                browserReachable: true,
                browserVersion: "1.0.0 (796)",
                chromiumVersion: "159.0.8154.59",
                homebrew: RemoteHomebrewStatus(brewInstalled: true, auxInstalledViaHomebrew: false),
                clis: [
                    RemoteCliUpdateItem(id: "claude", label: "Claude Code", product: "Claude Code", version: "2.1.42", state: "ready", compatibilityStatus: "supported", needsUpdate: false, installMethod: "homebrew", updateCommand: "brew upgrade claude-code", latestVersion: "2.1.48", latestCheckedAt: .now - 120, latestSource: "homebrew", updateAvailable: true),
                    RemoteCliUpdateItem(id: "codex", label: "Codex", product: "Codex CLI", version: "0.104.0", state: "ready", compatibilityStatus: "unsupported", needsUpdate: true, installMethod: "npm", updateCommand: "npm install -g @openai/codex@latest", latestVersion: "0.106.2", latestCheckedAt: .now - 120, latestSource: "npm", updateAvailable: true),
                    RemoteCliUpdateItem(id: "opencode", label: "OpenCode", product: "OpenCode", version: "1.3.4", state: "ready", compatibilityStatus: "supported", needsUpdate: false, installMethod: "homebrew", updateCommand: "brew upgrade opencode", latestVersion: "1.3.4", latestCheckedAt: .now - 120, latestSource: "homebrew", updateAvailable: false),
                ],
                installedCliCount: 3,
                outdatedCliCount: 2,
                updatableCliCount: 3
            )
            #if DEBUG
            if UserDefaults.standard.string(forKey: "AuxRemoteDemo") == "updates" {
                snapshot.jobs = RemoteUpdatesStatus(json: ["jobs": [[
                    "jobId": "demo", "status": "running", "targets": ["claude", "codex"],
                    "results": [["id": "claude", "ok": true, "newVersion": "2.1.42"]],
                ]]]).jobs
            }
            #endif
            return snapshot
        }
        guard let host = host?.id, isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to check for updates.")
        }
        return try await client.updatesStatus(host: host, refresh: refresh)
    }

    /// Triggers an Aux browser update check via Sparkle or Homebrew Cask on the selected Mac.
    func triggerBrowserUpdate(userInitiated: Bool = true, preferHomebrew: Bool = false) async throws -> RemoteBrowserUpdateResult {
        if isDemo {
            try await Task.sleep(for: .milliseconds(500))
            return RemoteBrowserUpdateResult(
                ok: true,
                method: preferHomebrew ? "homebrew" : "sparkle",
                status: "up-to-date",
                message: "Aux is up to date.",
                version: "1.0.0 (796)",
                checkedAt: .now
            )
        }
        guard let host = host?.id, isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to check for browser updates.")
        }
        return try await client.triggerBrowserUpdate(host: host, userInitiated: userInitiated, preferHomebrew: preferHomebrew)
    }

    /// Updates one installed agent CLI on the selected Mac.
    func updateCli(_ id: String) async throws -> RemoteCliUpdateResult {
        if isDemo {
            try await Task.sleep(for: .milliseconds(700))
            return RemoteCliUpdateResult(ok: true, id: id, product: id.capitalized, previousVersion: "0.104.0", newVersion: "0.105.0", durationMs: 700)
        }
        guard let host = host?.id, isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to update agent CLIs.")
        }
        return try await client.updateCli(id, host: host)
    }

    /// Updates all (or only outdated) installed agent CLIs on the selected Mac.
    func updateAllClis(onlyOutdated: Bool = false) async throws -> RemoteUpdateAllClisResult {
        if isDemo {
            try await Task.sleep(for: .milliseconds(900))
            return RemoteUpdateAllClisResult(ok: true, updated: 2, failed: 0, skipped: 0)
        }
        guard let host = host?.id, isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to update agent CLIs.")
        }
        return try await client.updateAllClis(host: host, onlyOutdated: onlyOutdated)
    }

    // MARK: Warm CLI Pool, Routine Triggers & Heartbeat

    @ObservationIgnored private var demoCliPool: RemoteCliPoolStatus?
    @ObservationIgnored private var demoRoutineTriggers: [String: RemoteRoutineTriggers] = [:]
    @ObservationIgnored private var demoHeartbeat: RemoteHeartbeatConfig?

    func providerCliPoolStatus() async throws -> RemoteCliPoolStatus? {
        if isDemo {
            let current = demoCliPool ?? RemoteDemo.cliPoolStatus
            demoCliPool = current
            return current
        }
        guard let host = host?.id, isReady else { return nil }
        return try await client.providerCliPoolStatus(host: host)
    }

    func providerCliRecycleWarm(provider: String? = nil, pid: Int? = nil, all: Bool? = nil) async throws -> RemoteCliRecycleResult {
        if isDemo {
            var current = demoCliPool ?? RemoteDemo.cliPoolStatus
            let targetAll = all == true || (provider == nil && pid == nil)
            var recycled: [Int] = []
            current.processes.removeAll { process in
                let matches = targetAll
                    || (pid != nil && process.pid == pid)
                    || (provider != nil && (process.provider == provider || process.cliID == provider))
                guard matches else { return false }
                if process.state == .busy && pid != process.pid { return false }
                recycled.append(process.pid)
                return true
            }
            current.summary = RemoteCliPoolSummary(json: nil, processes: current.processes)
            demoCliPool = current
            return RemoteCliRecycleResult(recycled: recycled.count, pids: recycled)
        }
        guard let host = host?.id, isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to recycle CLI processes.")
        }
        return try await client.providerCliRecycleWarm(provider: provider, pid: pid, all: all, host: host)
    }

    func routineTriggers(routineID: String) async throws -> RemoteRoutineTriggers? {
        if isDemo {
            let existing = demoRoutineTriggers[routineID] ?? RemoteDemo.routineTriggers(for: routineID)
            demoRoutineTriggers[routineID] = existing
            return existing
        }
        guard let host = host?.id, isReady else { return nil }
        return try await client.routineTriggers(routineID: routineID, host: host)
    }

    func setRoutineTriggers(routineID: String,
                            webhookEnabled: Bool? = nil, rotateWebhookSecret: Bool = false, webhookSecret: String? = nil,
                            fileWatch: RemoteRoutineTriggers.FileWatch? = nil, clearFileWatch: Bool = false,
                            gitEvent: RemoteRoutineTriggers.GitEvent? = nil, clearGitEvent: Bool = false,
                            channelDelivery: RemoteRoutineChannelDelivery? = nil, clearChannelDelivery: Bool = false) async throws -> RemoteRoutineTriggers {
        if isDemo {
            var next = demoRoutineTriggers[routineID] ?? RemoteDemo.routineTriggers(for: routineID)
            if let webhookEnabled { next.webhook.enabled = webhookEnabled }
            if rotateWebhookSecret {
                next.webhook.secret = "whsec_aux_\(UUID().uuidString.prefix(12).lowercased())"
            } else if let webhookSecret, !webhookSecret.isEmpty {
                next.webhook.secret = webhookSecret
            }
            if clearFileWatch { next.fileWatch = nil } else if let fileWatch { next.fileWatch = fileWatch }
            if clearGitEvent { next.gitEvent = nil } else if let gitEvent { next.gitEvent = gitEvent }
            if clearChannelDelivery { next.channelDelivery = nil } else if let channelDelivery { next.channelDelivery = channelDelivery }
            demoRoutineTriggers[routineID] = next
            return next
        }
        guard let host = host?.id, isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to update routine triggers.")
        }
        return try await client.setRoutineTriggers(
            routineID: routineID,
            webhookEnabled: webhookEnabled,
            rotateWebhookSecret: rotateWebhookSecret,
            webhookSecret: webhookSecret,
            fileWatch: fileWatch,
            clearFileWatch: clearFileWatch,
            gitEvent: gitEvent,
            clearGitEvent: clearGitEvent,
            channelDelivery: channelDelivery,
            clearChannelDelivery: clearChannelDelivery,
            host: host
        )
    }

    func heartbeat(projectID: String? = nil, cwd: String? = nil) async throws -> RemoteHeartbeatConfig? {
        if isDemo {
            let current = demoHeartbeat ?? RemoteDemo.heartbeatConfig
            demoHeartbeat = current
            return current
        }
        guard let host = host?.id, isReady else { return nil }
        return try await client.heartbeat(projectID: projectID, cwd: cwd, host: host)
    }

    func setHeartbeat(projectID: String? = nil, cwd: String? = nil,
                      enabled: Bool? = nil, intervalMs: Int? = nil,
                      activeHours: RemoteHeartbeatConfig.ActiveHours? = nil, clearActiveHours: Bool = false,
                      channelDelivery: RemoteRoutineChannelDelivery? = nil, clearChannelDelivery: Bool = false,
                      content: String? = nil) async throws -> RemoteHeartbeatConfig {
        if isDemo {
            var next = demoHeartbeat ?? RemoteDemo.heartbeatConfig
            if let enabled { next.enabled = enabled }
            if let intervalMs { next.intervalMs = max(60_000, intervalMs) }
            if clearActiveHours { next.activeHours = nil } else if let activeHours { next.activeHours = activeHours }
            if clearChannelDelivery { next.channelDelivery = nil } else if let channelDelivery { next.channelDelivery = channelDelivery }
            if let content { next.content = content; next.exists = true }
            demoHeartbeat = next
            return next
        }
        guard let host = host?.id, isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to update heartbeat settings.")
        }
        return try await client.setHeartbeat(
            projectID: projectID,
            cwd: cwd,
            enabled: enabled,
            intervalMs: intervalMs,
            activeHours: activeHours,
            clearActiveHours: clearActiveHours,
            channelDelivery: channelDelivery,
            clearChannelDelivery: clearChannelDelivery,
            content: content,
            host: host
        )
    }

    func runHeartbeatNow(projectID: String? = nil, cwd: String? = nil) async throws -> RemoteHeartbeatRunResult {
        if isDemo {
            var next = demoHeartbeat ?? RemoteDemo.heartbeatConfig
            let now = Date.now
            next.lastRunAt = now
            next.lastStatus = .ok
            next.lastSummary = "HEARTBEAT_OK — checked workspace cleanly."
            demoHeartbeat = next
            return RemoteHeartbeatRunResult(ran: true, status: .ok, summary: next.lastSummary ?? "HEARTBEAT_OK", sessionID: "s4", ranAt: now)
        }
        guard let host = host?.id, isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to run heartbeat.")
        }
        return try await client.runHeartbeatNow(projectID: projectID, cwd: cwd, host: host)
    }

    private func mutateDemoBookmarks(spaceID: String, _ edit: (inout RemoteBookmarkSpace) -> Void) {
        guard let index = macBookmarkSpaces.firstIndex(where: { $0.id == spaceID }) else { return }
        withAnimation(Motion.snappy) {
            edit(&macBookmarkSpaces[index])
            macBookmarksSyncedAt = .now
        }
    }

    private static func insertDemoNode(_ node: RemoteBookmarkNode, into space: inout RemoteBookmarkSpace,
                                       root: RemoteBookmarkRoot, parentID: String?) {
        func insert(into list: inout [RemoteBookmarkNode]) -> Bool {
            guard let parentID else {
                list.append(node)
                return true
            }
            for index in list.indices where list[index].isFolder {
                if list[index].id == parentID {
                    list[index].children.append(node)
                    return true
                }
                if insert(into: &list[index].children) { return true }
            }
            return false
        }
        switch root {
        case .bar: _ = insert(into: &space.bar)
        case .other: _ = insert(into: &space.other)
        case .mobile: _ = insert(into: &space.mobile)
        case .space: _ = insert(into: &space.space)
        }
    }

    private static func mapDemoSpace(_ space: RemoteBookmarkSpace, _ transform: ([RemoteBookmarkNode]) -> [RemoteBookmarkNode]) -> RemoteBookmarkSpace {
        var copy = space
        copy.bar = transform(copy.bar)
        copy.other = transform(copy.other)
        copy.mobile = transform(copy.mobile)
        copy.space = transform(copy.space)
        return copy
    }

    private static func renameDemoNode(_ list: [RemoteBookmarkNode], id: String, title: String) -> [RemoteBookmarkNode] {
        list.map { node in
            var copy = node
            if copy.id == id { copy.title = title }
            if copy.isFolder { copy.children = renameDemoNode(copy.children, id: id, title: title) }
            return copy
        }
    }

    private static func removeDemoNode(_ list: [RemoteBookmarkNode], id: String) -> [RemoteBookmarkNode] {
        list.compactMap { node -> RemoteBookmarkNode? in
            if node.id == id { return nil }
            var copy = node
            if copy.isFolder { copy.children = removeDemoNode(copy.children, id: id) }
            return copy
        }
    }

    /// Tabs, routines, skills, lifecycle, SSH inventory, compiled playbooks, handoff targets and route diagnostics on the selected Mac.
    func refreshExtras() async {
        guard !isDemo, let host, host.state == .online, !needsPairing, macOffersExtras else { return }
        let generation = generation, id = host.id
        await refreshMacTabs()
        guard !Task.isCancelled, generation == self.generation, self.host?.id == id, macOffersExtras else { return }
        async let routines = client.routines(host: id)
        async let skills = client.skills(host: id)
        async let fetchedLifecycle = try? client.lifecycle(host: id)
        async let fetchedSsh = try? client.sshHosts(host: id)
        async let fetchedPlaybooks = try? client.compiledPlaybooks(host: id)
        async let fetchedHandoff = try? client.handoffTargets(host: id)
        async let fetchedTailscale = try? client.tailscaleStatus(host: id)
        async let fetchedRoute = try? client.routeStatus(host: id)
        let (r, s, lc, ssh, pbs, ht, ts, rt) = await (try? routines, try? skills, fetchedLifecycle, fetchedSsh, fetchedPlaybooks, fetchedHandoff, fetchedTailscale, fetchedRoute)
        guard !Task.isCancelled, generation == self.generation, self.host?.id == id else { return }
        withAnimation(Motion.snappy) {
            if let r { macRoutines = r }
            if let s { self.skills = s }
            if let ssh { sshInventory = ssh }
            if let pbs { compiledPlaybooks = pbs }
            if let ht { handoffTargets = ht }
            if let ts { tailscaleStatus = ts }
            if let rt { routeStatus = rt }
        }
        if let lc { applyLifecycle(lc) }
    }

    func applyLifecycle(_ snapshot: RemoteLifecycleSnapshot) {
        lifecycle = snapshot
        let groupNames = Dictionary(snapshot.groups.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
        let needsByID = Dictionary(snapshot.needsYou.map { ($0.sessionID, $0.reason.rawValue) }, uniquingKeysWith: { first, _ in first })
        var updated = sessions
        var changed = false
        for index in updated.indices {
            let sid = updated[index].id
            if let state = snapshot.threads[sid] {
                if updated[index].settledAt != state.settledAt { updated[index].settledAt = state.settledAt; changed = true }
                if updated[index].snoozedUntil != state.snoozedUntil { updated[index].snoozedUntil = state.snoozedUntil; changed = true }
                let wakeRaw = state.snoozeWakeOn.map(\.rawValue)
                if updated[index].snoozeWakeOn != wakeRaw { updated[index].snoozeWakeOn = wakeRaw; changed = true }
                if updated[index].groupID != state.groupID { updated[index].groupID = state.groupID; changed = true }
                let resolvedName = state.groupID == nil ? nil : (state.groupName ?? state.groupID.flatMap { groupNames[$0] })
                if updated[index].groupName != resolvedName { updated[index].groupName = resolvedName; changed = true }
            } else {
                if updated[index].settledAt != nil { updated[index].settledAt = nil; changed = true }
                if updated[index].snoozedUntil != nil { updated[index].snoozedUntil = nil; changed = true }
                if !updated[index].snoozeWakeOn.isEmpty { updated[index].snoozeWakeOn = []; changed = true }
                if updated[index].groupID != nil { updated[index].groupID = nil; changed = true }
                if updated[index].groupName != nil { updated[index].groupName = nil; changed = true }
            }
            let reason = needsByID[sid]
            if updated[index].needsYouReason != reason {
                updated[index].needsYouReason = reason
                changed = true
            }
        }
        if changed {
            sessions = updated
            if let host { sidebarChatsByHost[host.id] = updated }
        } else {
            arrange()
        }
        showNeedsYouOnIcon()
    }

    // MARK: Mission Control Lifecycle (Settle, Snooze, Needs You, Thread Groups)

    /// Settles or reopens a chat on its Mac (`host`, else the one on screen), at once, with Undo on the toast.
    /// `announces` false leaves the toast to a bulk action, which says it once.
    func settle(_ session: RemoteSession, settled: Bool, host hostID: String? = nil, announces: Bool = true) {
        Haptics.success()
        let oldSettledAt = session.settledAt
        change(session.id, host: hostID) {
            $0.settledAt = settled ? .now : nil
            if settled { $0.snoozedUntil = nil }
        }
        if announces { announceSettle(session, settled: settled, host: hostID) }
        guard !isDemo, let host = hostID ?? host?.id else { return }
        Task {
            do {
                let result = try await client.settleSession(session.id, settled: settled, host: host)
                change(session.id, host: host) { $0.settledAt = result.settledAt }
                if announces, settled, result.stoppedServers || result.removedWorktree != nil {
                    var parts: [String] = []
                    if result.stoppedServers { parts.append("stopped servers") }
                    if result.removedWorktree != nil { parts.append("cleaned worktree") }
                    announceSettle(session, settled: true, host: host, detail: parts.joined(separator: ", "))
                }
            } catch {
                change(session.id, host: host) { $0.settledAt = oldSettledAt }
                Haptics.error()
                app?.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    /// Snoozes (or with nil, wakes) a chat on its Mac (`host`, else the one on screen), at once; a snooze's toast offers
    /// Undo, which puts back the snooze it had. `announces` false leaves the toast to a bulk action.
    func snooze(_ session: RemoteSession, until: Date?, wakeOn: [RemoteSnoozeWakeTrigger] = [.timer, .error, .approval],
                host hostID: String? = nil, announces: Bool = true) {
        Haptics.tick()
        let oldUntil = session.snoozedUntil
        let oldWake = session.snoozeWakeOn
        change(session.id, host: hostID) {
            $0.snoozedUntil = until
            $0.snoozeWakeOn = until == nil ? [] : wakeOn.map(\.rawValue)
            if until != nil { $0.settledAt = nil }
        }
        if announces {
            var undo: (@MainActor () -> Void)?
            if until != nil {
                undo = { [weak self] in
                    let wasSnoozed = oldUntil.map { $0 > .now } ?? false
                    self?.snooze(session, until: wasSnoozed ? oldUntil : nil, wakeOn: oldWake.compactMap(RemoteSnoozeWakeTrigger.init(rawValue:)),
                                 host: hostID, announces: false)
                }
            }
            app?.showToast(until == nil ? "bell" : "moon.zzz", until == nil ? "Thread unsnoozed" : "Thread snoozed", undo: undo)
        }
        guard !isDemo, let host = hostID ?? host?.id else { return }
        Task {
            do {
                let result = try await client.snoozeSession(session.id, until: until, wakeOn: wakeOn, host: host)
                change(session.id, host: host) {
                    $0.snoozedUntil = result.snoozedUntil
                    $0.snoozeWakeOn = result.wakeOn.map(\.rawValue)
                }
            } catch {
                change(session.id, host: host) {
                    $0.snoozedUntil = oldUntil
                    $0.snoozeWakeOn = oldWake
                }
                Haptics.error()
                app?.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    func dismissNeedsYou(_ session: RemoteSession, host hostID: String? = nil) {
        Haptics.tick()
        let oldReason = session.needsYouReason
        change(session.id, host: hostID) { $0.needsYouReason = nil }
        if hostID == nil || hostID == host?.id, var lc = lifecycle {
            lc.needsYou.removeAll { $0.sessionID == session.id }
            lc.needsYouCount = lc.needsYou.count
            lifecycle = lc
        }
        arrange()
        guard !isDemo, let host = hostID ?? host?.id else { return }
        Task {
            do {
                try await client.dismissNeedsYou(session.id, host: host)
            } catch {
                change(session.id, host: host) { $0.needsYouReason = oldReason }
                app?.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    func setGroup(_ session: RemoteSession, groupID: String?, groupName: String? = nil, host hostID: String? = nil) {
        Haptics.tick()
        let oldGroupID = session.groupID
        let oldGroupName = session.groupName
        let resolvedID = groupID ?? (groupName?.nilIfEmpty != nil ? "grp-\(UUID().uuidString.prefix(8).lowercased())" : nil)
        change(session.id, host: hostID) {
            $0.groupID = resolvedID
            $0.groupName = resolvedID == nil ? nil : (groupName ?? oldGroupName)
        }
        guard !isDemo, let host = hostID ?? host?.id else { return }
        Task {
            do {
                let result = try await client.setSessionGroup(session.id, groupID: groupID, groupName: groupName, host: host)
                change(session.id, host: host) {
                    $0.groupID = result.groupID
                    $0.groupName = result.groupName
                }
            } catch {
                change(session.id, host: host) {
                    $0.groupID = oldGroupID
                    $0.groupName = oldGroupName
                }
                Haptics.error()
                app?.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    private func announceSettle(_ session: RemoteSession, settled: Bool, host hostID: String?, detail: String? = nil) {
        let text = detail.map { "Settled · \($0)" } ?? (settled ? "Thread settled" : "Thread reopened")
        guard settled else {
            app?.showToast("arrow.uturn.backward", text)
            return
        }
        app?.showToast("checkmark.circle", text) { [weak self] in self?.settle(session, settled: false, host: hostID, announces: false) }
    }

    // MARK: SSH Remote Projects

    func loadSshDetectedProjects(sshHostID: String, rootPath: String? = nil) async throws -> [RemoteSshDetectedProject] {
        if isDemo { return RemoteDemo.sshDetectedProjects[sshHostID] ?? [] }
        guard let host = host?.id, isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to inspect SSH projects.")
        }
        return try await client.sshDetectProjects(host: host, sshHostID: sshHostID, rootPath: rootPath)
    }

    func createSshProject(sshHostID: String, remotePath: String, name: String, color: RemoteProjectColor, host: String) async throws -> RemoteProject {
        var project: RemoteProject
        if isDemo {
            try await Task.sleep(for: .milliseconds(500))
            let id = RemoteProject.id(for: name)
            project = RemoteProject(id: id, name: name.trimmingCharacters(in: .whitespacesAndNewlines), color: color.rawValue, workspacePath: remotePath, lastActiveAt: .now)
            sshInventory.bindings[id] = RemoteSshProjectBinding(projectID: id, hostID: sshHostID, remotePath: remotePath)
        } else {
            let created = try await client.sshCreateProject(host: host, name: name, color: color, sshHostID: sshHostID, remotePath: remotePath)
            project = created.project
            project.lastActiveAt = .now
            if let binding = created.binding {
                sshInventory.bindings[project.id] = binding
            } else if let updatedInventory = try? await client.sshHosts(host: host) {
                sshInventory = updatedInventory
            }
        }
        list(project, host: host)
        return project
    }

    // MARK: Compiled Playbooks ("Teach Once, Run for $0")

    func refreshCompiledPlaybooks() async {
        if isDemo { return }
        guard let host = host?.id, isReady else { return }
        if let fetched = try? await client.compiledPlaybooks(host: host) {
            withAnimation(Motion.snappy) { compiledPlaybooks = fetched }
        }
    }

    func runCompiledPlaybook(_ playbook: RemoteCompiledPlaybook, params: [String: JSONValue] = [:],
                             runID: String = UUID().uuidString) async throws -> RemotePlaybookRunResult {
        if isDemo {
            let total = max(1, playbook.steps.count)
            var executedSteps: [RemotePlaybookRunStep] = []
            for (index, step) in playbook.steps.enumerated() {
                activePlaybookProgress[runID] = RemotePlaybookRunProgress(
                    runID: runID,
                    playbookID: playbook.id,
                    playbookName: playbook.name,
                    stepIndex: index,
                    stepCount: total,
                    stepIntent: step.intent,
                    status: "running",
                    llmCalls: 0,
                    repaired: false,
                    durationMs: (index + 1) * 320
                )
                try await Task.sleep(for: .milliseconds(360))
                let healedStep = !playbook.repairs.isEmpty && index == total - 1
                executedSteps.append(.init(index: index, domain: step.domain, intent: step.intent,
                                           status: healedStep ? .healed : .ok, durationMs: 320))
            }
            let healed = !playbook.repairs.isEmpty
            let final = RemotePlaybookRunProgress(
                runID: runID,
                playbookID: playbook.id,
                playbookName: playbook.name,
                stepIndex: total - 1,
                stepCount: total,
                stepIntent: playbook.steps.last?.intent ?? "Done",
                status: healed ? "healed" : "ok",
                llmCalls: 0,
                repaired: healed,
                durationMs: total * 340
            )
            activePlaybookProgress[runID] = final
            if let idx = compiledPlaybooks.firstIndex(where: { $0.id == playbook.id }) {
                var stats = compiledPlaybooks[idx].stats ?? RemotePlaybookStats()
                stats.runs += 1
                stats.lastRunAt = .now
                stats.lastDurationMs = final.durationMs
                stats.lastLlmCalls = 0
                stats.lastStatus = final.status
                compiledPlaybooks[idx].stats = stats
            }
            return RemotePlaybookRunResult(ok: true, runID: runID, playbookID: playbook.id, playbookName: playbook.name,
                                           status: healed ? .healed : .ok, durationMs: final.durationMs, llmCalls: 0,
                                           repaired: healed, repairEntry: playbook.repairs.last, steps: executedSteps)
        }
        guard let host = host?.id, isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to run Fast Actions.")
        }
        let result = try await client.runCompiledPlaybook(playbook.id, params: params, runID: runID, host: host)
        await refreshCompiledPlaybooks()
        return result
    }

    func revertPlaybookRepair(_ playbook: RemoteCompiledPlaybook, repairID: String? = nil) async throws {
        if isDemo {
            if let idx = compiledPlaybooks.firstIndex(where: { $0.id == playbook.id }) {
                if let repairID { compiledPlaybooks[idx].repairs.removeAll { $0.id == repairID } }
                else { compiledPlaybooks[idx].repairs.removeAll() }
            }
            return
        }
        guard let host = host?.id, isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to revert this repair.")
        }
        _ = try await client.revertPlaybookRepair(playbook.id, repairID: repairID, host: host)
        await refreshCompiledPlaybooks()
    }

    func deleteCompiledPlaybook(_ playbook: RemoteCompiledPlaybook) async throws {
        if isDemo {
            compiledPlaybooks.removeAll { $0.id == playbook.id }
            return
        }
        guard let host = host?.id, isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to delete this Fast Action.")
        }
        try await client.deleteCompiledPlaybook(playbook.id, host: host)
        compiledPlaybooks.removeAll { $0.id == playbook.id }
    }

    // MARK: Thread Handoff

    func refreshHandoffTargets() async {
        if isDemo { return }
        guard let host = host?.id, isReady else { return }
        if let targets = try? await client.handoffTargets(host: host) {
            handoffTargets = targets
        }
    }

    func prepareHandoff(sessionID: String, includeWorkingTree: Bool) async throws -> RemoteHandoffPreview {
        if isDemo {
            return RemoteHandoffPreview(
                sessionID: sessionID,
                title: session(sessionID)?.displayTitle ?? "Coding Chat",
                messageCount: 8,
                hasGitRepo: true,
                branch: "feat/ios-coding-parity",
                head: "e4f5a6b",
                dirtyCount: includeWorkingTree ? 3 : 0,
                untrackedCount: includeWorkingTree ? 1 : 0,
                estimatedBytes: includeWorkingTree ? 42_600 : 12_400
            )
        }
        guard let host = host?.id, isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to transfer this thread.")
        }
        return try await client.prepareHandoff(session: sessionID, includeWorkingTree: includeWorkingTree, host: host)
    }

    func sendHandoff(sessionID: String, target: RemoteHandoffTarget, remotePath: String? = nil,
                     includeWorkingTree: Bool, archiveSource: Bool = false) async throws -> RemoteHandoffResult {
        if isDemo {
            try await Task.sleep(for: .milliseconds(650))
            return RemoteHandoffResult(handoffID: "ho-\(UUID().uuidString.prefix(8))", status: "completed",
                                       targetKind: target.kind, targetID: target.id, targetName: target.name,
                                       remoteSessionID: "remote-\(sessionID)", remotePath: remotePath,
                                       bytesTransferred: includeWorkingTree ? 42_600 : 12_400, canRollback: true)
        }
        guard let host = host?.id, isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to transfer this thread.")
        }
        return try await client.sendHandoff(session: sessionID, targetKind: target.kind, targetID: target.id,
                                            remotePath: remotePath, includeWorkingTree: includeWorkingTree,
                                            archiveSource: archiveSource, host: host)
    }

    func rollbackHandoff(handoffID: String) async throws {
        if isDemo {
            try await Task.sleep(for: .milliseconds(350))
            return
        }
        guard let host = host?.id, isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to roll back this transfer.")
        }
        _ = try await client.rollbackHandoff(handoffID, host: host)
    }

    // MARK: Tailscale & Route Discovery

    func refreshRoutes() async {
        if isDemo { return }
        guard let host = host?.id, isReady else { return }
        async let ts = try? client.tailscaleStatus(host: host)
        async let rt = try? client.routeStatus(host: host)
        let (fetchedTS, fetchedRT) = await (ts, rt)
        tailscaleStatus = fetchedTS
        routeStatus = fetchedRT
    }

    func openOnMac(_ url: URL, owner: MacSpaceOwner?, space: RemoteMacSpace?) async throws {
        guard let owner, spaceOwner == owner else { throw RemoteError(code: "HOST_OFFLINE", message: "Your Mac is offline.") }
        guard !isDemo else { return }
        // An unloaded isolated profile uses its Space ID as a placeholder. It isn't a routable profile.
        let target = space?.isLoaded == true ? space : nil
        try await client.openOnMac(url, host: owner.host, profile: target?.profileID, space: target?.spaceID)
    }

    func run(_ routine: RemoteRoutine) {
        Haptics.success()
        app?.showToast("play.circle", "Running “\(routine.name)” on \(host?.name ?? "your Mac")")
        guard !isDemo, let host = host?.id else { return }
        Task {
            do {
                try await client.runRoutine(routine.id, host: host)
                await refresh()
            } catch {
                Haptics.error()
                app?.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    /// A confirm card's screenshot, read once per chat through the files channel.
    func file(_ path: String, in session: String) async throws -> Data {
        guard let host = host?.id else { throw RemoteError(code: "HOST_OFFLINE", message: "Your Mac is offline.") }
        let key = "\(host)\u{0}\(session)\u{0}\(path)" as NSString
        if let cached = files.object(forKey: key) { return cached as Data }
        let data = try await client.file(path, in: session, host: host)
        files.setObject(data as NSData, forKey: key, cost: data.count)
        return data
    }
    #if DEBUG
    func loadOutboxDemo() throws {
        guard isDemo, let host, let user else { return }
        let fixtures = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        let notes = fixtures.appending(path: "checkout-notes.md")
        try FileManager.default.createDirectory(at: fixtures, withIntermediateDirectories: true)
        try Data("Checkout on mobile: submit jumps down when the keyboard closes.".utf8).write(to: notes)
        let demo = RemoteOutbox(directory: fixtures.appending(path: "Outbox"))
        try demo.enqueue(text: "Check why the checkout button jumps on iPhone.", attachments: [AttachmentFile.attachment(for: notes)],
                         account: user.id, host: host, session: "s1", chatTitle: "Checkout layout", newChat: nil)
        try demo.enqueue(text: "Compare the pricing page with the latest design.", attachments: [],
                         account: user.id, host: host, session: nil, newChat: .init())
        outbox = demo
        bindOutbox()
    }
    #endif

    /// `sample` is the sample Mac anyone can try from the sign-in screen, App Review included, since
    /// a real one needs a Mac signed in to the same account. `signed-out`, `email`, `allow`, `connecting`, `code`, `ready`,
    /// `offline` and `off` are for screenshots; `connected` shows connecting hand over to the Mac.
    func loadDemo(_ mode: String) {
        clearDemoTurns()
        if beforeDemo == nil { beforeDemo = (selectedHostID, newChat) }
        signInTask?.cancel()
        cancelLocalPairing()
        sessionEvents?.close()
        sessionEvents = nil
        stopEventTick()
        resetSecondaryChatLists()
        feedState = .polling
        demoAgentInstructions = RemoteAgentInstructions()
        demoPlaybooks = RemoteDemo.playbooks
        isDemo = true
        generation += 1
        hasLoaded = true
        switch mode {
        case "signed-out":
            user = nil
            macBookmarkSpaces = []
            macBookmarksCanWrite = false
            macBookmarksSyncedAt = nil
            macBookmarksProblem = nil
        case "email":
            user = nil
            signsInByEmail = true
            macBookmarkSpaces = []
            macBookmarksCanWrite = false
            macBookmarksSyncedAt = nil
            macBookmarksProblem = nil
        case "code", "allow":
            user = nil
            macBookmarkSpaces = []
            macBookmarksCanWrite = false
            macBookmarksSyncedAt = nil
            macBookmarksProblem = nil
            signIn = .waiting(RemoteSignInRequest(email: "taylor@example.com", deviceName: Self.deviceName, deviceCode: "demo",
                                                  userCode: "K7QX-M2PD", expiresAt: .now + 572, pairing: mode == "allow"))
        case "connecting":
            user = nil
            macBookmarkSpaces = []
            macBookmarksCanWrite = false
            macBookmarksSyncedAt = nil
            macBookmarksProblem = nil
            signIn = .pairing
        case "connected":
            // Connecting, then the paired Mac, as a sign-in that just paired hands over: the step to check by eye.
            user = nil
            signIn = .pairing
            let generation = generation
            Task {
                try? await Task.sleep(for: .seconds(2.5))
                guard self.generation == generation else { return }
                loadDemo("ready")
                signIn = .idle
            }
        default:
            let sample = mode == "sample"
            user = RemoteUser(id: "u1", email: sample ? "sample@example.com" : "taylor@example.com")
            hosts = named([RemoteHost(id: "h1", deviceName: sample ? "Sample Mac" : "Taylor’s MacBook Pro", remoteControlEnabled: mode != "off",
                                      online: mode != "offline", lastSeenAt: .now - (mode == "offline" ? 1_380 : 0))])
            selectedHostID = "h1"
            let demo = RemoteDemo.self
            projects = demo.projects
            models = demo.models
            features = [.codeReview, .planMode, .devServerStop, .bookmarksSync, .swarm]
            #if DEBUG
            if UserDefaults.standard.bool(forKey: "AuxPairedWidgetsDemo") { features.formUnion([.widgets, .widgetState]) }
            #endif
            #if DEBUG
            if UserDefaults.standard.bool(forKey: "AuxTailscalePreviewDemo") { features.insert(.tailscalePreviews) }
            if UserDefaults.standard.bool(forKey: "AuxPairedPreviewDemo") { features.insert(.pairedPreviews) }
            if UserDefaults.standard.bool(forKey: "AuxPreviewAlertsDemo") { features.insert(.previewReadyAlerts) }
            if UserDefaults.standard.bool(forKey: "AuxQuestionEvidenceDemo") { features.insert(.questionEvidence) }
            if mode == "model-usage" { features.insert(.modelUsageReport) }
            if mode == "github-issues" { features.insert(.gitHubIssueWrites) }
            if mode == "project-repositories" { features.insert(.projectRepositoryReview) }
            if mode == "mcp-app" { features.insert(.mcpApps) }
            if mode == "archived-project", let index = projects.firstIndex(where: { $0.id == "p4" }) {
                projects[index].archived = true
            }
            if UserDefaults.standard.bool(forKey: "AuxVocabularyDemo") {
                features.insert(.dictationVocabulary)
                features.insert(.dictationVocabulary100)
                if let project = projects.firstIndex(where: { $0.id == "p2" }) {
                    projects[project].dictationVocabulary = ["Tailscale Serve", "Aux daemon", "WebKit"]
                }
            }
            #endif
            sessions = mode == "loading" || mode == "empty" ? [] : demo.sessions
            #if DEBUG
            if UserDefaults.standard.bool(forKey: "AuxSecondMacDemo") {
                // A second Mac on the account, for the Code inbox across Macs (`-AuxSecondMacDemo YES`).
                let second = demo.secondMac
                hosts = named([hosts[0], second])
                sidebarChatsByHost = ["h1": sessions, second.id: demo.secondMacSessions]
                catalogsByHost[second.id] = CatalogSnapshot(projects: demo.secondMacProjects, models: models, features: features,
                                                            missing: [], loadedAt: .now)
            }
            #endif
            demoDevServers = demo.devServers
            listedChatHost = mode == "loading" ? nil : "h1"
            publishedTabs = spaceOwner.map { MacSpaceInventory(owner: $0, rows: demo.spaces) }
            macBookmarkSpaces = demo.bookmarkSpaces
            macBookmarksCanWrite = mode != "offline" && mode != "off"
            macBookmarksSyncedAt = .now - 45
            macBookmarksLoading = false
            macBookmarksProblem = nil
            macOffersBookmarks = true
            loadedMacTabs = true
            macTabsSyncedAt = .now - 45
            macTabsProblem = nil
            macRoutines = demo.routines
            skills = demo.skills
            sshInventory = demo.sshInventory
            compiledPlaybooks = demo.compiledPlaybooks
            handoffTargets = demo.handoffTargets
            newChat = NewChat(projectID: "p1", model: demo.models[0].selection(), access: .auto)
            if mode == "tailscale" { protection = .tailscaleServe }
            #if DEBUG
            if mode == "plan-ready" {
                var planned = RemoteSession(id: "plan-ready", title: "Update the search filter", status: .idle,
                                            projectID: "p1", model: demo.models[5].selection(), permissionMode: .auto)
                planned.planMode = true
                sessions.append(planned)
                newChat.chooseModel(demo.models[5].selection())
            }
            if mode == "model-picker" {
                let cursor = RemoteModel(id: "auto", name: "Auto", provider: "cursor-sdk",
                                         thinkingLevels: ["off", "minimal", "low", "medium", "high"], supportsFastMode: true,
                                         providerName: "Cursor Work", fastModeState: .cooldown(retryAt: .now + 1_800))
                var preview = cursor
                preview.id = "auto-preview"
                models = [cursor, preview] + models
                newChat.chooseModel(cursor.selection())
            }
            if mode == "project-repositories" {
                sessions.append(.init(id: "sample-storefront-worktree", title: "Storefront worktree", status: .idle,
                                      projectID: "p1", model: demo.models[0].selection()))
                sessions.append(.init(id: "sample-payments-worktree", title: "Payments API worktree", status: .idle,
                                      projectID: "p1", model: demo.models[0].selection()))
            }
            if mode == "acp-controls", let index = sessions.firstIndex(where: { $0.id == "s4" }) {
                features.insert(.acpThreadControls)
                let option = demo.providerModel
                models.insert(option, at: 0)
                sessions[index].model = option.selection()
                skills.append(.init(name: "review", description: "Use your Aux review instructions"))
            }
            if mode == "async-question" || mode == "async-question-sending",
               let index = sessions.firstIndex(where: { $0.id == "s3" }),
               let question = RemoteProviderQuestion(json: [
                    "id": .string("async-" + String(repeating: "b", count: 40)),
                    "status": .string(mode == "async-question" ? "pending" : "sending"),
                    "provider": .string(demo.models[2].provider),
                    "questions": [["header": "Preview database", "question": "Which database should the preview use?",
                                   "options": [["label": "SQLite"], ["label": "Postgres"]]]],
               ]) {
                features.formUnion([.codexAsyncQuestions, .questionEvidence])
                sessions[index].model = demo.models[2].selection()
                sessions[index].providerQuestions = [question]
            }
            if UserDefaults.standard.bool(forKey: "AuxNamedCodexDemo") {
                let work = RemoteModel(id: demo.models[2].id, name: demo.models[2].name,
                                       provider: "openai-codex-login-0a1b2c3d4e5f", reasoning: true,
                                       thinkingLevels: demo.models[2].thinkingLevels, supportsFastMode: true,
                                       providerName: "Codex Work")
                let personal = RemoteModel(id: work.id, name: work.name, provider: "openai-codex-login-2468ace01357",
                                           reasoning: true, thinkingLevels: work.thinkingLevels, supportsFastMode: true,
                                           providerName: "Codex Personal")
                models = [work, personal] + models
                let selected = UserDefaults.standard.string(forKey: "AuxNamedCodexChoice") == "personal" ? personal : work
                chooseNewChatModel(selected.selection())
                if UserDefaults.standard.bool(forKey: "AuxNamedCodexTransferDemo"),
                   let chat = sessions.firstIndex(where: { $0.id == "s4" }) {
                    sessions[chat].model = work.selection()
                }
            }
            if UserDefaults.standard.bool(forKey: "AuxProjectModelDemo"),
               let project = projects.firstIndex(where: { $0.id == "p1" }) {
                projects[project].modelPolicy = .init(preferred: demo.models[2].selection(),
                                                      allowedProviders: ["openai-codex", "claude-code"])
                newChat.chooseModel(nil)
            }
            #endif
            // The sample Mac's list holds rows and its chats open to their records, as a real Mac's do.
            demoRecords = Dictionary(sessions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            sessions = sessions.map(\.listRow)
            if mode == "live" { feedState = .live }
            if mode == "reconnecting" { feedState = .reconnecting }
            #if DEBUG
            if mode == "sidebar" {
                if let first = sessions.firstIndex(where: { $0.id == "s1" }) { sessions[first].latestRunAt = .now - 125 }
                var studio = RemoteSession(id: "s1", title: "Review the design system", status: .running)
                studio.latestRunAt = .now - 42
                hosts.append(RemoteHost(id: "studio", deviceName: "Mac Studio"))
                sidebarChatsByHost = [
                    "h1": sessions,
                    "studio": [studio, .init(id: "studio-2", title: "Prepare release notes")],
                ]
            }
            #endif
        }
    }
}

/// Which APNs this build's token belongs to. A build signed for development (Xcode, a development
/// profile) gets sandbox tokens; TestFlight and the App Store carry no profile and get production ones.
enum PushEnvironment {
    static let current: RemotePushEnvironment = {
        #if targetEnvironment(simulator)
        return .sandbox
        #else
        guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"), let data = try? Data(contentsOf: url) else { return .production }
        let profile = String(decoding: data, as: UTF8.self)
        return profile.range(of: #"<key>aps-environment</key>\s*<string>development</string>"#, options: .regularExpression) != nil ? .sandbox : .production
        #endif
    }()
}
