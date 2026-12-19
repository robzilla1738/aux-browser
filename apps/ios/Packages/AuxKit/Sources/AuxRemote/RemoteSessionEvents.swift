import Foundation

/// The Mac's event bus is a change hint; `sessions.list` remains the list authority.
public enum RemoteSessionEvent: Sendable, Equatable {
    case ready
    /// The list may have changed in a way only `sessions.list` shows.
    case changed
    case widgetsChanged
    /// A chat the list holds, as the Mac stores it now (`session:updated`). Most of these only move its update time,
    /// once for every message a run writes, so they're folded into the row rather than read as a new list. The
    /// transcript's revision moves when the Mac rewinds or clears it, which changes the reply the row shows.
    case updated(RemoteSession, transcriptRevision: Int)
    /// A sub-agent's chat as the Mac stores it now. The list leaves these out; the chat that started one shows its
    /// progress from them, so it needn't ask the Mac while the feed is live.
    case child(RemoteSession)
    /// A chat the Mac permanently deleted (`session:deleted`).
    case deleted(String)
    /// Live step-by-step progress of a compiled Playbook running on the Mac (`session:playbook-run`).
    case playbookRun(RemotePlaybookRunProgress)
    /// Live update to an interactive Canvas artifact inside a chat (`session:canvas-updated`).
    case canvasUpdated(RemoteCanvasUpdatedEvent)
    case error(String)

    public init?(text: String) {
        guard let json = try? RemoteJSON.decoder.decode(JSONValue.self, from: Data(text.utf8)) else { return nil }
        switch json["op"]?.string {
        case "ready": self = .ready
        case "event" where json["name"]?.string == "widgets:changed": self = .widgetsChanged
        case "event" where json["name"]?.string == "session:updated":
            guard let record = json["data"]?["session"], let session = RemoteSession(json: record) else { self = .changed; return }
            // The list leaves out sub-agents, routine runs and ephemeral chats (stores/sessions.mjs `filters`).
            if record["routineId"]?.text != nil { return nil }
            if session.parentID != nil { self = .child(session); return }
            if session.ephemeral { return nil }
            self = session.archivedAt == nil ? .updated(session, transcriptRevision: record["transcriptRevision"]?.int ?? 0) : .changed
        case "event" where json["name"]?.string == "session:deleted":
            if let id = json["data"]?["sessionId"]?.text, !id.isEmpty { self = .deleted(id) } else { self = .changed }
        case "event" where json["name"]?.string == "session:playbook-run":
            guard let data = json["data"], let progress = RemotePlaybookRunProgress(json: data) else { return nil }
            self = .playbookRun(progress)
        case "event" where json["name"]?.string == "session:canvas-updated":
            guard let data = json["data"], let event = RemoteCanvasUpdatedEvent(json: data) else { return nil }
            self = .canvasUpdated(event)
        case "event" where json["name"]?.string?.hasPrefix("session:") == true: self = .changed
        case "error": self = .error(json["message"]?.text ?? "Your Mac couldn't send chat updates.")
        default: return nil
        }
    }
}

extension RemoteSessionEvent {
    static func isPing(_ text: String) -> Bool {
        (try? RemoteJSON.decoder.decode(JSONValue.self, from: Data(text.utf8)))?["op"]?.string == "ping"
    }
}

public final class RemoteSessionEvents: Sendable {
    private let transport: SilenceLimitedSocket

    public convenience init(transport: any RemoteSocketTransport) {
        self.init(transport: transport, silenceLimit: SilenceLimitedSocket.limit)
    }

    init(transport: any RemoteSocketTransport, silenceLimit: Duration) {
        self.transport = SilenceLimitedSocket(transport, limit: silenceLimit)
    }

    public var events: AsyncThrowingStream<RemoteSessionEvent, any Error> {
        let transport = transport
        return AsyncThrowingStream { continuation in
            let reader = Task {
                do {
                    while !Task.isCancelled {
                        let text = try await transport.receive()
                        if let event = RemoteSessionEvent(text: text) { continuation.yield(event) }
                        else if RemoteSessionEvent.isPing(text) { transport.arm() }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: Task.isCancelled ? CancellationError() : error)
                }
            }
            continuation.onTermination = { _ in
                reader.cancel()
                transport.close()
            }
        }
    }

    public func close() { transport.close() }
}
