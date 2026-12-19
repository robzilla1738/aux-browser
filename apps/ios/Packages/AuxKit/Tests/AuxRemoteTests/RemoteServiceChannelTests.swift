import CryptoKit
import Foundation
import Security
import Synchronization
import Testing
@testable import AuxRemote

/// The phone's first-party calls on an address pinned by the build, against a Worker that speaks the channel (written here
/// from the wire format; the real Worker is RemoteServiceEndToEndTests): the channel from the first call, never plain,
/// a forged identity refused with nothing private sent, and every other failure a dropped connection.
@Suite("Aux's service calls go through the post-quantum channel", .serialized)
struct RemoteServiceChannelTests {
    typealias Wire = RemoteServiceWire

    @Test func aPinnedAddressGetsOnlyTheChannelFromTheFirstCall() async throws {
        let worker = FakeWorker { request in
            #expect(request.headers["authorization"] == "Bearer access-1")
            #expect(request.headers["user-agent"] == RemoteServiceChannel.userAgent)
            return (200, [("content-type", "application/json")], Data(#"{"hosts":[{"id":"h1","name":"Studio","state":"online"}]}"#.utf8))
        }
        let client = worker.client()
        defer { worker.stop() }
        #expect(try await client.hosts().map(\.id) == ["h1"])
        #expect(try await client.hosts().map(\.id) == ["h1"])
        // One offer, then both calls sealed on its session; nothing private on the wire.
        #expect(worker.outer.map(\.path) == ["/pq/offer", "/pq/dispatch", "/pq/dispatch"])
        #expect(worker.inner.map(\.target) == ["/remote/hosts", "/remote/hosts"])
        #expect(!worker.outer.contains { $0.authorization != nil || $0.cookie != nil || $0.body.range(of: Data("access-1".utf8)) != nil })
    }

    @Test func aGzipAnswerReadsAsThePlainOneDid() async throws {
        let compressed = Data(base64Encoded: "H4sIAAAAAAAAA6tWysgvLilWsoquVspMUbJSyjBU0lHKS8xNBbKDS0pTMvOB/OKSxBKQQH5eTmZeqlJtbC0ArtYK2DgAAAA=")!
        let worker = FakeWorker { _ in (200, [("content-encoding", "gzip"), ("content-type", "application/json")], compressed) }
        let client = worker.client()
        defer { worker.stop() }
        #expect(try await client.hosts().map(\.id) == ["h1"])
    }

    @Test func aForgedIdentityIsRefusedWithNothingPrivateSent() async throws {
        let worker = FakeWorker(forged: true) { _ in (200, [], Data("{}".utf8)) }
        let client = worker.client()
        defer { worker.stop() }
        await #expect(throws: RemoteError.serviceUntrusted) { try await client.hosts() }
        #expect(worker.outer.map(\.path) == ["/pq/offer"])
        #expect(worker.inner.isEmpty)
    }

    @Test func aSignerOlderThanOneAlreadySeenIsADroppedConnectionNeverTaken() async throws {
        let worker = FakeWorker { _ in (200, [], Data("{}".utf8)) }
        let client = worker.client()
        defer { worker.stop() }
        let audience = try RemoteServiceWire.audience(of: URL(string: worker.base)!)
        try worker.pairStore.raiseServiceEpoch(audience, to: 7)
        await #expect(throws: RemoteError.network) { try await client.hosts() }
        #expect(worker.outer.map(\.path) == ["/pq/offer"])
        #expect(worker.inner.isEmpty)
        #expect(try worker.pairStore.serviceEpoch(audience) == 7)
    }

    @Test func aServiceWithoutTheChannelIsADroppedConnectionNeverPlain() async throws {
        let worker = FakeWorker(offers: false) { _ in (200, [], Data("{}".utf8)) }
        let client = worker.client()
        defer { worker.stop() }
        await #expect(throws: RemoteError.network) { try await client.hosts() }
        #expect(worker.outer.map(\.path) == ["/pq/offer"])
    }

    @Test func aRequestProvenUnstartedIsSentOnceMoreOnANewSession() async throws {
        let worker = FakeWorker(unstarted: 1) { _ in (200, [("content-type", "application/json")], Data(#"{"hosts":[]}"#.utf8)) }
        let client = worker.client()
        defer { worker.stop() }
        #expect(try await client.hosts().isEmpty)
        #expect(worker.outer.map(\.path) == ["/pq/offer", "/pq/dispatch", "/pq/offer", "/pq/dispatch"])
        #expect(worker.inner.count == 1)
    }

    @Test func concurrentFirstCallsShareOneOffer() async throws {
        let worker = FakeWorker { _ in (200, [("content-type", "application/json")], Data(#"{"hosts":[]}"#.utf8)) }
        let client = worker.client()
        defer { worker.stop() }
        async let first = client.hosts()
        async let second = client.hosts()
        _ = try await (first, second)
        #expect(worker.outer.filter { $0.path == "/pq/offer" }.count == 1)
        #expect(worker.inner.count == 2)
    }

    /// The upgrade's session and whether it carries the ML-KEM ciphertext (only a session not yet answered does).
    private static func upgrade(_ socket: RemoteServiceSocket) throws -> (session: String, ciphertext: Bool) {
        let session = try #require(socket.request.value(forHTTPHeaderField: "x-aux-pq-session"))
        let sealed = try Wire.decode64(try #require(socket.request.value(forHTTPHeaderField: "x-aux-pq-request")))
        return (session, sealed.first == 1)
    }

    @Test func aSocketGoesOnTheSessionRequestsAlreadyUseAndAnUpgradeTheWorkerLostTakesANewOne() async throws {
        let worker = FakeWorker { _ in (200, [("content-type", "application/json")], Data(#"{"hosts":[]}"#.utf8)) }
        let client = worker.client()
        defer { worker.stop() }
        _ = try await client.hosts()
        let channel = try #require(client.services.channel(for: URL(string: "\(worker.base)/remote/hosts/h1/v2")!))
        var upgrade = URLRequest(url: URL(string: "\(worker.base.replacingOccurrences(of: "https", with: "wss"))/remote/hosts/h1/v2")!)
        upgrade.setValue("Bearer access-1", forHTTPHeaderField: "Authorization")
        let first = try await channel.socket(upgrade), second = try await channel.socket(upgrade)
        // No new offer, and the session the requests established needs no ciphertext again.
        #expect(worker.outer.filter { $0.path == "/pq/offer" }.count == 1)
        #expect(try Self.upgrade(first).session == Self.upgrade(second).session)
        #expect(try !Self.upgrade(first).ciphertext && !Self.upgrade(second).ciphertext)
        #expect(first.request.value(forHTTPHeaderField: "Authorization") == nil)

        let retried = try await channel.socket(upgrade, replacing: first)
        #expect(worker.outer.filter { $0.path == "/pq/offer" }.count == 2)
        #expect(try Self.upgrade(retried).session != Self.upgrade(first).session)
        #expect(try Self.upgrade(retried).ciphertext)
    }

    @Test func concurrentFirstSocketsShareOneOffer() async throws {
        let worker = FakeWorker { _ in (200, [], Data("{}".utf8)) }
        let client = worker.client()
        defer { worker.stop() }
        let channel = try #require(client.services.channel(for: URL(string: "\(worker.base)/remote/hosts/h1/v2")!))
        let upgrade = URLRequest(url: URL(string: "\(worker.base.replacingOccurrences(of: "https", with: "wss"))/remote/hosts/h1/v2")!)
        async let a = channel.socket(upgrade)
        async let b = channel.socket(upgrade)
        let (first, second) = try await (a, b)
        #expect(worker.outer.map(\.path) == ["/pq/offer"])
        #expect(try Self.upgrade(first).session == Self.upgrade(second).session)
        // Neither was answered yet, so both carry the ciphertext the Worker opens the session with.
        #expect(try Self.upgrade(first).ciphertext && Self.upgrade(second).ciphertext)
    }

    @Test func prewarmingMakesTheSessionTheFirstRequestUses() async throws {
        let worker = FakeWorker { _ in (200, [("content-type", "application/json")], Data(#"{"hosts":[]}"#.utf8)) }
        let client = worker.client()
        defer { worker.stop() }
        let channel = try #require(client.services.channel(for: URL(string: "\(worker.base)/remote/hosts")!))
        await channel.prewarm()
        #expect(worker.outer.map(\.path) == ["/pq/offer"])
        _ = try await client.hosts()
        #expect(worker.outer.map(\.path) == ["/pq/offer", "/pq/dispatch"])
    }

    @Test func aWorkerHiccupIsADroppedConnection() async throws {
        let worker = FakeWorker(dispatchStatus: 503) { _ in (200, [], Data("{}".utf8)) }
        let client = worker.client()
        defer { worker.stop() }
        await #expect(throws: RemoteError.network) { try await client.hosts() }
        #expect(worker.inner.isEmpty)
    }

    @Test func anAddressWithoutARootKeepsThePlainConnection() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(body: ["hosts": []]) }
        #expect(try await fake.client.hosts().isEmpty)
        #expect(fake.requests.map(\.path) == ["/remote/hosts"])
        #expect(RemoteServiceTrust.build.record(for: URL(string: "https://\(fake.api)/remote/hosts")!) == nil)
        for production in ["https://api.withaux.com/remote/hosts", "wss://relay.withaux.com/remote/socket"] {
            #expect(RemoteServiceTrust.build.record(for: URL(string: production)!)?.root != nil, "the build pins \(production)")
        }
    }
}

/// A Worker that speaks the channel for one test address: offers signed under its root (or under another one when
/// `forged`), sessions, sealed answers from `app`, and what crossed the wire outside the seal.
final class FakeWorker: URLProtocol, @unchecked Sendable {
    typealias Wire = RemoteServiceWire
    struct Outer: Sendable { let path: String; let authorization: String?; let cookie: String?; let body: Data }
    struct Inner: Sendable { let method: String; let target: String; let headers: [String: String]; let body: Data }
    typealias App = @Sendable (Inner) -> (Int, [(String, String)], Data)

    private struct Session { let kem: MLKEM768.PrivateKey; let offer: Data; var keys: Wire.SessionKeys? }
    private struct State {
        var outer: [Outer] = [], inner: [Inner] = [], sessions: [Data: Session] = [:]
        var unstarted: Int
    }
    private final class Instance: Sendable {
        let root = try! MLDSA65.PrivateKey(), signer = try! MLDSA65.PrivateKey()
        let host: String, app: App, forged: Bool, offers: Bool, dispatchStatus: Int?
        let state: Mutex<State>
        init(host: String, app: @escaping App, forged: Bool, offers: Bool, unstarted: Int, dispatchStatus: Int?) {
            (self.host, self.app, self.forged, self.offers, self.dispatchStatus) = (host, app, forged, offers, dispatchStatus)
            state = Mutex(State(unstarted: unstarted))
        }
    }
    private static let instances = Mutex<[String: Instance]>([:])
    private let instance: Instance?
    private static let spkiPrefix = Data(try! Wire.decode64(RemoteServiceVectorTests.at("keys.root.spki") as! String).prefix(22))

    let pairStore = RemotePairStore(service: "org.example.aux.remote.test.\(UUID().uuidString)")

    convenience init(forged: Bool = false, offers: Bool = true, unstarted: Int = 0, dispatchStatus: Int? = nil, app: @escaping App) {
        let host = "svc-\(UUID().uuidString.lowercased()).test"
        let instance = Instance(host: host, app: app, forged: forged, offers: offers, unstarted: unstarted, dispatchStatus: dispatchStatus)
        Self.instances.withLock { $0[host] = instance }
        self.init(instance: instance)
    }
    private init(instance: Instance) {
        self.instance = instance
        super.init(request: URLRequest(url: URL(string: "https://\(instance.host)")!), cachedResponse: nil, client: nil)
    }
    override init(request: URLRequest, cachedResponse: CachedURLResponse?, client: (any URLProtocolClient)?) {
        instance = request.url?.host().flatMap { host in Self.instances.withLock { $0[host] } }
        super.init(request: request, cachedResponse: cachedResponse, client: client)
    }

    var base: String { "https://\(instance!.host)" }
    var outer: [Outer] { instance!.state.withLock { $0.outer } }
    var inner: [Inner] { instance!.state.withLock { $0.inner } }

    /// A signed-in client whose API and relay are this Worker, pinned to its root.
    func client() -> RemoteControl {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [FakeWorker.self]
        let root = (Self.spkiPrefix + instance!.root.publicKey.rawRepresentation).base64URL
        return RemoteControl(endpoints: RemoteEndpoints(api: URL(string: base)!, relay: URL(string: base)!),
                             store: MemoryRemoteCredentialStore(signedIn()), pairStore: pairStore, session: URLSession(configuration: configuration),
                             trust: RemoteServiceTrust([try! .init(base: base, root: root)]), sleep: { _ in })
    }

    func stop() {
        Self.instances.withLock { $0[instance!.host] = nil }
        SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: pairStore.service] as CFDictionary)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        guard let instance, let url = request.url else { return client!.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost)) }
        let body = request.httpBody ?? request.httpBodyStream.map { stream in
            stream.open()
            defer { stream.close() }
            var data = Data(), buffer = [UInt8](repeating: 0, count: 65_536)
            while case let count = stream.read(&buffer, maxLength: buffer.count), count > 0 { data.append(buffer, count: count) }
            return data
        } ?? Data()
        instance.state.withLock { $0.outer.append(Outer(path: url.path(), authorization: request.value(forHTTPHeaderField: "Authorization"),
                                                        cookie: request.value(forHTTPHeaderField: "Cookie"), body: body)) }
        let (status, answer) = (try? serve(instance, url: url, body: body)) ?? (400, Data())
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/octet-stream"])!
        client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client!.urlProtocol(self, didLoad: answer)
        client!.urlProtocolDidFinishLoading(self)
    }

    private func serve(_ instance: Instance, url: URL, body: Data) throws -> (Int, Data) {
        let audience = try Wire.audience(of: URL(string: "https://\(instance.host)")!)
        let delegationRoot = instance.forged ? try MLDSA65.PrivateKey() : instance.root
        let delegation = try Wire.Delegation(signerID: "test-signer-1", epoch: 1, notAfter: UInt64(Date().timeIntervalSince1970 * 1000) + 86_400_000,
                                             audiences: [audience], signerSPKI: Self.spkiPrefix + instance.signer.publicKey.rawRepresentation).encoded()
        func bundle(_ signed: Data) throws -> Data {
            try Wire.Bundle(delegation: delegation, delegationSignature: delegationRoot.signature(for: delegation), signed: signed,
                            signature: instance.signer.signature(for: signed)).encoded()
        }
        switch url.path() {
        case "/pq/offer":
            guard instance.offers, let nonce = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first?.value else { return (404, Data()) }
            let kem = try MLKEM768.PrivateKey(), offerID = Data((0..<16).map { _ in UInt8.random(in: 0...255) })
            let kemSPKI = try Wire.decode64(RemoteServiceVectorTests.at("keys.kem.spki") as! String).prefix(22) + kem.publicKey.rawRepresentation
            let offer = try Wire.Offer(audience: audience, clientNonce: Wire.decode64(nonce), serverNonce: Data(count: 32), offerID: offerID, epoch: 1,
                                       expiresAt: UInt64(Date().timeIntervalSince1970 * 1000) + 60_000, signerID: "test-signer-1", kemSPKI: kemSPKI).encoded()
            instance.state.withLock { $0.sessions[offerID] = Session(kem: kem, offer: offer) }
            return (200, try bundle(offer))
        case "/pq/dispatch":
            if let status = instance.dispatchStatus { return (status, Data()) }
            let offerID = try Wire.decode64(request.value(forHTTPHeaderField: "x-aux-pq-session") ?? "")
            var read = Wire.Reader(body)
            let ciphertext = try read.u8() == 1 ? try read.take(Wire.kemCiphertextBytes) : nil
            let requestID = try read.take(Wire.idBytes)
            let unstarted = instance.state.withLock { state in
                defer { state.unstarted = max(0, state.unstarted - 1) }
                return state.unstarted > 0
            }
            if unstarted {
                return (410, try bundle(Wire.unstarted(audience: audience, offerID: offerID, requestID: requestID)))
            }
            let keys = try instance.state.withLock { state -> Wire.SessionKeys in
                guard var session = state.sessions[offerID] else { throw Wire.Malformed() }
                if session.keys == nil, let ciphertext {
                    session.keys = Wire.session(secret: try session.kem.decapsulate(ciphertext), offer: session.offer, ciphertext: ciphertext)
                    state.sessions[offerID] = session
                }
                guard let keys = session.keys else { throw Wire.Malformed() }
                return keys
            }
            let request = try Self.open(Wire.messageKey(keys, requestID: requestID, .request), &read)
            instance.state.withLock { $0.inner.append(request) }
            let (status, headers, answer) = instance.app(request)
            let head = try Wire.ResponseHead(status: status, headers: headers.map { (name: $0.0, value: $0.1) }, length: answer.count).encoded()
            return (200, try Wire.sealMessage(Wire.messageKey(keys, requestID: requestID, .response), head: head, body: answer))
        default:
            return (404, Data())
        }
    }

    /// The request a sealed message carries.
    private static func open(_ key: Wire.MessageKey, _ read: inout Wire.Reader) throws -> Inner {
        var sequence: UInt32 = 0, body = Data(), headBytes = Data()
        while true {
            let kind = Wire.Kind(rawValue: try read.u8())!, length = Int(try read.u32())
            let plaintext = try Wire.openFrame(key, sequence: sequence, kind, try read.take(length))
            sequence += 1
            switch kind {
            case .head: headBytes = plaintext
            case .data: body.append(plaintext)
            case .end:
                var head = Wire.Reader(headBytes)
                _ = try head.take(Data("Aux service request head v1\0".utf8).count)
                let method = try head.text(), target = try head.text()
                let headers = try (0..<head.u16()).map { _ in (try head.text(), try head.text()) }
                return Inner(method: method, target: target, headers: Dictionary(uniqueKeysWithValues: headers), body: body)
            }
        }
    }
}
