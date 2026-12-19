import AuxAI
import AuxCore
import AuxLink
import AuxRemote
import SwiftUI

enum SheetRoute: Identifiable, Equatable {
    case agent(chatID: String?, prompt: String?)
    case summary(tabID: UUID)
    case reader(tabID: UUID)
    case macLink
    case macTabs
    case playbooks
    /// Swarms on the Mac, open on one when given.
    case swarm(swarmID: String?)
    case settings
    case modelUsage
    case siteSettings(host: String)
    case pairing
    case spaceEditor(spaceID: String)
    case newSpace
    case chooseTabSpace
    case library(history: Bool)
    case widgets
    case routines(focus: UUID?)
    case extensions
    case extensionPage(ExtensionPage)
    case installExtension
    case code(CodeRoute)

    var id: String {
        switch self {
        case .agent: "agent"
        case .summary(let id): "summary-\(id)"
        case .reader(let id): "reader-\(id)"
        case .macLink: "mac-link"
        case .macTabs: "mac-tabs"
        case .playbooks: "playbooks"
        case .swarm: "swarm"
        case .settings: "settings"
        case .modelUsage: "model-usage"
        case .siteSettings(let host): "site-\(host)"
        case .pairing: "pairing"
        case .spaceEditor(let id): "space-\(id)"
        case .newSpace: "new-space"
        case .chooseTabSpace: "choose-tab-space"
        case .library: "library"
        case .widgets: "widgets"
        case .routines: "routines"
        case .extensions: "extensions"
        case .extensionPage(let page): "extension-page-\(page.id)"
        case .installExtension: "install-extension"
        case .code(let route): route.id
        }
    }

    /// Sheets that pick their own appearance: the Space editor previews its theme, Reader its colors.
    var ownsColorScheme: Bool {
        switch self {
        case .spaceEditor, .newSpace, .reader: true
        default: false
        }
    }
}

/// Where a search was started, so Go knows whether to replace a page or open a new tab.
enum SearchOrigin: Equatable {
    case newTab
    case editing(tabID: UUID)
}

struct SearchRequest: Equatable, Identifiable {
    var id = UUID()
    var origin: SearchOrigin
    var text: String
    var askMode = false
    /// Opens listening, for a spoken search or task.
    var listens = false
    /// The search is editing a private tab or opening a new one.
    var isPrivate = false
}

struct Toast: Equatable, Identifiable {
    var id = UUID()
    var symbol: String
    var text: String
    /// Puts back what the toast reports (a settle, a snooze, an archive); the toast then offers Undo.
    var undo: (@MainActor () -> Void)?

    static func == (lhs: Toast, rhs: Toast) -> Bool { lhs.id == rhs.id }
}

@MainActor
@Observable
final class AppModel {
    // MARK: State
    private(set) var state: LocalState
    private var remoteSpaceIDs: [String: [String: String]]
    enum StateRecovery { case unlocking, unavailable }
    private(set) var stateRecovery: StateRecovery?
    /// The system's appearance, which a Space set to Auto follows. The app's own color scheme can't
    /// tell us, since it's what the palette sets.
    var systemIsDark = AppModel.detectSystemIsDark()
    private(set) var sessions: [UUID: TabSession] = [:]
    var presentedTabID: UUID? {
        didSet { if let presentedTabID { lastPresentedTabID = presentedTabID } }
    }
    /// The tab the browser zooms back into while it closes.
    private(set) var lastPresentedTabID: UUID?
    /// Browse shows the private tabs, in the private look, and its composer opens private ones. Showing a tab sets it
    /// to that tab's kind; it isn't saved, as private tabs aren't.
    var browsingPrivately = false
    var browseRuns: [UUID: BrowseRun] = [:]

    var sheet: SheetRoute?
    /// A workspace sheet queued until `BrowserScreen`'s `fullScreenCover` finishes dismissing so UIKit doesn't drop it.
    private(set) var pendingSheetAfterBrowser: SheetRoute?
    /// Additional `.ask` shares queued behind the active shared chat so back-to-back shares are never dropped.
    private(set) var pendingSharedAsks: [SharedItem] = []
    @ObservationIgnored private var activeSharedAskID: UUID?
    /// The chat open full screen in the workspace, if any.
    var chatRoute: ChatRoute?
    /// The latest keyboard command for the workspace to carry out.
    var workspaceRequest: WorkspaceRequest?
    var privatePairingURL: URL?
    /// A link from another app or a web page that would act (search, ask, summarize, browse), waiting for the
    /// person's yes to run it or to only fill it in.
    var outsideLink: OutsideLink?
    @ObservationIgnored private var pendingConfirmations: [OutsideLink] = []
    var search: SearchRequest?
    var toast: Toast?
    var showSwitcherGrid = false
    /// A finished download or exported PDF to show in Quick Look.
    var previewFile: URL?
    /// Recently closed tabs, newest last, for Reopen Closed Tab. Private tabs aren't kept.
    private(set) var recentlyClosed: [SavedTab] = []

    let link: LinkClient
    /// The Mac through Aux Remote Control: the account, its Macs and their chats.
    let macWidgets = MacWidgetLibrary()
    let remote: RemoteStore
    /// The Mac's swarms: tasks run as a team of agents on one board.
    let swarm: SwarmStore
    let ai: AIService
    let agent: AgentStore
    let routines = RoutineRunner()
    let extensions = ExtensionStore.shared
    var notifier: Notifier { Notifier.shared }
    let voice = VoiceInput()
    let dictationVocabulary = DictationVocabulary()
    let agentLiveActivities = AgentLiveActivities()
    @ObservationIgnored private let store: StateStore
    /// Keep share files in the inbox and links in arrival order until they can open in the restored Space.
    private enum PendingOpen {
        case inbox
        case link(URL, LinkSource)
    }
    @ObservationIgnored private var pendingOpens: [PendingOpen] = []
    private var defersOpens: Bool { stateRecovery != nil || !pendingOpens.isEmpty }

    // MARK: Settings
    var settings: AppSettings {
        didSet { settings.save() }
    }

    init(store: StateStore = StateStore()) {
        self.store = store
        remoteSpaceIDs = store.remoteSpaceIDs
        #if DEBUG && targetEnvironment(simulator)
        let remoteStore = MacChatTimingFixture.active?.makeStore() ?? RemoteStore()
        #else
        let remoteStore = RemoteStore()
        #endif
        remote = remoteStore
        swarm = SwarmStore(remote: remoteStore)
        let loaded = store.load()
        state = loaded
        stateRecovery = store.needsReload ? .unlocking : nil
        let loadedSettings = AppSettings.load()
        settings = loadedSettings
        Haptics.syncEnabled(loadedSettings.haptics)
        link = LinkClient(deviceName: UIDevice.current.name, storeNamespace: AuxIdentity.namespace + ".link")
        ai = AIService(keys: KeychainKeyStore(service: AuxIdentity.namespace + ".ai"))
        agent = AgentStore()
        agent.attach(to: self)
        remote.attach(to: self)
        agentLiveActivities.configurePush(client: remote.client, environment: PushEnvironment.current)
        routines.attach(to: self)
        extensions.attach(to: self)
        Notifier.shared.attach(to: self)
        attachDownloads()
    }

    private func attachDownloads() {
        let downloads = DownloadManager.shared
        downloads.proposeName = { [weak self] filename, mimeType, host, pageTitle in
            guard let self, self.settings.autoDownloadNames, let model = self.agent.effectiveModel else { return nil }
            let proposal = await self.ai.proposeDownloadName(for: filename, mimeType: mimeType, host: host, pageTitle: pageTitle, model: model)
            return self.settings.autoDownloadNames ? proposal : nil
        }
        downloads.onStart = { [weak self] name in self?.showToast("arrow.down.circle", "Downloading \(name)") }
        downloads.onFinish = { [weak self] url in
            guard let self else { return }
            Haptics.success()
            self.showToast("checkmark.circle", "Saved to Files › Aux › Downloads")
            if self.presentedTabID != nil { self.previewFile = url }
        }
        downloads.onFail = { [weak self] name, error in
            Haptics.error()
            self?.showToast("exclamationmark.triangle", "\(name) didn’t download")
        }
    }

    var hasCompletedOnboarding: Bool {
        get { settings.onboarded }
        set { settings.onboarded = newValue }
    }

    /// Set while onboarding plays again from Settings, so it leaves out the steps already done.
    var onboardingReplay = false

    /// Settings › Show Onboarding: Settings closes and the welcome plays over the workspace.
    func replayOnboarding() {
        sheet = nil
        onboardingReplay = true
        hasCompletedOnboarding = false
    }

    /// Reads the OS-level interface style from the window scene's screen (unaffected by `.preferredColorScheme`).
    static func detectSystemIsDark(from scene: UIWindowScene? = nil) -> Bool {
        let activeScene = scene
            ?? UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .first { $0.activationState == .foregroundActive }
            ?? UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .first
        guard let style = activeScene?.screen.traitCollection.userInterfaceStyle, style != .unspecified else {
            return true
        }
        return style == .dark
    }

    func refreshSystemAppearance(from scene: UIWindowScene? = nil, animated: Bool = false) {
        let activeScene = scene
            ?? UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .first { $0.activationState == .foregroundActive }
            ?? UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .first
        guard let style = activeScene?.screen.traitCollection.userInterfaceStyle, style != .unspecified else { return }
        let dark = style == .dark
        guard systemIsDark != dark else { return }
        if animated {
            withAnimation(Motion.glide) { systemIsDark = dark }
        } else {
            systemIsDark = dark
        }
    }

    /// Recovers persisted state if the initial launch read failed while the device was locked.
    func reloadStateIfNeeded(foreground: Bool = true) {
        if stateRecovery != nil {
            guard var recovered = store.retryLoadIfNeeded() else {
                if stateRecovery != nil, UIApplication.shared.isProtectedDataAvailable {
                    stateRecovery = .unavailable
                }
                return
            }
            stateRecovery = nil
            recovered.tabs.append(contentsOf: state.tabs.filter(\.isPrivate))
            state = recovered
            Task { await remote.migrateLegacySpaces() }
            routines.reschedule()
            AuxShortcuts.refreshShortcuts()
        }
        if foreground { replayPendingOpens() }
    }

    private func replayPendingOpens() {
        guard !pendingOpens.isEmpty else { return }
        let requests = pendingOpens
        pendingOpens.removeAll()
        for request in requests {
            switch request {
            case .inbox: importShared()
            case .link(let url, let source): handle(url, from: source)
            }
        }
    }

    /// Keep the original file intact and this session in memory until relaunch, even across activations.
    func continueWithoutSaving() {
        guard stateRecovery == .unavailable else { return }
        stateRecovery = nil
        replayPendingOpens()
    }

    // MARK: Spaces

    var isPaired: Bool { link.pairedMac != nil }

    /// The Mac's name for copy: the Remote Control Mac once signed in, else the paired Mac, or "your Mac".
    var macName: String { (remote.reachesMacs ? remote.host?.name : nil) ?? link.pairedMac?.name ?? "your Mac" }

    var macSnapshot: LinkSnapshot? { link.snapshot ?? state.macSnapshot }

    /// Aux Link has its own set of IDs. Remote Control is scoped to the selected account and Mac.
    private var browseInventory: MacSpaceInventory? {
        guard !isPaired || macSnapshot?.spaces.isEmpty != false,
              let inventory = remote.macInventory, !inventory.spaces.isEmpty else { return nil }
        return inventory
    }

    var spaces: [LinkSpace] {
        if isPaired, let snapshot = macSnapshot, !snapshot.spaces.isEmpty {
            return snapshot.spaces.sorted { $0.order < $1.order }
        }
        let local = state.spaces.sorted { $0.order < $1.order }
        guard let inventory = browseInventory else { return local }
        return isPaired ? inventory.browse : inventory.browse + local
    }

    /// Menus without group headers need context for a phone and Mac both named Work. Never rename saved Spaces.
    var menuSpaces: [LinkSpace] {
        let all = spaces
        let counts = Dictionary(grouping: all, by: \.name)
        var occurrences: [String: Int] = [:]
        return all.map { space in
            guard let matches = counts[space.name], matches.count > 1 else { return space }
            let mac = isMacSpace(space.id)
            let sameOwner = matches.filter { isMacSpace($0.id) == mac }
            var entry = space
            let context = mac ? macName : Device.kind
            entry.name += " · " + context
            if sameOwner.count > 1 {
                let ordinal = occurrences[entry.name, default: 0] + 1
                occurrences[entry.name] = ordinal
                entry.name += " \(ordinal)"
            }
            return entry
        }
    }

    /// On-device IDs survive unchanged. Old Shortcuts and selections can still use a Mac's raw Space ID.
    func resolvedSpaceID(_ id: String) -> String? {
        if let inventory = browseInventory { return inventory.resolve(id, local: isPaired ? [] : state.spaces) }
        return spaces.contains { $0.id == id } ? id : nil
    }

    var activeSpace: LinkSpace {
        let available = spaces
        let id: String?
        if let inventory = browseInventory {
            let owner = inventory.owner
            id = remoteSpaceIDs[owner.account]?[owner.host].flatMap { inventory.resolve($0, local: state.spaces) }
        } else {
            id = state.activeSpaceID
        }
        return available.first { $0.id == id } ?? available.first ?? LocalState.initial.spaces[0]
    }

    var activeRemoteSpace: RemoteMacSpace? { browseInventory?.remote(for: activeSpace.id) }

    private func selectSpace(_ id: String) {
        if let owner = browseInventory?.owner {
            remoteSpaceIDs[owner.account, default: [:]][owner.host] = id
            store.remoteSpaceIDs = remoteSpaceIDs
            if isMacSpace(id) { return }
        }
        state.activeSpaceID = id
    }

    func migrateLegacySpaces(_ owners: [String: MacSpaceOwner]) {
        guard !owners.isEmpty, stateRecovery == nil, store.mayWrite else { return }
        if state.migrateMacSpaces(owners) { persist() }
        let local = Set((state.spaces + (state.macSnapshot?.spaces ?? [])).map(\.id))
        let unambiguous = owners.filter { !local.contains($0.key) }
        dictationVocabulary.migrateMacSpaces(unambiguous)
        let updated = settings.homeShortcutOrder.map { key in
            let prefix = "tab.space."
            guard key.hasPrefix(prefix) else { return key }
            let raw = String(key.dropFirst(prefix.count))
            guard let owner = unambiguous[raw] else { return key }
            return prefix + owner.id(for: raw)
        }
        if settings.homeShortcutOrder != updated { settings.homeShortcutOrder = updated }
    }

    func theme(for space: LinkSpace) -> SpaceTheme {
        state.themeOverrides[space.id] ?? space.theme ?? ThemePreset.standard.theme
    }

    /// What the screen wears: the private look over private tabs, else the Space's.
    var palette: AuxPalette { showsPrivateLook ? .privateBrowsing : palette(for: activeSpace) }

    func palette(for space: LinkSpace) -> AuxPalette {
        AuxPalette(theme: theme(for: space), systemIsDark: systemIsDark)
    }

    func switchSpace(to id: String) {
        guard let id = resolvedSpaceID(id), id != activeSpace.id else { return }
        Haptics.tick()
        withAnimation(Motion.glide) { selectSpace(id) }
        persist()
    }

    func stepSpace(by offset: Int) {
        guard let index = spaces.firstIndex(where: { $0.id == activeSpace.id }) else { return }
        let next = index + offset
        guard spaces.indices.contains(next) else {
            Haptics.threshold(0.4)
            return
        }
        switchSpace(to: spaces[next].id)
    }

    /// Whether the Space you're in comes from the Mac, which owns its look.
    var activeSpaceIsMac: Bool { isMacSpace(activeSpace.id) }

    /// Whether a Space comes from the Mac (Aux Link's snapshot, else Remote Control's Spaces), by the same rule
    /// `spaces` uses to choose its list. The Mac keeps its name, icon and theme; this device keeps only its own theme.
    func isMacSpace(_ id: String) -> Bool {
        if isPaired, let snapshot = macSnapshot, !snapshot.spaces.isEmpty {
            return snapshot.spaces.contains { $0.id == id }
        }
        return MacSpaceOwner.isScoped(id)
    }

    /// A new theme for the Space you're in, from Settings. A Space the Mac owns keeps its look there; this device
    /// remembers its own.
    func setActiveTheme(_ theme: SpaceTheme) {
        guard !activeSpaceIsMac else { return setTheme(theme, forMacSpace: activeSpace.id) }
        var space = activeSpace
        space.theme = theme
        saveLocalSpace(space)
    }

    /// This device's own theme for a Space the Mac owns; the Mac's name, icon and theme there are unchanged.
    func setTheme(_ theme: SpaceTheme, forMacSpace id: String) {
        state.themeOverrides[id] = theme
        persist()
    }

    func saveLocalSpace(_ space: LinkSpace) {
        if let index = state.spaces.firstIndex(where: { $0.id == space.id }) {
            state.spaces[index] = space
            persist()
        } else {
            var created = space
            created.order = (state.spaces.map(\.order).max() ?? 0) + 1
            state.spaces.append(created)
            selectSpace(created.id)
            // The selection alone cannot restore a Space that isn't on disk yet.
            persist(immediately: true)
        }
        AuxShortcuts.refreshShortcuts()
    }

    func deleteLocalSpace(_ id: String) {
        guard state.spaces.count > 1, let index = state.spaces.firstIndex(where: { $0.id == id }) else { return }
        let neighbor = state.spaces[index == 0 ? 1 : index - 1].id
        for i in state.tabs.indices where state.tabs[i].spaceID == id { state.tabs[i].spaceID = neighbor }
        state.pins.removeAll { $0.spaceID == id }
        let selected = activeSpace.id == id
        state.spaces.remove(at: index)
        if selected { selectSpace(neighbor) }
        if state.activeSpaceID == id { state.activeSpaceID = neighbor }
        persist(immediately: true)
        AuxShortcuts.refreshShortcuts()
    }

    // MARK: Pins

    var pins: [LinkPin] {
        if isPaired {
            return (macSnapshot?.pins ?? []).filter { $0.spaceID == activeSpace.id }.sorted { $0.order < $1.order }
        }
        let matches = activeSpaceFilter()
        let local = state.pins.filter { matches($0.spaceID) }.sorted { $0.order < $1.order }
        guard let remoteSpace = activeRemoteSpace, !remoteSpace.pins.isEmpty else {
            return local
        }
        let spaceID = activeSpace.id
        let synced = remoteSpace.pins.sorted { $0.order < $1.order }.map { pin in
            LinkPin(id: "remote:\(spaceID):\(pin.id)", spaceID: spaceID, title: pin.title, url: pin.url, order: pin.order)
        }
        var seen = Set(synced.map { Self.pageKey($0.url) })
        let extras = local.filter { seen.insert(Self.pageKey($0.url)).inserted }
        return synced + extras
    }

    func isRemoteSyncedPin(_ pin: LinkPin) -> Bool {
        pin.id.hasPrefix("remote:")
    }

    func isPinned(_ url: URL?) -> Bool {
        guard let url else { return false }
        return pins.contains { Self.samePage($0.url, url) }
    }

    func pin(url: URL, title: String) {
        Haptics.success()
        if isPaired {
            Task {
                do { try await link.addPin(url: url, title: title, spaceID: activeSpace.id) }
                catch { showToast("exclamationmark.triangle", error.localizedDescription) }
            }
        } else {
            let order = (state.pins.map(\.order).max() ?? 0) + 1
            state.pins.append(LinkPin(id: UUID().uuidString, spaceID: activeSpace.id, title: title, url: url, order: order))
            persist()
        }
        showToast("pin.fill", "Pinned to \(activeSpace.name)")
    }

    func unpin(_ pin: LinkPin) {
        Haptics.close()
        if isPaired {
            Task { try? await link.removePin(id: pin.id) }
        } else {
            state.pins.removeAll { $0.id == pin.id }
            persist()
        }
    }

    // MARK: Bookmarks

    var bookmarks: [Bookmark] { state.bookmarks.sorted { $0.addedAt > $1.addedAt } }
    var macBookmarkSpaces: [RemoteBookmarkSpace] { remote.macBookmarkSpaces }
    var macBookmarks: [RemoteBookmarkItem] { remote.macBookmarkSpaces.flatMap(\.flattenedItems) }
    var canSaveBookmarksToMac: Bool { remote.canSaveBookmarksToMac }

    func saveBookmarkToMac(url: URL, title: String, spaceID: String, root: RemoteBookmarkRoot? = nil, parentID: String? = nil) {
        let spaceName = remote.macBookmarkSpaces.first(where: { $0.id == spaceID })?.displayName ?? openOnMacName
        Task {
            do {
                let deferred = try await remote.addMacBookmark(spaceID: spaceID, root: root, parentID: parentID, title: title, url: url)
                Haptics.success()
                showToast("bookmark.fill", deferred ? "Saved — appears when \(spaceName) opens" : "Saved to \(spaceName)")
            } catch {
                Haptics.error()
                showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    func isBookmarked(_ url: URL?) -> Bool {
        guard let url else { return false }
        return state.bookmarks.contains { Self.samePage($0.url, url) }
    }

    func toggleBookmark(url: URL, title: String) {
        if let existing = state.bookmarks.first(where: { Self.samePage($0.url, url) }) {
            removeBookmark(existing)
            showToast("bookmark.slash", "Bookmark removed")
        } else {
            Haptics.success()
            state.bookmarks.append(Bookmark(url: url, title: title.isEmpty ? OmniboxInput.displayHost(url) : title))
            persist()
            showToast("bookmark.fill", "Bookmarked")
        }
    }

    func removeBookmark(_ bookmark: Bookmark) {
        Haptics.close()
        withAnimation(Motion.snappy) { state.bookmarks.removeAll { $0.id == bookmark.id } }
        persist()
    }

    func renameBookmark(_ bookmark: Bookmark, to title: String) {
        guard let index = state.bookmarks.firstIndex(where: { $0.id == bookmark.id }) else { return }
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        state.bookmarks[index].title = trimmed.isEmpty ? OmniboxInput.displayHost(bookmark.url) : trimmed
        persist()
    }

    static func samePage(_ a: URL, _ b: URL) -> Bool { pageKey(a) == pageKey(b) }

    /// Keep distinct origins and routes, including ports and fragments used by web apps.
    static func pageKey(_ url: URL) -> String {
        guard var address = URLComponents(url: url, resolvingAgainstBaseURL: true),
              let scheme = address.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
            return url.absoluteString
        }
        address.scheme = scheme
        address.host = address.host?.lowercased()
        if address.port == (scheme == "https" ? 443 : 80) { address.port = nil }
        if address.percentEncodedPath.isEmpty { address.percentEncodedPath = "/" }
        return address.string ?? url.absoluteString
    }

    // MARK: Tabs

    /// Keep unassigned legacy data reachable in the first *device* Space. A scoped tab from a different
    /// Mac never falls through to the current Mac, even while its list is loading.
    private func activeSpaceFilter() -> (String) -> Bool {
        let active = activeSpace.id
        let available = spaces
        let firstDeviceSpace = available.first { !MacSpaceOwner.isScoped($0.id) }?.id
        guard active == firstDeviceSpace else { return { $0 == active } }
        let ids = Set(available.map(\.id))
        return { $0 == active || (!MacSpaceOwner.isScoped($0) && !ids.contains($0)) }
    }

    var tabs: [SavedTab] {
        let matches = activeSpaceFilter()
        return state.tabs.filter { matches($0.spaceID) }
    }

    var macTabs: [RemoteMacTab] {
        let all = remote.macSpaces.flatMap(\.tabs) + (remote.macInventory?.otherTabs ?? [])
        var seen = Set<String>()
        let ordered = all.filter(\.active) + all.filter { !$0.active }
        return ordered.filter { seen.insert($0.id).inserted }
    }

    /// The developer-only Aux Link panel keeps its own fixture tabs.
    var linkTabs: [LinkTab] {
        (macSnapshot?.tabs ?? []).filter { $0.spaceID == activeSpace.id }.sorted { $0.lastActiveAt > $1.lastActiveAt }
    }

    /// Private browsing is one session whatever the Space: one website data store, so every private tab shows together.
    var privateTabs: [SavedTab] { state.tabs.filter(\.isPrivate) }

    /// The private tabs, or this Space's other tabs.
    func browsingTabs(private isPrivate: Bool) -> [SavedTab] {
        isPrivate ? privateTabs : tabs.filter { !$0.isPrivate }
    }

    /// What Browse shows: the private tabs while browsing privately, else this Space's.
    var deckTabs: [SavedTab] { browsingTabs(private: browsingPrivately) }

    /// The tabs the agent may see and pick from by itself; a private tab reaches it only when you hand it over.
    var agentTabs: [SavedTab] { tabs.filter { !$0.isPrivate } }

    var presentedTab: SavedTab? {
        presentedTabID.flatMap { id in state.tabs.first { $0.id == id } }
    }

    /// The private look is on while a private tab or the private tabs are on screen.
    var showsPrivateLook: Bool {
        presentedTab.map(\.isPrivate) ?? (settings.screen == .browse && browsingPrivately)
    }

    func session(for tab: SavedTab) -> TabSession {
        if let existing = sessions[tab.id] { return existing }
        let session = TabSession(tab: tab)
        session.callbacks = callbacks(for: tab.id)
        session.onURLChange = { [weak self] url in
            self?.syncTabURL(tabID: tab.id, url: url)
        }
        sessions[tab.id] = session
        trimLiveSessions()
        return session
    }

    /// Keeps `SavedTab.kind` and fallback host title synchronized with live WebKit URL changes (including SPA
    /// `history.pushState`/`replaceState` and Go Back error dismissal).
    private func syncTabURL(tabID: UUID, url: URL) {
        guard let index = state.tabs.firstIndex(where: { $0.id == tabID }),
              case .web(let current) = state.tabs[index].kind,
              current != url else { return }
        if url.absoluteString == "about:blank", current.absoluteString != "about:blank" { return }
        state.tabs[index].kind = .web(url)
        if state.tabs[index].title.isEmpty || state.tabs[index].title == OmniboxInput.displayHost(current) {
            state.tabs[index].title = OmniboxInput.displayHost(url)
        }
        if !state.tabs[index].isPrivate {
            persist()
        }
    }

    func tab(_ id: UUID) -> SavedTab? { state.tabs.first { $0.id == id } }

    /// Opens a URL in a new tab and shows it.
    @discardableResult
    func open(_ url: URL, in spaceID: String? = nil, present: Bool = true, isPrivate: Bool = false) -> UUID {
        let tab = SavedTab(spaceID: spaceID ?? activeSpace.id, kind: .web(url), title: OmniboxInput.displayHost(url), isPrivate: isPrivate)
        state.tabs.append(tab)
        persist()
        if present { show(tab.id) }
        return tab.id
    }

    func browseRun(for id: UUID, query: String) -> BrowseRun {
        if let run = browseRuns[id] { return run }
        let run = BrowseRun(query: query, checkpoint: state.browseResults[id.uuidString])
        run.tabID = id
        run.onCheckpoint = { [weak self] checkpoint in
            guard let self, self.tab(id) != nil else { return }
            self.state.browseResults[id.uuidString] = checkpoint
            self.store.save(self.state.persistable)
        }
        browseRuns[id] = run
        return run
    }

    /// Researches `query` on a page of its own, or, when it's something to do on a site, has the
    /// agent do it in a tab.
    func browseForMe(_ query: String) {
        if AuxPrompts.isTask(query), agent.canDoTasks {
            Haptics.summon()
            agent.newChat()
            showChat(chatID: nil, prompt: query)
            return
        }
        let tab = SavedTab(spaceID: activeSpace.id, kind: .browse(query: query), title: query)
        state.tabs.append(tab)
        persist()
        Haptics.summon()
        show(tab.id)
    }

    func show(_ id: UUID) {
        guard let index = state.tabs.firstIndex(where: { $0.id == id }) else { return }
        state.tabs[index].lastActive = .now
        let tab = state.tabs[index]
        browsingPrivately = tab.isPrivate
        if !tab.isPrivate, tab.spaceID != activeSpace.id, spaces.contains(where: { $0.id == tab.spaceID }) {
            selectSpace(tab.spaceID)
        }
        Haptics.open()
        pendingSheetAfterBrowser = nil
        if presentedTabID != id, let session = sessions[id] {
            extensions.didActivate(session, previous: presentedTabID.flatMap { sessions[$0] })
        }
        presentedTabID = id
        persist()
    }

    func hideBrowser() {
        if let id = presentedTabID, let session = sessions[id] {
            Task { await session.captureSnapshot(leaving: true) }
        }
        presentedTabID = nil
    }

    var mostRecentTabID: UUID? { tabs.max { $0.lastActive < $1.lastActive }?.id }

    var tabOverviewFocusID: UUID? {
        let shown = deckTabs
        if let lastPresentedTabID, shown.contains(where: { $0.id == lastPresentedTabID }) {
            return lastPresentedTabID
        }
        return shown.max { $0.lastActive < $1.lastActive }?.id
    }

    /// Moves to the neighboring tab among those Browse shows with it, as the address bar swipe does.
    func stepTab(by offset: Int) {
        guard let current = presentedTabID, let tab = tab(current) else { return }
        let ordering = browsingTabs(private: tab.isPrivate)
        guard let index = ordering.firstIndex(where: { $0.id == current }) else { return }
        let next = index + offset
        guard ordering.indices.contains(next) else {
            Haptics.threshold(0.35)
            return
        }
        let target = ordering[next]
        if let session = sessions[current] { Task { await session.captureSnapshot(leaving: true) } }
        if let stateIndex = state.tabs.firstIndex(where: { $0.id == target.id }) {
            state.tabs[stateIndex].lastActive = .now
        }
        Haptics.tick()
        if let nextSession = sessions[target.id] {
            extensions.didActivate(nextSession, previous: sessions[current])
        }
        presentedTabID = target.id
        persist()
    }

    func navigate(tabID: UUID, to url: URL) {
        guard let index = state.tabs.firstIndex(where: { $0.id == tabID }) else { return }
        let previousURL = state.tabs[index].url
        let extensionPage = [previousURL, url].contains { $0?.scheme == ExtensionStore.pageScheme }
        if extensionPage, previousURL?.scheme != url.scheme || previousURL?.host() != url.host() {
            sessions[tabID]?.tearDown()
        }
        state.tabs[index].kind = .web(url)
        state.tabs[index].lastActive = .now
        session(for: state.tabs[index]).load(url)
        persist()
    }

    func close(_ id: UUID) {
        Haptics.close()
        if presentedTabID == id { presentedTabID = nil }
        if let closing = tab(id), !closing.isPrivate, closing.url != nil {
            recentlyClosed.append(closing)
            if recentlyClosed.count > 20 { recentlyClosed.removeFirst() }
        }
        if let session = sessions[id] {
            extensions.didClose(session)
            session.tearDown()
        }
        sessions[id] = nil
        browseRuns[id]?.cancel()
        browseRuns[id] = nil
        state.browseResults[id.uuidString] = nil
        SnapshotCache.remove(id)
        withAnimation(Motion.snappy) { state.tabs.removeAll { $0.id == id } }
        if !state.tabs.contains(where: \.isPrivate) { PrivateBrowsing.end() }
        persist()
    }

    var canReopenClosedTab: Bool { !recentlyClosed.isEmpty }

    func reopenClosedTab() {
        guard var tab = recentlyClosed.popLast() else { return }
        if !spaces.contains(where: { $0.id == tab.spaceID }) { tab.spaceID = activeSpace.id }
        tab.lastActive = .now
        state.tabs.append(tab)
        persist()
        show(tab.id)
    }

    /// Resolve by ID when invoked. A Mac may be reconnecting, or its Space may have disappeared since the
    /// Home Screen menu was drawn. Let the person choose where to browse in that case.
    func beginTab(in spaceID: String) {
        guard let spaceID = resolvedSpaceID(spaceID) else {
            presentOnWorkspace(.chooseTabSpace)
            return
        }
        go(to: .browse)
        switchSpace(to: spaceID)
        beginSearch()
    }

    /// Asks for an address or search that opens in a new private tab. Off a page it brings up the private tabs first,
    /// so Cancel leaves you among them.
    func beginPrivateTab() {
        if presentedTabID == nil {
            go(to: .browse)
            browsingPrivately = true
        }
        beginSearch(isPrivate: true)
    }

    /// Closes the tabs Browse is showing: this Space's, or every private tab.
    func closeAllTabs() {
        for tab in deckTabs { close(tab.id) }
    }

    /// How many tabs keep their page alive, from the device's memory: two per GB, 6 to 24. Past that the least
    /// recently used reload from their URL when opened, and a memory warning lets the least recent half go.
    static let liveTabLimit = min(24, max(6, Int(ProcessInfo.processInfo.physicalMemory >> 30) * 2))

    /// Keeps at most `limit` web views alive; others reload from their URL.
    func trimLiveSessions(to limit: Int = AppModel.liveTabLimit) {
        let live = sessions.values.filter { $0.webView != nil }
        guard live.count > limit else { return }
        let order = state.tabs.sorted { $0.lastActive < $1.lastActive }.map(\.id)
        for id in order where id != presentedTabID {
            guard let session = sessions[id], session.webView != nil else { continue }
            session.tearDown()
            if sessions.values.filter({ $0.webView != nil }).count <= limit { break }
        }
    }

    private func callbacks(for id: UUID) -> TabSession.Callbacks {
        var callbacks = TabSession.Callbacks()
        callbacks.createWindow = { [weak self] url, configuration in
            guard let self else { return nil }
            let popupID = self.open(url, isPrivate: self.tab(id)?.isPrivate ?? false)
            guard let tab = self.tab(popupID) else { return nil }
            let popup = self.session(for: tab)
            popup.callbacks.closeWindow = { [weak self] in
                guard let self else { return }
                let wasVisible = self.presentedTabID == popupID
                self.close(popupID)
                if wasVisible { self.show(id) }
            }
            return popup.makeWebView(configuration: configuration)
        }
        callbacks.openLink = { [weak self] url, opening in
            guard let self, let source = self.tab(id) else { return }
            let inBackground = opening == .background
            self.open(url, in: source.spaceID, present: !inBackground, isPrivate: source.isPrivate || opening == .privateTab)
            if inBackground {
                Haptics.tick()
                self.showToast("square.on.square", "Opened in background")
            }
        }
        callbacks.isAgentDriving = { [weak self] in self?.agent.isActivelyDriving(id) == true }
        callbacks.didVisit = { [weak self] url, title in self?.recordVisit(tabID: id, url: url, title: title) }
        callbacks.didChangeTitle = { [weak self] title, visitedURL in
            guard let self, let index = self.state.tabs.firstIndex(where: { $0.id == id }) else { return }
            self.state.tabs[index].title = title
            if !self.state.tabs[index].isPrivate, let visitedURL,
               let entry = self.state.history.firstIndex(where: { $0.url == visitedURL && $0.title.isEmpty }) {
                self.state.history[entry].title = title
            }
            self.persist()
        }
        callbacks.pinchSummarize = { [weak self] in self?.sheet = .summary(tabID: id) }
        callbacks.siteSettings = { [weak self] host in self?.siteSettings(for: host) ?? SiteSettings() }
        callbacks.pinchEnabled = { [weak self] in self?.settings.pinchToSummarize ?? true }
        callbacks.collapseEnabled = { [weak self] in self?.settings.collapseBottomBar ?? true }
        callbacks.darkPage = { [weak self] host in self?.darkPage(for: host) ?? false }
        return callbacks
    }

    private func recordVisit(tabID: UUID, url: URL, title: String) {
        guard let index = state.tabs.firstIndex(where: { $0.id == tabID }) else { return }
        state.tabs[index].kind = .web(url)
        state.tabs[index].title = title.isEmpty ? OmniboxInput.displayHost(url) : title
        guard !state.tabs[index].isPrivate else { return }
        state.history.removeAll { $0.url == url }
        state.history.insert(HistoryItem(url: url, title: title, visitedAt: .now), at: 0)
        if state.history.count > Self.historyLimit { state.history.removeLast(state.history.count - Self.historyLimit) }
        persist()
    }

    /// Visits kept: about a year of heavy browsing.
    static let historyLimit = 25_000

    var history: [HistoryItem] { state.history }

    func removeHistory(_ item: HistoryItem) {
        Haptics.close()
        withAnimation(Motion.snappy) {
            state.history.removeAll { $0 == item }
        }
        persist()
    }

    func clearHistory() {
        state.history.removeAll()
        persist()
    }

    // MARK: Site settings

    func siteSettings(for host: String) -> SiteSettings {
        state.siteOverrides[host] ?? SiteSettings(
            blockAds: settings.blockAds, blockTrackers: settings.blockTrackers,
            blockCookieBanners: settings.blockCookieBanners
        )
    }

    func setSiteSettings(_ value: SiteSettings, for host: String) {
        state.siteOverrides[host] = value
        persist()
    }

    /// Whether a site's pages show dark: its own setting, else Dark Pages in Settings.
    func darkPage(for host: String) -> Bool {
        state.siteOverrides[host]?.darkPage ?? darkPagesByDefault
    }

    var darkPagesByDefault: Bool {
        switch settings.darkPages {
        case .off: false
        case .always: true
        case .matchSpace: palette(for: activeSpace).isDark
        }
    }

    func setDarkPage(_ dark: Bool, for host: String) {
        var site = siteSettings(for: host)
        site.darkPage = dark
        setSiteSettings(site, for: host)
        refreshPageAppearance()
    }

    func pageZoom(for host: String) -> Double {
        state.siteOverrides[host]?.pageZoom ?? 1
    }

    /// Steps the site's Text Size up or down, or back to 100% with an offset of 0.
    func stepPageZoom(by offset: Int, for host: String) {
        guard !host.isEmpty else { return }
        var site = siteSettings(for: host)
        let current = site.pageZoom ?? 1
        let next = offset == 0 ? 1 : PageZoom.step(current, by: offset)
        guard next != current else { return Haptics.threshold(0.35) }
        Haptics.tick()
        site.pageZoom = next == 1 ? nil : next
        setSiteSettings(site, for: host)
        for session in sessions.values where session.displayHost == host { session.applyZoom() }
        showToast("textformat.size", "Text size \(Int((next * 100).rounded()))%")
    }

    /// Re-applies light or dark to every open page, after the setting, the Space or the system changes.
    func refreshPageAppearance() {
        for session in sessions.values { session.applyAppearance() }
    }

    // MARK: Search

    func beginSearch(_ origin: SearchOrigin = .newTab, text: String = "", ask: Bool = false, listen: Bool = false, isPrivate: Bool = false) {
        let privateSearch: Bool
        switch origin {
        case .newTab:
            privateSearch = isPrivate
            // From Browse itself, the tabs behind the search are the kind it opens, so Cancel leaves you among them.
            if presentedTabID == nil, settings.screen == .browse { browsingPrivately = isPrivate }
        case .editing(let id):
            guard let tab = tab(id) else { return }
            privateSearch = tab.isPrivate
        }
        Haptics.open()
        withAnimation(Motion.snappy) {
            search = SearchRequest(origin: origin, text: text, askMode: ask, listens: listen, isPrivate: privateSearch)
        }
    }

    func endSearch() {
        withAnimation(Motion.snappy) { search = nil }
    }

    func omniboxAddress(_ text: String, isPrivate: Bool) -> URL? {
        OmniboxInput.navigableURL(text, knownPages: omniboxPages(isPrivate: isPrivate))
    }

    private func omniboxPages(isPrivate: Bool) -> [URL] {
        let tabURLs = browsingTabs(private: isPrivate).compactMap(\.url)
        if isPrivate { return tabURLs }
        return tabURLs + bookmarks.map(\.url) + macBookmarks.map(\.url) + pins.map(\.url) + macTabs.map(\.url) + history.map(\.url)
    }

    func submit(_ text: String, request: SearchRequest? = nil) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let isPrivate = request?.isPrivate == true
        let url = omniboxAddress(trimmed, isPrivate: isPrivate) ?? settings.searchEngine.searchURL(for: trimmed)
        endSearch()
        switch request?.origin ?? .newTab {
        case .newTab: open(url, isPrivate: isPrivate)
        case .editing(let id): navigate(tabID: id, to: url)
        }
    }

    // MARK: Mac

    /// "Open on Mac" goes through Remote Control when the Mac offers it, else the developer Aux Link.
    var canOpenOnMac: Bool { remote.canOpenOnMac || link.state == .connected }
    var openOnMacName: String { (remote.canOpenOnMac ? remote.host?.name : link.pairedMac?.name) ?? "Mac" }

    func sendToMac(_ url: URL) {
        let name = openOnMacName
        let useRemote = remote.canOpenOnMac
        let owner = remote.spaceOwner
        let target = activeRemoteSpace
        let localID = activeSpace.id
        Task {
            do {
                if useRemote {
                    try await remote.openOnMac(url, owner: owner, space: target)
                } else {
                    try await link.openTab(url: url, spaceID: localID)
                }
                Haptics.success()
                showToast("macbook", "Opened on \(name)")
            } catch {
                Haptics.error()
                showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    /// Gives a Mac link that's still coming up (right after launch or foregrounding) a moment
    /// to connect, so work goes to the Mac instead of quietly falling back to the phone.
    func settleMacLink(timeout: Duration = .seconds(4)) async {
        guard isPaired else { return }
        let deadline = ContinuousClock.now + timeout
        while ContinuousClock.now < deadline, !Task.isCancelled {
            switch link.state {
            case .connected, .unpaired: return
            case .connecting: break
            case .offline(let reason) where reason == "Not connected yet": break
            case .offline: return
            }
            try? await Task.sleep(for: .milliseconds(120))
        }
    }

    func syncFromLink() {
        guard let snapshot = link.snapshot, snapshot != state.macSnapshot else { return }
        let spacesChanged = snapshot.spaces != state.macSnapshot?.spaces
        state.macSnapshot = snapshot
        if !snapshot.spaces.contains(where: { $0.id == state.activeSpaceID }), let first = snapshot.spaces.min(by: { $0.order < $1.order }) {
            state.activeSpaceID = first.id
        }
        persist()
        if spacesChanged { AuxShortcuts.refreshShortcuts() }
    }

    func forgetMac() {
        link.forget()
        state.macSnapshot = nil
        if !state.spaces.contains(where: { $0.id == state.activeSpaceID }) {
            state.activeSpaceID = state.spaces.first?.id ?? LocalState.initial.activeSpaceID
        }
        persist()
    }

    // MARK: Agent identity

    var agentIdentity: AgentIdentity {
        (isPaired ? macSnapshot?.agent : nil) ?? state.localAgent
    }

    func setLocalAgentLook(_ look: AgentLook) {
        state.localAgent.look = look
        persist()
    }

    // MARK: Chats

    var localChats: [LocalChat] { state.chats.sorted { $0.updatedAt > $1.updatedAt } }

    func upsertChat(_ chat: LocalChat) {
        if let index = state.chats.firstIndex(where: { $0.id == chat.id }) {
            state.chats[index] = chat
        } else {
            state.chats.append(chat)
        }
        persist()
    }

    func deleteChat(_ id: String) {
        state.chats.removeAll { $0.id == id }
        if agent.target == .phone, agent.chatID == id {
            agent.newChat(target: .phone)
            if chatIsOpen { closeChat() }
        }
        persist()
    }

    // MARK: Projects on the phone

    var localProjects: [LocalProject] { state.projects.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending } }

    func localProject(_ id: String?) -> LocalProject? { id.flatMap { id in state.projects.first { $0.id == id } } }

    func saveLocalProject(_ project: LocalProject) {
        if let index = state.projects.firstIndex(where: { $0.id == project.id }) {
            state.projects[index] = project
        } else {
            state.projects.append(project)
        }
        persist()
    }

    /// The project goes; its chats stay on this device, outside any project.
    func deleteLocalProject(_ id: String) {
        state.projects.removeAll { $0.id == id }
        for index in state.chats.indices where state.chats[index].projectID == id { state.chats[index].projectID = nil }
        persist()
    }

    // MARK: Routines on the phone

    var routineList: [Routine] { state.routines.sorted { $0.createdAt < $1.createdAt } }

    func routine(_ id: UUID) -> Routine? { state.routines.first { $0.id == id } }

    func saveRoutine(_ routine: Routine) {
        if let index = state.routines.firstIndex(where: { $0.id == routine.id }) {
            state.routines[index] = routine
        } else {
            state.routines.append(routine)
        }
        persist()
        routines.reschedule()
        AuxShortcuts.refreshShortcuts()
    }

    func deleteRoutine(_ id: UUID) {
        withAnimation(Motion.snappy) { state.routines.removeAll { $0.id == id } }
        persist()
        routines.reschedule()
        AuxShortcuts.refreshShortcuts()
    }

    func updateRoutine(_ id: UUID, _ change: (inout Routine) -> Void) {
        guard let index = state.routines.firstIndex(where: { $0.id == id }) else { return }
        change(&state.routines[index])
        persist()
    }

    /// Keeps the newest runs first. A real run replaces one that was only waiting for the user.
    func recordRun(_ run: RoutineRun, for id: UUID) {
        updateRoutine(id) { routine in
            if run.outcome != .waiting { routine.runs.removeAll { $0.outcome == .waiting } }
            routine.runs.insert(run, at: 0)
            if routine.runs.count > Routine.maxRuns { routine.runs.removeLast(routine.runs.count - Routine.maxRuns) }
        }
    }

    func markRoutineRead(_ id: UUID) {
        guard routine(id)?.runs.contains(where: { !$0.isRead }) == true else { return }
        updateRoutine(id) { routine in
            for index in routine.runs.indices { routine.runs[index].isRead = true }
        }
    }

    /// Presents a workspace sheet, waiting for `BrowserScreen`'s full-screen cover to finish dismissing if open so
    /// UIKit does not silently drop the sheet presentation.
    func presentOnWorkspace(_ route: SheetRoute) {
        endSearch()
        if presentedTabID != nil {
            sheet = nil
            pendingSheetAfterBrowser = route
            hideBrowser()
        } else {
            pendingSheetAfterBrowser = nil
            sheet = route
        }
    }

    func clearPendingSheetAfterBrowser() {
        pendingSheetAfterBrowser = nil
    }

    func clearActiveSharedAsk() {
        activeSharedAskID = nil
    }

    func browserDidDismiss() {
        guard let pending = pendingSheetAfterBrowser else { return }
        pendingSheetAfterBrowser = nil
        if presentedTabID == nil {
            sheet = pending
        }
    }

    func openRoutine(_ id: UUID?) {
        presentOnWorkspace(.routines(focus: id))
    }

    /// Brings up whatever the agent is working on: its tab, or the chat.
    func showAgentWork() {
        if let id = agent.drivingTabID, tab(id) != nil {
            sheet = nil
            show(id)
        } else if agent.chatID != nil || !agent.messages.isEmpty {
            showChat(chatID: agent.chatID, prompt: nil)
        }
    }

    // MARK: Inbox from the share sheet, Shortcuts and controls

    /// Picks up what the share extension saved and any screen a control asked for while Aux was closed.
    func importShared() {
        if defersOpens {
            if case .inbox? = pendingOpens.last { return }
            pendingOpens.append(.inbox)
            return
        }
        // In a temporary session leave share files on disk for the next successful load.
        guard !store.needsReload else { return }
        for route in SharedInbox.drainRoutes() { handle(route) }
        let items: [SharedItem]
        do {
            items = try SharedInbox.drain()
        } catch {
            showToast("exclamationmark.triangle", "Couldn’t import shared items. Please try reopening Aux.")
            return
        }
        processSharedItems(items)
    }

    func processSharedItems(_ items: [SharedItem]) {
        guard !items.isEmpty else { return }
        let asks = items.filter { $0.action == .ask }
        let links = items.filter { $0.action == .open }.compactMap(\.url)
        for (index, url) in links.enumerated() {
            open(url, present: asks.isEmpty && pendingSharedAsks.isEmpty && index == links.count - 1)
        }
        if !asks.isEmpty {
            let busyWithSharedAsk = chatIsOpen && (activeSharedAskID != nil || agent.isRunning || agent.pageReadState == .reading)
            pendingSharedAsks.append(contentsOf: asks)
            if !busyWithSharedAsk {
                startNextSharedAsk()
            } else {
                let count = pendingSharedAsks.count
                showToast("square.and.arrow.down", "\(count) shared \(count == 1 ? "question" : "questions") queued")
            }
        } else if links.count > 1 {
            showToast("square.and.arrow.down", "Opened \(links.count) shared links")
        }
    }

    /// Starts the next queued `.ask` share if any remain.
    @discardableResult
    func startNextSharedAsk() -> Bool {
        guard !pendingSharedAsks.isEmpty else { return false }
        let next = pendingSharedAsks.removeFirst()
        activeSharedAskID = next.id
        startChat(about: next)
        if !pendingSharedAsks.isEmpty {
            let remaining = pendingSharedAsks.count
            showToast("square.and.arrow.down", "\(remaining) more shared \(remaining == 1 ? "question" : "questions") queued")
        }
        return true
    }

    /// Called when a chat view closes so any queued `.ask` share opens next instead of being lost.
    func chatDidDismiss() {
        guard activeSharedAskID != nil else { return }
        activeSharedAskID = nil
        guard !pendingSharedAsks.isEmpty else { return }
        Task { @MainActor [weak self] in
            self?.startNextSharedAsk()
        }
    }

    private func startChat(about item: SharedItem) {
        if let page = item.page {
            startChat(prompt: item.prompt, page: page)
        } else if let url = item.url {
            startChat(prompt: item.prompt, url: url, sharedText: item.sharedText)
        } else if let text = item.text {
            let bytes = agent.effectiveModel.map { ModelBudget.page(for: $0) } ?? ModelBudget.macMessage
            let shared = String(text.prefix(max(6_000, ModelBudget.characters(bytes, of: text))))
            startChat(prompt: "\(item.prompt ?? "Explain this.")\n\n“\(shared)”")
        }
    }

    /// Opens a chat prefilled with an untrusted outside link's draft and URL metadata without reading the URL yet.
    func prefillChat(draft: String?, url: URL?) {
        endSearch()
        Haptics.summon()
        agent.newChat(page: url.map { PageContext(url: $0, title: OmniboxInput.displayHost($0), text: "") })
        if let draft = draft?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty {
            agent.draft = draft
        }
        if !chatIsOpen {
            showChat(chatID: nil, prompt: nil)
        }
    }

    /// Opens a new chat, about a page when there's one, and asks `prompt`. A link that came without
    /// its text is read first while the chat shows the question waiting to go.
    func startChat(prompt: String?, url: URL? = nil, page: PageContext? = nil, sharedText: String? = nil) {
        let prompt = prompt?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        endSearch()
        Haptics.summon()
        let reading = page == nil ? url : nil
        agent.newChat(page: page ?? url.map { PageContext(url: $0, title: OmniboxInput.displayHost($0), text: "") })
        let sendsNow = reading == nil ? prompt : nil
        if chatIsOpen {
            if let sendsNow { agent.send(sendsNow) }
        } else {
            showChat(chatID: nil, prompt: sendsNow)
        }
        guard let reading else { return }
        if let prompt { agent.draft = prompt }
        agent.readSharedPage(at: reading, prompt: prompt, sharedText: sharedText)
    }

    /// The Mac turned this phone away until it pairs. A chat on the Mac gives way to the Mac's screen, which opens
    /// pairing. Anything else on screen stays, a chat with this device's own model included, and the Mac's screen
    /// asks the next time it opens.
    func showPairing() {
        if chatIsOpen, agent.remoteSession != nil || agent.target == .mac { go(to: .code) }
    }

    // MARK: Deep links

    /// Where a link came from. Aux's own Shortcuts, controls and share sheet act at once. A link another app or a web
    /// page opened that would act asks first (`outsideLink`): Run does what it says, Fill In leaves it to send.
    enum LinkSource {
        case app, outside
        /// The person chose Run or Just Fill It In for an outside link.
        case confirmed, fillIn
    }

    struct OutsideLink: Identifiable, Equatable {
        let id = UUID()
        let url: URL
        /// What it would do, in the person's words: "Ask: what's on my calendar".
        let action: String
    }

    /// Advance after SwiftUI has dismissed the previous alert, so requests arriving together each get their turn.
    func showNextConfirmation() {
        guard outsideLink == nil, !pendingConfirmations.isEmpty else { return }
        outsideLink = pendingConfirmations.removeFirst()
    }

    /// What an `aux://` link would do on its own, or nil for one that only opens or fills something in.
    static func action(of url: URL) -> String? {
        guard url.scheme?.lowercased() == "aux" else { return nil }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let query = items.first { $0.name == "q" }?.value?.nilIfEmpty
        let webLink = items.first { $0.name == "url" }?.value
            .flatMap(URL.init(string:))
            .flatMap { ["http", "https"].contains($0.scheme?.lowercased()) ? $0 : nil }
        let page = webLink.map(OmniboxInput.displayHost)
        switch url.host() {
        case "search": return items.contains { $0.name == "go" && $0.value == "1" } ? query.map { "Search for “\($0)”" } : nil
        case "ask":
            if let query { return "Ask: “\(query)”" + (page.map { " about \($0)" } ?? "") }
            if let page { return "Read \(page) and ask about it" }
            return nil
        case "summarize": return page.map { "Summarize \($0)" }
        case "browse": return query.map { "Browse for “\($0)”" }
        case "listen": return "Start listening with the microphone"
        default: return nil
        }
    }

    func handle(_ url: URL, from source: LinkSource = .app) {
        if defersOpens {
            pendingOpens.append(.link(url, source))
            return
        }
        if source == .outside, let action = Self.action(of: url) {
            // Running a link from outside asks first unless the person turned that off (Settings › Links From Other
            // Apps); either way, a link that only fills something in does so silently.
            guard settings.confirmOutsideLinks else { return handle(url, from: .confirmed) }
            pendingConfirmations.append(OutsideLink(url: url, action: action))
            showNextConfirmation()
            return
        }
        let trusted = source == .app || source == .confirmed
        switch url.scheme?.lowercased() {
        case "auxlink":
            sheet = .pairing
            PairingInbox.pending = url
        case "auxremote":
            // Signed in, the Mac's screen brings that Mac up and pairs (RemoteStore.addMac); signed out, it signs in first.
            // A Mac that offers only a pairing with itself pairs that way, signed in or not.
            guard (try? RemotePairingInvitation(url: url)) != nil else { return }
            privatePairingURL = url
            go(to: .code)
        case "aux":
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            func value(_ name: String) -> String? { items.first { $0.name == name }?.value?.nilIfEmpty }
            let link = value("url").flatMap(URL.init(string:)).flatMap { ["http", "https"].contains($0.scheme?.lowercased()) ? $0 : nil }
            switch url.host() {
            case "open":
                if let link {
                    sheet = nil
                    endSearch()
                    open(link)
                }
            case "search":
                if trusted, value("go") == "1", let query = value("q") {
                    sheet = nil
                    submit(query)
                } else {
                    sheet = nil
                    beginSearch(text: value("q") ?? "")
                }
            case "ask":
                if trusted {
                    startChat(prompt: value("q"), url: link)
                } else {
                    prefillChat(draft: value("q"), url: link)
                }
            case "summarize":
                guard let link else { break }
                if trusted {
                    startChat(prompt: "Summarize this page.", url: link)
                } else {
                    prefillChat(draft: "Summarize this page.", url: link)
                }
            case "chat":
                startChat(prompt: nil)
            case "activity":
                if let id = value("id").flatMap(UUID.init(uuidString:)) {
                    Task { await openLiveActivity(id) }
                }
            case "listen":
                sheet = nil
                beginSearch(listen: trusted)
            case "new-tab":
                if let id = value("space"), MacSpaceOwner.isScoped(id), !remote.launchReady {
                    Task {
                        await remote.start()
                        beginTab(in: id)
                    }
                } else if value("private") == "1" {
                    go(to: .browse)
                    beginPrivateTab()
                } else if value("choose") == "1" {
                    presentOnWorkspace(.chooseTabSpace)
                } else if let space = value("space") {
                    beginTab(in: space)
                } else {
                    sheet = nil
                    beginSearch()
                }
            case "browse":
                guard let query = value("q") else { return beginSearch() }
                sheet = nil
                guard trusted else { return beginSearch(text: query) }
                endSearch()
                browseForMe(query)
            case "space":
                if let requested = value("id"), let id = resolvedSpaceID(requested) {
                    go(to: .browse)
                    browsingPrivately = false
                    switchSpace(to: id)
                }
            case "shared":
                importShared()
            case "routines":
                openRoutine(value("id").flatMap(UUID.init(uuidString:)))
            case "extensions":
                presentOnWorkspace(.extensions)
            case "mac":
                if presentedTabID != nil { hideBrowser() }
                endSearch()
                if let link = MacLink(url) { openMacLink(link) } else { go(to: .code) }
            case "usage":
                if presentedTabID != nil { hideBrowser() }
                endSearch()
                go(to: .code)
                sheet = .modelUsage
            default:
                break
            }
        case "http", "https":
            sheet = nil
            endSearch()
            open(url)
        default:
            break
        }
    }

    // MARK: Utilities

    /// With `undo`, the toast stays long enough to reach and offers Undo, which runs it and closes the toast.
    func showToast(_ symbol: String, _ text: String, undo: (@MainActor () -> Void)? = nil) {
        let toast = Toast(symbol: symbol, text: text, undo: undo)
        withAnimation(Motion.bouncy) { self.toast = toast }
        AccessibilityNotification.Announcement(text).post()
        Task {
            try? await Task.sleep(for: .seconds(undo == nil ? 2.4 : 5))
            if self.toast?.id == toast.id {
                withAnimation(Motion.snappy) { self.toast = nil }
            }
        }
    }

    func persist(immediately: Bool = false) {
        guard store.mayWrite else { return }
        if immediately { store.flush(state.persistable) } else { store.save(state.persistable) }
        SharedInbox.setTheme(theme(for: activeSpace))
    }

    func saveBeforeBackgrounding() {
        agent.saveLocal()
        store.flush(state.persistable)
    }
}

/// A pairing link that arrived before the pairing screen was up.
@MainActor
enum PairingInbox {
    static var pending: URL?
}

extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
