import ActivityKit
import Foundation

struct AgentRunActivity: ActivityAttributes {
    enum Source: String, Codable, Hashable, Sendable {
        case mac, device

        var label: String { self == .mac ? "Mac" : "On this device" }
        var symbol: String { self == .mac ? "laptopcomputer" : "iphone" }
    }

    enum Phase: String, Codable, Hashable, Sendable {
        case working, waiting, finished, stale

        var label: String {
            switch self {
            case .working: "Working"
            case .waiting: "Needs you"
            case .finished: "Done"
            case .stale: "Not updating"
            }
        }

        var symbol: String {
            switch self {
            // The widgets' static stand-in for the app's spinning ring.
            case .working: "circle.dotted"
            case .waiting: "hand.raised.fill"
            case .finished: "checkmark.circle.fill"
            case .stale: "clock"
            }
        }

        var ongoing: Bool { self == .working || self == .waiting }
    }

    struct ContentState: Codable, Hashable, Sendable {
        let phase: Phase
        /// Activities started by an older Aux still carry their local title here.
        let chatTitle: String?

        init(phase: Phase, chatTitle: String? = nil) {
            self.phase = phase
            self.chatTitle = chatTitle
        }
    }

    /// A device-generated link receipt. An activity this device starts carries neither the account nor the actual chat ID.
    let receipt: UUID
    let chatTitle: String?
    let source: Source?
    let startedAt: Date?
    /// The Mac and chat of an activity a Mac started by push (aux-cloud `/remote/push/activity/start`), which names them
    /// as its alerts do; nil on one this device started.
    let host: String?
    let chat: String?
    /// The chat's model provider, whose tile the card shows.
    let provider: String?

    init(receipt: UUID, chatTitle: String? = nil, source: Source? = nil, startedAt: Date? = nil,
         host: String? = nil, chat: String? = nil, provider: String? = nil) {
        self.receipt = receipt
        self.chatTitle = chatTitle
        self.source = source
        self.startedAt = startedAt
        self.host = host
        self.chat = chat
        self.provider = provider
    }

    func visibleTitle(for state: ContentState, isStale: Bool) -> String? {
        guard state.phase.ongoing, !isStale else { return nil }
        return chatTitle ?? state.chatTitle
    }

    func elapsedStart(for state: ContentState, isStale: Bool) -> Date? {
        state.phase.ongoing && !isStale ? startedAt : nil
    }

    var url: URL {
        if let host, let chat, let url = AuxDeepLink.macChat(host: host, chat: chat) { return url }
        return URL(string: "aux://activity?id=\(receipt.uuidString)")!
    }
}
