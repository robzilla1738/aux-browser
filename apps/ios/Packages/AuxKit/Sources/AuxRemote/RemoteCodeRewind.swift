import Foundation

/// Whether a chat's files can go back to before a message: a repository chat has a checkpoint per turn, and the Mac
/// says why not when it can't (the agent still running, no checkpoint for that message).
public struct RemoteRewindPlan: Sendable, Equatable {
    public let available: Bool
    public let reason: String?

    public init(available: Bool, reason: String? = nil) {
        self.available = available
        self.reason = reason
    }

    init(json: JSONValue) {
        available = json["available"]?.bool ?? false
        reason = json["reason"]?.string.flatMap { $0.isEmpty ? nil : $0 }
    }
}

/// The files half of a rewind, as the Mac's own chat does it beside `chats.rewind` and `chats.undoRewind`.
public extension RemoteControl {
    /// Whether the chat's files can go back to before `messageID` (`code.rewindPlan`).
    func codeRewindPlan(_ session: String, toMessageID messageID: String, host: String) async throws -> RemoteRewindPlan {
        RemoteRewindPlan(json: try await call("code.rewindPlan", host: host,
                                             input: ["sessionId": .string(session), "messageId": .string(messageID)]))
    }

    /// Puts the chat's files back to before `messageID` (`code.rewind`). The command ID makes a repeat of the same
    /// request one rewind.
    func codeRewind(_ session: String, toMessageID messageID: String, commandID: UUID = UUID(), host: String) async throws {
        _ = try await call("code.rewind", host: host, input: [
            "sessionId": .string(session), "messageId": .string(messageID), "commandId": .string(commandID.uuidString.lowercased()),
        ])
    }

    /// Gives the files back as they were before the last rewind (`code.undoRewind`).
    func codeUndoRewind(_ session: String, commandID: UUID = UUID(), host: String) async throws {
        _ = try await call("code.undoRewind", host: host,
                           input: ["sessionId": .string(session), "commandId": .string(commandID.uuidString.lowercased())])
    }
}
