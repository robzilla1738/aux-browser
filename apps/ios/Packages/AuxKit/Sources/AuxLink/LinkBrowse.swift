import Foundation

/// One page a browse run on the Mac found. `id` is its citation number, written `[n]` in the answer.
public struct LinkBrowseSource: Codable, Sendable, Equatable, Identifiable {
    public var id: Int
    public var title: String
    public var url: URL
    public var state: State

    public enum State: String, Codable, Sendable {
        case waiting, reading, read, skipped
    }

    public init(id: Int, title: String, url: URL, state: State) {
        self.id = id
        self.title = title
        self.url = url
        self.state = state
    }
}

/// Progress from a "Browse for me" run on the Mac.
public enum LinkBrowseEvent: Sendable, Equatable {
    case started(runID: String)
    case searching
    /// A new source, or a change to one already seen with the same `id`.
    case source(LinkBrowseSource)
    case writing
    /// Markdown to append to the answer. Citations appear inline as `[n]`.
    case delta(String)
    case done
    case failed(String)
}

/// A page the Mac loaded in its own browser and reduced to readable text.
public struct LinkPageRead: Codable, Sendable, Equatable {
    /// The final URL after redirects.
    public var url: URL
    public var title: String
    /// Readable text, already trimmed by the Mac to about 40,000 characters.
    public var text: String
    public var byline: String?
    public var siteName: String?

    public init(url: URL, title: String, text: String, byline: String? = nil, siteName: String? = nil) {
        self.url = url
        self.title = title
        self.text = text
        self.byline = byline
        self.siteName = siteName
    }
}

extension [LinkBrowseSource] {
    /// Replaces the source with the same `id`, or inserts it in citation order.
    public mutating func upsert(_ source: LinkBrowseSource) {
        if let index = firstIndex(where: { $0.id == source.id }) {
            self[index] = source
        } else {
            insert(source, at: firstIndex { $0.id > source.id } ?? endIndex)
        }
    }
}

struct BrowseStartParams: Codable, Sendable {
    let query: String
    let spaceID: String?
}

struct BrowseStarted: Codable, Sendable, LinkRunStarted {
    let runID: String
}

struct RunIDParams: Codable, Sendable {
    let runID: String
}

/// The `data` of a `browse.event` event.
struct BrowseEventPayload: Codable, Sendable, LinkRunPayload {
    let runID: String
    let type: String
    var source: LinkBrowseSource?
    var text: String?
    var message: String?

    /// Nil for types this version doesn't know, which are skipped.
    var event: LinkBrowseEvent? {
        switch type {
        case "searching": .searching
        case "source": source.map(LinkBrowseEvent.source)
        case "writing": .writing
        case "delta": .delta(text ?? "")
        case "done": .done
        case "failed": .failed(message ?? "Browsing on your Mac ran into a problem.")
        default: nil
        }
    }

    var isFinal: Bool { type == "done" || type == "failed" }
}
