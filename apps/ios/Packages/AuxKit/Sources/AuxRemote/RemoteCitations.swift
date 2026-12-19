import Foundation

/// The run provides sources by tool result ID. The answer marks a passage with
/// `<citation refs="id,id">text</citation>`, or a model writes the private-use form U+E200 `citation refs="…"` U+E201.
/// The phone shows each cited passage followed by numbered chips, the numbers given in the order sources are first cited.
public enum RemoteCitations {
    public struct Source: Sendable, Equatable {
        public var number: Int
        public var url: URL
        public var title: String?
    }

    struct Known: Equatable {
        var url: URL
        var title: String?
    }

    private static func webURL(_ raw: String?) -> URL? {
        guard let raw, let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = url.host(), !host.isEmpty else { return nil }
        return url
    }

    /// A tool result's sources: its `details.sources`, else for `websearch` its text's JSON `results`. Each is also
    /// known as `<id>#1`. Only `http` and `https` URLs with a host are accepted from tool output.
    static func sources(of message: RemoteMessage) -> [String: Known] {
        var found: [(String, Known)] = []
        if let given = message.details?["sources"]?.array {
            found = given.compactMap { entry in
                guard let id = entry["id"]?.string, let url = webURL(entry["url"]?.string) else { return nil }
                return (id, Known(url: url, title: entry["title"]?.string))
            }
        } else if message.toolName == "websearch", let text = message.text.data(using: .utf8),
                  let results = (try? JSONDecoder().decode(JSONValue.self, from: text))?["results"]?.array {
            found = results.compactMap { entry in
                guard let id = entry["source_id"]?.string, let url = webURL(entry["url"]?.string) else { return nil }
                return (id, Known(url: url, title: entry["title"]?.string))
            }
        }
        var index: [String: Known] = [:]
        for (id, source) in found {
            index[id] = source
            index["\(id)#1"] = source
        }
        return index
    }

    /// Session previews do not have a source index. They may end partway through a tag.
    public static func passage(_ text: String) -> String {
        numbered(text, known: [:], streaming: true).text
    }

    private static func withoutPartialTag(_ text: String) -> String {
        if let marker = text.lastIndex(of: "\u{E200}"), !text[marker...].contains("\u{E201}") {
            return String(text[..<marker])
        }
        guard let angle = text.lastIndex(of: "<"), !text[angle...].contains(">") else { return text }
        var tail = text[text.index(after: angle)...]
        if tail.first == "/" { tail = tail.dropFirst() }
        if tail.first == "航" { tail = tail.dropFirst() }
        let name = tail.prefix { !$0.isWhitespace }
        if name == "citation" || name == "quote" ||
            (name.count == tail.count && ("citation".hasPrefix(name) || "quote".hasPrefix(name))) {
            return String(text[..<angle])
        }
        return text
    }

    /// The answer with each citation as its text and `[n]` chips, and the sources those numbers stand for. Refs that
    /// match no source leave the text alone.
    static func numbered(_ text: String, known: [String: Known], streaming: Bool = false) -> (text: String, sources: [Source]) {
        let visible = streaming ? withoutPartialTag(text) : text
        guard visible.contains("citation") else { return (visible, []) }
        let normalized = visible.replacing(/<(\/?)航citation(?=\s+refs=|>)/) { "<\($0.output.1)citation" }
        let tagged = normalized.replacing(/\x{E200}\s*citation\s+refs=(["'])(.*?)\1\s*\x{E201}/) { match in
            "<citation refs=\"\(match.output.2)\"></citation>"
        }
        var sources: [Source] = []
        let result = tagged.replacing(/<citation\b[^>]*?\brefs=(["'])(.*?)\1[^>]*>((?s).*?)<\/citation>/) { match in
            let inside = String(match.output.3).replacing(/<\/?quote\b[^>]*>/) { _ in "" }
            var chips = ""
            var seen = Set<Int>()
            for ref in match.output.2.split(separator: ",").map({ $0.trimmingCharacters(in: .whitespaces) }) {
                guard let source = known[ref] else { continue }
                let number = sources.first { $0.url == source.url }?.number ?? {
                    sources.append(Source(number: sources.count + 1, url: source.url, title: source.title))
                    return sources.count
                }()
                if seen.insert(number).inserted { chips += "[\(number)]" }
            }
            return chips.isEmpty || inside.isEmpty ? inside + chips : inside + " " + chips
        }
        // A tag still streaming in, or one without refs, shows as its text.
        return (result.replacing(/<\/?(?:citation|quote)\b[^>]*>?/) { _ in "" }, sources)
    }
}
