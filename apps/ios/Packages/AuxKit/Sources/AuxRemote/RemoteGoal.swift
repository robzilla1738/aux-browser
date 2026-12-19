import Foundation

/// A goal lives in the chat's tool state on the Mac. Only goals from older Macs have a round limit.
public struct RemoteGoal: Sendable, Identifiable, Equatable {
    public enum Status: String, Sendable { case active, paused, blocked, done }

    public let id: String
    public let objective: String
    public let status: Status
    public let round: Int
    public let maxRounds: Int?
    private let phase: String?
    private let cause: String?
    private let reason: String?

    init?(json: JSONValue?) {
        guard let json, let id = json["id"]?.text, let objective = json["objective"]?.text,
              let status = json["status"]?.string.flatMap(Status.init(rawValue:)),
              let number = json["round"]?.double, let round = Int(exactly: number) else { return nil }
        if let limit = json["maxRounds"] {
            guard let number = limit.double, let maximum = Int(exactly: number) else { return nil }
            maxRounds = maximum
        } else {
            maxRounds = nil
        }
        self.id = id
        self.objective = objective
        self.status = status
        self.round = round
        phase = json["phase"]?.text
        cause = json["cause"]?.text
        reason = json["reason"]?.text
    }

    public var state: String {
        switch status {
        case .active: phase == "checking" ? "Checking" : "Working"
        case .paused: "Paused"
        case .blocked: "Blocked"
        case .done: "Done"
        }
    }

    public var detail: String? {
        if phase == "waiting" { return "Waiting for background work" }
        func explaining(_ text: String) -> String { reason.map { "\(text) · \($0)" } ?? text }
        return switch cause {
        case "user": "Paused by you"
        case "stopped": "Stopped by you"
        case "rounds": maxRounds.map { "Reached the limit of \($0) rounds" } ?? "Paused"
        case "stalled": explaining("Not making progress")
        case "restarted": "Aux restarted while it worked"
        case "failed": explaining("The turn failed")
        case "limit": "Usage limit reached"
        case "unusable": "The check gave no usable answer"
        case "check-failed": explaining("The check failed")
        case "idle": "Nothing ran for 30 minutes"
        case "budget": "Codex used the goal’s token budget"
        case "ended": "Codex stopped before it was met"
        default: reason
        }
    }
}

public enum RemoteGoalCommand: Sendable, Equatable {
    case show, set(String), pause, resume, clear

    public init?(draft: String) {
        let parts = draft.trimmingCharacters(in: .whitespacesAndNewlines).split(maxSplits: 1, whereSeparator: \.isWhitespace)
        guard parts.first?.lowercased() == "/goal" else { return nil }
        let rest = parts.dropFirst().first?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self = switch rest.lowercased() {
        case "": .show
        case "pause": .pause
        case "resume": .resume
        case "clear": .clear
        default: .set(rest)
        }
    }

    public var objective: String? {
        if case .set(let text) = self { text } else { nil }
    }

    /// Only a new goal carries its draft's context or files. The Mac supplies the kickoff message itself.
    func input(session: String, context: String?, attachments: [RemoteAttachment]) -> JSONValue? {
        var input: [String: JSONValue] = ["sessionId": .string(session)]
        switch self {
        case .show: return nil
        case .set(let text):
            input["action"] = "set"
            input["objective"] = .string(text)
            if let context = context ?? (attachments.isEmpty ? nil : text) {
                input["message"] = RemoteMessage.prompt(context, attachments: attachments)
            }
        case .pause: input["action"] = "pause"
        case .resume: input["action"] = "resume"
        case .clear: input["action"] = "clear"
        }
        return .object(input)
    }
}

extension RemoteControl {
    public func goal(_ command: RemoteGoalCommand, in session: String, host: String, context: String? = nil,
                     attachments: [RemoteAttachment] = []) async throws -> RemoteSession {
        guard let input = command.input(session: session, context: context, attachments: attachments) else {
            return try await self.session(session, host: host)
        }
        let result = try await call("sessions.goal", host: host, input: input, requiring: .chatGoals)
        guard let record = RemoteSession(json: result), record.id == session, record.knowsToolState else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac didn’t return the current goal for this chat.")
        }
        return record
    }
}
