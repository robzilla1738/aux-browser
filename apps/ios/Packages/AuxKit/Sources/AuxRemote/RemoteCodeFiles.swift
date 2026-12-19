import Foundation

/// One file of a chat's repository as text, for reading it from the phone (`code.file`).
public struct RemoteSourceFile: Sendable, Equatable {
    public enum Content: Sendable, Equatable {
        case text(String)
        case binary
        /// Over the Mac's limit for sending a file as text.
        case tooLarge
        /// Gone since the list was read, or not a file.
        case missing
    }

    public var path: String
    public var size: Int?
    public var content: Content

    public var name: String { path.split(separator: "/").last.map(String.init) ?? path }

    public init(path: String, size: Int? = nil, content: Content) {
        self.path = path
        self.size = size
        self.content = content
    }

    init(json: JSONValue, path asked: String) {
        path = json["path"]?.string ?? asked
        size = json["size"]?.int
        content = if json["missing"]?.bool == true { .missing }
            else if json["tooLarge"]?.bool == true { .tooLarge }
            else if json["binary"]?.bool == true { .binary }
            else { .text(json["text"]?.string ?? "") }
    }
}

/// A code symbol returned by `code.searchFiles` for `@symbol` or `file@symbol` queries.
public struct RemoteCodeSymbol: Sendable, Equatable, Hashable, Identifiable {
    public var name: String
    public var kind: String?
    public var path: String
    public var line: Int?
    public var containerName: String?

    public var id: String { "\(path):\(line ?? 0):\(name)" }

    public init(name: String, kind: String? = nil, path: String, line: Int? = nil, containerName: String? = nil) {
        self.name = name
        self.kind = kind
        self.path = path
        self.line = line
        self.containerName = containerName
    }

    public init?(json: JSONValue) {
        guard let name = json["name"]?.text, !name.isEmpty,
              let path = json["path"]?.text ?? json["file"]?.text, !path.isEmpty else { return nil }
        self.init(
            name: name,
            kind: json["kind"]?.text,
            path: path,
            line: json["line"]?.int,
            containerName: json["containerName"]?.text
        )
    }
}

/// A search over a repository's files: the best matches first, and how many matched in all (`code.searchFiles`).
public struct RemoteFileSearch: Sendable, Equatable {
    public var paths: [String]
    public var symbols: [RemoteCodeSymbol]
    public var total: Int
    /// A `:line` the query asked to go to.
    public var line: Int?

    public init(paths: [String], symbols: [RemoteCodeSymbol] = [], total: Int, line: Int? = nil) {
        self.paths = paths
        self.symbols = symbols
        self.total = total
        self.line = line
    }
}

/// A piece of a file or terminal attached to a chat message (`text/x-aux-source-excerpt`), as the Mac writes it:
/// a `File:` or `Terminal:` line, a version or working directory, the line range, a blank line, then the lines.
public struct RemoteSourceExcerpt: Sendable, Equatable {
    public enum Kind: Sendable, Equatable { case code, terminal }

    public static let mimeType = "text/x-aux-source-excerpt"

    public var kind: Kind
    /// The file's path, or the terminal's number.
    public var source: String
    /// The revision the lines were read at, or the terminal's working directory.
    public var context: String
    public var first: Int
    public var last: Int
    public var body: String

    public init(kind: Kind, source: String, context: String, first: Int, last: Int, body: String) {
        self.kind = kind
        self.source = source
        self.context = context
        self.first = first
        self.last = last
        self.body = body
    }

    /// Reads an excerpt the way the Mac's `parseSourceExcerpt` does, refusing anything it would refuse.
    public init?(text: String) {
        guard let split = text.range(of: "\n\n"), text.distance(from: text.startIndex, to: split.lowerBound) <= 8192 else { return nil }
        let head = text[..<split.lowerBound].split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        let body = String(text[split.upperBound...])
        let name = head.first ?? ""
        let isCode = name.hasPrefix("File: ")
        let rangeLine = isCode || head.count > 2 ? head[safe: 2] : head[safe: 1]
        guard let rangeLine, let (first, last) = Self.range(rangeLine) else { return nil }
        if isCode, let version = head[safe: 1], version.hasPrefix("Version: "), let source = Self.decode(String(name.dropFirst(6))),
           body.split(separator: "\n", omittingEmptySubsequences: false).count == last - first + 1 {
            self.init(kind: .code, source: source, context: String(version.dropFirst(9)), first: first, last: last, body: body)
            return
        }
        guard name.wholeMatch(of: #/Terminal: [1-9][0-9]*/#) != nil else { return nil }
        var context = ""
        if let folder = head[safe: 1], folder.hasPrefix("Working directory: ") {
            guard let decoded = Self.decode(String(folder.dropFirst(19))) else { return nil }
            context = decoded
        }
        self.init(kind: .terminal, source: String(name.dropFirst(10)), context: context, first: first, last: last, body: body)
    }

    private static func range(_ line: String) -> (Int, Int)? {
        guard let match = line.wholeMatch(of: #/(?:Lines|Scrollback rows): ([1-9][0-9]*)-([1-9][0-9]*)/#),
              let first = Int(match.1), let last = Int(match.2), last >= first else { return nil }
        return (first, last)
    }

    /// A JSON string literal, as the Mac quotes paths.
    private static func decode(_ raw: String) -> String? {
        guard let value = try? JSONDecoder().decode(String.self, from: Data(raw.utf8)), !value.isEmpty else { return nil }
        return value
    }
}

private extension Array {
    subscript(safe index: Int) -> Element? { indices.contains(index) ? self[index] : nil }
}

/// Whose repository to browse: a chat's, or a Project's without a chat (on a Mac that lists `code-project-files-v1`).
public enum RemoteRepositoryScope: Sendable, Hashable {
    case chat(String)
    case project(String)

    var input: [String: JSONValue] {
        switch self {
        case .chat(let id): ["sessionId": .string(id)]
        case .project(let id): ["projectId": .string(id)]
        }
    }
}

public extension RemoteControl {
    /// Every file in the repository, sorted, as the Mac's quick open lists them (it stops at a limit and says so).
    func repositoryFiles(in scope: RemoteRepositoryScope, host: String) async throws -> (paths: [String], truncated: Bool) {
        let result = try await callFiles("code.files", in: scope, host: host)
        return ((result["files"]?.array ?? []).compactMap(\.string), result["truncated"]?.bool ?? false)
    }

    /// The Mac's ranked fuzzy search over the repository's paths; `name:12` also asks for line 12.
    func searchFiles(in scope: RemoteRepositoryScope, query: String, limit: Int = 50, host: String) async throws -> RemoteFileSearch {
        let result = try await callFiles("code.searchFiles", in: scope, host: host,
                                         adding: ["query": .string(query), "limit": .number(Double(min(max(limit, 1), 200)))])
        let paths = (result["files"]?.array ?? []).compactMap { $0["path"]?.string }
        let symbols = (result["symbols"]?.array ?? []).compactMap(RemoteCodeSymbol.init(json:))
        return RemoteFileSearch(paths: paths, symbols: symbols, total: result["total"]?.int ?? paths.count, line: result["line"]?.int)
    }

    func sourceFile(_ path: String, in scope: RemoteRepositoryScope, host: String) async throws -> RemoteSourceFile {
        RemoteSourceFile(json: try await callFiles("code.file", in: scope, host: host, adding: ["path": .string(path)]), path: path)
    }

    /// A Project's repository is read only from a Mac that lists it: an older one would drop `projectId` and refuse.
    private func callFiles(_ procedure: String, in scope: RemoteRepositoryScope, host: String, adding extra: [String: JSONValue] = [:]) async throws -> JSONValue {
        let input = JSONValue.object(scope.input.merging(extra) { current, _ in current })
        guard case .project = scope else { return try await call(procedure, host: host, input: input) }
        return try await call(procedure, host: host, input: input, requiring: .codeProjectFiles)
    }
}
