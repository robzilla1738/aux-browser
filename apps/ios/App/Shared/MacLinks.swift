import Foundation

/// A link to a Mac's chat or project: `aux://mac/<host>/chat/<id>` and `aux://mac/<host>/project/<id>`. Widgets, Live
/// Activities, quick actions and Shortcuts open Mac chats through these; plain `aux://mac` still opens Code.
enum MacLink: Equatable {
    case chat(host: String, id: String)
    case project(host: String, id: String)

    init?(_ url: URL) {
        let parts = url.pathComponents.filter { $0 != "/" }
        guard url.scheme == "aux", url.host() == "mac", parts.count == 3, !parts[0].isEmpty, !parts[2].isEmpty else { return nil }
        switch parts[1] {
        case "chat": self = .chat(host: parts[0], id: parts[2])
        case "project": self = .project(host: parts[0], id: parts[2])
        default: return nil
        }
    }

    var url: URL? {
        let (host, kind, id) = switch self {
        case .chat(let host, let id): (host, "chat", id)
        case .project(let host, let id): (host, "project", id)
        }
        var components = URLComponents()
        components.scheme = "aux"
        components.host = "mac"
        components.path = "/" + [host, kind, id].joined(separator: "/")
        return components.url
    }
}

extension AuxDeepLink {
    static func macChat(host: String, chat: String) -> URL? { MacLink.chat(host: host, id: chat).url }
}
