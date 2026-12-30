import CryptoKit
import Foundation
import Network
import Security
import Synchronization

public struct RemoteEndpoints: Sendable, Equatable {
    public var api: URL
    public var relay: URL

    public init(api: URL, relay: URL) {
        self.api = api
        self.relay = relay
    }

    public static let production = RemoteEndpoints(
        api: URL(string: "https://api.withaux.com")!,
        relay: URL(string: "https://relay.withaux.com")!
    )
}

public enum RemoteProtection: String, Sendable {
    case standardRelay, privateNetwork, tailscaleServe, sealedRelay

    public var label: String {
        switch self {
        case .standardRelay: "Relay (standard protection)"
        case .privateNetwork: "Direct private connection"
        case .tailscaleServe: "Tailscale Serve (private)"
        case .sealedRelay: "Sealed relay"
        }
    }
}

/// The phone's Aux account session: what `aux login` keeps in auth.json.
public struct RemoteCredentials: Codable, Sendable, Equatable {
    public var user: RemoteUser
    public var accessToken: String
    public var refreshToken: String
    public var expiresAt: Date
    /// This sign-in's key for its refresh attempt ids: 32 random bytes, made at sign-in (or at the first refresh of
    /// credentials saved before there was one) and kept with the tokens through every rotation.
    public var attemptKey: Data?

    public init(user: RemoteUser, accessToken: String, refreshToken: String, expiresAt: Date, attemptKey: Data? = nil) {
        self.user = user
        self.accessToken = accessToken
        self.refreshToken = refreshToken
        self.expiresAt = expiresAt
        self.attemptKey = attemptKey
    }

    static func newAttemptKey() -> Data {
        var generator = SystemRandomNumberGenerator()
        return Data((0..<32).map { _ in UInt8.random(in: .min ... .max, using: &generator) })
    }

    /// The id every try of rotating `refreshToken` carries (`attempt`), as the Mac and the CLI make it: base64url of
    /// HMAC-SHA256(attemptKey, refreshToken), its first 22 characters. Aux replays a lost rotation's reply past its first
    /// seconds only to a retry carrying the same id (services/aux-cloud/src/auth.ts). Derived, not stored, it's the same
    /// for every try of one token, whoever asks and across relaunches, and new for the next token.
    static func refreshAttempt(key: Data, refreshToken: String) -> String {
        let code = HMAC<SHA256>.authenticationCode(for: Data(refreshToken.utf8), using: SymmetricKey(data: key))
        return String(Data(code).base64URL.prefix(22))
    }
}

public protocol RemoteCredentialStore: Sendable {
    func load() -> RemoteCredentials?
    /// `nil` deletes them.
    func save(_ credentials: RemoteCredentials?)
}

/// One generic-password item, this device only, readable after first unlock so background refreshes work.
public struct KeychainRemoteCredentialStore: RemoteCredentialStore {
    public let service: String
    private let account = "remote-control"

    public init(service: String = "com.withaux.dev.remote") { self.service = service }

    private var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }

    public func load() -> RemoteCredentials? {
        var query = query
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess, let data = result as? Data else { return nil }
        return try? RemoteJSON.decoder.decode(RemoteCredentials.self, from: data)
    }

    public func save(_ credentials: RemoteCredentials?) {
        guard let credentials, let data = try? RemoteJSON.encoder.encode(credentials) else {
            SecItemDelete(query as CFDictionary)
            return
        }
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        if SecItemUpdate(query as CFDictionary, attributes as CFDictionary) == errSecItemNotFound {
            SecItemAdd(query.merging(attributes) { $1 } as CFDictionary, nil)
        }
    }
}

public final class MemoryRemoteCredentialStore: RemoteCredentialStore {
    private let stored: Mutex<RemoteCredentials?>
    public init(_ credentials: RemoteCredentials? = nil) { stored = Mutex(credentials) }
    public func load() -> RemoteCredentials? { stored.withLock { $0 } }
    public func save(_ credentials: RemoteCredentials?) { stored.withLock { $0 = credentials } }
}

public struct RemoteError: Error, LocalizedError, Sendable, Equatable {
    public var code: String?
    public var status: Int?
    public var message: String

    public init(code: String?, status: Int? = nil, message: String) {
        self.code = code
        self.status = status
        self.message = message
    }

    public static let signedOut = RemoteError(code: "SIGNED_OUT", message: "Your Aux sign-in expired or was signed out on your Mac. Sign in again.")
    public static let network = RemoteError(code: "NETWORK", message: "Couldn't reach Aux. Check your connection.")
    /// Aux's service answered with an identity its post-quantum root didn't sign: nothing private was sent, and it isn't asked again.
    public static let serviceUntrusted = RemoteError(code: "SERVICE_UNTRUSTED", message: "Couldn't verify Aux's service, so nothing was sent. This network may be intercepting your connection.")
    /// What a Mac that only acts for phones it paired says to any other phone.
    public static let pairingRequired = RemoteError(code: "PAIRING_REQUIRED", message: "Pair this device with your Mac to use Remote Control.")
    /// A Mac paired with this device only, out of reach: it pairs and connects only on the Mac's own network.
    public static let localUnreachable = RemoteError(code: "LOCAL_UNREACHABLE", message: "Couldn’t reach this Mac. It’s paired with this device only, so it pairs and connects on the Mac’s own network: join the same Wi-Fi, LAN or tailnet as the Mac, with Aux open there and Remote Control on.")
    /// What goes through the account's cloud service, which a Mac paired with this device only doesn't use.
    public static let localOnly = RemoteError(code: "LOCAL_ONLY", message: "Alerts and Live Activities come through your Aux account. This Mac is paired with this device only, so they aren’t available for it.")

    public var isSignedOut: Bool { code == "SIGNED_OUT" }
    /// The Mac may have done it even though no answer came back.
    public var mayHaveRun: Bool { code == "HOST_RPC_TIMEOUT" || code == "HOST_DISCONNECTED" }
    public var isHostUnavailable: Bool { ["HOST_OFFLINE", "HOST_DISABLED", "HOST_FORBIDDEN"].contains(code) }
    /// The Mac acts only for phones it paired itself, and this one isn't. The relay says PAIRING_REQUIRED; the Mac
    /// says FORBIDDEN with this exact message. Any other FORBIDDEN is a procedure an older Mac lacks (`isUnsupported`).
    public var isPairingRequired: Bool {
        code == "PAIRING_REQUIRED" || (code == "FORBIDDEN" && message == Self.pairingRequired.message)
    }

    /// What the relay says when it turns one more stream away for the account's opens this minute.
    public static let streamsRateLimited = RemoteError(code: "RATE_LIMITED", status: 429, message: "Too many new streams. Try again in a minute.")

    /// A stream closed for a reason that says what to do: the relay (`PAIRING_REQUIRED`) or the Mac (`pairing required`)
    /// closing it 1008 because this phone isn't paired, or the relay closing it 1013 `RATE_LIMITED` for the account's
    /// stream opens this minute, after which it waits rather than reconnect on its usual backoff.
    public static func streamClosed(code: Int?, reason: String?) -> RemoteError? {
        switch (code, reason) {
        case (1008, "PAIRING_REQUIRED"?), (1008, "pairing required"?): .pairingRequired
        case (1013, "RATE_LIMITED"?): .streamsRateLimited
        default: nil
        }
    }

    /// The least a refused stream or call waits before its `attempt`th retry: the relay counts opens by the minute,
    /// so the wait starts short and doubles up to that minute while refusals keep coming.
    public func retryDelay(attempt: Int) -> Duration? {
        code == "RATE_LIMITED" ? RelayStreamOpens.hold(afterRefusals: attempt + 1) : nil
    }

    /// The CLI's hints, in the phone's words.
    public var errorDescription: String? {
        switch code {
        case "HOST_OFFLINE": "Your Mac is offline. Open Aux on it and check that Remote Control is on in Settings › Developers."
        case "HOST_DISABLED": "Remote Control is off on that Mac. Turn it on in Aux › Settings › Developers."
        case "HOST_FORBIDDEN": "That Mac isn't on your Aux account anymore."
        case "HOST_RPC_TIMEOUT": "Your Mac got the request but didn't answer in time. It may still be working on it."
        case "HOST_DISCONNECTED": "Your Mac disconnected before it answered. Check the chat before trying again."
        case "RATE_LIMITED": "That's a lot of requests at once. Aux tries again in a moment."
        case "RELAY_UNAVAILABLE": "Aux's relay isn't answering right now. Try again in a moment."
        default: message
        }
    }
}

/// A sign-in waiting for the Mac: its code confirmed in Settings › Account › Sign-in requests, or, when it carries a
/// sealed pairing request, one Allow in the Mac's Pair a phone dialog.
public struct RemoteSignInRequest: Sendable, Equatable {
    public var email: String
    public var deviceName: String
    public var deviceCode: String
    /// Shown as `XXXX-XXXX`.
    public var userCode: String
    public var expiresAt: Date
    public var interval: Duration
    /// It carries a sealed pairing request, so the Mac answers it with Allow and there is no code to show.
    public var pairing: Bool

    public init(email: String, deviceName: String, deviceCode: String, userCode: String, expiresAt: Date, interval: Duration = .seconds(5),
                pairing: Bool = false) {
        self.email = email
        self.deviceName = deviceName
        self.deviceCode = deviceCode
        self.userCode = userCode
        self.expiresAt = expiresAt
        self.interval = interval
        self.pairing = pairing
    }

    var denied: RemoteError {
        RemoteError(code: "DENIED", message: pairing ? "Your Mac didn't allow this sign-in." : "The sign-in was declined on your Mac.")
    }

    var expired: RemoteError {
        RemoteError(code: "EXPIRED", message: pairing ? "Nobody allowed this sign-in on your Mac in time. Show a new pairing code there and scan it again."
                                                     : "The code expired. Start again to get a new one.")
    }
}

/// The phone's side of Aux Remote Control: an Aux account signed in with a device code, the account's
/// Macs, and calls to them through Aux's relay. Mirrors the shipped `aux` CLI (apps/remote-cli/aux.mjs).
public actor RemoteControl {
    public nonisolated let endpoints: RemoteEndpoints
    private let store: any RemoteCredentialStore
    let pairStore: RemotePairStore
    let session: URLSession
    /// Aux's addresses this build pins to its post-quantum service channel.
    nonisolated let services: RemoteServiceChannels
    private let sleep: @Sendable (Duration) async throws -> Void
    private var credentials: RemoteCredentials?
    private var refreshing: Task<RemoteCredentials, any Error>?
    var routes: [String: RemoteProtection] = [:]
    /// Retain the Mac's deduplication key across a disconnect and the user's next retry.
    var unconfirmedUpdates: [RemoteUpdateKey: String] = [:]
    var directRouteState: [String: RemoteDirectRouteState] = [:]
    var directProbes: [String: RemoteDirectProbe] = [:]
    var bonjourPreferred: [String: NWEndpoint] = [:]
    /// One shared sealed channel per Mac for calls, and the ones still opening.
    var rpcChannels: [String: RemoteSealedChannel] = [:]
    /// Channels paused on background suspend that stay probe-ready for foreground resume racing.
    var suspendedChannels: [String: RemoteSealedChannel] = [:]
    var openingChannels: [String: Task<RemoteSealedChannel?, any Error>] = [:]
    var upgradingChannels: [String: Task<Void, Never>] = [:]
    var recoveringChannels: [String: Task<RemoteChannelRecoveryOutcome?, Never>] = [:]
    var previewTransports: [UUID: (host: String, transport: RemotePreviewTransport)] = [:]
    /// Each Mac's stream opens through the relay this past minute.
    var relayStreamOpens: [String: RelayStreamOpens] = [:]
    /// Bumped globally on sign-out/suspend and per host when one Mac's channels close, so an in-flight open or probe
    /// for that Mac is never put to use while unrelated Macs continue uninterrupted.
    var globalChannelEpoch = 0
    var hostChannelEpochs: [String: Int] = [:]

    func channelEpoch(for host: String) -> (global: Int, host: Int) {
        (globalChannelEpoch, hostChannelEpochs[host, default: 0])
    }
    /// Each Mac's version 3 session whose transport ended, kept in memory only, to continue it in one round trip
    /// (RemoteReattach.swift). Never written anywhere.
    var reattachTickets: [String: RemoteReattachTicket] = [:]
    /// The ID of the session each Mac last made with this phone: the Mac keeps only that one for a reattach.
    var newestSessions: [String: String] = [:]
    /// Macs whose latest status listed `sealed-reattach-v1`.
    var reattachMacs: Set<String> = []
    /// Bumped whenever a Mac's channels close for a change of pairing or account, so a channel ending after that leaves no ticket.
    var ticketEpoch = 0
    /// While the app is in the background with time left to run (`suspend(grace:)`), what ends that time.
    var backgroundGrace: (id: UUID, task: Task<Void, Never>)?
    /// Macs that turned an unsealed call or stream away. They run nothing unsealed, so nothing more goes to one that way.
    private var sealedOnly: Set<String> = []
    /// The ID of each Mac that turned a call or stream away until this phone pairs with it.
    public nonisolated let pairingRequests: AsyncStream<String>
    private nonisolated let pairingRequested: AsyncStream<String>.Continuation

    public struct PairingNotice: Sendable {
        public let host: String
        public let account: String?
        public let started: ContinuousClock.Instant
        public let confirmed: Bool
    }
    public nonisolated let pairingNotices: AsyncStream<PairingNotice>
    private nonisolated let pairingNotice: AsyncStream<PairingNotice>.Continuation

    private struct Attempt: Sendable {
        let account: String?
        let epoch: (global: Int, host: Int)
        let started: ContinuousClock.Instant = .now
    }
    private func attempt(for host: String) -> Attempt {
        Attempt(account: user?.id, epoch: channelEpoch(for: host))
    }

    public static let retryDelays: [Duration] = [1, 2, 5, 10, 15, 30, 30].map { .seconds($0) }
    /// Well inside the time Aux replays a rotation's reply to the token it rotated (services/aux-cloud/src/auth.ts).
    static let refreshRetryDelay: Duration = .seconds(1)
    static let queries: Set<String> = [
        "updates.status", "sessions.list", "sessions.listPreviewItems", "sessions.get", "sessions.messages", "sessions.messageRows",
        "sessions.turns.list", "sessions.turns.messages", "sessions.turns.activeMessages", "sessions.listRuns",
        "sessions.lifecycle", "sessions.needsYou", "sessions.getVerifyOnStop", "sessions.contextUsage",
        "projects.list", "projects.inspectCodeWorkspace", "projects.listAgentFiles",
        "models.listSupported", "models.listAvailable", "models.listAvailableImages", "models.usageReport", "models.quotaSummary",
        "models.providerCliPoolStatus",
        "cli.browserProfiles", "cli.resolveBrowserBinding", "cli.replState", "cli.skillsList", "routines.list",
        "routines.summary", "routines.get", "routines.playbookLink", "routines.getTriggers", "routines.getHeartbeat",
        "settings.agentGet", "settings.readContextFile", "tabs.list",
        "remoteControl.status", "remoteControl.tailscaleStatus", "remoteControl.routeStatus",
        "chats.liveView", "chats.rewindState", "chats.cliStatus", "chats.search", "chats.computerPlaybooks",
        "chats.handoffTargets", "chats.prepareHandoff", "chats.handoffHistory",
        "code.status", "code.changes", "code.compare", "code.fileDiff", "code.commitPreview", "code.terminalSlots",
        "code.subject", "code.stackStatus", "code.branches", "code.worktrees",
        "code.stagedFiles", "code.prChecks", "code.prCheckLog", "code.conflicts",
        "code.contextDiff", "code.contextCommits", "code.contextConsole", "code.contextNetwork",
        "code.sshHosts", "code.sshDetectProjects", "code.sshGitStatus", "code.sshListFiles", "code.sshReadFile",
        "code.projectReviewRepositories", "code.projectReviewChanges", "code.projectReviewFile",
        "models.providerCliPlan",
        "code.issues", "code.issueDetails", "code.issuePreview",
        "mcp.app.open", "mcp.app.read", "mcp.chatServers", "mcp.newChatServers",
        "mcp.listResources", "mcp.listResourceTemplates", "mcp.readResource", "mcp.listPrompts", "mcp.getPrompt",
        "projects.defaultWorkspacePath", "projects.planGitHubClone",
        "playbooks.list", "playbooks.get", "playbooks.previewFromChat", "playbooks.teachStatus",
        "code.checkpoints", "code.diff", "code.files", "code.searchFiles", "code.file", "code.githubInbox", "code.githubInboxItems",
        "code.reviewSnapshot", "code.reviewActivity", "nativeSessions.scan", "nativeSessions.list",
        "code.rewindPlan", "code.customTools",
        "widgets.list", "widgets.state",
        "canvas.list", "canvas.get", "canvas.versions", "canvas.diff",
        "swarm.list", "swarm.get", "swarm.forSession", "swarm.board",
    ]
    // Setting plan mode to a given value twice leaves it as the first did, and stopping a dev server twice stops it once.
    // A clone asked for again waits on the one its plan started, and cancelling twice cancels it once.
    static let repeatable: Set<String> = ["cli.replStart", "cli.replClose", "models.providerCliSetPlan", "models.providerCliRecycleWarm", "code.clearScript",
                                          "code.setCustomToolsTrust",
                                          "projects.cloneGitHub", "projects.cancelGitHubClone", "spaces.export",
                                          "chats.forgetComputerPlaybook", "sessions.settle", "sessions.snooze",
                                          "sessions.dismissNeedsYou", "sessions.setGroup", "sessions.setVerifyOnStop",
                                          "sessions.setMessageControl",
                                          "mcp.setChatServers",
                                          "routines.setHeartbeat",
                                          "playbooks.delete", "remoteControl.probeRoutes",
                                          // Waking a member twice wakes it once (the second finds it working), and a title set twice
                                          // is the same title. Killing, stopping or moving a member again posts again or refuses.
                                          "swarm.wake", "swarm.rename"]

    static func isReadCall(_ procedure: String, input: JSONValue) -> Bool {
        queries.contains(procedure) || (procedure == "remoteControl.bookmarks" && input["action"]?.string == "list")
    }
    static let notSent: Set<String> = ["HOST_OFFLINE", "RATE_LIMITED", "RELAY_UNAVAILABLE"]
    static let relayFailures: Set<String> = ["HOST_OFFLINE", "HOST_DISCONNECTED", "HOST_RPC_TIMEOUT", "NETWORK", "RELAY_UNAVAILABLE"]

    public init(endpoints: RemoteEndpoints = .production, store: any RemoteCredentialStore = KeychainRemoteCredentialStore(),
                pairStore: RemotePairStore = RemotePairStore(),
                session: URLSession = .shared, trust: RemoteServiceTrust = .build,
                sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        self.endpoints = endpoints
        self.store = store
        self.pairStore = pairStore
        self.session = session
        services = RemoteServiceChannels(trust: trust, floor: pairStore, session: session)
        self.sleep = sleep
        (pairingRequests, pairingRequested) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(8))
        (pairingNotices, pairingNotice) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(8))
        credentials = store.load()
    }

    public var user: RemoteUser? { credentials?.user }
    public func route(host: String) -> RemoteProtection { rpcChannels[host]?.route ?? routes[host] ?? .standardRelay }

    /// The Mac wants this phone paired: it was never paired, or the Mac dropped the pairing it had.
    public static func needsPairing(_ error: any Error) -> Bool {
        (error as? RemoteError)?.isPairingRequired == true || (error as? RemoteSealError) == .revoked
    }

    private func note(_ error: any Error, host: String, attempt: Attempt) {
        guard attempt.account == user?.id, attempt.epoch == channelEpoch(for: host) else { return }
        // The relay has had all the opens it takes this minute: none goes on the shared channel until the minute is out.
        if (error as? RemoteError)?.code == "RATE_LIMITED" { relayStreamOpens[host, default: RelayStreamOpens()].refused() }
        let confirmed = Self.needsPairing(error)
        guard confirmed || (error as? RemoteSealError) == .unconfirmedPairing else { return }
        pairingNotice.yield(.init(host: host, account: attempt.account, started: attempt.started, confirmed: confirmed))
        guard confirmed else { return }
        if (error as? RemoteError)?.isPairingRequired == true { sealedOnly.insert(host) }
        pairingRequested.yield(host)
    }

    /// Reports a stream the Mac closes for want of pairing, like a refused call.
    func watching(_ transport: any RemoteSocketTransport, host: String) -> any RemoteSocketTransport {
        watching(transport, host: host, attempt: attempt(for: host))
    }

    private func watching(_ transport: any RemoteSocketTransport, host: String, attempt: Attempt) -> any RemoteSocketTransport {
        WatchedSocket(transport: transport) { error in Task { await self.note(error, host: host, attempt: attempt) } }
    }

    // MARK: Signing in

    /// Asks Aux for a sign-in the Mac confirms. With the invitation this phone scanned, it carries a sealed pairing request
    /// that Mac opens, so its one Allow signs this phone in and pairs it.
    public func startSignIn(email: String, deviceName: String, pairing invitation: RemotePairingInvitation? = nil) async throws -> RemoteSignInRequest {
        let email = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let name = String(deviceName.prefix(200))
        var body: [String: JSONValue] = ["email": .string(email), "deviceName": .string(name), "platform": "ios"]
        if let invitation { body["pairing"] = try pairingSignIn(invitation, name: name).json }
        let start = try await api("/auth/device-code/start", body: .object(body))
        guard let deviceCode = start["deviceCode"]?.text, let userCode = start["userCode"]?.text else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Aux sent an answer the app doesn't understand. Try again.")
        }
        return RemoteSignInRequest(
            email: email,
            deviceName: name,
            deviceCode: deviceCode,
            userCode: userCode,
            expiresAt: .now + Double(start["expiresIn"]?.int ?? 600),
            interval: .seconds(max(5, start["interval"]?.int ?? 5)),
            pairing: invitation != nil
        )
    }

    /// Waits until the code is confirmed on the Mac. Cancelling the task cancels the request with Aux.
    public func finishSignIn(_ request: RemoteSignInRequest) async throws -> RemoteUser {
        var wait = request.interval
        do {
            while Date.now < request.expiresAt {
                try await sleep(min(wait, .seconds(max(0, request.expiresAt.timeIntervalSinceNow))))
                try Task.checkCancellation()
                let result: JSONValue
                do {
                    result = try await api("/auth/device-code/poll", body: ["deviceCode": .string(request.deviceCode)])
                } catch let error as RemoteError where error.status == 429 || error.code == "NETWORK" || (error.status ?? 0) >= 500 {
                    wait = min(wait * 2, .seconds(60))
                    continue
                }
                wait = request.interval
                switch result["status"]?.string {
                case "pending": continue
                case "denied": throw request.denied
                case "expired": throw request.expired
                default: break
                }
                guard let access = result["accessToken"]?.text, let refresh = result["refreshToken"]?.text else { continue }
                let user = RemoteUser(id: result["user"]?["id"]?.text ?? "", email: result["user"]?["email"]?.text ?? request.email)
                adopt(RemoteCredentials(user: user, accessToken: access, refreshToken: refresh, expiresAt: .now + Double(result["expiresIn"]?.int ?? 900),
                                        attemptKey: RemoteCredentials.newAttemptKey()))
                return user
            }
            throw request.expired
        } catch is CancellationError {
            Task { await self.cancelSignIn(request) }
            throw CancellationError()
        }
    }

    public func cancelSignIn(_ request: RemoteSignInRequest) async {
        _ = try? await api("/auth/device-code/cancel", body: ["deviceCode": .string(request.deviceCode)])
    }

    /// For tests and demos: signs in with known credentials.
    public func adopt(_ credentials: RemoteCredentials?) {
        if credentials?.user.id != self.credentials?.user.id {
            sealedOnly = []
            closeChannels()
        }
        self.credentials = credentials
        store.save(credentials)
    }

    public func signOut() async {
        guard credentials != nil else { return }
        // While the session still works: Aux drops a revoked session's token too, but only on its next sweep.
        try? await unregisterPush()
        guard let current = credentials else { return }
        adopt(nil)
        refreshing?.cancel()
        refreshing = nil
        _ = try? await api("/auth/signout", body: ["refreshToken": .string(current.refreshToken), "revokeScope": "refresh_token"], token: current.accessToken)
    }

    /// Deletes the Aux account itself, on every device, then forgets this phone's sign-in. Aux revokes
    /// every session and drops push tokens with them, so nothing else needs undoing first.
    public func deleteAccount() async throws {
        _ = try await signedInAPI("/auth/me", method: "DELETE")
        adopt(nil)
        refreshing?.cancel()
        refreshing = nil
    }

    /// An access token, refreshed when it's within a minute of expiring. Refreshes are shared, since
    /// each one rotates the refresh token.
    public func accessToken(force: Bool = false) async throws -> String {
        guard let current = credentials else { throw RemoteError.signedOut }
        if !force, current.expiresAt.timeIntervalSinceNow > 60 { return current.accessToken }
        if let refreshing { return try await refreshing.value.accessToken }
        let task = Task { try await self.refresh(current) }
        refreshing = task
        defer { if refreshing == task { refreshing = nil } }
        return try await task.value.accessToken
    }

    private func refresh(_ current: RemoteCredentials) async throws -> RemoteCredentials {
        let key = attemptKey(for: current)
        let body: JSONValue = ["refreshToken": .string(current.refreshToken),
                               "attempt": .string(RemoteCredentials.refreshAttempt(key: key, refreshToken: current.refreshToken))]
        do {
            let pair: JSONValue
            do {
                pair = try await api("/auth/token/refresh", body: body)
            } catch let error as RemoteError where error.code == "NETWORK" || (error.status ?? 0) >= 500 {
                // No answer, or a failed one: Aux may have rotated the token and lost its reply. It answers the same token
                // with the same reply for a short while, so ask again soon with that token rather than wait for the next
                // call, by which time a reuse would read as theft and sign every device out.
                try await sleep(Self.refreshRetryDelay)
                pair = try await api("/auth/token/refresh", body: body)
            }
            guard let access = pair["accessToken"]?.text, let refresh = pair["refreshToken"]?.text else { throw RemoteError.signedOut }
            let next = RemoteCredentials(user: current.user, accessToken: access, refreshToken: refresh, expiresAt: .now + Double(pair["expiresIn"]?.int ?? 900),
                                         attemptKey: key)
            if credentials?.refreshToken == current.refreshToken { adopt(next) }
            return next
        } catch let error as RemoteError where error.code?.hasPrefix("REFRESH_TOKEN") == true || error.code == "SIGNED_OUT" {
            if credentials?.refreshToken == current.refreshToken { adopt(nil) }
            throw RemoteError.signedOut
        }
    }

    /// The sign-in's attempt key: the one kept with the tokens, or, for credentials saved before there was one, a new one
    /// stored with them before the first try goes, so every later try and relaunch derives the same id.
    private func attemptKey(for current: RemoteCredentials) -> Data {
        if let kept = (credentials?.refreshToken == current.refreshToken ? credentials?.attemptKey : nil) ?? current.attemptKey { return kept }
        let key = RemoteCredentials.newAttemptKey()
        if var held = credentials, held.refreshToken == current.refreshToken {
            held.attemptKey = key
            credentials = held
            store.save(held)
        }
        return key
    }

    // MARK: Macs and calls

    public func hosts() async throws -> [RemoteHost] {
        try await Self.hosts(from: signedInAPI("/remote/hosts", method: "GET"))
    }

    /// Hands Aux this device's APNs token, so the Mac can alert it when a chat needs you or finishes.
    /// `delivering` is false while Aux has no APNs key. A service from before `preferences` ignores them.
    /// `alertCategories` names the notification categories this build registers that a Mac's alert may use; the service
    /// sends a newer category only to a phone that names it, and every registration states them anew (none means the
    /// categories every build registers). A service from before them ignores them.
    public func registerPush(token: Data, environment: RemotePushEnvironment, categories: [RemotePushCategory] = RemotePushCategory.allCases,
                             kinds: Set<RemotePushKind>? = nil, preferences: RemotePushPreferences? = nil,
                             alertCategories: [String]? = nil) async throws -> RemotePushRegistration {
        let hex = token.map { String(format: "%02x", $0) }.joined()
        let legacyCategories = kinds.map { kinds in
            RemotePushCategory.allCases.filter { category in
                RemotePushKind.allCases.filter { $0.category == category }.allSatisfy(kinds.contains)
            }
        } ?? categories
        var body: [String: JSONValue] = [
            "token": .string(hex), "environment": .string(environment.rawValue), "categories": .array(legacyCategories.map { .string($0.rawValue) }),
        ]
        if let kinds { body["kinds"] = .array(RemotePushKind.allCases.filter(kinds.contains).map { .string($0.rawValue) }) }
        if let preferences { body["preferences"] = preferences.json }
        if let alertCategories { body["alertCategories"] = .array(alertCategories.map { .string($0) }) }
        let result = try await signedInAPI("/remote/push/register", body: .object(body))
        return RemotePushRegistration(categories: (result["categories"]?.array ?? []).compactMap { $0.string.flatMap(RemotePushCategory.init(rawValue:)) },
                                      delivering: result["delivering"]?.bool ?? false)
    }

    public func unregisterPush() async throws {
        _ = try await signedInAPI("/remote/push/unregister", body: [:])
    }

    /// The cloud sees the token and the selected Mac. Only the sealed Mac receives the originating chat.
    public func registerLiveActivity(token: Data, environment: RemotePushEnvironment, account: String, host: String,
                                     chat: String, activityKey: UUID? = nil) async throws -> UUID? {
        guard !Self.isLocalHost(host) else { throw RemoteError.localOnly }
        guard user?.id == account else { throw RemoteError.signedOut }
        guard let pair = try pairStore.pairedHost(host) else { throw RemoteError.pairingRequired }
        let hex = token.map { String(format: "%02x", $0) }.joined()
        var registration: [String: JSONValue] = [
            "hostId": .string(host), "token": .string(hex), "environment": .string(environment.rawValue),
        ]
        if let activityKey { registration["activityKey"] = .string(activityKey.uuidString.lowercased()) }
        let result = try await signedInAPI("/remote/push/activity/register", body: .object(registration))
        guard let id = result["registrationId"]?.string.flatMap(UUID.init(uuidString:)) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Aux couldn’t register this Live Activity.")
        }
        do {
            try Task.checkCancellation()
            guard user?.id == account else { throw RemoteError.signedOut }
            guard let current = try pairStore.pairedHost(host), current.hostID == pair.hostID,
                  current.accountID == pair.accountID, current.publicKey == pair.publicKey else { throw RemoteError.pairingRequired }
            guard result["delivering"]?.bool == true else {
                try? await unregisterLiveActivity(id, account: account)
                return nil
            }
            var input: [String: JSONValue] = ["registrationId": .string(id.uuidString), "sessionId": .string(chat)]
            if let activityKey { input["activityKey"] = .string(activityKey.uuidString.lowercased()) }
            let claim = try await privateCall("remoteControl.claimLiveActivity", host: host, input: .object(input), deadline: .seconds(12))
            guard claim?["claimed"]?.bool == true else {
                throw RemoteError(code: "ACTIVITY_NOT_CLAIMED", message: "Your Mac couldn’t follow this Live Activity.")
            }
            try Task.checkCancellation()
            return id
        } catch {
            Task { try? await unregisterLiveActivity(id, account: account) }
            throw error
        }
    }

    public func unregisterLiveActivity(_ id: UUID, account: String) async throws {
        guard user?.id == account else { return }
        _ = try await signedInAPI("/remote/push/activity/unregister", body: ["registrationId": .string(id.uuidString)])
    }

    /// Hands Aux this device's push-to-start token, so a Mac can start a chat's Live Activity here when the chat needs you
    /// and nothing follows it yet. `titles` lets that start carry the chat's title; a nil token stops Macs starting them.
    /// False while Aux has no APNs key.
    @discardableResult
    public func registerLiveActivityStarts(token: Data?, environment: RemotePushEnvironment, titles: Bool) async throws -> Bool {
        let hex = token.map { token in JSONValue.string(token.map { String(format: "%02x", $0) }.joined()) } ?? .null
        let result = try await signedInAPI("/remote/push/activity/start-token",
                                           body: ["token": hex, "environment": .string(environment.rawValue), "titles": .bool(titles)])
        return result["delivering"]?.bool ?? false
    }

    public func startPreviewAlerts(_ id: UUID, account: String, host: String, chat: String) async throws {
        guard !Self.isLocalHost(host) else { throw RemoteError.localOnly }
        guard user?.id == account else { throw RemoteError.signedOut }
        guard let pair = try pairStore.pairedHost(host) else { throw RemoteError.pairingRequired }
        let registration = JSONValue.string(id.uuidString.lowercased())
        let result = try await signedInAPI("/remote/push/preview/register", body: ["hostId": .string(host), "registrationId": registration])
        guard result["registered"]?.bool == true else {
            throw RemoteError(code: "PREVIEW_REGISTRATION", message: "Aux couldn’t register these preview notifications.")
        }
        do {
            try Task.checkCancellation()
            guard user?.id == account, let current = try pairStore.pairedHost(host),
                  pair.hostID == current.hostID, pair.accountID == current.accountID, pair.publicKey == current.publicKey else {
                throw RemoteError.pairingRequired
            }
            let result = try await privateCall("remoteControl.previewAlerts", host: host,
                input: ["action": "follow", "registrationId": registration, "sessionId": .string(chat)], deadline: .seconds(12))
            guard result?["following"]?.bool == true else {
                throw RemoteError(code: "PREVIEW_REGISTRATION", message: "Your Mac couldn’t follow previews for this Project.")
            }
        } catch {
            try? await stopPreviewAlerts(id, account: account, host: host)
            throw error
        }
    }

    public func stopPreviewAlerts(_ id: UUID, account: String, host: String) async throws {
        // None is ever registered for a Mac paired with this device only.
        guard !Self.isLocalHost(host) else { return }
        guard user?.id == account else { throw RemoteError.signedOut }
        let registration = JSONValue.string(id.uuidString.lowercased())
        _ = try await signedInAPI("/remote/push/preview/unregister", body: ["registrationId": registration])
        guard user?.id == account else { return }
        try? await discardPreviewAlertsOnMac(registration, host: host)
    }

    private func discardPreviewAlertsOnMac(_ registration: JSONValue, host: String) async throws {
        _ = try await privateCall("remoteControl.previewAlerts", host: host,
                                 input: ["action": "stop", "registrationId": registration], deadline: .seconds(3))
    }

    public func target(of notice: RemotePreviewNotice, account: String, host: String) async throws -> RemotePreviewNotice.Target? {
        guard user?.id == account else { throw RemoteError.signedOut }
        let epoch = channelEpoch(for: host)
        let result = try await privateCall("remoteControl.previewAlerts", host: host, input: notice.targetRequest, deadline: .seconds(12))
        guard user?.id == account, channelEpoch(for: host) == epoch else { throw CancellationError() }
        return result.flatMap(RemotePreviewNotice.Target.init(json:))
    }

    /// Foreground alert presentation can wait briefly for an existing connection. Cancelling this read leaves the shared channel open.
    public func connectedTarget(of notice: RemotePreviewNotice, account: String, host: String) async -> RemotePreviewNotice.Target? {
        await connectedTarget(of: notice, account: account, host: host, timeout: .milliseconds(350))
    }

    func connectedTarget(of notice: RemotePreviewNotice, account: String, host: String, timeout: Duration) async -> RemotePreviewNotice.Target? {
        guard user?.id == account, let channel = rpcChannels[host] else { return nil }
        let epoch = channelEpoch(for: host)
        let result = await withTaskGroup(of: JSONValue?.self) { group in
            group.addTask { try? await channel.call("remoteControl.previewAlerts", input: notice.targetRequest) }
            group.addTask {
                try? await Task.sleep(for: timeout)
                return nil
            }
            defer { group.cancelAll() }
            return await group.next() ?? nil
        }
        guard user?.id == account, channelEpoch(for: host) == epoch else { return nil }
        return result.flatMap(RemotePreviewNotice.Target.init(json:))
    }

    private func signedInAPI(_ path: String, method: String = "POST", body: JSONValue? = nil) async throws -> JSONValue {
        do {
            return try await api(path, method: method, body: body, token: accessToken())
        } catch let error as RemoteError where error.status == 401 {
            return try await api(path, method: method, body: body, token: accessToken(force: true))
        }
    }

    private static func hosts(from payload: JSONValue) -> [RemoteHost] {
        (payload["hosts"]?.array ?? []).compactMap(RemoteHost.init(json:))
    }

    /// Calls one allowlisted procedure on a Mac, retrying the way the CLI does: anything the relay refused
    /// before sending, but only reads and repeat-safe calls once it may have reached the Mac.
    public func call(_ procedure: String, host: String, input: JSONValue = [:], retrying: Bool = true) async throws -> JSONValue {
        try await withRetries(procedure, host: host, input: input, retrying: retrying) {
            try await callOnce(procedure, host: host, input: input)
        }
    }

    /// Calls one allowlisted procedure strictly over the sealed channel, keeping the retry policy and error accounting
    /// (`note`) while never falling back to the unsealed standard relay.
    func sealedCall(_ procedure: String, host: String, input: JSONValue = [:], retrying: Bool = true) async throws -> JSONValue {
        try await withRetries(procedure, host: host, input: input, retrying: retrying) {
            guard let result = try await privateCall(procedure, host: host, input: input) else {
                throw RemoteError.pairingRequired
            }
            return result
        }
    }

    /// Sends `procedure`, which only a Mac listing `feature` allows, if the Mac lists it on the channel the call goes on.
    /// What a Mac lists follows its relay link (a relay rolled back takes away a feature it no longer carries), and the
    /// relay ends the whole sealed channel for a procedure it doesn't allow. So the list is read once on each channel and
    /// never carried over from an earlier one.
    public func call(_ procedure: String, host: String, input: JSONValue, requiring feature: RemoteFeature) async throws -> JSONValue {
        try await withRetries(procedure, host: host, input: input, retrying: true) {
            guard let channel = try await rpcChannel(host: host) else {
                // A Mac on the plain relay route has no channel to keep a list on: it's read for this call.
                guard try await features(host: host).contains(feature) else { throw Self.notOffered }
                return try await callOnce(procedure, host: host, input: input)
            }
            guard try await features(on: channel, host: host).contains(feature),
                  !Self.isLocalHost(host) || !RemoteFeature.throughAccount.contains(feature) else { throw Self.notOffered }
            return try await channel.call(procedure, input: input, deadline: Self.isReadCall(procedure, input: input) ? .seconds(25) : .seconds(190))
        }
    }

    static let notOffered = RemoteError(code: "UNSUPPORTED", message: "Your Mac doesn’t offer this from here right now.")

    private func withRetries<Value: Sendable>(_ procedure: String, host: String, input: JSONValue, retrying: Bool,
                             _ once: () async throws -> Value) async throws -> Value {
        var attempt = 1
        let origin = self.attempt(for: host)
        while true {
            do {
                return try await once()
            } catch {
                note(error, host: host, attempt: origin)
                guard retrying, let error = error as? RemoteError, Self.shouldRetry(procedure, input: input, error: error, attempt: attempt) else { throw error }
                try await sleep(Self.retryDelays[attempt - 1])
                attempt += 1
            }
        }
    }

    /// What the Mac lists on this channel, asked on its first need and kept for the channel's life.
    private func features(on channel: RemoteSealedChannel, host: String) async throws -> Set<RemoteFeature> {
        if let known = await channel.features { return known }
        let offered: Set<RemoteFeature>
        do {
            offered = try Self.features(fromStatus: try await channel.call("remoteControl.status", input: [:], deadline: .seconds(25)))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            offered = []
        }
        await channel.remember(offered)
        noteFeatures(offered, host: host)
        return offered
    }

    static func shouldRetry(_ procedure: String, input: JSONValue, error: RemoteError, attempt: Int) -> Bool {
        guard attempt <= retryDelays.count else { return false }
        if notSent.contains(error.code ?? "") || error.status == 429 { return true }
        guard relayFailures.contains(error.code ?? "") || error.status == 500 else { return false }
        return queries.contains(procedure) || repeatable.contains(procedure) || (procedure == "cli.replRun" && input["runId"]?.string != nil)
            || (procedure == "sessions.createAndPrompt" && input["requestId"]?.string != nil)
            || (procedure == "sessions.compare" && input["requestId"]?.string != nil)
            || (procedure == "remoteControl.bookmarks" && (
                input["action"]?.string == "list"
                || input["action"]?.string == "update"
                || input["action"]?.string == "remove"
                || (input["action"]?.string == "add" && input["id"]?.string != nil)
            ))
    }

    private func callOnce(_ procedure: String, host: String, input: JSONValue) async throws -> JSONValue {
        try await routedCallOnce(procedure, host: host, input: input).value
    }

    // Keep proof with this reply. Another call can change the host's preferred route while this one is in flight.
    func routedRead(_ procedure: String, host: String, input: JSONValue) async throws -> (value: JSONValue, sealed: Bool) {
        try await withRetries(procedure, host: host, input: input, retrying: true) {
            try await routedCallOnce(procedure, host: host, input: input)
        }
    }

    private func routedCallOnce(_ procedure: String, host: String, input: JSONValue) async throws -> (value: JSONValue, sealed: Bool) {
        if let sealed = try await privateCall(procedure, host: host, input: input) { return (sealed, true) }
        // Nothing unsealed goes to a Mac that refused it, nor ever to one paired with this device only.
        guard !sealedOnly.contains(host), !Self.isLocalHost(host) else { throw RemoteError.pairingRequired }
        routes[host] = .standardRelay
        var token = try await accessToken()
        var request = URLRequest(url: endpoints.relay.appending(path: "remote/hosts/\(host)/trpc/\(procedure)"), timeoutInterval: 190)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try RemoteJSON.encoder.encode(input)
        for authAttempt in 0..<2 {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            let (payload, response) = try await send(request)
            if response.statusCode == 401, authAttempt == 0 {
                token = try await accessToken(force: true)
                continue
            }
            guard (200..<300).contains(response.statusCode) else {
                throw Self.error(from: payload, status: response.statusCode, fallback: "Your Mac answered \(response.statusCode).")
            }
            return (payload["result"] ?? .null, false)
        }
        throw RemoteError.signedOut
    }

    /// The chat socket for one session, with an optional cursor to resume a run where it left off.
    public func chatSocketRequest(host: String, session: String, runID: String? = nil, afterSeq: Int? = nil) async throws -> URLRequest {
        let token = try await accessToken()
        var components = URLComponents(url: endpoints.relay.appending(path: "remote/hosts/\(host)/agents/chat/\(session)"), resolvingAgainstBaseURL: false)!
        components.scheme = components.scheme == "http" ? "ws" : "wss"
        var items: [URLQueryItem] = []
        if let runID, let afterSeq {
            items.append(URLQueryItem(name: "runId", value: runID))
            items.append(URLQueryItem(name: "afterSeq", value: String(afterSeq)))
        }
        items.append(URLQueryItem(name: "checkpoint", value: "1"))
        components.queryItems = items
        var request = URLRequest(url: components.url!, timeoutInterval: 30)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return request
    }

    /// One chat's files channel: its attachments, and a confirm card's screenshot.
    public func filesSocketRequest(host: String, session: String) async throws -> URLRequest {
        try await socketRequest(path: "remote/hosts/\(host)/sessions/\(session)/files")
    }

    /// The bus events that change the chat list. Not `session:*`: that also matches `session:event`, which the Mac emits for
    /// every agent event of every chat, so a list following it would refetch all the time anything streams. Each name is its
    /// own `pattern`, which every Mac the phone reaches honours (and its allowlist and the relay's take, as each starts `session:`).
    static let sessionListEvents = ["session:created", "session:updated", "session:deleted", "session:status-changed", "session:playbook-run"]
    static let sessionEventsQuery = sessionListEvents.map { URLQueryItem(name: "pattern", value: $0) } + [URLQueryItem(name: "ready", value: "1")]

    /// A live hint that the Mac's chat list changed. The event payload is not a list snapshot.
    public func sessionEventsRequest(host: String) async throws -> URLRequest {
        try await socketRequest(path: "remote/hosts/\(host)/ws/event-bus", queryItems: Self.sessionEventsQuery)
    }

    /// Reads one file through the files channel, chunk by chunk (default up to 100 MiB, matching uploads).
    public func file(_ path: String, in session: String, host: String, maxBytes: Int = RemoteControl.fileCap) async throws -> Data {
        let transport = try await socket(host: host, path: "/sessions/\(session)/files") { try await self.filesSocketRequest(host: host, session: session) }
        defer { transport.close() }
        return try await Self.readFile(path, over: transport, maxBytes: maxBytes)
    }

    /// Streams one file directly to a temporary file on disk so large downloads (up to 100 MiB) never spike iOS memory.
    public func downloadFile(_ path: String, in session: String, host: String, to destination: URL, maxBytes: Int = RemoteControl.fileCap) async throws -> Int {
        let transport = try await socket(host: host, path: "/sessions/\(session)/files") { try await self.filesSocketRequest(host: host, session: session) }
        defer { transport.close() }
        return try await Self.readFileToURL(path, over: transport, to: destination, maxBytes: maxBytes)
    }

    public struct QuestionEvidenceScope: Sendable {
        public let toolCallID: String
        public let suspensionID: String

        public init(toolCallID: String, suspensionID: String) {
            self.toolCallID = toolCallID
            self.suspensionID = suspensionID
        }
    }

    /// Sends one file into a chat's `attachments/` over the files channel, a piece at a time as the Mac takes them, and
    /// answers with the attachment as the Mac stored it. `progress` hears how many bytes the Mac has. Cancelling closes
    /// the stream, which is what makes the Mac drop the part it had.
    public func upload(_ file: URL, name: String, mimeType: String, to session: String, host: String, receiptID: UUID? = nil,
                       question: QuestionEvidenceScope? = nil, progress: @escaping @Sendable (Int) -> Void = { _ in }) async throws -> RemoteAttachment {
        let size = try Self.uploadSize(of: file)
        if question != nil {
            guard try pairStore.pairedHost(host) != nil else { throw RemoteError.pairingRequired }
            guard size <= Self.questionEvidenceCap else { throw Self.fileError("That evidence file is larger than 10 MB.") }
        }
        let sha256: String? = if receiptID != nil || question != nil {
            try SHA256.hash(data: Data(contentsOf: file, options: .mappedIfSafe)).map { String(format: "%02x", $0) }.joined()
        } else { nil }
        let transport = try await socket(host: host, path: "/sessions/\(session)/files") { try await self.filesSocketRequest(host: host, session: session) }
        defer { transport.close() }
        return try await Self.sendFile(file, size: size, name: name, mimeType: mimeType, id: (receiptID ?? UUID()).uuidString,
                                       sha256: sha256, question: question, over: transport, progress: progress)
    }

    public func chatSocket(host: String, session: String, runID: String? = nil, afterSeq: Int? = nil) async throws -> RemoteChatSocket {
        var path = "/agents/chat/\(session)"
        var parts = URLComponents()
        var items = [URLQueryItem(name: "checkpoint", value: "1")]
        if let runID, let afterSeq {
            items += [URLQueryItem(name: "runId", value: runID), URLQueryItem(name: "afterSeq", value: String(afterSeq))]
        }
        parts.queryItems = items
        path += parts.percentEncodedQuery.map { "?\($0)" } ?? ""
        return RemoteChatSocket(transport: try await socket(host: host, path: path, shared: true) {
            try await self.chatSocketRequest(host: host, session: session, runID: runID, afterSeq: afterSeq)
        })
    }

    public func sessionEvents(host: String) async throws -> RemoteSessionEvents {
        var query = URLComponents()
        query.queryItems = Self.sessionEventsQuery
        return RemoteSessionEvents(transport: try await socket(host: host, path: "/ws/event-bus?\(query.percentEncodedQuery!)", shared: true) {
            try await self.sessionEventsRequest(host: host)
        })
    }

    /// A widget stream is only needed while the gallery is visible. The
    /// relay can change between connections, so check the exact channel we
    /// open on. Older Macs and busy channels keep the gallery on saved reads.
    public func widgetEvents(host: String) async throws -> RemoteSessionEvents? {
        guard let channel = try await rpcChannel(host: host),
              try await features(on: channel, host: host).contains(.widgetEvents) else { return nil }
        if channel.route == .sealedRelay {
            guard relayStreamOpens[host, default: RelayStreamOpens()].sharedChannelHasRoom() else { return nil }
            relayStreamOpens[host, default: RelayStreamOpens()].record()
        }
        let stream = try await channel.openStream(path: "/ws/event-bus?pattern=widgets:changed&ready=1")
        return RemoteSessionEvents(transport: watching(stream, host: host))
    }

    /// A stream to the Mac: sealed when this phone is paired with it, else through the relay. A `shared` one rides the Mac's
    /// call channel instead of a connection of its own.
    func socket(host: String, path: String, shared: Bool = false, relay: () async throws -> URLRequest) async throws -> any RemoteSocketTransport {
        let origin = attempt(for: host)
        do {
            let sealed = shared ? try await sharedStream(host: host, path: path) : try await privateSocket(host: host, path: path)
            if let sealed { return watching(sealed, host: host, attempt: origin) }
            guard !sealedOnly.contains(host), !Self.isLocalHost(host) else { throw RemoteError.pairingRequired }
            return watching(relaySocket(try await relay()), host: host, attempt: origin)
        } catch {
            note(error, host: host, attempt: origin)
            throw error
        }
    }

    static func readFile(_ path: String, id: String = UUID().uuidString, over transport: any RemoteSocketTransport, maxBytes: Int) async throws -> Data {
        var asked = false
        var data = Data()
        while true {
            let frame = try await transport.receive()
            guard let value = try? RemoteJSON.decoder.decode(JSONValue.self, from: Data(frame.utf8)) else { continue }
            switch value["op"]?.string {
            case "ready" where !asked:
                asked = true
                let get: JSONValue = ["op": "get", "id": .string(id), "path": .string(path)]
                try await transport.send(String(decoding: try RemoteJSON.encoder.encode(get), as: UTF8.self))
            case "chunk" where value["id"]?.string == id:
                guard let chunk = value["data"]?.string.flatMap({ Data(base64Encoded: $0) }) else { throw fileError("Your Mac sent a file the app couldn't read.") }
                data.append(chunk)
                if data.count > maxBytes { throw fileError("That file is too big to show here.") }
            case "end" where value["id"]?.string == id:
                if let bytes = value["bytes"]?.int, bytes != data.count { throw fileError("The file didn't arrive whole. Try again.") }
                return data
            case "error" where value["id"] == nil || value["id"]?.string == id:
                throw fileError(value["message"]?.text ?? "Your Mac couldn't send that file.")
            default:
                continue
            }
        }
    }

    static func readFileToURL(_ path: String, id: String = UUID().uuidString, over transport: any RemoteSocketTransport, to destination: URL, maxBytes: Int) async throws -> Int {
        FileManager.default.createFile(atPath: destination.path, contents: nil)
        let handle = try FileHandle(forWritingTo: destination)
        defer { try? handle.close() }
        var asked = false
        var written = 0
        do {
            while true {
                let frame = try await transport.receive()
                guard let value = try? RemoteJSON.decoder.decode(JSONValue.self, from: Data(frame.utf8)) else { continue }
                switch value["op"]?.string {
                case "ready" where !asked:
                    asked = true
                    let get: JSONValue = ["op": "get", "id": .string(id), "path": .string(path)]
                    try await transport.send(String(decoding: try RemoteJSON.encoder.encode(get), as: UTF8.self))
                case "chunk" where value["id"]?.string == id:
                    guard let chunk = value["data"]?.string.flatMap({ Data(base64Encoded: $0) }) else { throw fileError("Your Mac sent a file the app couldn't read.") }
                    written += chunk.count
                    if written > maxBytes { throw fileError("That file is too big to show here.") }
                    try handle.write(contentsOf: chunk)
                case "end" where value["id"]?.string == id:
                    if let bytes = value["bytes"]?.int, bytes != written { throw fileError("The file didn't arrive whole. Try again.") }
                    return written
                case "error" where value["id"] == nil || value["id"]?.string == id:
                    throw fileError(value["message"]?.text ?? "Your Mac couldn't send that file.")
                default:
                    continue
                }
            }
        } catch {
            try? FileManager.default.removeItem(at: destination)
            throw error
        }
    }

    /// The most the files channel takes in one file (the relay's reassembly cap, `FILE_CAP_BYTES` on the Mac).
    public static let fileCap = 104_857_600
    public static let questionEvidenceCap = 10 * 1024 * 1024
    /// The Mac's own piece size (`CHUNK_BYTES`): as base64 in its frame it stays under the relay's envelope limit.
    static let fileChunk = 49_152
    /// Bounded in-flight ACK window for pipelined chunk uploads (16 × 48 KiB = 768 KiB in flight).
    static let fileUploadWindow = 16

    private actor ChunkPipeline {
        private let limit: Int
        private var inFlight = 0
        private var doneSending = false
        private var failed = false
        private var sendWaiter: CheckedContinuation<Bool, Never>?
        private var drainWaiter: CheckedContinuation<Bool, Never>?

        init(limit: Int) { self.limit = max(1, limit) }

        func acquire() async -> Bool {
            while inFlight >= limit, !failed {
                let ok = await withCheckedContinuation { sendWaiter = $0 }
                if !ok { return false }
            }
            guard !failed else { return false }
            inFlight += 1
            if let waiter = drainWaiter {
                drainWaiter = nil
                waiter.resume(returning: true)
            }
            return true
        }

        func finishSending() {
            doneSending = true
            if inFlight == 0, let waiter = drainWaiter {
                drainWaiter = nil
                waiter.resume(returning: false)
            }
        }

        func nextAckExpected() async -> Bool {
            while inFlight == 0 {
                if failed || doneSending { return false }
                let more = await withCheckedContinuation { drainWaiter = $0 }
                if !more { return false }
            }
            return !failed
        }

        func acked() {
            inFlight = max(0, inFlight - 1)
            if let waiter = sendWaiter, inFlight < limit {
                sendWaiter = nil
                waiter.resume(returning: !failed)
            }
        }

        func abort() {
            failed = true
            if let waiter = sendWaiter { sendWaiter = nil; waiter.resume(returning: false) }
            if let waiter = drainWaiter { drainWaiter = nil; waiter.resume(returning: false) }
        }
    }

    /// A file's size, refused here when the Mac would refuse it, before a stream is opened for it.
    static func uploadSize(of file: URL) throws -> Int {
        guard let size = try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize else { throw fileError("That file couldn't be read.") }
        guard size <= fileCap else { throw fileError(tooBig) }
        return size
    }

    static func sendFile(_ file: URL, size: Int, name: String, mimeType: String, id: String = UUID().uuidString,
                         sha256: String? = nil, question: QuestionEvidenceScope? = nil, window: Int = fileUploadWindow,
                         over transport: any RemoteSocketTransport, progress: @escaping @Sendable (Int) -> Void = { _ in }) async throws -> RemoteAttachment {
        try FileHandle(forReadingFrom: file).close()
        @Sendable func send(_ frame: JSONValue) async throws {
            try await transport.send(String(decoding: try RemoteJSON.encoder.encode(frame), as: UTF8.self))
        }
        /// The Mac's next frame about this upload. It answers every frame, in order: an `ack`, the `done`, or an `error`.
        @Sendable func answer(_ ops: String...) async throws -> JSONValue {
            while true {
                let frame = try await transport.receive()
                guard let value = try? RemoteJSON.decoder.decode(JSONValue.self, from: Data(frame.utf8)) else { continue }
                if value["op"]?.string == "error", value["id"] == nil || value["id"]?.string == id { throw uploadError(value["message"]?.text) }
                if let op = value["op"]?.string, ops.contains(op), op == "ready" || value["id"]?.string == id { return value }
            }
        }
        func attachment(from response: JSONValue) throws -> RemoteAttachment {
            guard let attachment = response["attachment"].flatMap(RemoteAttachment.init(json:)), !attachment.path.isEmpty else {
                throw fileError("Your Mac took the file but didn't say where it put it. Try again.")
            }
            return attachment
        }
        let pipeline = ChunkPipeline(limit: window)
        return try await withTaskCancellationHandler {
            do {
                _ = try await answer("ready")
                var put: [String: JSONValue] = ["op": "put", "id": .string(id), "name": .string(name), "mimeType": .string(mimeType), "size": .number(Double(size))]
                if let sha256 { put["sha256"] = .string(sha256) }
                if let question {
                    put["question"] = ["toolCallId": .string(question.toolCallID), "suspensionId": .string(question.suspensionID)]
                }
                try await send(.object(put))
                let reply = try await answer("ack", "done")
                if reply["op"]?.string == "done" { return try attachment(from: reply) }
                try await withThrowingTaskGroup(of: Void.self) { group in
                    group.addTask {
                        do {
                            let handle = try FileHandle(forReadingFrom: file)
                            defer { try? handle.close() }
                            while let piece = try handle.read(upToCount: fileChunk), !piece.isEmpty {
                                guard await pipeline.acquire() else { return }
                                try Task.checkCancellation()
                                try await send(["op": "chunk", "id": .string(id), "data": .string(piece.base64EncodedString())])
                            }
                            await pipeline.finishSending()
                        } catch {
                            await pipeline.abort()
                            transport.close()
                            throw error
                        }
                    }
                    group.addTask {
                        do {
                            while await pipeline.nextAckExpected() {
                                try Task.checkCancellation()
                                let ack = try await answer("ack")
                                progress(ack["received"]?.int ?? 0)
                                await pipeline.acked()
                            }
                        } catch {
                            await pipeline.abort()
                            transport.close()
                            throw error
                        }
                    }
                    do {
                        while try await group.next() != nil {}
                    } catch {
                        await pipeline.abort()
                        group.cancelAll()
                        transport.close()
                        throw error
                    }
                }
                try await send(["op": "end", "id": .string(id)])
                return try await attachment(from: answer("done"))
            } catch {
                // A stream closed by the cancellation fails like a lost one; say which it was.
                try Task.checkCancellation()
                throw error
            }
        } onCancel: {
            transport.close()
            Task { await pipeline.abort() }
        }
    }

    private static let tooBig = "That file is over 100 MB, the most your Mac takes from here."

    /// The files channel's refusals of an upload (`FILE_TEXT` on the Mac), in words to act on.
    private static func uploadError(_ message: String?) -> RemoteError {
        switch message {
        case "An upload is already in progress": fileError("Your Mac is still taking another file for this chat. Try again in a moment.")
        case "File exceeds Remote Control attachment cap": fileError(tooBig)
        case "Attachment upload exceeded declared size", "Attachment upload ended short of declared size", "No matching upload":
            fileError("The file didn't arrive whole. Try again.")
        case let message? where message.hasPrefix("Session not found"): RemoteError(code: "NOT_FOUND", message: "That chat isn't on your Mac anymore.")
        case let message?: fileError("Your Mac couldn't save that file: \(message)")
        case nil: fileError("Your Mac couldn't save that file. Try again.")
        }
    }

    private static func fileError(_ message: String) -> RemoteError { RemoteError(code: "FILE", message: message) }

    /// A stream through the relay. A socket's timeout is how long it may sit silent, so one that waits on a person asks for longer.
    func socketRequest(path: String, queryItems: [URLQueryItem] = [], timeout: TimeInterval = 30) async throws -> URLRequest {
        let token = try await accessToken()
        var components = URLComponents(url: endpoints.relay.appending(path: path), resolvingAgainstBaseURL: false)!
        components.scheme = components.scheme == "http" ? "ws" : "wss"
        // The token goes in the header only: the relay reads it there first (relay-object.ts `bearer`), and a URL ends up in logs.
        components.queryItems = queryItems.isEmpty ? nil : queryItems
        var request = URLRequest(url: components.url!, timeoutInterval: timeout)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return request
    }

    /// A socket through the relay, its upgrade sealed when the relay's address is pinned.
    nonisolated func relaySocket(_ request: URLRequest) -> URLSessionSocketTransport {
        URLSessionSocketTransport(request: request, session: session, channel: request.url.flatMap(services.channel(for:)))
    }
    nonisolated func relayWire(_ request: URLRequest) -> RemoteRelayWire {
        RemoteRelayWire(request: request, session: session, channel: request.url.flatMap(services.channel(for:)))
    }

    // MARK: HTTP

    private func api(_ path: String, method: String = "POST", body: JSONValue? = nil, token: String? = nil) async throws -> JSONValue {
        var request = URLRequest(url: endpoints.api.appending(path: path), timeoutInterval: 20)
        request.httpMethod = method
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try RemoteJSON.encoder.encode(body)
        }
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        let (payload, response) = try await send(request)
        guard (200..<300).contains(response.statusCode) else {
            throw Self.error(from: payload, status: response.statusCode, fallback: "Aux answered \(response.statusCode).")
        }
        return payload
    }

    private func send(_ request: URLRequest) async throws -> (JSONValue, HTTPURLResponse) {
        let data: Data
        let response: URLResponse
        do {
            // A pinned address only ever through its post-quantum channel, which fails as a dropped connection does. Only
            // a service identity that doesn't verify is refused.
            if let channel = request.url.flatMap(services.channel(for:)) {
                do { (data, response) = try await channel.send(request) } catch let error as URLError where error.code == .serverCertificateUntrusted {
                    throw RemoteError.serviceUntrusted
                }
            } else {
                (data, response) = try await session.data(for: request)
            }
        } catch let error as RemoteError {
            throw error
        } catch let error as URLError where error.code == .cancelled {
            throw CancellationError()
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw RemoteError.network
        }
        guard let http = response as? HTTPURLResponse else { throw RemoteError.network }
        let payload = data.isEmpty ? JSONValue.null : (try? RemoteJSON.decoder.decode(JSONValue.self, from: data)) ?? .null
        return (payload, http)
    }

    static func error(from payload: JSONValue, status: Int, fallback: String) -> RemoteError {
        let message = payload["error"]?.text ?? payload["error"]?["message"]?.text ?? payload["reason"]?.text ?? payload["message"]?.text ?? fallback
        let code = payload["code"]?.text ?? payload["error"]?["code"]?.text ?? (status == 429 ? "RATE_LIMITED" : nil)
        return RemoteError(code: code, status: status, message: message)
    }
}
