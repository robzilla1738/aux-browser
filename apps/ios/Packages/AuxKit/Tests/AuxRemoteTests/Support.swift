import Foundation
import Synchronization
@testable import AuxRemote

/// A fake Aux API and relay. Each test gets its own hosts, so tests run in parallel.
final class FakeServer: URLProtocol, @unchecked Sendable {
    struct Reply: Sendable {
        var status = 200
        var body: JSONValue
    }

    struct Request: Sendable {
        var method: String
        var path: String
        var query: String?
        var authorization: String?
        var body: JSONValue
    }

    typealias Handler = @Sendable (Request) -> Reply

    private static let handlers = Mutex<[String: Handler]>([:])
    private static let log = Mutex<[String: [Request]]>([:])

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url, let host = url.host(), let handler = Self.handlers.withLock({ $0[host] }) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        let data = request.httpBody ?? Self.read(request.httpBodyStream)
        let body = data.isEmpty ? JSONValue.null : (try? JSONDecoder().decode(JSONValue.self, from: data)) ?? .null
        let captured = Request(method: request.httpMethod ?? "GET", path: url.path(), query: url.query(), authorization: request.value(forHTTPHeaderField: "Authorization"), body: body)
        Self.log.withLock { $0[host, default: []].append(captured) }
        let reply = handler(captured)
        let response = HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: "HTTP/1.1", headerFields: ["content-type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: (try? JSONEncoder().encode(reply.body)) ?? Data())
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}

    private static func read(_ stream: InputStream?) -> Data {
        guard let stream else { return Data() }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            guard count > 0 else { break }
            data.append(buffer, count: count)
        }
        return data
    }

    /// A client wired to a fresh fake, with sleeps recorded instead of waited (unless a custom `sleep` is supplied).
    static func make(credentials: RemoteCredentials? = nil, pairStore: RemotePairStore = RemotePairStore(),
                     sleep: (@Sendable (Duration) async throws -> Void)? = nil,
                     handler: @escaping Handler) -> Harness {
        let id = UUID().uuidString.lowercased()
        let api = "api-\(id).test", relay = "relay-\(id).test"
        handlers.withLock {
            $0[api] = handler
            $0[relay] = handler
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [FakeServer.self]
        let store = MemoryRemoteCredentialStore(credentials)
        let sleeps = Sleeps()
        let client = RemoteControl(
            endpoints: RemoteEndpoints(api: URL(string: "https://\(api)")!, relay: URL(string: "https://\(relay)")!),
            store: store,
            pairStore: pairStore,
            session: URLSession(configuration: configuration),
            sleep: { duration in
                sleeps.record(duration)
                if let sleep { try await sleep(duration) }
            }
        )
        return Harness(client: client, store: store, api: api, relay: relay, sleeps: sleeps)
    }

    struct Harness: Sendable {
        let client: RemoteControl
        let store: MemoryRemoteCredentialStore
        let api: String
        let relay: String
        let sleeps: Sleeps

        var requests: [Request] {
            FakeServer.log.withLock { ($0[api] ?? []) + ($0[relay] ?? []) }
        }

        func requests(to path: String) -> [Request] { requests.filter { $0.path == path } }
    }
}

final class Sleeps: Sendable {
    private let value = Mutex<[Duration]>([])
    func record(_ duration: Duration) { value.withLock { $0.append(duration) } }
    var all: [Duration] { value.withLock { $0 } }
}

/// Counts calls so a handler can answer differently each time.
final class Counter: Sendable {
    private let value = Mutex([String: Int]())
    func next(_ key: String) -> Int { value.withLock { $0[key, default: 0] += 1; return $0[key]! } }
}

func signedIn(expiresIn: TimeInterval = 3600, access: String = "access-1", refresh: String = "refresh-1") -> RemoteCredentials {
    RemoteCredentials(user: RemoteUser(id: "u1", email: "taylor@example.com"), accessToken: access, refreshToken: refresh, expiresAt: .now + expiresIn)
}

func json(_ text: String) -> JSONValue {
    try! JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))
}

/// A scripted socket: frames to hand out, and what the phone sent.
final class FakeSocket: RemoteSocketTransport {
    private let inbox: Mutex<[String]>
    private let outbox = Mutex<[String]>([])
    private let closed = Mutex(false)
    private let reply: Mutex<[String]?>

    init(_ frames: [String], afterFirstSend: [String]? = nil) {
        inbox = Mutex(frames)
        reply = Mutex(afterFirstSend)
    }

    func receive() async throws -> String {
        while true {
            if closed.withLock({ $0 }) { throw URLError(.networkConnectionLost) }
            if let next = inbox.withLock({ $0.isEmpty ? nil : $0.removeFirst() }) { return next }
            try await Task.sleep(for: .milliseconds(5))
            if reply.withLock({ $0 == nil }), inbox.withLock({ $0.isEmpty }) { throw URLError(.networkConnectionLost) }
        }
    }

    func send(_ text: String) async throws {
        outbox.withLock { $0.append(text) }
        reply.withLock { frames in
            if let framesToSend = frames { inbox.withLock { $0 += framesToSend } }
            frames = nil
        }
    }
    func close() { closed.withLock { $0 = true } }
    var sent: [JSONValue] { outbox.withLock { $0 }.map(json) }
}

/// Post-quantum custody kept in memory, for one test's phone.
final class MemoryPqItems: RemotePqItemStore, @unchecked Sendable {
    private let values = Mutex([String: Data]())
    var accounts: [String] { values.withLock { Array($0.keys) } }
    func read(_ account: String) -> Data? { values.withLock { $0[account] } }
    func add(_ data: Data, account: String) -> Bool {
        values.withLock { entries in
            guard entries[account] == nil else { return false }
            entries[account] = data
            return true
        }
    }
}

extension RemotePqPhoneCustody {
    static func memory() -> Self { Self(store: MemoryPqItems()) }
}
