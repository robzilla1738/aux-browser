import AuxRemote
import Foundation

/// A chat in the Code inbox, with the Mac it lives on.
struct InboxRow: Identifiable, Equatable, Sendable {
    var session: RemoteSession
    var host: RemoteHost

    var id: String { Self.id(host: host.id, session: session.id) }

    static func id(host: String, session: String) -> String { "\(host)/\(session)" }

    /// Answers this row's approval with Allow once from a swipe: an approval the card itself would allow once.
    var canApproveFromList: Bool {
        session.needsYou && !session.handsOff
            && session.suspension?.quickAnswer(.allowOnce, chatMode: session.permissionMode) != nil
    }

    /// Declines this row's approval right from the inbox list when the card supports declining.
    var canDeclineFromList: Bool {
        session.needsYou && !session.handsOff
            && session.suspension?.quickAnswer(.decline, chatMode: session.permissionMode) != nil
    }

    /// Opens a compact quick-answer sheet right from the inbox when the chat is waiting on a question card.
    var canQuickAnswerQuestion: Bool {
        guard session.needsYou, !session.handsOff,
              let suspension = session.suspension, suspension.isOpen, suspension.kind == .question else { return false }
        return !suspension.questions.isEmpty
    }
}

/// The unread dot comes first within a shelf. A stable final comparison keeps cards in place
/// when feeds arrive in a different order or chats have the same (or no) timestamp.
enum InboxOrder {
    static func sessions(_ lhs: RemoteSession, _ rhs: RemoteSession) -> Bool {
        priority(lhs, rhs) ?? (lhs.id < rhs.id)
    }

    static func rows(_ lhs: InboxRow, _ rhs: InboxRow) -> Bool {
        priority(lhs.session, rhs.session) ?? (lhs.id < rhs.id)
    }

    /// Groups inherit the priority of their first row. Equally active groups stay alphabetical.
    static func groups(_ lhs: RemoteSession, _ rhs: RemoteSession, names: (String, String)) -> Bool {
        if let first = priority(lhs, rhs) { return first }
        let comparison = names.0.localizedStandardCompare(names.1)
        return comparison == .orderedSame ? (lhs.groupID ?? "") < (rhs.groupID ?? "") : comparison == .orderedAscending
    }

    private static func priority(_ lhs: RemoteSession, _ rhs: RemoteSession) -> Bool? {
        if lhs.unread != rhs.unread { return lhs.unread }
        let left = lhs.lastActivity, right = rhs.lastActivity
        return left == right ? nil : left > right
    }
}

/// The Code inbox's shelves, in the order they show: what needs you, what's working, what you pinned, your thread
/// groups, then the rest; snoozed and settled chats wait behind one row at the end.
struct InboxShelves: Equatable {
    struct Group: Equatable, Identifiable {
        var id: String
        var name: String
        var rows: [InboxRow]
    }

    /// Unread chats lead the preview even when the day they belong to is folded.
    func recentGroups(byDay: Bool, showAll: Bool, now: Date = .now) -> [Group] {
        let visible = showAll ? recent : Array(recent.prefix(Self.previewCount))
        guard !visible.isEmpty else { return [] }
        guard byDay else { return [Group(id: "recent", name: "Recent", rows: visible)] }
        let unread = visible.prefix { $0.session.unread }
        let days = Dictionary(grouping: visible.dropFirst(unread.count)) { RemoteChatDay.of($0.session.lastActivity, now: now) }
        var result = RemoteChatDay.allCases.compactMap { day in
            days[day].map { Group(id: "day.\(day.rawValue)", name: day.title, rows: $0) }
        }
        if !unread.isEmpty { result.insert(Group(id: "unread", name: "Unread", rows: Array(unread)), at: 0) }
        return result
    }

    static let previewCount = 20

    var needsYou: [InboxRow] = []
    var working: [InboxRow] = []
    var pinned: [InboxRow] = []
    var groups: [Group] = []
    var recent: [InboxRow] = []
    var snoozed: [InboxRow] = []
    var settled: [InboxRow] = []

    /// Every row the inbox lists open, top to bottom.
    var open: [InboxRow] { needsYou + working + pinned + groups.flatMap(\.rows) + recent }
    var isEmpty: Bool { open.isEmpty && snoozed.isEmpty && settled.isEmpty }

    /// `needsYou` adds rows the Mac says need you beyond what their own state shows; `groupNames` names groups whose
    /// rows don't carry their name.
    init(_ rows: [InboxRow], needsYou flagged: Set<String> = [], groupNames: [String: String] = [:]) {
        var byGroup: [String: [InboxRow]] = [:]
        for row in rows.sorted(by: InboxOrder.rows) {
            let chat = row.session
            if chat.isSettledLifecycle {
                settled.append(row)
            } else if chat.isSnoozed {
                snoozed.append(row)
            } else if chat.needsYou || flagged.contains(row.id) {
                needsYou.append(row)
            } else if chat.isWorking {
                working.append(row)
            } else if chat.pinned {
                pinned.append(row)
            } else if let group = chat.groupID?.nilIfEmpty {
                byGroup[group, default: []].append(row)
            } else {
                recent.append(row)
            }
        }
        groups = byGroup.map { id, rows in
            let name = rows.lazy.compactMap { $0.session.groupName?.nilIfEmpty }.first ?? groupNames[id] ?? "Group"
            return Group(id: id, name: name, rows: rows)
        }
        .sorted { lhs, rhs in
            InboxOrder.groups(lhs.rows[0].session, rhs.rows[0].session, names: (lhs.name, rhs.name))
        }
    }
}

/// What a row says about where its chat stands, with how long it has: "Working 3m", "Needs approval 12m".
struct InboxStatus: Equatable {
    enum Tone { case plain, attention, failure }

    var symbol: String
    var label: String
    /// Counted from here when set; the label shows the time since.
    var since: Date?
    var tone: Tone = .plain
    /// Drawn as the turning spinner rather than a symbol.
    var isWorking = false

    init(symbol: String, label: String, since: Date? = nil, tone: Tone = .plain, isWorking: Bool = false) {
        self.symbol = symbol
        self.label = label
        self.since = since
        self.tone = tone
        self.isWorking = isWorking
    }

    /// Nil for a chat at rest, which shows its last reply instead.
    init?(_ chat: RemoteSession) {
        if chat.needsYou {
            self.init(symbol: Self.needsYouSymbol(chat), label: Self.needsYouLabel(chat),
                      since: chat.suspension?.createdAt ?? chat.updatedAt, tone: .attention)
        } else if chat.isSnoozed, let until = chat.snoozedUntil {
            let when = Calendar.current.isDateInToday(until)
                ? until.formatted(date: .omitted, time: .shortened)
                : until.formatted(.dateTime.weekday(.abbreviated).hour().minute())
            self.init(symbol: "moon.zzz", label: "Snoozed until \(when)")
        } else if chat.isSettledLifecycle {
            self.init(symbol: "checkmark.circle", label: "Settled")
        } else if chat.isWorking {
            self.init(symbol: "circle.dotted", label: "Working", since: chat.latestRunAt ?? chat.updatedAt, isWorking: true)
        } else if chat.failed {
            self.init(symbol: "exclamationmark.triangle", label: "Failed", tone: .failure)
        } else {
            return nil
        }
    }

    /// The label with its time: under a minute it's the label alone.
    func text(now: Date) -> String {
        guard let since, let elapsed = Self.elapsed(since: since, now: now) else { return label }
        return "\(label) \(elapsed)"
    }

    /// "3m", "1h 5m", "2d"; nil under a minute.
    static func elapsed(since: Date, now: Date) -> String? {
        let minutes = Int(now.timeIntervalSince(since) / 60)
        guard minutes >= 1 else { return nil }
        if minutes < 60 { return "\(minutes)m" }
        let hours = minutes / 60
        if hours < 24 { return minutes % 60 == 0 ? "\(hours)h" : "\(hours)h \(minutes % 60)m" }
        return "\(hours / 24)d"
    }

    private static func needsYouSymbol(_ chat: RemoteSession) -> String {
        if chat.handsOff { return "hand.point.up.left" }
        switch chat.suspension?.kind {
        case .question: return "questionmark.bubble"
        case .secretRequest: return "key"
        case .confirmation: return "checkmark.seal"
        case .approval: return "hand.raised"
        default: break
        }
        switch chat.needsYouReason {
        case "secret": return "key"
        case "question", "answer": return "questionmark.bubble"
        case "pr-ready", "pr-review", "pr": return "arrow.triangle.pull"
        case "error", "failed": return "exclamationmark.triangle"
        default: return "hand.raised"
        }
    }

    private static func needsYouLabel(_ chat: RemoteSession) -> String {
        if chat.handsOff { return "Your turn" }
        switch chat.suspension?.kind {
        case .question: return "Needs answer"
        case .secretRequest: return "Needs secret"
        case .confirmation: return "Needs confirm"
        case .approval: return "Needs approval"
        default: break
        }
        switch chat.needsYouReason {
        case "secret": return "Needs secret"
        case "question", "answer": return "Needs answer"
        case "pr-ready", "pr-review", "pr": return "PR ready"
        case "error", "failed": return "Failed"
        case .some: return "Needs you"
        case nil: return "Needs approval"
        }
    }
}

/// What a search across the inbox found, and which Macs could only match titles.
struct InboxSearchResult: Equatable {
    var rows: [InboxRow] = []
    /// Macs that search chat titles but not what the chats say.
    var titleOnlyMacs: [String] = []

    /// Keep message-only matches from the Mac, but show current read state and never escape a project's scope.
    func displayedRows(live: [InboxRow], projectID: String?) -> [InboxRow] {
        let current = Dictionary(live.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return rows.map { current[$0.id] ?? $0 }
            .filter { projectID == nil || $0.session.projectID == projectID }
            .sorted(by: InboxOrder.rows)
    }
}

extension RemoteStore {
    /// The rows the inbox lists: the Mac on screen (its live list, plus `loaded` rows read past it), and with
    /// `allMacs` every other online Mac's chats as last read.
    func inboxRows(allMacs: Bool, loaded: [RemoteSession] = []) -> [InboxRow] {
        let others: [(RemoteHost, [RemoteSession])] = allMacs
            ? hosts.filter { $0.id != host?.id && $0.remoteControlEnabled }.map { ($0, sidebarChatsByHost[$0.id] ?? []) }
            : []
        return Self.inboxRows(current: host, chats: merged(loaded), others: others)
    }

    /// Root chats that aren't archived, each once per Mac.
    static func inboxRows(current: RemoteHost?, chats: [RemoteSession], others: [(RemoteHost, [RemoteSession])]) -> [InboxRow] {
        let sources = (current.map { [($0, chats)] } ?? []) + others
        return sources.flatMap { host, chats in
            var seen = Set<String>()
            return chats.compactMap { chat -> InboxRow? in
                guard chat.parentID == nil, chat.archivedAt == nil, seen.insert(chat.id).inserted else { return nil }
                return InboxRow(session: chat, host: host)
            }
        }
    }

    /// Ids of rows the Mac on screen says need you beyond their own state.
    var inboxNeedsYouIDs: Set<String> {
        guard let host = host?.id else { return [] }
        return Set((lifecycle?.needsYou ?? []).map { InboxRow.id(host: host, session: $0.sessionID) })
    }

    /// Searches titles and what chats say on every Mac in scope. A Mac that only searches titles is searched for
    /// those, and named so the inbox can say so; what's already on the phone matches by title and last reply.
    func searchInbox(_ query: String, allMacs: Bool) async -> InboxSearchResult {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !term.isEmpty else { return InboxSearchResult() }
        let rows = inboxRows(allMacs: allMacs)
        let local = Self.matching(rows, term: term)
        let found = await searchSidebarChats(query: term)
        guard !Task.isCancelled else { return InboxSearchResult() }
        let scope = allMacs ? hosts.filter { $0.state == .online } : host.map { [$0] } ?? []
        let remote = scope.flatMap { host in
            (found[host.id] ?? []).filter { $0.parentID == nil && $0.archivedAt == nil }.map { InboxRow(session: $0, host: host) }
        }
        var seen = Set<String>()
        let merged = (local + remote)
            .filter { seen.insert($0.id).inserted }
            .sorted(by: InboxOrder.rows)
        let titleOnly = isDemo ? [] : scope.filter { searchesChatText(on: $0.id) == false }.map(\.name)
        return InboxSearchResult(rows: merged, titleOnlyMacs: titleOnly)
    }

    static func matching(_ rows: [InboxRow], term: String) -> [InboxRow] {
        rows.filter { row in
            row.session.displayTitle.localizedStandardContains(term)
                || (row.session.previewText.map(RemotePlainText.line)?.localizedStandardContains(term) ?? false)
        }
    }

    func project(_ id: String?, on hostID: String) -> RemoteProject? {
        guard let id else { return nil }
        return projects(on: hostID).first { $0.id == id }
    }

    /// The thread groups a Mac's chats can join: the Mac on screen's, else those its chats already use.
    func inboxGroups(on hostID: String) -> [(id: String, name: String)] {
        guard hostID != host?.id else { return availableGroups }
        var names: [String: String] = [:]
        for chat in sidebarChatsByHost[hostID] ?? [] {
            if let group = chat.groupID?.nilIfEmpty, names[group] == nil { names[group] = chat.groupName?.nilIfEmpty ?? "Group" }
        }
        return names.map { (id: $0.key, name: $0.value) }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    /// Chats per project on the Mac on screen that are open (not settled or snoozed), for the project filter.
    func openChatCounts() -> [String: Int] {
        sessions.reduce(into: [:]) { counts, chat in
            guard chat.parentID == nil, chat.archivedAt == nil, let project = chat.projectID, !chat.isSettledLifecycle, !chat.isSnoozed else { return }
            counts[project, default: 0] += 1
        }
    }
}

#if DEBUG
/// A second Mac for the sample, so the inbox across Macs can be seen and checked (`-AuxSecondMacDemo YES`).
extension RemoteDemo {
    static let secondMac = RemoteHost(id: "h2", deviceName: "Studio Mac", lastSeenAt: .now)

    static let secondMacProjects: [RemoteProject] = [
        RemoteProject(id: "q1", name: "Render Farm", workspacePath: "/Users/demo/Code/render-farm", lastActiveAt: .now - 300),
        RemoteProject(id: "q2", name: "Docs", workspacePath: "/Users/demo/Code/docs", lastActiveAt: .now - 9_000),
    ]

    static var secondMacSessions: [RemoteSession] {
        let codex = models[2].selection()
        let opus = models[0].selection()
        var review = RemoteSession(id: "t1", title: "Review the queue retry PR", status: .idle, projectID: "q1", model: codex,
                                   updatedAt: .now - 840, previewText: "Opened #212 with the backoff change.")
        review.needsYouReason = "pr-ready"
        var render = RemoteSession(id: "t2", title: "Rerender the hero frames", status: .running, projectID: "q1", model: opus,
                                   updatedAt: .now - 20, previewText: "Frame 412 of 960")
        render.latestRunAt = .now - 7 * 60
        return [
            review,
            render,
            RemoteSession(id: "t3", title: "Tidy the API reference", status: .idle, projectID: "q2", model: opus, unread: true,
                          updatedAt: .now - 4_200, previewText: "Grouped the endpoints by resource."),
            RemoteSession(id: "t4", title: "Benchmark the cache warmup", status: .idle, projectID: "q1", model: codex,
                          updatedAt: .now - 2 * 86_400, previewText: "Warm starts are 38% faster."),
        ]
    }
}
#endif
