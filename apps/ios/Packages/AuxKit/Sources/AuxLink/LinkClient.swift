import AuxCore
import Foundation
import Network
import Observation

/// The phone's side of Aux Link v1. See docs/aux-link-v1.md.
@MainActor
@Observable
public final class LinkClient {
    public enum State: Equatable, Sendable {
        case unpaired
        case connecting(host: String)
        case connected
        case offline(reason: String)
    }

    public private(set) var state: State = .unpaired
    public private(set) var pairedMac: PairedMac?
    public private(set) var snapshot: LinkSnapshot?
    /// The Mac's name, app version and capabilities from the current session's welcome.
    public private(set) var macInfo: LinkMacInfo?

    public let deviceName: String

    @ObservationIgnored private let store: any LinkCredentialStore
    @ObservationIgnored private var connection: LinkConnection?
    @ObservationIgnored private var supervisor: Task<Void, Never>?
    @ObservationIgnored private var supervisorGeneration = 0
    @ObservationIgnored private var wantsConnection = false
    @ObservationIgnored private var favicons: [String: Data] = [:]

    @ObservationIgnored var useBonjour = true
    @ObservationIgnored var requestTimeout: TimeInterval = 10
    /// The Mac loads the page before it answers.
    @ObservationIgnored var pageReadTimeout: TimeInterval = 30
    @ObservationIgnored var heartbeatInterval: TimeInterval = 20
    @ObservationIgnored var sleep: @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    static let discoveryTimeout: TimeInterval = 1.5
    static let connectTimeout: TimeInterval = 4
    static let resumeHandshakeTimeout: TimeInterval = 10
    /// The Mac may ask its user to confirm a new phone before it welcomes it.
    static let pairHandshakeTimeout: TimeInterval = 120
    static let maxBackoff: TimeInterval = 30

    public convenience init(deviceName: String, storeNamespace: String = "com.withaux.dev.link") {
        self.init(deviceName: deviceName, store: KeychainLinkStore(service: storeNamespace))
    }

    init(deviceName: String, store: any LinkCredentialStore) {
        self.deviceName = deviceName
        self.store = store
        pairedMac = try? store.loadPairedMac()
        state = pairedMac == nil ? .unpaired : .offline(reason: "Not connected yet")
    }

    // MARK: Pairing and connection

    public func pair(with invitation: PairingInvitation) async throws {
        guard invitation.version == LinkProtocol.version else { throw LinkError.unsupportedVersion(invitation.version) }
        wantsConnection = false
        stopSupervising()
        do {
            let identity = try loadIdentity()
            let (connection, welcome) = try await dial(macID: invitation.macID, name: invitation.macName, hosts: invitation.hosts, port: invitation.port, handshakeTimeout: Self.pairHandshakeTimeout) {
                try LinkHandshake(mode: .pair, identity: identity, phoneName: self.deviceName, macPublicKey: invitation.macPublicKey, secret: invitation.secret)
            }
            let mac = PairedMac(
                id: invitation.macID,
                name: invitation.macName,
                macPublicKey: invitation.macPublicKey,
                hosts: invitation.hosts,
                port: invitation.port,
                pairedAt: .now
            )
            do {
                try store.savePairedMac(mac)
            } catch {
                await connection.close()
                throw error
            }
            pairedMac = mac
            snapshot = nil
            favicons = [:]
            wantsConnection = true
            try await adopt(connection, welcome: welcome)
            supervise(startingWith: connection)
        } catch {
            state = pairedMac == nil ? .unpaired : .offline(reason: error.localizedDescription)
            throw error
        }
    }

    /// Connects to the paired Mac and keeps reconnecting with backoff until `disconnect()` or `forget()`.
    public func connect() {
        guard pairedMac != nil else {
            state = .unpaired
            return
        }
        wantsConnection = true
        guard supervisor == nil else { return }
        supervise(startingWith: nil)
    }

    public func disconnect() {
        wantsConnection = false
        stopSupervising()
        state = pairedMac == nil ? .unpaired : .offline(reason: "Disconnected")
    }

    /// Drops the pairing and rotates this phone's key, so the old Mac record stops working.
    public func forget() {
        disconnect()
        try? store.delete(.pairedMac)
        try? store.rotateIdentityKey()
        pairedMac = nil
        snapshot = nil
        macInfo = nil
        favicons = [:]
        state = .unpaired
    }

    private func loadIdentity() throws -> LinkPhoneIdentity {
        do {
            return try store.loadOrCreateIdentity()
        } catch {
            throw LinkError.handshakeFailed("This phone's Link key isn't available yet. Unlock your phone and try again.")
        }
    }

    /// Tries the Bonjour service with a matching TXT `id`, then each host in order.
    private func dial(
        macID: String,
        name: String,
        hosts: [String],
        port: UInt16,
        handshakeTimeout: TimeInterval,
        makeHandshake: () throws -> LinkHandshake
    ) async throws -> (LinkConnection, WelcomeMessage) {
        var candidates: [(label: String, endpoint: NWEndpoint)] = []
        if useBonjour {
            state = .connecting(host: name)
            if let found = await LinkDiscovery.find(macID: macID, timeout: Self.discoveryTimeout) {
                candidates.append((found.name, found.endpoint))
            }
        }
        if let nwPort = NWEndpoint.Port(rawValue: port) {
            candidates += hosts.map { ($0, .hostPort(host: NWEndpoint.Host($0), port: nwPort)) }
        }

        var lastError: Error = LinkError.notConnected
        for candidate in candidates {
            try Task.checkCancellation()
            state = .connecting(host: candidate.label)
            do {
                return try await LinkConnection.open(
                    endpoint: candidate.endpoint,
                    handshake: try makeHandshake(),
                    expectedMacID: macID,
                    connectTimeout: Self.connectTimeout,
                    handshakeTimeout: handshakeTimeout
                )
            } catch LinkError.rejected(let reason) {
                throw LinkError.rejected(reason)
            } catch LinkError.unsupportedVersion(let version) {
                throw LinkError.unsupportedVersion(version)
            } catch {
                try Task.checkCancellation()
                lastError = error
            }
        }
        throw lastError
    }

    private func resume(_ mac: PairedMac) async throws -> (LinkConnection, WelcomeMessage) {
        let identity = try loadIdentity()
        return try await dial(macID: mac.id, name: mac.name, hosts: mac.hosts, port: mac.port, handshakeTimeout: Self.resumeHandshakeTimeout) {
            try LinkHandshake(mode: .resume, identity: identity, phoneName: self.deviceName, macPublicKey: mac.macPublicKey, secret: nil)
        }
    }

    /// Makes a fresh session current: records what the Mac said, loads the snapshot and subscribes.
    private func adopt(_ connection: LinkConnection, welcome: WelcomeMessage) async throws {
        self.connection = connection
        if var mac = pairedMac {
            if let name = welcome.macName, !name.isEmpty { mac.name = name }
            if let hosts = welcome.hosts, !hosts.isEmpty {
                mac.hosts = Array((hosts + mac.hosts.filter { !hosts.contains($0) }).prefix(8))
            }
            if let port = welcome.port, port > 0 { mac.port = port }
            mac.lastSeenAt = .now
            pairedMac = mac
            try? store.savePairedMac(mac)
        }
        macInfo = LinkMacInfo(
            name: welcome.macName ?? pairedMac?.name ?? "Mac",
            appVersion: welcome.appVersion ?? "",
            capabilities: Set(welcome.capabilities ?? [])
        )
        do {
            let current = try await connection.call("state.snapshot", NoParams(), as: LinkSnapshot.self, timeout: requestTimeout)
            snapshot = current
            _ = try await connection.request("state.subscribe", SubscribeParams(since: current.revision), timeout: requestTimeout)
            state = .connected
        } catch {
            if self.connection === connection { self.connection = nil }
            await connection.close()
            throw error
        }
    }

    private func supervise(startingWith first: LinkConnection?) {
        supervisor?.cancel()
        supervisorGeneration += 1
        let generation = supervisorGeneration
        supervisor = Task { [weak self] in
            var current = first
            var failures = 0
            while !Task.isCancelled {
                guard let self, self.wantsConnection, let mac = self.pairedMac else { break }
                if current == nil {
                    do {
                        let (connection, welcome) = try await self.resume(mac)
                        if Task.isCancelled {
                            await connection.close()
                            break
                        }
                        try await self.adopt(connection, welcome: welcome)
                        current = connection
                        failures = 0
                    } catch {
                        if Task.isCancelled { break }
                        if case LinkError.rejected = error {
                            self.state = .offline(reason: error.localizedDescription)
                            self.wantsConnection = false
                            break
                        }
                        failures += 1
                        self.state = .offline(reason: error.localizedDescription)
                        try? await self.sleep(.seconds(Self.backoff(afterFailures: failures)))
                        continue
                    }
                }
                if let current { await self.pump(current) }
                current = nil
                if Task.isCancelled || !self.wantsConnection { break }
                self.state = .offline(reason: "Lost the connection to \(mac.name).")
                failures += 1
                try? await self.sleep(.seconds(Self.backoff(afterFailures: failures)))
            }
            if let self, self.supervisorGeneration == generation { self.supervisor = nil }
        }
    }

    /// 1, 2, 4, 8, 16, then 30 seconds.
    static func backoff(afterFailures failures: Int) -> TimeInterval {
        min(maxBackoff, pow(2, Double(max(failures, 1) - 1)))
    }

    /// Applies pushed state until the connection closes, pinging so a dead link is noticed.
    private func pump(_ connection: LinkConnection) async {
        let interval = heartbeatInterval
        let timeout = requestTimeout
        let heartbeat = Task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(interval))
                if Task.isCancelled { return }
                do {
                    _ = try await connection.request("ping", NoParams(), timeout: timeout)
                } catch LinkError.remote {
                    continue
                } catch {
                    await connection.close()
                    return
                }
            }
        }
        for await event in connection.events {
            switch event {
            case .snapshot(let next): snapshot = next
            }
        }
        heartbeat.cancel()
        if self.connection === connection { self.connection = nil }
    }

    private func stopSupervising() {
        supervisor?.cancel()
        supervisor = nil
        if let connection {
            Task { await connection.close() }
        }
        connection = nil
    }

    // MARK: Requests

    private func live(requiring capability: String? = nil) throws -> LinkConnection {
        guard pairedMac != nil else { throw LinkError.notPaired }
        guard let connection, state == .connected else { throw LinkError.notConnected }
        if let capability, !offers(capability) {
            throw LinkError.remote(code: "unsupported", message: "\(macInfo?.name ?? "Your Mac") needs a newer version of Aux for this.")
        }
        return connection
    }

    private func offers(_ capability: String) -> Bool {
        state == .connected && macInfo?.capabilities.contains(capability) == true
    }

    /// Starts a run on the Mac and streams its events, led by `first` once the Mac accepts it.
    private func streamRun<Started: Sendable, Event: Sendable>(
        requiring capability: String? = nil,
        start: @escaping @Sendable (LinkConnection) async throws -> LinkConnection.Run<Started, Event>,
        first: @escaping @Sendable (Started) -> Event
    ) -> AsyncThrowingStream<Event, Error> {
        let (stream, continuation) = AsyncThrowingStream<Event, Error>.makeStream()
        let connection: LinkConnection
        do {
            connection = try live(requiring: capability)
        } catch {
            continuation.finish(throwing: error)
            return stream
        }
        let task = Task {
            do {
                let run = try await start(connection)
                continuation.yield(first(run.started))
                for try await event in run.events {
                    continuation.yield(event)
                }
                continuation.finish()
            } catch {
                continuation.finish(throwing: error)
            }
        }
        continuation.onTermination = { _ in task.cancel() }
        return stream
    }

    private func send<Params: Encodable & Sendable>(_ method: String, _ params: Params) async throws {
        _ = try await live().request(method, params, timeout: requestTimeout)
    }

    public func openTab(url: URL, spaceID: String?) async throws {
        try await send("tabs.open", OpenTabParams(url: url, spaceID: spaceID))
    }

    public func closeTab(id: String) async throws {
        try await send("tabs.close", IDParams(id: id))
    }

    public func addPin(url: URL, title: String, spaceID: String) async throws {
        try await send("pins.add", AddPinParams(url: url, title: title, spaceID: spaceID))
    }

    public func removePin(id: String) async throws {
        try await send("pins.remove", IDParams(id: id))
    }

    public func chatMessages(chatID: String) async throws -> [ChatMessage] {
        try await live().call("agent.chat.messages", ChatIDParams(chatID: chatID), as: [ChatMessage].self, timeout: requestTimeout)
    }

    /// Runs one turn on the Mac agent and streams its events.
    public func sendToAgent(text: String, chatID: String?, context: PageContext?) -> AsyncThrowingStream<AgentTurnEvent, Error> {
        let params = SendToAgentParams(chatID: chatID, text: text, context: context)
        let timeout = requestTimeout
        return streamRun { connection in
            try await connection.startRun("agent.chat.send", params, event: "agent.turn", started: TurnStarted.self, payload: TurnEventPayload.self, timeout: timeout)
        } first: { .started(chatID: $0.chatID, turnID: $0.turnID) }
    }

    public func cancelTurn(chatID: String, turnID: String) async throws {
        try await send("agent.turn.cancel", TurnParams(chatID: chatID, turnID: turnID))
    }

    public func respond(toApproval id: String, allow: Bool) async throws {
        try await send("agent.approval.respond", ApprovalParams(id: id, allow: allow))
    }

    // MARK: Browsing on the Mac

    /// True when the connected Mac advertises the "browse" capability.
    public var canBrowseOnMac: Bool { offers("browse") }

    /// True when the connected Mac advertises "page.read".
    public var canReadPagesOnMac: Bool { offers("page.read") }

    /// Researches `query` on the Mac, which searches, reads pages in its own browser and writes a cited answer.
    /// Yields `.started` first and finishes after `.done` or `.failed`. Throws `LinkError.notConnected` if the
    /// connection drops mid-run. Ending the stream early doesn't stop the run; call `cancelBrowse(runID:)`.
    public func browse(query: String, spaceID: String?) -> AsyncThrowingStream<LinkBrowseEvent, Error> {
        let params = BrowseStartParams(query: query, spaceID: spaceID)
        let timeout = requestTimeout
        return streamRun(requiring: "browse") { connection in
            try await connection.startRun("browse.start", params, event: "browse.event", started: BrowseStarted.self, payload: BrowseEventPayload.self, timeout: timeout)
        } first: { .started(runID: $0.runID) }
    }

    /// Stops a browse run. Its stream ends with `.done`.
    public func cancelBrowse(runID: String) async throws {
        try await send("browse.cancel", RunIDParams(runID: runID))
    }

    /// Loads `url` in the Mac's browser, with the user's logins, and returns its readable text.
    public func readPage(url: URL) async throws -> LinkPageRead {
        try await live(requiring: "page.read").call("page.read", URLParams(url: url), as: LinkPageRead.self, timeout: pageReadTimeout)
    }

    /// PNG bytes for the site's icon, cached in memory per host.
    public func favicon(for url: URL) async -> Data? {
        let key = url.host()?.lowercased() ?? url.absoluteString
        if let cached = favicons[key] { return cached }
        guard let connection = try? live(),
              let result = try? await connection.call("favicon.get", URLParams(url: url), as: FaviconResult.self, timeout: requestTimeout),
              let png = result.png else { return nil }
        favicons[key] = png
        return png
    }

    // MARK: Routines on the Mac

    /// True when the connected Mac advertises "routines".
    public var canRunRoutinesOnMac: Bool { offers("routines") }

    public func routines() async throws -> [LinkRoutine] {
        try await live(requiring: "routines").call("routines.list", NoParams(), as: [LinkRoutine].self, timeout: requestTimeout)
    }

    public func createRoutine(name: String, prompt: String, rrule: String, details: LinkRoutineDetails?) async throws -> LinkRoutine {
        let params = RoutineCreateParams(name: name, prompt: prompt, rrule: rrule, details: details)
        return try await live(requiring: "routines").call("routines.create", params, as: LinkRoutine.self, timeout: requestTimeout)
    }

    /// Changes only the fields that aren't nil. `status` is `active` or `paused`.
    public func updateRoutine(id: String, name: String? = nil, prompt: String? = nil, rrule: String? = nil, status: String? = nil, details: LinkRoutineDetails? = nil) async throws -> LinkRoutine {
        let params = RoutineUpdateParams(id: id, name: name, prompt: prompt, rrule: rrule, status: status, details: details)
        return try await live(requiring: "routines").call("routines.update", params, as: LinkRoutine.self, timeout: requestTimeout)
    }

    public func deleteRoutine(id: String) async throws {
        _ = try await live(requiring: "routines").request("routines.delete", IDParams(id: id), timeout: requestTimeout)
    }

    /// Runs a routine on the Mac now and returns the chat its run writes to.
    public func runRoutine(id: String) async throws -> String {
        try await live(requiring: "routines").call("routines.run", IDParams(id: id), as: RoutineRunResult.self, timeout: requestTimeout).chatID
    }
}
