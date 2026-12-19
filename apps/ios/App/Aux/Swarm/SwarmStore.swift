import AuxRemote
import Foundation
import SwiftUI

/// The selected Mac's swarms: the list, each open swarm's roster and board, what's new on each, and what the person
/// does to them (post, wake, kill, move to another model, stop all, rename). It follows the Mac's `swarm:*` events on
/// their own stream while a swarm screen is up, and falls back to asking again with backoff when the Mac won't stream.
/// Every action shows at once and goes back if the Mac refuses it.
@MainActor
@Observable
final class SwarmStore {
    enum ListState: Equatable {
        case idle, loading, loaded
        /// The Mac doesn't offer swarms yet (no `swarm-v1`).
        case unsupported
        case failed(String)
    }

    /// One swarm's board as far as it's been read: a window ending at the newest post, paged back on demand.
    struct Board: Equatable {
        var messages: [SwarmMessage] = []
        var head = 0
        var hasEarlier = false
        var loadingEarlier = false
        var loaded = false
    }

    /// What the feed shows: one channel, the posts by or naming one member, and words to search for.
    struct Filter: Equatable, Hashable {
        var channel: String?
        var member: String?
        var search = ""

        var isActive: Bool { channel != nil || member != nil || !search.trimmingCharacters(in: .whitespaces).isEmpty }
    }

    private(set) var starting = false
    private(set) var swarms: [SwarmSummary] = []
    /// The swarms the person archived: out of the list, stopped, kept.
    private(set) var archived: [SwarmSummary] = []
    private(set) var listState: ListState = .idle
    private(set) var details: [String: SwarmDetail] = [:]
    private(set) var boards: [String: Board] = [:]
    /// Chats known to be in a swarm, by chat.
    private(set) var memberships: [String: SwarmMembership] = [:]
    private(set) var feed: RemoteStore.FeedState = .polling
    /// Members (`swarm/name`) and swarms with an action on its way to the Mac.
    private(set) var busy: Set<String> = []
    /// The last thing the Mac refused, shown on the board until dismissed.
    var problem: String?
    var filters: [String: Filter] = [:]
    /// The newest post the person has seen on each swarm.
    private(set) var lastRead: [String: Int] = [:]

    /// The Mac it reads from. Held, not borrowed: nothing on the remote side holds this store back.
    @ObservationIgnored private let remote: RemoteStore
    @ObservationIgnored private var scope: String?
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var watched: [String: Int] = [:]
    @ObservationIgnored private var checkedSessions: Set<String> = []
    @ObservationIgnored private var due = Due()
    @ObservationIgnored private var dueTask: Task<Void, Never>?
    @ObservationIgnored private var events: SwarmEvents?
    @ObservationIgnored private var followers = 0
    @ObservationIgnored private var dripIndex = 0
    @ObservationIgnored private let defaults: UserDefaults

    private struct Due {
        var list = false
        var details: Set<String> = []
        var tails: Set<String> = []
        var isEmpty: Bool { !list && details.isEmpty && tails.isEmpty }
    }

    static let readKey = "swarm.lastRead.v1"
    /// The Mac keeps a swarm's title to 80 characters (`swarm.start`, `swarm.rename`).
    static let titleLimit = 80
    static let pageSize = 200

    init(remote: RemoteStore, defaults: UserDefaults = .standard) {
        self.remote = remote
        self.defaults = defaults
    }

    // MARK: Where it reads from

    var isDemo: Bool { remote.isDemo }
    /// Swarms live on a Mac: the screen is offered wherever the phone reaches one.
    var reachesMacs: Bool { remote.reachesMacs }
    var macName: String { remote.host?.name ?? "your Mac" }
    private var client: RemoteControl { remote.client }
    private var hostID: String? { remote.isReady ? remote.host?.id : nil }

    /// Starts over when the account, the Mac or the sample Mac changes, so nothing from one shows on another.
    @discardableResult
    private func syncScope() -> Bool {
        let current: String? = remote.isDemo ? "demo" : remote.account.flatMap { account in remote.host.map { "\(account)/\($0.id)" } }
        guard current != scope else { return current != nil }
        scope = current
        generation += 1
        starting = false
        swarms = []
        archived = []
        details = [:]
        boards = [:]
        memberships = [:]
        busy = []
        filters = [:]
        problem = nil
        checkedSessions = []
        dripIndex = 0
        due = Due()
        listState = .idle
        lastRead = current.map { loadReads($0) } ?? [:]
        if remote.isDemo { loadDemo() }
        return current != nil
    }

    private func loadDemo() {
        #if DEBUG
        // `-AuxSwarmDemo none`: the sample Mac before anyone ran `/swarm` on it.
        if UserDefaults.standard.string(forKey: "AuxSwarmDemo") == "none" {
            listState = .loaded
            return
        }
        #endif
        let demo = RemoteDemo.swarms
        swarms = demo.map(\.detail.summary).filter { !$0.isArchived }
        archived = demo.map(\.detail.summary).filter(\.isArchived)
        details = Dictionary(demo.map { ($0.detail.summary.id, $0.detail) }, uniquingKeysWith: { first, _ in first })
        boards = Dictionary(demo.map { ($0.detail.summary.id, Board(messages: $0.board.messages, head: $0.board.head, hasEarlier: false, loaded: true)) },
                            uniquingKeysWith: { first, _ in first })
        for swarm in demo {
            for member in swarm.detail.members {
                if let session = member.sessionID {
                    memberships[session] = SwarmMembership(swarmID: swarm.detail.summary.id, member: member.name,
                                                           coordinatorID: swarm.detail.summary.coordinatorID)
                }
            }
            lastRead[swarm.detail.summary.id] = swarm.board.head
        }
        // The working swarm has a few posts you haven't seen, so its New line shows.
        lastRead[RemoteDemo.swarmID] = 21
        listState = .loaded
    }

    private func loadReads(_ scope: String) -> [String: Int] {
        guard scope != "demo", let all = defaults.dictionary(forKey: Self.readKey) as? [String: Int] else { return [:] }
        let prefix = scope + "#"
        var reads: [String: Int] = [:]
        for (key, value) in all where key.hasPrefix(prefix) { reads[String(key.dropFirst(prefix.count))] = value }
        return reads
    }

    private func saveRead(_ swarmID: String, _ seq: Int) {
        guard let scope, scope != "demo" else { return }
        var all = defaults.dictionary(forKey: Self.readKey) as? [String: Int] ?? [:]
        all[scope + "#" + swarmID] = seq
        // Keep the newest few hundred so the defaults never grow without end.
        if all.count > 400 { for key in all.keys.sorted().prefix(all.count - 400) { all[key] = nil } }
        defaults.set(all, forKey: Self.readKey)
    }

    // MARK: Reading

    func summary(_ id: String) -> SwarmSummary? {
        details[id]?.summary ?? swarms.first { $0.id == id } ?? archived.first { $0.id == id }
    }

    var activeSwarms: [SwarmSummary] { swarms.filter { $0.status == .working || $0.status == .waiting && !$0.done } }

    /// Whether the Mac has any swarm, archived ones included (so they can be brought back). Swarm is a `/swarm` skill:
    /// until one exists nothing of it shows outside the composer's `/swarm` and the screen that command opens.
    var hasSwarms: Bool { !swarms.isEmpty || !archived.isEmpty }

    func refreshList() async {
        guard syncScope(), !isDemo else { return }
        guard let host = hostID else { return }
        let generation = generation
        if swarms.isEmpty { listState = .loading }
        do {
            async let inUse = client.swarmList(host: host)
            // The archived list is a second read; if it fails, the ones already known stay.
            async let wasArchived = try? client.swarmList(archived: true, host: host)
            let fetched = try await inUse
            let fetchedArchived = await wasArchived
            guard generation == self.generation else { return }
            withAnimation(Motion.snappy) {
                swarms = fetched
                if let fetchedArchived { archived = fetchedArchived }
                listState = .loaded
            }
            for swarm in fetched + (fetchedArchived ?? []) where details[swarm.id] != nil {
                details[swarm.id]?.summary = swarm
            }
        } catch is CancellationError {
        } catch let error as RemoteError where error.offersNoSwarm {
            guard generation == self.generation else { return }
            listState = .unsupported
        } catch {
            guard generation == self.generation else { return }
            listState = swarms.isEmpty ? .failed(error.localizedDescription) : .loaded
        }
    }

    /// Reads a swarm's roster and its newest page, and keeps both current while it's open.
    func open(_ id: String) async {
        guard syncScope() else { return }
        watched[id, default: 0] += 1
        guard !isDemo else { return }
        if boards[id]?.loaded == true { await refreshTail(id) } else { await loadNewest(id) }
        await refreshDetail(id)
    }

    func close(_ id: String) {
        guard let count = watched[id] else { return }
        watched[id] = count > 1 ? count - 1 : nil
    }

    func refreshDetail(_ id: String) async {
        guard syncScope(), !isDemo, let host = hostID else { return }
        let generation = generation
        do {
            let detail = try await client.swarmDetail(id, host: host)
            guard generation == self.generation else { return }
            withAnimation(Motion.snappy) {
                details[id] = detail
                if let index = swarms.firstIndex(where: { $0.id == id }) { swarms[index] = detail.summary }
            }
            for member in detail.members {
                if let session = member.sessionID {
                    memberships[session] = SwarmMembership(swarmID: id, member: member.name, coordinatorID: detail.summary.coordinatorID)
                }
            }
        } catch is CancellationError {
        } catch {
            guard generation == self.generation, details[id] == nil else { return }
            problem = (error as? RemoteError)?.offersNoSwarm == true
                ? "Update Aux on \(macName) to see its swarms." : error.localizedDescription
        }
    }

    private func loadNewest(_ id: String) async {
        guard let host = hostID else { return }
        let generation = generation
        do {
            let page = try await client.swarmBoard(id, limit: Self.pageSize, host: host)
            guard generation == self.generation else { return }
            withAnimation(Motion.snappy) {
                boards[id] = Board(messages: page.messages, head: max(page.head, page.messages.last?.seq ?? 0),
                                   hasEarlier: page.hasEarlier, loaded: true)
            }
        } catch is CancellationError {
        } catch {
            guard generation == self.generation else { return }
            if boards[id] == nil { problem = error.localizedDescription }
        }
    }

    /// Everything after the newest post read, so a gap in the events never leaves a hole in the feed.
    func refreshTail(_ id: String) async {
        guard syncScope(), !isDemo, let host = hostID else { return }
        guard let board = boards[id], board.loaded else { return await loadNewest(id) }
        let generation = generation
        do {
            var since = board.head
            // A board that ran far ahead pages forward until it's caught up.
            for _ in 0..<10 {
                let page = try await client.swarmBoard(id, since: since, limit: Self.pageSize, host: host)
                guard generation == self.generation else { return }
                merge(page.messages, head: page.head, into: id)
                guard let last = page.messages.last?.seq, last < page.head, page.messages.count >= Self.pageSize else { break }
                since = last
            }
        } catch is CancellationError {
        } catch {}
    }

    /// The page before the oldest post shown.
    func loadEarlier(_ id: String) async {
        guard syncScope(), !isDemo, let host = hostID else { return }
        guard var board = boards[id], board.hasEarlier, !board.loadingEarlier, let first = board.messages.first?.seq else { return }
        board.loadingEarlier = true
        boards[id] = board
        let generation = generation
        defer { if generation == self.generation { boards[id]?.loadingEarlier = false } }
        do {
            let page = try await client.swarmBoard(id, before: first, limit: Self.pageSize, host: host)
            guard generation == self.generation else { return }
            merge(page.messages, head: page.head, into: id)
            boards[id]?.hasEarlier = page.hasEarlier && !page.messages.isEmpty
        } catch {}
    }

    /// Pages back until `seq` is on screen, for a `#12` that cites an older post.
    func loadThrough(_ seq: Int, in id: String) async {
        for _ in 0..<20 {
            guard let board = boards[id], board.hasEarlier, let first = board.messages.first?.seq, first > seq else { return }
            await loadEarlier(id)
            guard boards[id]?.messages.first?.seq != first else { return }
        }
    }

    private func merge(_ messages: [SwarmMessage], head: Int, into id: String) {
        var board = boards[id] ?? Board(loaded: true)
        var bySeq = Dictionary(board.messages.map { ($0.seq, $0) }, uniquingKeysWith: { _, latest in latest })
        for message in messages { bySeq[message.seq] = message }
        board.messages = bySeq.values.sorted { $0.seq < $1.seq }
        board.head = max(board.head, head, board.messages.last?.seq ?? 0)
        board.loaded = true
        withAnimation(Motion.snappy) { boards[id] = board }
        bumpSummary(id, head: board.head, last: board.messages.last)
    }

    private func bumpSummary(_ id: String, head: Int, last: SwarmMessage?) {
        func bump(_ summary: inout SwarmSummary) {
            guard head >= summary.head else { return }
            summary.head = head
            if let last, last.seq >= (summary.lastMessage?.seq ?? 0) {
                summary.lastMessage = last
                if let time = last.time { summary.updatedAt = max(summary.updatedAt ?? time, time) }
            }
        }
        if let index = swarms.firstIndex(where: { $0.id == id }) { bump(&swarms[index]) }
        if details[id] != nil { bump(&details[id]!.summary) }
    }

    // MARK: What's new

    func lastReadSeq(_ id: String) -> Int? { lastRead[id] }

    /// Posts after the last one seen, leaving out channel changes and the person's own.
    func unreadCount(_ id: String) -> Int {
        let read = lastRead[id] ?? 0
        if let board = boards[id], board.loaded, board.messages.first.map({ $0.seq <= read + 1 }) ?? true {
            return board.messages.filter { $0.seq > read && !$0.isQuiet && $0.kind != .user }.count
        }
        return max(0, (summary(id)?.head ?? 0) - read)
    }

    func markRead(_ id: String, through seq: Int? = nil) {
        guard let head = seq ?? boards[id]?.head ?? summary(id)?.head, head > (lastRead[id] ?? 0) else { return }
        lastRead[id] = head
        saveRead(id, head)
    }

    // MARK: Feed, members, graph

    func filter(_ id: String) -> Filter { filters[id] ?? Filter() }

    func setFilter(_ filter: Filter, for id: String) {
        withAnimation(Motion.snappy) { filters[id] = filter }
    }

    static func filtered(_ messages: [SwarmMessage], by filter: Filter) -> [SwarmMessage] {
        let term = filter.search.trimmingCharacters(in: .whitespacesAndNewlines)
        return messages.filter { message in
            if let channel = filter.channel {
                guard message.channel == channel || message.control?.channel == channel || message.channelMentions.contains(channel) else { return false }
            }
            if let member = filter.member {
                let author = message.kind == .user ? "you" : message.agent
                guard author.caseInsensitiveCompare(member) == .orderedSame || message.names(member) else { return false }
            }
            if !term.isEmpty {
                guard message.text.localizedStandardContains(term) || message.agent.localizedStandardContains(term)
                    || "#\(message.seq)" == term else { return false }
            }
            return true
        }
    }

    func messages(_ id: String) -> [SwarmMessage] { boards[id]?.messages ?? [] }

    func visibleMessages(_ id: String) -> [SwarmMessage] { Self.filtered(messages(id), by: filter(id)) }

    /// Who mentions whom: the Mac's graph when it sent one, else counted from the posts read so far.
    func edges(_ id: String) -> [SwarmEdge] {
        if let edges = details[id]?.edges, !edges.isEmpty { return edges }
        return SwarmGraph.edges(from: messages(id), members: details[id]?.members.map(\.name) ?? [])
    }

    func isBusy(_ id: String, member: String? = nil) -> Bool {
        busy.contains(member.map { "\(id)/\($0)" } ?? id)
    }

    // MARK: Swarms a chat belongs to

    func membership(forSession id: String) -> SwarmMembership? { memberships[id] }

    func loadMembership(forSession id: String) async {
        // A chat can only be in a swarm the Mac has; until it has one there's nothing to ask.
        guard syncScope(), !isDemo, hasSwarms, !checkedSessions.contains(id), let host = hostID else { return }
        guard remote.features.contains(.swarm) else { return }
        checkedSessions.insert(id)
        let generation = generation
        guard let found = try? await client.swarmForSession(id, host: host), generation == self.generation else { return }
        withAnimation(Motion.snappy) { memberships[id] = found }
        if summary(found.swarmID) == nil { await refreshDetail(found.swarmID) }
    }

    // MARK: Following the Mac

    /// Keeps open swarms current while a swarm screen is up: the Mac's `swarm:*` events when it streams them, else a
    /// fresh read with backoff. Several screens may follow at once; the stream is shared.
    func follow() async {
        followers += 1
        defer {
            followers -= 1
            if followers == 0 {
                events?.close()
                events = nil
                feed = .polling
            }
        }
        guard followers == 1 else {
            while !Task.isCancelled { try? await Task.sleep(for: .seconds(3600)) }
            return
        }
        var reconnect = RemoteStore.FeedReconnect()
        var refusals = 0
        while !Task.isCancelled {
            syncScope()
            if isDemo {
                feed = .live
                try? await Task.sleep(for: .seconds(7))
                if !Task.isCancelled { dripDemo() }
                continue
            }
            guard let host = hostID else {
                feed = .polling
                try? await Task.sleep(for: reconnect.delay(online: false, busy: false))
                continue
            }
            // Without `swarm-events-v1` the relay would end the Mac's whole sealed channel for the socket: read instead.
            guard remote.features.contains(.swarmEvents) else {
                feed = .polling
                await catchUp()
                try? await Task.sleep(for: reconnect.delay(online: true, busy: swarms.contains { $0.status == .working }))
                continue
            }
            let generation = generation
            var failure: (any Error)?
            let clock = ContinuousClock()
            var linkedAt: ContinuousClock.Instant?
            do {
                let socket = try await client.swarmEvents(host: host)
                guard !Task.isCancelled, generation == self.generation else {
                    socket.close()
                    continue
                }
                events = socket
                for try await event in socket.events {
                    guard !Task.isCancelled, generation == self.generation else { break }
                    switch event {
                    case .ready:
                        feed = .live
                        linkedAt = clock.now
                        refusals = 0
                        await catchUp()
                    case .updated(let update):
                        apply(update)
                    case .error(let message):
                        throw RemoteError(code: "EVENT_BUS", message: message)
                    }
                }
            } catch is CancellationError {
                if Task.isCancelled { break }
            } catch {
                failure = error
            }
            events?.close()
            events = nil
            guard !Task.isCancelled else { break }
            if linkedAt.map({ $0.duration(to: clock.now) >= .seconds(30) }) == true { reconnect.reset() }
            // A Mac that won't stream swarm events is still read, on the chat list's backoff.
            feed = linkedAt == nil ? .polling : .reconnecting
            await catchUp()
            let busy = swarms.contains { $0.status == .working }
            let refused = (failure as? RemoteError)?.retryDelay(attempt: refusals)
            refusals = refused == nil ? 0 : refusals + 1
            try? await Task.sleep(for: max(reconnect.delay(online: true, busy: busy), refused ?? .zero))
        }
    }

    /// Reads again what's on screen: the list, and each open swarm's roster and new posts.
    func catchUp() async {
        await refreshList()
        for id in watched.keys {
            await refreshDetail(id)
            await refreshTail(id)
        }
    }

    /// Folds one `swarm:updated` into what's shown. A post that follows the newest is added as it comes; anything
    /// else reads again what it changed.
    func apply(_ event: SwarmEvent) {
        syncScope()
        let id = event.swarmID
        let known = swarms.contains { $0.id == id } || details[id] != nil
        if !known { due.list = true }
        switch event.reason {
        case .message:
            if let message = event.message, var board = boards[id], board.loaded {
                if message.seq == board.head + 1 || board.messages.isEmpty {
                    board.messages.append(message)
                    board.head = message.seq
                    withAnimation(Motion.snappy) { boards[id] = board }
                } else if message.seq <= board.head {
                    if let index = board.messages.firstIndex(where: { $0.seq == message.seq }) {
                        board.messages[index] = message
                        boards[id] = board
                    }
                } else {
                    due.tails.insert(id)
                }
            } else if let head = event.head, let board = boards[id], board.loaded, head > board.head {
                due.tails.insert(id)
            }
            bumpSummary(id, head: event.head ?? event.message?.seq ?? 0, last: event.message)
            if event.message?.kind == .control, details[id] != nil { due.details.insert(id) }
        case .title:
            due.list = true
            if details[id] != nil { due.details.insert(id) }
        case .member, .state, .channel, .view, .other:
            due.list = true
            if details[id] != nil || watched[id] != nil { due.details.insert(id) }
        }
        scheduleDue()
    }

    private func scheduleDue() {
        guard !due.isEmpty, dueTask == nil, !isDemo else { return }
        dueTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(350))
            guard let self, !Task.isCancelled else { return }
            let work = self.due
            self.due = Due()
            self.dueTask = nil
            if work.list { await self.refreshList() }
            for id in work.details { await self.refreshDetail(id) }
            for id in work.tails { await self.refreshTail(id) }
            if !self.due.isEmpty { self.scheduleDue() }
        }
    }

    // MARK: Acting

    /// Retires a member, or each member of the numbered group a base name reaches, as the Mac does.
    func kill(_ name: String, in id: String) async {
        await act(member: name, in: id, success: { Haptics.close() }) { detail in
            let live = detail.members.filter(\.isLive).map(\.name)
            let targets = Set(SwarmText.resolve(name, among: live))
            for index in detail.members.indices where targets.contains(detail.members[index].name) {
                detail.members[index].state = .killed
                detail.members[index].killedAt = .now
                detail.members[index].waitSince = nil
            }
        } call: { client, host in
            try await client.swarmKill(id, name: name, host: host)
        }
    }

    func wake(_ name: String, in id: String) async {
        await act(member: name, in: id, success: { Haptics.summon() }) { detail in
            if let index = detail.members.firstIndex(where: { $0.name == name }) {
                detail.members[index].state = .working
                detail.members[index].waitSince = nil
            }
            // Waking anyone ends the person's stop, as on the Mac.
            detail.summary.stopped = false
        } call: { client, host in
            try await client.swarmWake(id, name: name, host: host)
        }
    }

    func setModel(_ selection: RemoteModelSelection, for name: String, in id: String) async {
        await act(member: name, in: id, success: { Haptics.tick() }) { detail in
            if let index = detail.members.firstIndex(where: { $0.name == name }) { detail.members[index].model = selection }
        } call: { client, host in
            try await client.swarmSetModel(id, name: name, model: selection, host: host)
        }
    }

    /// Stops every run. As on the Mac, each live member stops, the coordinator waits for your next message, and the
    /// swarm reads as stopped until something wakes it.
    func stopAll(_ id: String) async {
        await act(member: nil, in: id, success: { Haptics.close() }) { detail in
            detail.summary.stopped = true
            for index in detail.members.indices where detail.members[index].isLive {
                let coordinator = detail.members[index].role == .coordinator
                detail.members[index].state = coordinator ? .waiting : .stopped
                detail.members[index].waitSince = coordinator ? .now : nil
            }
        } call: { client, host in
            try await client.swarmStop(id, host: host)
        }
    }

    func rename(_ id: String, to title: String) async {
        let title = String(title.trimmingCharacters(in: .whitespacesAndNewlines).prefix(Self.titleLimit))
        guard !title.isEmpty, title != summary(id)?.title else { return }
        await act(member: nil, in: id, success: { Haptics.tick() }) { detail in
            detail.summary.title = title
        } call: { client, host in
            try await client.swarmRename(id, title: title, host: host)
        }
    }

    /// Shows a change at once, asks the Mac, and puts it back if the Mac says no.
    /// Hides a finished swarm from the list. It stops on the Mac; its board and chats stay, and it can come back.
    func archive(_ id: String) async {
        guard syncScope(), let index = swarms.firstIndex(where: { $0.id == id }), !busy.contains(id) else { return }
        var moved = swarms[index]
        moved.archivedAt = .now
        moved.stopped = true
        if moved.status != .done { moved.status = .stopped }
        let before = (swarms, archived)
        withAnimation(Motion.snappy) {
            swarms.remove(at: index)
            archived.insert(moved, at: 0)
            details[id]?.summary = moved
        }
        guard !isDemo else { return Haptics.close() }
        busy.insert(id)
        defer { busy.remove(id) }
        let generation = generation
        do {
            guard let host = hostID else { throw RemoteError(code: "HOST_OFFLINE", message: "Connect to \(macName) first.") }
            try await client.swarmArchive(id, host: host)
            guard generation == self.generation else { return }
            Haptics.close()
            due.list = true
            scheduleDue()
        } catch {
            guard generation == self.generation else { return }
            withAnimation(Motion.snappy) { (swarms, archived) = before }
            refused(error)
        }
    }

    /// Brings an archived swarm back to the list, still stopped. The Mac says no while one of its chats has since joined
    /// another swarm, and that reason is shown as it gives it.
    func unarchive(_ id: String) async {
        guard syncScope(), let index = archived.firstIndex(where: { $0.id == id }), !busy.contains(id) else { return }
        var restored = archived[index]
        restored.archivedAt = nil
        if !isDemo {
            busy.insert(id)
            defer { busy.remove(id) }
            let generation = generation
            do {
                guard let host = hostID else { throw RemoteError(code: "HOST_OFFLINE", message: "Connect to \(macName) first.") }
                try await client.swarmUnarchive(id, host: host)
                guard generation == self.generation else { return }
            } catch {
                guard generation == self.generation else { return }
                return refused(error)
            }
        }
        Haptics.tick()
        withAnimation(Motion.snappy) {
            archived.removeAll { $0.id == id }
            swarms.insert(restored, at: 0)
            details[id]?.summary = restored
        }
        due.list = true
        scheduleDue()
    }

    private func refused(_ error: any Error) {
        problem = (error as? RemoteError)?.offersNoSwarm == true ? "Update Aux on \(macName) to do this from here." : error.localizedDescription
        Haptics.error()
    }

    /// A swarm whose roster isn't loaded (a card on the list) is asked all the same and shown as the Mac answers.
    private func act(member: String?, in id: String, success: () -> Void, _ change: (inout SwarmDetail) -> Void,
                     call: (RemoteControl, String) async throws -> Void) async {
        guard syncScope() else { return }
        let key = member.map { "\(id)/\($0)" } ?? id
        guard !busy.contains(key) else { return }
        let before = details[id]
        if var detail = before {
            change(&detail)
            detail.summary.counts = SwarmCounts(members: detail.members)
            detail.summary.status = SwarmSummary.status(of: detail.members, done: detail.summary.done, stopped: detail.summary.stopped)
            withAnimation(Motion.snappy) {
                details[id] = detail
                if let index = swarms.firstIndex(where: { $0.id == id }) { swarms[index] = detail.summary }
            }
        }
        if isDemo {
            success()
            return
        }
        busy.insert(key)
        defer { busy.remove(key) }
        let generation = generation
        do {
            guard let host = hostID else { throw RemoteError(code: "HOST_OFFLINE", message: "Connect to \(macName) first.") }
            try await call(client, host)
            guard generation == self.generation else { return }
            success()
            due.list = true
            if before != nil { due.details.insert(id) }
            scheduleDue()
        } catch {
            guard generation == self.generation else { return }
            if let before {
                withAnimation(Motion.snappy) {
                    details[id] = before
                    if let index = swarms.firstIndex(where: { $0.id == id }) { swarms[index] = before.summary }
                }
            }
            refused(error)
        }
    }

    /// Posts directly to the swarm board as `'you'`, waking any `@member` or `@all` mentions (`swarm.post`).
    @discardableResult
    func postToBoard(_ id: String, text: String, channel: String? = nil) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard syncScope(), !trimmed.isEmpty else { return false }
        let key = "\(id)/post"
        guard !busy.contains(key) else { return false }
        let targetChannel = channel?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedChannel = (targetChannel?.isEmpty == false ? targetChannel! : "main")
        if isDemo {
            let nextSeq = max(boards[id]?.head ?? 0, summary(id)?.head ?? 0) + 1
            let message = SwarmMessage(seq: nextSeq, agent: "you", text: trimmed, time: .now, channel: resolvedChannel, kind: .user)
            merge([message], head: nextSeq, into: id)
            if var detail = details[id] {
                let liveNames = detail.members.filter(\.isLive).map(\.name)
                let targets = Set(message.mentions.flatMap { SwarmText.resolve($0, among: liveNames) })
                let wakesAll = message.mentions.contains { $0.caseInsensitiveCompare("all") == .orderedSame }
                for idx in detail.members.indices where detail.members[idx].isLive {
                    if wakesAll || targets.contains(detail.members[idx].name) {
                        detail.members[idx].state = .working
                        detail.members[idx].waitSince = nil
                    }
                }
                detail.summary.stopped = false
                detail.summary.counts = SwarmCounts(members: detail.members)
                detail.summary.status = SwarmSummary.status(of: detail.members, done: detail.summary.done, stopped: false)
                withAnimation(Motion.snappy) {
                    details[id] = detail
                    if let index = swarms.firstIndex(where: { $0.id == id }) { swarms[index] = detail.summary }
                }
            }
            Haptics.success()
            return true
        }
        busy.insert(key)
        defer { busy.remove(key) }
        let generation = generation
        do {
            guard let host = hostID else { throw RemoteError(code: "HOST_OFFLINE", message: "Connect to \(macName) first.") }
            let result = try await client.swarmPost(id, text: trimmed, channel: targetChannel, host: host)
            guard generation == self.generation else { return false }
            merge([result.message], head: result.head, into: id)
            Haptics.success()
            due.details.insert(id)
            due.list = true
            scheduleDue()
            return true
        } catch {
            guard generation == self.generation else { return false }
            refused(error)
            return false
        }
    }

    /// Adds a new worker to an existing swarm (`swarm.addMember`).
    @discardableResult
    func addWorker(_ id: String, name: String, brief: String, model: RemoteModelSelection? = nil,
                   workspace: RemoteSwarmWorkspaceMode = .inherit, channels: [String] = []) async -> Bool {
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let cleanBrief = brief.trimmingCharacters(in: .whitespacesAndNewlines)
        guard syncScope(), !cleanName.isEmpty, !cleanBrief.isEmpty else { return false }
        let key = "\(id)/add-worker"
        guard !busy.contains(key) else { return false }
        let cleanChannels = channels.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        if isDemo {
            let nextSeq = max(boards[id]?.head ?? 0, summary(id)?.head ?? 0) + 1
            let briefText = "@\(cleanName) \(cleanBrief)"
            let message = SwarmMessage(seq: nextSeq, agent: "you", text: briefText, time: .now, channel: cleanChannels.first ?? "main", kind: .brief)
            merge([message], head: nextSeq, into: id)
            if var detail = details[id] {
                let now = Date.now.ISO8601Format()
                var memberJSON: [String: JSONValue] = [
                    "name": .string(cleanName),
                    "role": "worker",
                    "sessionId": .string("demo-\(cleanName)-\(nextSeq)"),
                    "state": "working",
                    "channels": .array((cleanChannels.isEmpty ? ["main"] : cleanChannels).map { .string($0) }),
                    "addedAt": .string(now),
                    "now": "Starting brief",
                ]
                if let model {
                    memberJSON["model"] = ["provider": .string(model.provider), "modelId": .string(model.modelId)]
                }
                if let member = SwarmMember(json: .object(memberJSON)) {
                    detail.members.append(member)
                    detail.summary.stopped = false
                    detail.summary.counts = SwarmCounts(members: detail.members)
                    detail.summary.status = SwarmSummary.status(of: detail.members, done: detail.summary.done, stopped: false)
                    withAnimation(Motion.snappy) {
                        details[id] = detail
                        if let index = swarms.firstIndex(where: { $0.id == id }) { swarms[index] = detail.summary }
                    }
                }
            }
            Haptics.summon()
            return true
        }
        busy.insert(key)
        defer { busy.remove(key) }
        let generation = generation
        do {
            guard let host = hostID else { throw RemoteError(code: "HOST_OFFLINE", message: "Connect to \(macName) first.") }
            _ = try await client.swarmAddMember(
                id,
                name: cleanName,
                brief: cleanBrief,
                model: model?.modelId,
                provider: model?.provider,
                workspace: workspace,
                channels: cleanChannels.isEmpty ? nil : cleanChannels,
                host: host
            )
            guard generation == self.generation else { return false }
            Haptics.summon()
            await refreshDetail(id)
            await refreshTail(id)
            due.list = true
            scheduleDue()
            return true
        } catch {
            guard generation == self.generation else { return false }
            refused(error)
            return false
        }
    }

    /// Makes a chat the coordinator of a new swarm (or continues the swarm it leads) and starts it on `prompt`.
    func start(prompt: String, sessionID: String?, title: String? = nil, context: String? = nil,
               attachments: [RemoteAttachment] = []) async throws -> SwarmStartResult {
        let prompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty else { throw RemoteError(code: "BAD_REQUEST", message: "Say what the swarm should do.") }
        let title = title.map { String($0.trimmingCharacters(in: .whitespacesAndNewlines).prefix(Self.titleLimit)) }
        syncScope()
        guard !starting else { throw RemoteError(code: "CONFLICT", message: "A swarm is already starting.") }
        starting = true
        let scope = generation
        defer { if scope == generation { starting = false } }
        if isDemo { return startDemo(prompt: prompt, sessionID: sessionID, title: title) }
        guard let host = hostID else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to \(macName) to start a swarm.")
        }
        do {
            let result = try await client.swarmStart(prompt: prompt, sessionID: sessionID, title: title, host: host, context: context, attachments: attachments)
            guard generation == scope, host == hostID else { throw CancellationError() }
            Haptics.summon()
            memberships[result.sessionID] = SwarmMembership(swarmID: result.swarmID, member: "coordinator", coordinatorID: result.sessionID)
            await refreshList()
            return result
        } catch let error as RemoteError where error.offersNoSwarm {
            throw RemoteError(code: "UNSUPPORTED", message: "Update Aux on \(macName) to run swarms from here.")
        }
    }

    // MARK: The sample Mac

    /// As on the Mac, the task goes to the coordinator's chat, not the board: the board starts with what it says.
    private func startDemo(prompt: String, sessionID: String?, title: String?) -> SwarmStartResult {
        if let sessionID, let existing = memberships[sessionID], existing.member == "coordinator", var detail = details[existing.swarmID] {
            if let index = detail.members.firstIndex(where: { $0.role == .coordinator }) {
                detail.members[index].state = .working
                detail.members[index].waitSince = nil
            }
            detail.summary.stopped = false
            detail.summary.counts = SwarmCounts(members: detail.members)
            detail.summary.status = SwarmSummary.status(of: detail.members, done: detail.summary.done, stopped: false)
            withAnimation(Motion.snappy) {
                details[existing.swarmID] = detail
                if let index = swarms.firstIndex(where: { $0.id == existing.swarmID }) { swarms[index] = detail.summary }
            }
            Haptics.summon()
            return SwarmStartResult(swarmID: existing.swarmID, sessionID: sessionID, created: false)
        }
        let id = "swarm-\(UUID().uuidString.prefix(8).lowercased())"
        let session = sessionID ?? "s1"
        let name = title?.nilIfEmpty ?? String(prompt.prefix(48))
        let now = Date.now
        let posts = [
            SwarmMessage(seq: 1, agent: "coordinator", text: "The task: \(prompt)", time: now),
            SwarmMessage(seq: 2, agent: "coordinator", text: "Planning who to add. Briefs go here as I hand out the work.", time: now + 2),
        ]
        let stamp = JSONValue.string(now.ISO8601Format())
        let counts: JSONValue = ["working": 1, "waiting": 0, "stopped": 0, "killed": 0, "total": 1]
        let model: JSONValue = ["provider": "claude-code", "modelId": "claude-opus-4-5"]
        let summary: [String: JSONValue] = [
            "swarmId": .string(id), "coordinatorId": .string(session), "title": .string(name), "cwd": "/Users/demo/Code/field-notes",
            "createdAt": stamp, "updatedAt": stamp, "head": 2, "done": false, "status": "working", "counts": counts,
            "lastMessage": RemoteDemo.messageJSON(posts[1]),
        ]
        let coordinator: [String: JSONValue] = [
            "name": "coordinator", "role": "coordinator", "sessionId": .string(session), "state": "working", "model": model,
            "channels": ["main"], "now": "Planning the team",
        ]
        let main: JSONValue = ["name": "main", "topic": "Everyone"]
        let json: JSONValue = ["swarm": .object(summary), "members": .array([.object(coordinator)]), "channels": .array([main])]
        guard let detail = SwarmDetail(json: json) else { return SwarmStartResult(swarmID: id, sessionID: session, created: true) }
        withAnimation(Motion.glide) {
            swarms.insert(detail.summary, at: 0)
            details[id] = detail
            boards[id] = Board(messages: posts, head: 2, hasEarlier: false, loaded: true)
        }
        memberships[session] = SwarmMembership(swarmID: id, member: "coordinator", coordinatorID: session)
        lastRead[id] = 2
        Haptics.summon()
        return SwarmStartResult(swarmID: id, sessionID: session, created: true)
    }

    /// The sample swarm keeps going while its board is open, a post every few seconds, until it reports done.
    private func dripDemo() {
        let id = RemoteDemo.swarmID
        guard watched[id] != nil, dripIndex < RemoteDemo.swarmDrip.count, let head = boards[id]?.head else { return }
        let next = RemoteDemo.swarmDrip[dripIndex]
        dripIndex += 1
        let message = SwarmMessage(seq: head + 1, agent: next.agent, text: next.text, time: .now, channel: next.channel)
        merge([message], head: message.seq, into: id)
        guard var detail = details[id] else { return }
        if let index = detail.members.firstIndex(where: { $0.name == next.agent }) {
            detail.members[index].state = .waiting
            detail.members[index].lastPostSeq = message.seq
            detail.members[index].waitSince = .now
        }
        if dripIndex == RemoteDemo.swarmDrip.count {
            detail.summary.status = .done
            detail.summary.done = true
            for index in detail.members.indices where detail.members[index].state == .working { detail.members[index].state = .waiting }
        }
        detail.summary.counts = SwarmCounts(members: detail.members)
        detail.summary.head = message.seq
        detail.summary.lastMessage = message
        let summary = detail.summary
        withAnimation(Motion.snappy) {
            details[id] = detail
            if let index = swarms.firstIndex(where: { $0.id == id }) { swarms[index] = summary }
        }
    }
}
