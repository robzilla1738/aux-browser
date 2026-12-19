import AuxCore
import Foundation

enum LinkJSON {
    static func encoder() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        encoder.dateEncodingStrategy = .iso8601
        return encoder
    }

    /// Dates are ISO-8601, with or without fractional seconds.
    static func decoder() -> JSONDecoder {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let container = try decoder.singleValueContainer()
            let text = try container.decode(String.self)
            if let date = try? Date(text, strategy: .iso8601) { return date }
            if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(text) { return date }
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Expected an ISO-8601 date, got \(text)")
        }
        return decoder
    }
}

struct RequestEnvelope<Params: Encodable>: Encodable {
    let id: Int
    let method: String
    let params: Params
}

/// Enough of any incoming message to route it.
struct IncomingHeader: Decodable {
    let id: Int?
    let method: String?
    let event: String?
    let error: RemoteErrorBody?
}

struct RemoteErrorBody: Codable, Sendable {
    let code: String
    let message: String
}

struct ResultEnvelope<Result: Decodable>: Decodable {
    let result: Result
}

struct EventEnvelope<Payload: Decodable>: Decodable {
    let data: Payload
}

struct NoParams: Codable, Sendable {}

struct SubscribeParams: Codable, Sendable {
    let since: Int?
}

struct OpenTabParams: Codable, Sendable {
    let url: URL
    let spaceID: String?
}

struct IDParams: Codable, Sendable {
    let id: String
}

struct AddPinParams: Codable, Sendable {
    let url: URL
    let title: String
    let spaceID: String
}

struct URLParams: Codable, Sendable {
    let url: URL
}

struct ChatIDParams: Codable, Sendable {
    let chatID: String
}

struct SendToAgentParams: Codable, Sendable {
    let chatID: String?
    let text: String
    let context: PageContext?
}

struct TurnParams: Codable, Sendable {
    let chatID: String
    let turnID: String
}

struct ApprovalParams: Codable, Sendable {
    let id: String
    let allow: Bool
}

/// The result of a request that starts a run: an agent turn or a browse.
protocol LinkRunStarted: Decodable, Sendable {
    var runID: String { get }
}

/// The `data` of an event that belongs to one run.
protocol LinkRunPayload: Decodable, Sendable {
    associatedtype Event: Sendable
    var runID: String { get }
    /// Nil for kinds this version doesn't know, which are skipped.
    var event: Event? { get }
    /// Whether this event ends the run.
    var isFinal: Bool { get }
}

struct TurnStarted: Codable, Sendable, LinkRunStarted {
    let chatID: String
    let turnID: String

    var runID: String { turnID }
}

struct FaviconResult: Codable, Sendable {
    /// Standard base64 in JSON, like every `Data` payload.
    let png: Data?
}

/// The `data` of an `agent.turn` event.
struct TurnEventPayload: Codable, Sendable, LinkRunPayload {
    let chatID: String
    let turnID: String
    let kind: String
    var text: String?
    var toolID: String?
    var name: String?
    var summary: String?
    var ok: Bool?
    var approval: LinkApproval?
    var message: String?

    /// Nil for kinds this version doesn't know, which are skipped.
    var event: AgentTurnEvent? {
        switch kind {
        case "text": .textDelta(text ?? "")
        case "toolStarted": .toolStarted(id: toolID ?? "", name: name ?? "", summary: summary ?? "")
        case "toolFinished": .toolFinished(id: toolID ?? "", ok: ok ?? true, summary: summary ?? "")
        case "approval": approval.map(AgentTurnEvent.approvalRequested)
        case "done": .done
        case "error": .failed(message ?? "The agent ran into a problem.")
        default: nil
        }
    }

    var runID: String { turnID }
    var isFinal: Bool { kind == "done" || kind == "error" }
}

struct RoutineCreateParams: Codable, Sendable {
    let name: String
    let prompt: String
    let rrule: String
    let details: LinkRoutineDetails?
}

struct RoutineUpdateParams: Codable, Sendable {
    let id: String
    let name: String?
    let prompt: String?
    let rrule: String?
    let status: String?
    let details: LinkRoutineDetails?
}

struct RoutineRunResult: Codable, Sendable {
    let chatID: String
}
