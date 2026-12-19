import CoreGraphics
import Foundation

/// What a Mac chat's agent is driving, as a small picture: the browser page it works in, or the Mac window Computer Use
/// holds (`chats.liveView`, on a Mac that has it). A picture comes only when it's newer than the one the phone has; `image`
/// is nil otherwise, and `merged(into:)` keeps the last one.
public struct RemoteLiveView: Sendable, Equatable {
    public enum Kind: String, Sendable { case browser, mac }

    public var kind: Kind
    /// The agent is still working there: the chat runs, and for the Mac, Computer Use still holds the window.
    public var live: Bool
    /// The picture's number on the Mac; a later picture has a larger one.
    public var at: Int
    public var title: String?
    /// The page's address (browser).
    public var url: String?
    /// The app's name (Mac).
    public var app: String?
    /// What the Mac still needs before it can show the window, such as `screen-recording`.
    public var needs: String?
    public var image: Data?
    public var width: Int?
    public var height: Int?
    /// How far a Mac window's rounded corner reaches into the picture, in its pixels.
    public var corner: Int?
    /// The phone can drive this Mac window (`chats.liveControl`), and does now.
    public var controllable: Bool
    public var controlled: Bool

    public init(kind: Kind, live: Bool, at: Int, title: String? = nil, url: String? = nil, app: String? = nil, needs: String? = nil,
                image: Data? = nil, width: Int? = nil, height: Int? = nil, corner: Int? = nil, controllable: Bool = false, controlled: Bool = false) {
        self.kind = kind; self.live = live; self.at = at; self.title = title; self.url = url; self.app = app; self.needs = needs
        self.image = image; self.width = width; self.height = height; self.corner = corner
        self.controllable = controllable; self.controlled = controlled
    }

    public init?(json: JSONValue) {
        guard let kind = json["kind"]?.string.flatMap(Kind.init(rawValue:)) else { return nil }
        self.init(kind: kind, live: json["live"]?.bool ?? false, at: json["at"]?.int ?? 0, title: json["title"]?.string, url: json["url"]?.string,
                  app: json["app"]?.string, needs: json["needs"]?.string, image: json["image"]?.string.flatMap(Self.decode(dataURL:)),
                  width: json["width"]?.int, height: json["height"]?.int, corner: json["corner"]?.int,
                  controllable: kind == .mac && json["controllable"]?.bool == true, controlled: kind == .mac && json["controlled"]?.bool == true)
    }

    /// `data:<type>;base64,<data>`'s bytes.
    static func decode(dataURL: String) -> Data? {
        guard dataURL.hasPrefix("data:"), let comma = dataURL.firstIndex(of: ",") else { return nil }
        return Data(base64Encoded: String(dataURL[dataURL.index(after: comma)...]))
    }

    /// This answer with the picture in hand kept when it sent none of its own, as long as it's still the same thing.
    public func merged(into shown: RemoteLiveView?) -> RemoteLiveView {
        guard image == nil, let shown, shown.kind == kind, shown.image != nil else { return self }
        var next = self
        next.image = shown.image; next.width = shown.width; next.height = shown.height; next.corner = shown.corner
        next.at = max(at, shown.at)
        return next
    }

    /// "example.com" for a page; the app for a Mac window.
    public var place: String? {
        switch kind {
        case .browser: url.flatMap { URL(string: $0)?.host() }.map { $0.hasPrefix("www.") ? String($0.dropFirst(4)) : $0 } ?? title
        case .mac: app
        }
    }
}

/// One thing the phone does in the Mac window its live view shows (`chats.liveControl`). Places are fractions of the
/// picture: 0 to 1 across from its left, 0 to 1 down from its top.
public enum RemoteLiveInput: Sendable, Equatable {
    case click(CGPoint), doubleClick(CGPoint), rightClick(CGPoint)
    /// Pressed at the first place, carried through the rest, released at the last.
    case drag([CGPoint])
    /// At a place, by fractions of the picture's width and height; positive shows what is further right and down.
    case scroll(CGPoint, dx: Double, dy: Double)
    case text(String)
    /// Keys and chords as the Mac names them: `return`, `delete`, `up`, `cmd+a`.
    case keys([String])

    /// The original Mac receiver uses JavaScript string length, measured in UTF-16 code units.
    public static let textLimit = 2_000

    public static func textChunks(_ text: String) -> [String] {
        guard !text.isEmpty else { return [] }
        if text.utf16.count <= textLimit { return [text] }
        var chunks: [String] = []
        var chunk = ""
        var length = 0
        func append(_ part: String, length partLength: Int) {
            if length + partLength > textLimit {
                chunks.append(chunk)
                chunk = ""
                length = 0
            }
            chunk += part
            length += partLength
        }
        for character in text {
            let part = String(character)
            let size = part.utf16.count
            if size <= textLimit {
                append(part, length: size)
            } else {
                // An unusually long combining sequence cannot fit in a single input. Keep every scalar intact.
                for scalar in part.unicodeScalars { append(String(scalar), length: scalar.utf16.count) }
            }
        }
        if !chunk.isEmpty { chunks.append(chunk) }
        return chunks
    }

    var fields: [String: JSONValue] {
        func spot(_ point: CGPoint) -> JSONValue { .array([.number(Double(min(max(point.x, 0), 1))), .number(Double(min(max(point.y, 0), 1)))]) }
        switch self {
        case .click(let at): return ["kind": "click", "points": .array([spot(at)])]
        case .doubleClick(let at): return ["kind": "doubleClick", "points": .array([spot(at)])]
        case .rightClick(let at): return ["kind": "rightClick", "points": .array([spot(at)])]
        case .drag(let path): return ["kind": "drag", "points": .array(path.prefix(400).map(spot))]
        case .scroll(let at, let dx, let dy):
            return ["kind": "scroll", "points": .array([spot(at)]), "dx": .number(min(max(dx, -10), 10)), "dy": .number(min(max(dy, -10), 10))]
        case .text(let text): return ["text": .string(text)]
        case .keys(let keys): return ["keys": .array(keys.prefix(8).map(JSONValue.string))]
        }
    }
}

/// What the Mac said to a take or an input: done, or why not (`code`: `released`, `resized`, `gone`, `not-allowed`,
/// `credential-field`, …) with a sentence for the person.
public struct RemoteLiveControlResult: Sendable, Equatable {
    public var ok: Bool
    public var code: String?
    public var message: String?
    /// Another app's window was over the place on the Mac, and some apps don't take input there.
    public var covered: Bool

    public init(ok: Bool, code: String? = nil, message: String? = nil, covered: Bool = false) {
        self.ok = ok; self.code = code; self.message = message; self.covered = covered
    }

    public init(json: JSONValue) {
        self.init(ok: json["ok"]?.bool == true, code: json["code"]?.string, message: json["message"]?.string, covered: json["covered"]?.bool == true)
    }
}

public extension RemoteControl {
    /// How often a live view is asked for: quickest while the phone drives the window, quickly while the agent works
    /// there, rarely otherwise.
    static let liveViewInterval: Duration = .milliseconds(450), liveViewIdleInterval: Duration = .seconds(3), liveControlInterval: Duration = .milliseconds(100)
    private static let sharedRelayPollInterval: Duration = .seconds(1)

    /// Takes the Mac window the chat's live view shows for this phone, or says it still has it; the chat's agent waits
    /// meanwhile. Said again every few seconds while the person drives it, or the Mac gives it back.
    func takeLiveControl(of session: String, host: String) async throws -> RemoteLiveControlResult {
        RemoteLiveControlResult(json: try await call("chats.liveControl", host: host, input: ["sessionId": .string(session), "action": "take"]))
    }

    /// Says the phone still drives the window. A Mac that already let it go answers `released` and takes nothing again.
    func renewLiveControl(of session: String, host: String) async throws -> RemoteLiveControlResult {
        RemoteLiveControlResult(json: try await call("chats.liveControl", host: host, input: ["sessionId": .string(session), "action": "renew"]))
    }

    /// One tap, drag, scroll or typing in that window. `aspect` is the picture's width over its height, so a tap aimed at
    /// a window that has since changed shape is not sent.
    func sendLiveInput(_ input: RemoteLiveInput, aspect: Double?, of session: String, host: String) async throws -> RemoteLiveControlResult {
        let inputs: [RemoteLiveInput]
        if case .text(let text) = input {
            inputs = RemoteLiveInput.textChunks(text).map { .text($0) }
            if inputs.isEmpty { return RemoteLiveControlResult(ok: false, message: "There is no text to type.") }
        } else {
            inputs = [input]
        }
        var covered = false
        for part in inputs {
            var fields = part.fields
            fields["sessionId"] = .string(session)
            fields["action"] = "input"
            if let aspect, aspect.isFinite, aspect > 0 { fields["aspect"] = .number(aspect) }
            let result = RemoteLiveControlResult(json: try await call("chats.liveControl", host: host, input: .object(fields)))
            if !result.ok { return result }
            covered = covered || result.covered
        }
        return RemoteLiveControlResult(ok: true, covered: covered)
    }

    /// Gives the window back to the chat's agent.
    func handBackLiveControl(of session: String, host: String) async throws {
        _ = try await call("chats.liveControl", host: host, input: ["sessionId": .string(session), "action": "handBack"])
    }

    /// The chat's live view now, or nil when its agent is driving nothing. `since` is the picture the phone has.
    func liveView(of session: String, host: String, since: Int = 0, prefer: RemoteLiveView.Kind? = nil) async throws -> RemoteLiveView? {
        var input: [String: JSONValue] = ["sessionId": .string(session), "since": .number(Double(since))]
        if let prefer { input["prefer"] = .string(prefer.rawValue) }
        let result = try await call("chats.liveView", host: host, input: .object(input))
        return RemoteLiveView(json: result)
    }

    /// The chat's live view as it changes, each with the latest picture, while the caller listens. `prefer` is read
    /// before each ask (what the transcript shows the agent using now); `driving`, whether the person is driving it. It ends when the Mac can't give one (an older Mac
    /// refuses the call) or the listener goes; a read that fails otherwise is asked again at the idle pace.
    nonisolated func liveViews(of session: String, host: String, prefer: @escaping @Sendable () async -> RemoteLiveView.Kind?,
                               supportsStream: Bool = false,
                               driving: @escaping @Sendable () async -> Bool = { false }) -> AsyncStream<RemoteLiveView?> {
        AsyncStream(bufferingPolicy: .bufferingNewest(1)) { continuation in
            let task = Task {
                var shown: RemoteLiveView?
                var lastPreference: RemoteLiveView.Kind?
                var stream: (any RemoteSocketTransport)?
                var nextStreamAttempt = ContinuousClock.now
                defer { stream?.close(); continuation.finish() }
                while !Task.isCancelled {
                    var wait = Self.liveViewIdleInterval
                    do {
                        if supportsStream, stream == nil, ContinuousClock.now >= nextStreamAttempt {
                            nextStreamAttempt = .now + .seconds(30)
                            stream = try await self.openLiveViewStream(host: host, session: session)
                        }
                        let kind = await prefer()
                        // Browser and Mac frame numbers are independent. A source switch or a reply without a picture
                        // needs a full frame even when its counter is behind the previous source's.
                        let since = kind == lastPreference && shown?.image != nil ? shown?.at ?? 0 : 0
                        let frame: RemoteLiveView?
                        if let stream {
                            frame = try await Self.streamFrame(over: stream, since: since, prefer: kind)
                        } else {
                            frame = try await self.liveView(of: session, host: host, since: since, prefer: kind)
                        }
                        let next = frame.map { $0.merged(into: shown) }
                        lastPreference = kind
                        if next != shown { continuation.yield(next) }
                        shown = next
                        let driven = await driving()
                        if driven || next?.controlled == true { wait = Self.liveControlInterval } else if next?.live == true { wait = Self.liveViewInterval }
                        if stream == nil, await self.rpcChannels[host]?.route != .privateNetwork {
                            wait = max(wait, Self.sharedRelayPollInterval)
                        }
                    } catch is CancellationError {
                        break
                    } catch let error as RemoteError where error.code == "FORBIDDEN" || error.code == "NOT_FOUND" || error.isPairingRequired || error.isSignedOut {
                        break
                    } catch where RemoteControl.needsPairing(error) {
                        break
                    } catch {
                        if let broken = stream {
                            broken.close()
                            stream = nil
                            nextStreamAttempt = .now + .seconds(30)
                        }
                    }
                    try? await Task.sleep(for: wait)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private func openLiveViewStream(host: String, session: String) async throws -> (any RemoteSocketTransport)? {
        let unescaped = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
        guard let segment = session.addingPercentEncoding(withAllowedCharacters: unescaped) else { return nil }
        return try await privateSocket(host: host, path: "/sessions/\(segment)/live-view").map { watching($0, host: host) }
    }

    static func streamFrame(over stream: any RemoteSocketTransport, since: Int, prefer: RemoteLiveView.Kind?,
                            timeout: Duration = .seconds(5)) async throws -> RemoteLiveView? {
        var request: [String: JSONValue] = ["since": .number(Double(since))]
        if let prefer { request["prefer"] = .string(prefer.rawValue) }
        let text = String(decoding: try RemoteJSON.encoder.encode(JSONValue.object(request)), as: UTF8.self)
        return try await withThrowingTaskGroup(of: RemoteLiveView?.self) { group in
            group.addTask {
                try await withTaskCancellationHandler {
                    try Task.checkCancellation()
                    try await stream.send(text)
                    let response = try await stream.receive()
                    let reply = try RemoteJSON.decoder.decode(JSONValue.self, from: Data(response.utf8))
                    if let error = reply["error"], let message = error["message"]?.string {
                        throw RemoteError(code: error["code"]?.string, message: message)
                    }
                    return reply["result"].flatMap(RemoteLiveView.init(json:))
                } onCancel: { stream.close() }
            }
            group.addTask {
                try await Task.sleep(for: timeout)
                throw RemoteError(code: "HOST_RPC_TIMEOUT", message: "Your Mac stopped sending live pictures.")
            }
            defer { group.cancelAll() }
            return try await group.next() ?? nil
        }
    }
}
