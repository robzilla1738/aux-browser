import Foundation
import Security
import Synchronization
import Testing
@testable import AuxRemote

/// The phone against the cloud's own Worker, app and relay (apps/ios/tools/service-channel-harness.mts), pinned to that Worker's root
/// as the build pins Aux's: an update that keeps its sign-in, a fresh sign-in, pairing through the relay, a Remote call over
/// it, and a Worker that stops offering the channel. Runs when AUX_SERVICE_E2E names the harness's output.
@Suite("Service channel against the cloud Worker", .serialized,
       .enabled(if: ProcessInfo.processInfo.environment["AUX_SERVICE_E2E"] != nil))
struct RemoteServiceEndToEndTests {
    struct Harness: Decodable { let origin, root, hostId, control: String }
    struct Seen: Decodable { let at, path: String; let sealed: Bool; let agent: String }

    static let harness: Harness = {
        let path = ProcessInfo.processInfo.environment["AUX_SERVICE_E2E"] ?? ""
        return try! JSONDecoder().decode(Harness.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
    }()

    /// Every task the phone's URLSession starts, by path.
    final class Tasks: NSObject, URLSessionTaskDelegate {
        let paths = Mutex<[String]>([])
        func urlSession(_ session: URLSession, didCreateTask task: URLSessionTask) {
            paths.withLock { $0.append(task.originalRequest?.url?.path() ?? "") }
        }
    }

    let pairStore = RemotePairStore(service: "org.example.aux.remote.e2e.\(UUID().uuidString)")
    let tasks = Tasks()

    func client(pinned: Bool, store: MemoryRemoteCredentialStore) throws -> RemoteControl {
        let origin = URL(string: Self.harness.origin)!
        return RemoteControl(endpoints: RemoteEndpoints(api: origin, relay: origin), store: store, pairStore: pairStore,
                             session: URLSession(configuration: .ephemeral, delegate: pinned ? tasks : nil, delegateQueue: nil),
                             trust: RemoteServiceTrust(pinned ? [try .init(base: Self.harness.origin, root: Self.harness.root)] : []),
                             sleep: { _ in try await Task.sleep(for: .milliseconds(100)) })
    }

    @discardableResult
    func control(_ path: String, _ body: [String: String] = [:]) async throws -> Data {
        var request = URLRequest(url: URL(string: Self.harness.control + path)!)
        request.httpMethod = "POST"
        request.httpBody = try JSONEncoder().encode(body)
        let (data, response) = try await URLSession.shared.data(for: request)
        #expect((response as? HTTPURLResponse)?.statusCode == 200, "\(path): \(String(decoding: data, as: UTF8.self))")
        return data
    }
    func seen() async throws -> [Seen] { try JSONDecoder().decode([Seen].self, from: try await control("/seen")) }

    /// The Mac allows the code the phone shows, as the person does in Settings.
    func signIn(_ client: RemoteControl) async throws {
        let request = try await client.startSignIn(email: "taylor@example.invalid", deviceName: "iPhone")
        try await control("/approve", ["code": request.userCode])
        let user = try await client.finishSignIn(request)
        #expect(!user.id.isEmpty)
    }

    @Test func signInRefreshRelayAndRemoteCallsGoOnlyThroughTheChannel() async throws {
        defer { SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: pairStore.service] as CFDictionary) }

        // A phone signed in on today's app (plain) updates: the same Keychain item, now pinned. No sign-out, no new sign-in.
        let kept = MemoryRemoteCredentialStore()
        try await signIn(try client(pinned: false, store: kept))
        let before = try await seen().count, signedIn = try #require(kept.load())
        let updated = try client(pinned: true, store: kept)
        let token = try await updated.accessToken(force: true)
        #expect(token != signedIn.accessToken && kept.load()?.accessToken == token && kept.load()?.user == signedIn.user)
        #expect(try await updated.hosts().map(\.id).contains(Self.harness.hostId))

        // A fresh sign-in on the updated app.
        let phone = try client(pinned: true, store: MemoryRemoteCredentialStore())
        try await signIn(phone)

        // Pairing through the relay's sealed channel, then a Remote call over it.
        struct Invite: Decodable { let invite: String }
        let invite = try JSONDecoder().decode(Invite.self, from: try await control("/invite"))
        try await phone.pairPrivateConnection(try RemotePairingInvitation(url: URL(string: invite.invite)!),
                                              cloudHostID: Self.harness.hostId, phoneName: "iPhone")
        #expect(await phone.route(host: Self.harness.hostId) == .sealedRelay)
        let answer = try await phone.call("sessions.list", host: Self.harness.hostId)
        #expect(answer["path"]?.string == "sessions.list")

        // Nothing the updated app sent left the channel, and every API request it made arrived sealed with one stable agent.
        let paths = tasks.paths.withLock { $0 }
        #expect(!paths.isEmpty && paths.allSatisfy { ["/pq/offer", "/pq/dispatch", "/pq/socket"].contains($0) }, "\(paths)")
        #expect(paths.contains("/pq/socket"))
        let after = Array(try await seen().dropFirst(before))
        let api = after.filter { $0.at == "api" && $0.agent.contains("CFNetwork") }
        #expect(!api.isEmpty && api.allSatisfy(\.sealed), "\(api.map(\.path))")
        // The agent URLSession itself sends, so a refresh's rotation context is the same sealed or plain.
        let plainAgent = try await seen().prefix(before).last { $0.path == "/auth/device-code/poll" }?.agent
        #expect(Set(api.map(\.agent)) == Set([plainAgent].compactMap { $0 }))
        for path in ["/auth/token/refresh", "/remote/hosts", "/auth/device-code/start", "/auth/device-code/poll"] {
            #expect(api.contains { $0.path == path }, "\(path) never arrived")
        }
        #expect(after.contains { $0.at == "mac" && $0.path == "sessions.list" })

        // A Worker that stops offering the channel reads as a dropped connection: nothing goes in the clear, and the next
        // call after it offers again goes through.
        try await control("/signer/off")
        let quiet = try await seen().count
        await #expect { try await updated.hosts() } throws: { ($0 as? RemoteError)?.code == "NETWORK" }
        #expect(try await seen().count == quiet)
        try await control("/signer/on")
        #expect(try await updated.hosts().map(\.id).contains(Self.harness.hostId))
    }
}
