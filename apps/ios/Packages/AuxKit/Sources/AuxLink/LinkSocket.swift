import Foundation
import Network
import Synchronization

/// Resumes something exactly once, whichever callback gets there first.
final class LinkOnce: Sendable {
    private let claimed = Mutex(false)

    func claim() -> Bool {
        claimed.withLock { taken in
            defer { taken = true }
            return !taken
        }
    }

    var isClaimed: Bool { claimed.withLock { $0 } }
}

/// A plain TCP byte stream over `NWConnection`.
final class LinkSocket: Sendable {
    let connection: NWConnection
    private let queue = DispatchQueue(label: "aux.link.socket")

    init(endpoint: NWEndpoint) {
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        tcp.enableKeepalive = true
        tcp.keepaliveIdle = 15
        connection = NWConnection(to: endpoint, using: NWParameters(tls: nil, tcp: tcp))
    }

    /// Wraps a connection an `NWListener` accepted, as the Mac role in tests does.
    init(accepted connection: NWConnection) {
        self.connection = connection
    }

    /// Waits for `.ready`. A `.waiting` state (refused, no route, no permission) counts as failure so the caller can try the next host.
    func start(timeout: TimeInterval) async throws {
        let once = LinkOnce()
        let connection = connection
        do {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                let finish: @Sendable (Error?) -> Void = { error in
                    guard once.claim() else { return }
                    if let error { continuation.resume(throwing: error) } else { continuation.resume() }
                }
                connection.stateUpdateHandler = { state in
                    switch state {
                    case .ready: finish(nil)
                    case .waiting(let error), .failed(let error): finish(error)
                    case .cancelled: finish(LinkError.notConnected)
                    default: break
                    }
                }
                connection.start(queue: queue)
                queue.asyncAfter(deadline: .now() + timeout) { finish(LinkError.timedOut) }
            }
        } catch {
            connection.cancel()
            throw error
        }
    }

    /// Queues bytes in call order; a failed send cancels the connection, which surfaces on the next receive.
    func send(_ data: Data) {
        connection.send(content: data, completion: .contentProcessed { [connection] error in
            if error != nil { connection.cancel() }
        })
    }

    func receive() async throws -> Data {
        try await withCheckedThrowingContinuation { continuation in
            connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { data, _, _, error in
                if let data, !data.isEmpty {
                    continuation.resume(returning: data)
                } else {
                    continuation.resume(throwing: error ?? LinkProtocolError.closed)
                }
            }
        }
    }

    func cancel() {
        connection.cancel()
    }
}

enum LinkDiscovery {
    /// Browses `_aux-link._tcp` for the service whose TXT `id` matches, giving up after `timeout`.
    static func find(macID: String, timeout: TimeInterval) async -> (name: String, endpoint: NWEndpoint)? {
        let browser = NWBrowser(for: .bonjourWithTXTRecord(type: LinkProtocol.serviceType, domain: nil), using: .tcp)
        let queue = DispatchQueue(label: "aux.link.browser")
        let once = LinkOnce()
        return await withCheckedContinuation { continuation in
            let finish: @Sendable ((name: String, endpoint: NWEndpoint)?) -> Void = { found in
                guard once.claim() else { return }
                browser.cancel()
                continuation.resume(returning: found)
            }
            browser.browseResultsChangedHandler = { results, _ in
                for result in results {
                    guard case .bonjour(let txt) = result.metadata, txt["id"] == macID,
                          case .service(let name, _, _, _) = result.endpoint else { continue }
                    finish((name, result.endpoint))
                    return
                }
            }
            browser.stateUpdateHandler = { state in
                switch state {
                case .failed, .waiting, .cancelled: finish(nil)
                default: break
                }
            }
            browser.start(queue: queue)
            queue.asyncAfter(deadline: .now() + timeout) { finish(nil) }
        }
    }
}
