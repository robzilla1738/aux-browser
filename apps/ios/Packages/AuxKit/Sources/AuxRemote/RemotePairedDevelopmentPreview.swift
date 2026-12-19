import Foundation

/// A Mac-issued target for one registered HTTP development server in a specific chat.
public struct RemotePairedDevelopmentPreview: Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let localURL: URL
    public let readyURL: URL?
    public let readyAt: Date?
    fileprivate let openPath: String

    init?(json: JSONValue) {
        guard let id = json["id"]?.string, id.utf8.count == 32,
              id.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
              let title = json["title"]?.string, !title.isEmpty,
              let local = json["localURL"]?.string.flatMap({ URLComponents(string: $0) }),
              local.scheme?.lowercased() == "http", let localURL = local.url,
              RemoteDevelopmentPreview.isLoopbackLink(localURL), RemoteDevelopmentPreview.hasOriginOnly(local),
              let openPath = json["openPath"]?.string else { return nil }
        self.id = id
        self.title = String(title.prefix(128))
        self.localURL = localURL
        self.openPath = openPath
        readyURL = json["readyURL"]?.string.flatMap(URL.init(string:)).flatMap {
            RemoteDevelopmentPreview.sameLocalService($0, localURL) ? $0 : nil
        }
        readyAt = json["readyAt"]?.date
    }

    public func belongs(to session: String) -> Bool {
        !session.isEmpty && session.utf8.allSatisfy({
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
        }) && openPath == "/sessions/\(session)/previews/\(id)"
    }

    public func matches(_ url: URL) -> Bool {
        RemoteDevelopmentPreview.sameLocalService(url, localURL)
    }

    /// A fresh, browser-local origin keeps project websites isolated even when they use the same path or port.
    public func destination(for url: URL, origin: UUID) -> URL? {
        guard matches(url), var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        parts.scheme = "http"
        parts.host = "p-\(origin.uuidString.lowercased()).preview.localhost"
        parts.port = nil
        return parts.url
    }

    #if DEBUG
    public static func demo(session: String) -> Self? {
        let id = String(repeating: "a", count: 32)
        return Self(json: [
            "id": .string(id), "title": "Checkout Preview", "localURL": "http://localhost:5173",
            "openPath": .string("/sessions/\(session)/previews/\(id)"), "readyURL": "http://localhost:5173/checkout",
        ])
    }
    #endif
}

public extension RemoteControl {
    func previewTransport(_ preview: RemotePairedDevelopmentPreview, in session: String, host: String,
                          account: String, multiplexed: Bool) throws -> RemotePreviewTransport {
        guard self.account == account, preview.belongs(to: session) else { throw RemoteSealError.authentication }
        let id = UUID()
        let connect: (@Sendable () async throws -> RemoteSealedConnection)? = if multiplexed {
            { [weak self] in
                guard let self else { throw CancellationError() }
                return try await self.openPreviewPeer(host: host, account: account)
            }
        } else { nil }
        let transport = RemotePreviewTransport(path: preview.openPath, legacyOpen: { [weak self] in
            guard let self, await self.account == account else { throw CancellationError() }
            return try await self.previewStream(preview, in: session, host: host)
        }, connect: connect, onClose: { [weak self] in await self?.forgetPreviewTransport(id) })
        previewTransports[id] = (host, transport)
        return transport
    }

    private func openPreviewPeer(host: String, account: String) async throws -> RemoteSealedConnection {
        guard self.account == account else { throw CancellationError() }
        guard let connection = try await privateConnection(host: host, directOnly: true) else { throw RemoteError.pairingRequired }
        return connection
    }

    private func forgetPreviewTransport(_ id: UUID) { previewTransports[id] = nil }

    func previewStream(_ preview: RemotePairedDevelopmentPreview, in session: String, host: String) async throws -> any PreviewByteStream {
        guard preview.belongs(to: session) else { throw RemoteSealError.authentication }
        let epoch = channelEpoch(for: host)
        guard let socket = try await privateSocket(host: host, path: preview.openPath, directOnly: true) else {
            throw RemoteError.pairingRequired
        }
        do {
            try Task.checkCancellation()
            guard channelEpoch(for: host) == epoch else { throw CancellationError() }
            let channel = try await RemotePreviewByteStream.connect(socket)
            guard channelEpoch(for: host) == epoch else { throw CancellationError() }
            return channel
        } catch {
            socket.close()
            throw error
        }
    }
}

/// A push carries opaque IDs. The selected account's sealed Mac supplies the actual route after a tap.
public struct RemotePreviewNotice: Sendable, Equatable {
    public let registration: UUID
    public let id: UUID

    public init?(info: [String: String]) {
        guard let registration = info["registrationId"].flatMap(UUID.init(uuidString:)),
              let id = info["noticeId"].flatMap(UUID.init(uuidString:)) else { return nil }
        self.registration = registration
        self.id = id
    }

    var targetRequest: JSONValue {
        ["action": "open", "registrationId": .string(registration.uuidString.lowercased()),
         "noticeId": .string(id.uuidString.lowercased())]
    }

    public struct Target: Sendable, Equatable {
        public let session: String
        public let project: String
        public let preview: RemotePairedDevelopmentPreview

        init?(json: JSONValue) {
            guard json["available"]?.bool == true,
                  let session = json["sessionId"]?.text, let project = json["projectId"]?.text,
                  let value = json["preview"], let preview = RemotePairedDevelopmentPreview(json: value),
                  preview.belongs(to: session), preview.readyURL != nil else { return nil }
            self.session = session
            self.project = project
            self.preview = preview
        }
    }
}
