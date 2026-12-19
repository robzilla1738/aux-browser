import AuxAI
import AuxCore
import AuxRemote
import Foundation

enum TabLayout: String, Codable, CaseIterable {
    /// Cards to flick through, one at a time.
    case deck
    /// Every tab at once.
    case grid
}

/// When the agent stops to ask before acting in a page.
enum AgentConfirm: String, Codable, CaseIterable {
    /// Before placing orders, paying, sending, posting, booking or deleting.
    case finalSteps
    /// Before every tap and every bit of typing.
    case everything
    /// Never; the agent finishes tasks on its own.
    case never
}

/// How hard Browse for me works before it writes.
enum ResearchDepth: String, Codable, CaseIterable, Identifiable {
    /// A couple of searches at once and the best four pages.
    case quick
    /// More searches, a follow-up round for gaps and disagreements, and up to eight pages.
    case deep

    var id: String { rawValue }
    var title: String { self == .quick ? "Quick" : "Deep" }
}

/// When pages show dark, whether or not the site has a dark theme of its own.
enum DarkPages: String, Codable, CaseIterable, Identifiable {
    case off
    case always
    /// Dark whenever the Space is.
    case matchSpace

    var id: String { rawValue }

    var title: String {
        switch self {
        case .off: "Off"
        case .always: "Always"
        case .matchSpace: "Match Space"
        }
    }
}

struct AppSettings: Codable, Equatable {
    var onboarded = false
    var searchEngine: SearchEngine = .google
    var blockAds = true
    var blockTrackers = true
    var blockCookieBanners = true
    var pinchToSummarize = true
    var collapseBottomBar = true
    var haptics = true
    var model: AIModelChoice?
    /// An optional faster model for the agent's in-between steps; the main model plans and answers.
    var stepModel: AIModelChoice?
    var messageDetails: Set<MessageDetail> = [.copy, .share]
    var autoChatTitles = false
    var autoDownloadNames = false
    /// An `aux://` link from another app or a web page that would act asks Run or Just Fill It In first; off, it runs.
    var confirmOutsideLinks = true
    var researchDepth: ResearchDepth = .quick
    /// Chats and summaries use the Mac's agent whenever the Mac is connected.
    var preferMac = true
    /// "Browse for me" searches and reads pages through the Mac's browser when it's connected.
    var browseOnMac = true
    var tabLayout: TabLayout = .deck
    var agentConfirm: AgentConfirm = .finalSteps
    /// Sites where the person granted lasting permission ("Do not ask again on <site>") for this device's agent.
    var trustedAgentHosts: Set<String> = []
    var darkPages: DarkPages = .off
    var skills: [AgentSkill] = []
    var chatCustomization = ChatCustomization()
    /// Last Reply Instructions body synced with each paired Mac (`"\(account)/\(hostID)"`), for non-destructive 3-way reconciliation.
    var lastSyncedMacInstructions: [String: String] = [:]
    var liveActivities = false
    var liveActivityChatTitles = false
    var macNotificationKinds = Set(RemotePushKind.allCases)
    /// Routines' results, quiet results and how often results may alert, beyond the kinds above.
    var macNotificationPreferences = RemotePushPreferences()
    var localNotificationKinds = Set(LocalNotificationKind.allCases)
    var runAnnouncements: RunAnnouncementMode = .status
    var readerTextSize = 1.0
    var readerSerif = true
    var readerTheme: ReaderTheme = .space
    /// The screen the app opens to: where you left it.
    var screen: Screen = .code
    /// Whose chats Code shows, and where a chat started there runs: the Mac, or this device.
    var chatsOn: AgentTarget = .mac
    /// What's pinned to the dock between Browse and More, in order.
    var dockPins: [DockPin] = DockPin.defaults
    /// Slot names and Space IDs only. Recent chat titles and links stay out of settings.
    var homeShortcutOrder: [String] = []
    /// On a window wide enough to hold the sidebar beside the screen, whether it shows there.
    var sidebarShown = true
    /// Bumped when a default changes so older saved settings pick up the new one.
    var version = 3

    private static let key = "aux.settings.v1"

    init() {}

    /// Tolerates missing keys and single-field schema drift so adding or changing a setting never resets the others.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let d = AppSettings()
        onboarded = (try? c.decodeIfPresent(Bool.self, forKey: .onboarded)) ?? d.onboarded
        searchEngine = (try? c.decodeIfPresent(SearchEngine.self, forKey: .searchEngine)) ?? d.searchEngine
        blockAds = (try? c.decodeIfPresent(Bool.self, forKey: .blockAds)) ?? d.blockAds
        blockTrackers = (try? c.decodeIfPresent(Bool.self, forKey: .blockTrackers)) ?? d.blockTrackers
        blockCookieBanners = (try? c.decodeIfPresent(Bool.self, forKey: .blockCookieBanners)) ?? d.blockCookieBanners
        pinchToSummarize = (try? c.decodeIfPresent(Bool.self, forKey: .pinchToSummarize)) ?? d.pinchToSummarize
        collapseBottomBar = (try? c.decodeIfPresent(Bool.self, forKey: .collapseBottomBar)) ?? d.collapseBottomBar
        haptics = (try? c.decodeIfPresent(Bool.self, forKey: .haptics)) ?? d.haptics
        model = try? c.decodeIfPresent(AIModelChoice.self, forKey: .model)
        stepModel = try? c.decodeIfPresent(AIModelChoice.self, forKey: .stepModel)
        let saved = (try? c.decodeIfPresent(Int.self, forKey: .version)) ?? 1
        // The old empty default showed an ellipsis. Preserve custom selections
        // and an explicit Clear all made after the footer changed.
        if let details = try? c.decodeIfPresent([Lossy<MessageDetail>].self, forKey: .messageDetails),
           saved >= 3 || !details.isEmpty {
            messageDetails = Set(details.compactMap(\.value))
        }
        autoChatTitles = (try? c.decodeIfPresent(Bool.self, forKey: .autoChatTitles)) ?? d.autoChatTitles
        autoDownloadNames = (try? c.decodeIfPresent(Bool.self, forKey: .autoDownloadNames)) ?? d.autoDownloadNames
        confirmOutsideLinks = (try? c.decodeIfPresent(Bool.self, forKey: .confirmOutsideLinks)) ?? d.confirmOutsideLinks
        researchDepth = (try? c.decodeIfPresent(ResearchDepth.self, forKey: .researchDepth)) ?? d.researchDepth
        // Version 1 defaulted preferMac to false before the Mac agent became the default.
        preferMac = saved < 2 ? d.preferMac : ((try? c.decodeIfPresent(Bool.self, forKey: .preferMac)) ?? d.preferMac)
        browseOnMac = (try? c.decodeIfPresent(Bool.self, forKey: .browseOnMac)) ?? d.browseOnMac
        tabLayout = (try? c.decodeIfPresent(TabLayout.self, forKey: .tabLayout)) ?? d.tabLayout
        agentConfirm = (try? c.decodeIfPresent(AgentConfirm.self, forKey: .agentConfirm)) ?? d.agentConfirm
        trustedAgentHosts = (try? c.decodeIfPresent(Set<String>.self, forKey: .trustedAgentHosts)) ?? d.trustedAgentHosts
        darkPages = (try? c.decodeIfPresent(DarkPages.self, forKey: .darkPages)) ?? d.darkPages
        skills = (try? c.decodeIfPresent([Lossy<AgentSkill>].self, forKey: .skills))?.compactMap(\.value) ?? d.skills
        chatCustomization = (try? c.decodeIfPresent(ChatCustomization.self, forKey: .chatCustomization)) ?? d.chatCustomization
        lastSyncedMacInstructions = (try? c.decodeIfPresent([String: String].self, forKey: .lastSyncedMacInstructions)) ?? d.lastSyncedMacInstructions
        liveActivities = (try? c.decodeIfPresent(Bool.self, forKey: .liveActivities)) ?? d.liveActivities
        liveActivityChatTitles = (try? c.decodeIfPresent(Bool.self, forKey: .liveActivityChatTitles)) ?? d.liveActivityChatTitles
        macNotificationKinds = (try? c.decodeIfPresent([Lossy<RemotePushKind>].self, forKey: .macNotificationKinds))
            .map { Set($0.compactMap(\.value)) } ?? d.macNotificationKinds
        macNotificationPreferences = (try? c.decodeIfPresent(RemotePushPreferences.self, forKey: .macNotificationPreferences)) ?? d.macNotificationPreferences
        localNotificationKinds = (try? c.decodeIfPresent([Lossy<LocalNotificationKind>].self, forKey: .localNotificationKinds))
            .map { Set($0.compactMap(\.value)) } ?? d.localNotificationKinds
        runAnnouncements = (try? c.decodeIfPresent(RunAnnouncementMode.self, forKey: .runAnnouncements)) ?? d.runAnnouncements
        readerTextSize = (try? c.decodeIfPresent(Double.self, forKey: .readerTextSize)) ?? d.readerTextSize
        readerSerif = (try? c.decodeIfPresent(Bool.self, forKey: .readerSerif)) ?? d.readerSerif
        readerTheme = (try? c.decodeIfPresent(ReaderTheme.self, forKey: .readerTheme)) ?? d.readerTheme
        screen = (try? c.decodeIfPresent(Screen.self, forKey: .screen)) ?? d.screen
        chatsOn = (try? c.decodeIfPresent(AgentTarget.self, forKey: .chatsOn)) ?? d.chatsOn
        // One pin at a time, so a pin this version no longer has (Ask, now part of Code) drops alone.
        dockPins = (try? c.decodeIfPresent([Lossy<DockPin>].self, forKey: .dockPins))?.compactMap(\.value) ?? d.dockPins
        homeShortcutOrder = (try? c.decodeIfPresent([String].self, forKey: .homeShortcutOrder)) ?? d.homeShortcutOrder
        sidebarShown = (try? c.decodeIfPresent(Bool.self, forKey: .sidebarShown)) ?? d.sidebarShown
    }

    /// A value that decodes to nil rather than failing the array it's in.
    private struct Lossy<Value: Decodable>: Decodable {
        let value: Value?
        init(from decoder: Decoder) throws { value = try? Value(from: decoder) }
    }

    static func load() -> AppSettings {
        guard let data = UserDefaults.standard.data(forKey: key),
              let settings = try? JSONDecoder().decode(AppSettings.self, from: data)
        else { return AppSettings() }
        return settings
    }

    func save() {
        if let data = try? JSONEncoder().encode(self) {
            UserDefaults.standard.set(data, forKey: Self.key)
        }
        UserDefaults.standard.set(haptics, forKey: "haptics.enabled")
        SharedInbox.defaults?.set(haptics, forKey: "haptics.enabled")
    }
}
