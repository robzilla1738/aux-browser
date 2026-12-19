import ActivityKit
import AuxRemote
import Foundation

@MainActor
@Observable
final class AgentLiveActivities {
    enum Destination: Codable, Hashable, Sendable {
        case phone(chat: String)
        case mac(account: String, host: String, chat: String)

        var activitySource: AgentRunActivity.Source {
            switch self {
            case .phone: .device
            case .mac: .mac
            }
        }
    }

    struct Reading: Equatable {
        let destination: Destination
        let title: String
        let phase: AgentRunActivity.Phase
        var startedAt: Date?
        var canRequestPush = false
        var supportsConcurrentPush = false
        /// The chat's model provider, whose tile the card shows.
        var provider: String?

        func activityTitle(showTitle: Bool) -> String? {
            guard showTitle, phase.ongoing else { return nil }
            let trimmed = String(title.prefix(72)).trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
    }

    struct Input: Equatable {
        let enabled: Bool
        let foreground: Bool
        let showTitle: Bool
        let selected: Reading?
        let followed: [Reading]
        /// The Aux account signed in here, which a Mac's pushes reach.
        var account: String?

        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.enabled == rhs.enabled && lhs.foreground == rhs.foreground && lhs.showTitle == rhs.showTitle
                && lhs.account == rhs.account && lhs.selected == rhs.selected && lhs.readingsByDestination == rhs.readingsByDestination
        }

        var readingsByDestination: [Destination: Reading] {
            var readings = Dictionary(followed.map { ($0.destination, $0) }, uniquingKeysWith: { _, newest in newest })
            if let selected { readings[selected.destination] = selected }
            return readings
        }
    }

    private struct Receipt: Codable {
        let destination: Destination
        let created: Date
        var requestedPush: Bool?
        var concurrentPush: Bool?
        var remoteRegistration: UUID?
    }

    /// Every chat owns its ActivityKit handle and token lifecycle, including on a different Mac.
    private final class Entry {
        let id: String
        let receipt: UUID
        var observingToken: Task<Void, Never>?
        var registeringToken: Task<Void, Never>?
        var latestToken: Data?
        var retryRegistrationAt = Date.distantPast

        init(_ activity: Activity<AgentRunActivity>) {
            id = activity.id
            receipt = activity.attributes.receipt
        }

        func cancelTasks() {
            observingToken?.cancel()
            registeringToken?.cancel()
        }
    }

    private(set) var tracked: Set<Destination> = []
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private var receipts: [UUID: Receipt]
    @ObservationIgnored private var entries: [Destination: Entry] = [:]
    @ObservationIgnored private var pushClient: RemoteControl?
    @ObservationIgnored private var pushEnvironment: RemotePushEnvironment?
    @ObservationIgnored private var dismissed: Set<Destination> = []
    @ObservationIgnored private var requestedFollowing: [Destination: Bool] = [:]
    @ObservationIgnored private var latest: Input?
    @ObservationIgnored private var lastInput: Input?
    @ObservationIgnored private var worker: Task<Void, Never>?
    /// Stable run start timestamps for active phone runs, kept non-observed so reading inside SwiftUI body never loops.
    @ObservationIgnored private var phoneStarts: [String: Date] = [:]
    @ObservationIgnored private var watchingStarts: Task<Void, Never>?
    @ObservationIgnored private var watchingStartToken: Task<Void, Never>?
    @ObservationIgnored private var startToken: Data?
    /// What Aux last heard about Macs starting activities here: the account, token and whether titles may show; nil
    /// token is "don't".
    @ObservationIgnored private var registeredStarts: StartRegistration?
    @ObservationIgnored private var registeringStarts: Task<Void, Never>?

    private struct StartRegistration: Equatable {
        let account: String
        let token: Data?
        let titles: Bool
    }

    private static let key = "aux.agent.activityReceipts"
    private nonisolated static let freshness: TimeInterval = 90
    private static let receiptLifetime: TimeInterval = 12 * 60 * 60

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let retained = defaults.data(forKey: Self.key).flatMap { try? JSONDecoder().decode([UUID: Receipt].self, from: $0) } ?? [:]
        receipts = retained.filter { Date.now.timeIntervalSince($0.value.created) < Self.receiptLifetime }
        let active = Self.availableActivities()
        for activity in active {
            guard let receipt = receipts[activity.attributes.receipt] else { continue }
            if let previous = entries[receipt.destination],
               let created = receipts[previous.receipt]?.created, created >= receipt.created { continue }
            entries[receipt.destination] = Entry(activity)
        }
        tracked = Set(entries.keys)
    }

    func configurePush(client: RemoteControl, environment: RemotePushEnvironment) {
        pushClient = client
        pushEnvironment = environment
        // A Mac started one by push: follow it as one started here, so the Mac keeps it current and it ends.
        watchingStarts = Task { [weak self] in
            for await activity in Activity<AgentRunActivity>.activityUpdates {
                guard let account = await client.user?.id else { continue }
                self?.adopt(activity, account: account)
            }
        }
        watchingStartToken = Task { [weak self] in
            for await token in Activity<AgentRunActivity>.pushToStartTokenUpdates {
                guard let self else { return }
                startToken = token
                if let input = lastInput { registerStarts(input) }
            }
        }
    }

    func destination(for id: UUID) -> Destination? {
        guard let receipt = receipts[id], Date.now.timeIntervalSince(receipt.created) < Self.receiptLifetime else { return nil }
        return receipt.destination
    }

    var isAvailable: Bool { ActivityAuthorizationInfo().areActivitiesEnabled }

    func isFollowing(_ destination: Destination) -> Bool {
        guard tracked.contains(destination), let entry = entries[destination] else { return false }
        return Self.availableActivities().contains { $0.id == entry.id }
    }

    func startedAt(for destination: Destination) -> Date? {
        if let entry = entries[destination],
           let existing = Self.availableActivities().first(where: { $0.id == entry.id })?.attributes.startedAt {
            return existing
        }
        if case .phone(let chat) = destination { return phoneStarts[chat] }
        return nil
    }

    func phoneStart(for chat: String, active: Bool) -> Date? {
        if active {
            if let existing = phoneStarts[chat] { return existing }
            let now = Date.now
            phoneStarts[chat] = now
            return now
        }
        phoneStarts[chat] = nil
        return nil
    }

    static func shouldReplaceForStart(existing: Date?, incoming: Date?) -> Bool {
        existing == nil && incoming != nil
    }

    func setFollowing(_ follows: Bool, destination: Destination, input: Input) {
        requestedFollowing[destination] = follows
        submit(input)
    }

    /// Keep the newest queued reading and apply it after the outstanding ActivityKit mutation.
    func submit(_ input: Input) {
        latest = input
        lastInput = input
        registerStarts(input)
        guard worker == nil else { return }
        worker = Task { [weak self] in await self?.applyLatest() }
    }

    private func applyLatest() async {
        while let current = latest {
            latest = nil
            let following = requestedFollowing
            requestedFollowing = [:]
            await reconcile(current, following: following)
        }
        worker = nil
    }

    private func reconcile(_ input: Input, following: [Destination: Bool]) async {
        guard input.enabled, isAvailable else {
            for id in Self.availableActivities().map(\.id) { await Self.end(id) }
            for (destination, entry) in entries { forget(entry, destination: destination) }
            dismissed = []
            if !receipts.isEmpty { receipts = [:]; saveReceipts() }
            return
        }

        let readings = input.readingsByDestination
        let adopted = input.account.map { account in Self.availableActivities().compactMap { adopt($0, account: account) } } ?? []
        let available = Dictionary(uniqueKeysWithValues: Self.availableActivities().map { ($0.id, $0) })
        let keptIDs = Set(entries.values.map(\.id))
        for id in available.keys where !keptIDs.contains(id) {
            await Self.end(id)
            if let receipt = available[id]?.attributes.receipt { releaseRegistration(receipt) }
        }
        for (destination, entry) in entries where available[entry.id] == nil {
            if readings[destination]?.phase.ongoing == true { dismissed.insert(destination) }
            forget(entry, destination: destination)
        }
        for (destination, shouldFollow) in following {
            if shouldFollow {
                dismissed.remove(destination)
            } else {
                dismissed.insert(destination)
                if let entry = entries[destination] {
                    await Self.end(entry.id)
                    forget(entry, destination: destination)
                }
            }
        }
        for (destination, reading) in readings where reading.phase == .finished { dismissed.remove(destination) }

        for (destination, entry) in entries {
            guard let activity = available[entry.id] else { continue }
            guard let reading = readings[destination] else {
                // Adopted just now, it's read from the next input.
                if adopted.contains(destination) { continue }
                await Self.end(entry.id)
                forget(entry, destination: destination)
                continue
            }
            await reconcile(entry, activity: activity, reading: reading, input: input)
        }
        if input.foreground, let selected = input.selected, selected.phase.ongoing,
           !dismissed.contains(selected.destination), entries[selected.destination] == nil {
            start(selected, showTitle: input.showTitle, selected: true)
        }
    }

    private func reconcile(_ entry: Entry, activity: Activity<AgentRunActivity>, reading: Reading, input: Input) async {
        let destination = reading.destination
        let receipt = receipts[entry.receipt]
        let selected = input.selected?.destination == destination
        let state = AgentRunActivity.ContentState(phase: reading.phase)
        if reading.phase == .finished {
            await Self.end(entry.id, final: state)
            forget(entry, destination: destination)
            return
        }

        let removesTitle = !input.showTitle && (activity.attributes.chatTitle != nil || activity.content.state.chatTitle != nil)
        let canReplace = input.foreground && reading.phase.ongoing
        let changesTitle = canReplace && activity.attributes.chatTitle != reading.activityTitle(showTitle: input.showTitle)
        let addsStart = canReplace && Self.shouldReplaceForStart(existing: activity.attributes.startedAt, incoming: reading.startedAt)
        let wantsPush = reading.canRequestPush && pushClient != nil
        let upgradePush = canReplace && wantsPush && receipt?.requestedPush == nil
            && (reading.supportsConcurrentPush || !hasLegacyPush)
        if removesTitle || changesTitle || addsStart || upgradePush {
            // ActivityKit's immutable fields survive an APNs update carrying only the new phase.
            let preservedStart = activity.attributes.startedAt
            await Self.end(entry.id)
            forget(entry, destination: destination)
            if input.foreground, reading.phase.ongoing {
                start(reading, showTitle: input.showTitle, selected: selected, replacing: receipt, preservingStart: preservedStart)
            }
            return
        }

        if receipt?.remoteRegistration != nil {
            if !input.foreground { return }
            // A reconnect on the phone doesn't invalidate a fresh status update from the Mac.
            if reading.phase == .stale, (activity.content.staleDate ?? .distantPast) > .now { return }
        }
        if input.foreground, receipt?.requestedPush == true {
            observeToken(activity, entry: entry)
            if let token = activity.pushToken { offerToken(token, entry: entry) }
        }
        let content = Self.content(state, selected: selected)
        if activity.content.state != state || activity.content.relevanceScore != content.relevanceScore
            || (reading.phase.ongoing && (activity.content.staleDate ?? .distantPast) < .now + 45) {
            await Self.update(entry.id, content: content)
        }
    }

    private var hasLegacyPush: Bool {
        entries.values.contains {
            guard let receipt = receipts[$0.receipt] else { return false }
            return receipt.requestedPush == true && receipt.concurrentPush != true
        }
    }

    private func start(_ reading: Reading, showTitle: Bool, selected: Bool, replacing previous: Receipt? = nil, preservingStart: Date? = nil) {
        let receipt = UUID()
        let startedAt = preservingStart ?? reading.startedAt ?? (reading.destination.activitySource == .device ? .now : nil)
        let attributes = AgentRunActivity(receipt: receipt, chatTitle: reading.activityTitle(showTitle: showTitle),
                                         source: reading.destination.activitySource, startedAt: startedAt, provider: reading.provider)
        let content = Self.content(.init(phase: reading.phase), selected: selected)
        let concurrentPush = reading.supportsConcurrentPush || previous?.concurrentPush == true
        let canUsePush = pushClient != nil && (reading.canRequestPush || previous?.requestedPush == true)
            && (concurrentPush || !hasLegacyPush)
        do {
            let pushActivity = canUsePush ? try? Activity.request(attributes: attributes, content: content, pushType: .token) : nil
            let activity = try pushActivity ?? Activity.request(attributes: attributes, content: content, pushType: nil)
            let entry = Entry(activity)
            entries[reading.destination] = entry
            tracked.insert(reading.destination)
            receipts[receipt] = Receipt(destination: reading.destination, created: .now,
                                        requestedPush: canUsePush ? pushActivity != nil : nil, concurrentPush: concurrentPush)
            saveReceipts()
            if pushActivity != nil { observeToken(activity, entry: entry) }
        } catch {
            // ActivityKit applies the device's current authorization and system capacity.
        }
    }

    /// A Mac's push-started activity, followed from here on as the chat's own; the destination when it's new. A chat
    /// already followed here keeps its activity and the Mac's goes.
    @discardableResult
    private func adopt(_ activity: Activity<AgentRunActivity>, account: String) -> Destination? {
        let attributes = activity.attributes
        guard let host = attributes.host, let chat = attributes.chat, receipts[attributes.receipt] == nil,
              [.active, .stale].contains(activity.activityState) else { return nil }
        let destination = Destination.mac(account: account, host: host, chat: chat)
        guard entries[destination] == nil, !dismissed.contains(destination) else {
            Task { await Self.end(activity.id) }
            return nil
        }
        let entry = Entry(activity)
        entries[destination] = entry
        tracked.insert(destination)
        receipts[attributes.receipt] = Receipt(destination: destination, created: .now, requestedPush: true, concurrentPush: true)
        saveReceipts()
        observeToken(activity, entry: entry)
        return destination
    }

    /// Tells Aux whether its Macs may start activities here, and with titles, whenever that changes.
    private func registerStarts(_ input: Input) {
        guard let pushClient, let pushEnvironment, let account = input.account, registeringStarts == nil else { return }
        let wanted = StartRegistration(account: account, token: input.enabled ? startToken : nil, titles: input.showTitle)
        // Nothing to withdraw before a token was ever sent.
        guard wanted != registeredStarts, wanted.token != nil || registeredStarts != nil else { return }
        registeringStarts = Task { [weak self] in
            let sent = (try? await pushClient.registerLiveActivityStarts(token: wanted.token, environment: pushEnvironment,
                                                                         titles: wanted.titles)) != nil
            guard let self else { return }
            registeringStarts = nil
            if sent { registeredStarts = wanted }
            if sent, let input = lastInput { registerStarts(input) }
        }
    }

    private func observeToken(_ activity: Activity<AgentRunActivity>, entry: Entry) {
        guard entry.observingToken == nil else { return }
        entry.observingToken = Task { [weak self, weak entry] in
            if let token = activity.pushToken, let entry { self?.offerToken(token, entry: entry) }
            for await token in activity.pushTokenUpdates {
                guard !Task.isCancelled, let self, let entry else { return }
                self.offerToken(token, entry: entry)
            }
        }
    }

    private func offerToken(_ token: Data, entry: Entry) {
        guard let receipt = receipts[entry.receipt], entries[receipt.destination] === entry,
              let pushClient, let pushEnvironment,
              case .mac(let account, let host, let chat) = receipt.destination,
              // Pushes come through the Aux account; a Mac paired with this device only has none to send.
              !RemoteControl.isLocalHost(host) else { return }
        if entry.latestToken != token {
            entry.latestToken = token
            entry.retryRegistrationAt = .distantPast
        }
        guard entry.registeringToken == nil, entry.retryRegistrationAt <= .now else { return }
        let activityKey = receipt.concurrentPush == true ? entry.receipt : nil
        entry.registeringToken = Task { [weak self, weak entry] in
            let registration: UUID?
            let interval: TimeInterval
            do {
                registration = try await pushClient.registerLiveActivity(token: token, environment: pushEnvironment,
                                                                        account: account, host: host, chat: chat, activityKey: activityKey)
                interval = 180
            } catch {
                registration = nil
                interval = 30
            }
            guard let self, let entry, entries[receipt.destination] === entry, !Task.isCancelled else {
                if let registration { Task { try? await pushClient.unregisterLiveActivity(registration, account: account) } }
                return
            }
            entry.registeringToken = nil
            if let registration {
                receipts[entry.receipt]?.remoteRegistration = registration
                saveReceipts()
            }
            if let latest = entry.latestToken, latest != token {
                offerToken(latest, entry: entry)
            } else {
                entry.retryRegistrationAt = .now + interval
            }
        }
    }

    private func forget(_ entry: Entry, destination: Destination) {
        entry.cancelTasks()
        entries[destination] = nil
        tracked.remove(destination)
        releaseRegistration(entry.receipt)
    }

    private func releaseRegistration(_ id: UUID) {
        guard let receipt = receipts[id], let registration = receipt.remoteRegistration,
              case .mac(let account, _, _) = receipt.destination, let pushClient else { return }
        receipts[id]?.remoteRegistration = nil
        saveReceipts()
        Task { try? await pushClient.unregisterLiveActivity(registration, account: account) }
    }

    private static func availableActivities() -> [Activity<AgentRunActivity>] {
        Activity<AgentRunActivity>.activities.filter { [.active, .stale].contains($0.activityState) }
    }

    private nonisolated static func update(_ id: String, content: ActivityContent<AgentRunActivity.ContentState>) async {
        guard let activity = Activity<AgentRunActivity>.activities.first(where: { $0.id == id }) else { return }
        await activity.update(content)
    }

    private nonisolated static func end(_ id: String, final: AgentRunActivity.ContentState? = nil) async {
        guard let activity = Activity<AgentRunActivity>.activities.first(where: { $0.id == id }) else { return }
        if let final {
            await activity.end(ActivityContent(state: final, staleDate: nil), dismissalPolicy: .after(.now + 120))
        } else {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }

    private nonisolated static func content(_ state: AgentRunActivity.ContentState, selected: Bool) -> ActivityContent<AgentRunActivity.ContentState> {
        let relevance: Double = switch state.phase {
        case .waiting: 100
        case .working: selected ? 75 : 50
        case .finished, .stale: 0
        }
        return .init(state: state, staleDate: state.phase == .stale ? .now : .now + freshness, relevanceScore: relevance)
    }

    private func saveReceipts() {
        let active = Set(entries.values.map(\.receipt))
        let recent = receipts.filter { !active.contains($0.key) && Date.now.timeIntervalSince($0.value.created) < Self.receiptLifetime }
            .sorted { $0.value.created > $1.value.created }.prefix(8)
        receipts = receipts.filter { active.contains($0.key) }
        for (id, receipt) in recent { receipts[id] = receipt }
        defaults.set(try? JSONEncoder().encode(receipts), forKey: Self.key)
    }
}
