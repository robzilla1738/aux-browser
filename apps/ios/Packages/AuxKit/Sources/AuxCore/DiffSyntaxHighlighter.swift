import Foundation

/// Languages recognized by Aux's native visible-range diff highlighter.
public enum DiffSyntaxLanguage: String, Sendable, Equatable, CaseIterable {
    case swift, typescript, javascript, python, rust, go, cFamily
    case json, yaml, toml, shell, css, html, markdown, sql
    case kotlin, java, ruby, dart, plain

    public var displayName: String {
        switch self {
        case .swift: "Swift"
        case .typescript: "TypeScript"
        case .javascript: "JavaScript"
        case .python: "Python"
        case .rust: "Rust"
        case .go: "Go"
        case .cFamily: "C/C++"
        case .json: "JSON"
        case .yaml: "YAML"
        case .toml: "TOML"
        case .shell: "Shell"
        case .css: "CSS"
        case .html: "HTML"
        case .markdown: "Markdown"
        case .sql: "SQL"
        case .kotlin: "Kotlin"
        case .java: "Java"
        case .ruby: "Ruby"
        case .dart: "Dart"
        case .plain: "Text"
        }
    }

    public static func detect(fileName: String) -> Self {
        let base = (fileName as NSString).lastPathComponent.lowercased()
        switch base {
        case "dockerfile", "makefile", "justfile", "zshrc", "bashrc", ".zshrc", ".bashrc", ".profile":
            return .shell
        case "podfile", "gemfile", "fastfile", "rakefile":
            return .ruby
        default:
            break
        }
        let ext = (base as NSString).pathExtension
        switch ext {
        case "swift": return .swift
        case "ts", "tsx", "mts", "cts": return .typescript
        case "js", "jsx", "mjs", "cjs": return .javascript
        case "py", "pyi": return .python
        case "rs": return .rust
        case "go": return .go
        case "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "m", "mm", "metal": return .cFamily
        case "json", "jsonc", "arb": return .json
        case "yml", "yaml": return .yaml
        case "toml": return .toml
        case "sh", "bash", "zsh", "fish", "ksh": return .shell
        case "css", "scss", "sass", "less": return .css
        case "html", "htm", "xml", "svg", "plist", "entitlements", "xcconfig": return .html
        case "md", "markdown", "mdx": return .markdown
        case "sql": return .sql
        case "kt", "kts": return .kotlin
        case "java": return .java
        case "rb": return .ruby
        case "dart": return .dart
        default: return .plain
        }
    }

    var usesSlashComments: Bool {
        switch self {
        case .swift, .typescript, .javascript, .rust, .go, .cFamily, .json, .css, .kotlin, .java, .dart: true
        default: false
        }
    }

    var usesBlockComments: Bool {
        switch self {
        case .swift, .typescript, .javascript, .rust, .go, .cFamily, .css, .kotlin, .java, .dart, .sql: true
        default: false
        }
    }

    var usesHashComments: Bool {
        switch self {
        case .python, .yaml, .toml, .shell, .ruby: true
        default: false
        }
    }
}

/// Syntax token roles mapped to calibrated Light/Dark GitHub-style colors in the diff viewport.
public enum DiffTokenKind: UInt8, Sendable, Equatable {
    case plain
    case keyword
    case type
    case string
    case number
    case comment
    case function
    case property
    case attribute
    case `operator`
}

/// One syntax-highlighted UTF-16 range inside a single diff line.
public struct DiffToken: Sendable, Equatable {
    public var location: Int
    public var length: Int
    public var kind: DiffTokenKind

    public var range: NSRange { NSRange(location: location, length: length) }

    public init(location: Int, length: Int, kind: DiffTokenKind) {
        self.location = location
        self.length = length
        self.kind = kind
    }
}

/// One row of a unified diff ready for recycled table rendering.
public struct DiffRow: Sendable, Equatable, Identifiable {
    public enum Kind: UInt8, Sendable, Equatable {
        case hunk, context, added, removed
    }

    public let id: Int
    public let kind: Kind
    /// Raw code line (preserving original indentation for clipboard copy) or raw hunk header.
    public let rawText: String
    /// Display line with the file's common leading indentation trimmed for mobile readability.
    public let displayText: String
    /// Optional symbol context tail on a hunk header (e.g. `struct MacHome: View {`).
    public let hunkContext: String?
    public let oldLineNumber: Int?
    public let newLineNumber: Int?
    /// Index of the paired removed/added row for lazy intra-line change emphasis, if any.
    public let pairedRowIndex: Int?

    public var isSelectable: Bool { kind != .hunk }
}

/// Precomputed row layout of a unified diff with line numbers and shared indentation margin.
/// Performs zero syntax tokenization upfront so arbitrarily large diffs open in a few milliseconds.
public struct DiffLayout: Sendable, Equatable {
    public enum InputLine: Sendable, Equatable {
        case hunk(String)
        case context(String)
        case added(String)
        case removed(String)
    }

    public let rows: [DiffRow]
    public let addedCount: Int
    public let removedCount: Int
    public let leadingMargin: Int
    public let maxDisplayCharacters: Int
    public let lineNumberDigits: Int

    public init(lines: [InputLine]) {
        // Compute shared leading spaces across non-blank code rows.
        var minIndent = Int.max
        for line in lines {
            let text: String
            switch line {
            case .hunk: continue
            case .context(let value), .added(let value), .removed(let value): text = value
            }
            if text.allSatisfy(\.isWhitespace) { continue }
            var spaces = 0
            for byte in text.utf8 {
                guard byte == 0x20 else { break }
                spaces += 1
            }
            if spaces < minIndent { minIndent = spaces }
            if minIndent == 0 { break }
        }
        let margin = minIndent == Int.max ? 0 : minIndent

        // First pass: parse hunk headers for exact old/new line numbers.
        struct Pending {
            var kind: DiffRow.Kind
            var rawText: String
            var displayText: String
            var hunkContext: String?
            var oldLine: Int?
            var newLine: Int?
            var pair: Int?
        }

        var pending: [Pending] = []
        pending.reserveCapacity(lines.count)
        var oldCursor = 1
        var newCursor = 1
        var added = 0
        var removed = 0
        var maxChars = 0
        var maxLineNum = 1

        for line in lines {
            switch line {
            case .hunk(let header):
                let parsed = Self.parseHunkHeader(header)
                oldCursor = parsed.oldStart
                newCursor = parsed.newStart
                pending.append(Pending(kind: .hunk, rawText: parsed.rangeText, displayText: parsed.rangeText,
                                       hunkContext: parsed.context, oldLine: nil, newLine: nil, pair: nil))
            case .context(let text):
                let display = margin > 0 ? String(text.dropFirst(min(margin, text.count))) : text
                maxChars = max(maxChars, display.count)
                maxLineNum = max(maxLineNum, max(oldCursor, newCursor))
                pending.append(Pending(kind: .context, rawText: text, displayText: display, hunkContext: nil,
                                       oldLine: oldCursor, newLine: newCursor, pair: nil))
                oldCursor += 1
                newCursor += 1
            case .removed(let text):
                let display = margin > 0 ? String(text.dropFirst(min(margin, text.count))) : text
                maxChars = max(maxChars, display.count)
                maxLineNum = max(maxLineNum, oldCursor)
                removed += 1
                pending.append(Pending(kind: .removed, rawText: text, displayText: display, hunkContext: nil,
                                       oldLine: oldCursor, newLine: nil, pair: nil))
                oldCursor += 1
            case .added(let text):
                let display = margin > 0 ? String(text.dropFirst(min(margin, text.count))) : text
                maxChars = max(maxChars, display.count)
                maxLineNum = max(maxLineNum, newCursor)
                added += 1
                pending.append(Pending(kind: .added, rawText: text, displayText: display, hunkContext: nil,
                                       oldLine: nil, newLine: newCursor, pair: nil))
                newCursor += 1
            }
        }

        // Pair adjacent removed/added blocks of equal count (1-to-1) for intra-line change emphasis.
        var cursor = 0
        while cursor < pending.count {
            guard pending[cursor].kind == .removed else { cursor += 1; continue }
            let removeStart = cursor
            while cursor < pending.count, pending[cursor].kind == .removed { cursor += 1 }
            let removeCount = cursor - removeStart
            let addStart = cursor
            while cursor < pending.count, pending[cursor].kind == .added { cursor += 1 }
            let addCount = cursor - addStart
            if removeCount > 0, addCount > 0 {
                let pairs = min(removeCount, addCount)
                for offset in 0..<pairs {
                    pending[removeStart + offset].pair = addStart + offset
                    pending[addStart + offset].pair = removeStart + offset
                }
            }
        }

        self.rows = pending.enumerated().map { index, item in
            DiffRow(id: index, kind: item.kind, rawText: item.rawText, displayText: item.displayText,
                    hunkContext: item.hunkContext, oldLineNumber: item.oldLine, newLineNumber: item.newLine,
                    pairedRowIndex: item.pair)
        }
        self.addedCount = added
        self.removedCount = removed
        self.leadingMargin = margin
        self.maxDisplayCharacters = maxChars
        self.lineNumberDigits = max(2, String(maxLineNum).count)
    }

    /// Clean un-prefixed source text for a selected range of rows (skips hunk headers, preserves original indentation).
    public func selectedCodeText(in range: ClosedRange<Int>) -> String {
        let lower = max(0, range.lowerBound)
        let upper = min(rows.count - 1, range.upperBound)
        guard lower <= upper else { return "" }
        return rows[lower...upper].compactMap { row in
            row.kind == .hunk ? nil : row.rawText
        }.joined(separator: "\n")
    }

    /// Computes the changed UTF-16 range inside a paired removed/added line pair (fast common prefix/suffix scan).
    public static func intraLineChangeRanges(old: String, new: String) -> (old: NSRange?, new: NSRange?) {
        let oldUnits = Array(old.utf16)
        let newUnits = Array(new.utf16)
        guard !oldUnits.isEmpty || !newUnits.isEmpty, oldUnits != newUnits else { return (nil, nil) }

        var prefix = 0
        let minCount = min(oldUnits.count, newUnits.count)
        while prefix < minCount, oldUnits[prefix] == newUnits[prefix] {
            prefix += 1
        }
        var suffix = 0
        while suffix < (minCount - prefix),
              oldUnits[oldUnits.count - 1 - suffix] == newUnits[newUnits.count - 1 - suffix] {
            suffix += 1
        }

        let oldLen = oldUnits.count - prefix - suffix
        let newLen = newUnits.count - prefix - suffix
        // Skip highlighting when the entire line changed with zero shared context.
        if prefix == 0 && suffix == 0 { return (nil, nil) }
        return (
            oldLen > 0 ? NSRange(location: prefix, length: oldLen) : nil,
            newLen > 0 ? NSRange(location: prefix, length: newLen) : nil
        )
    }

    private static func parseHunkHeader(_ header: String) -> (oldStart: Int, newStart: Int, rangeText: String, context: String?) {
        // Format: "@@ -oldStart,oldCount +newStart,newCount @@ optional context"
        guard header.hasPrefix("@@") else { return (1, 1, header, nil) }
        let afterOpen = header.index(header.startIndex, offsetBy: 2)
        guard let close = header[afterOpen...].range(of: "@@") else { return (1, 1, header, nil) }
        let body = header[afterOpen..<close.lowerBound].trimmingCharacters(in: .whitespaces)
        let tail = header[close.upperBound...].trimmingCharacters(in: .whitespaces)
        var oldStart = 1
        var newStart = 1
        for token in body.split(separator: " ") {
            if token.hasPrefix("-") {
                let num = token.dropFirst().split(separator: ",").first.flatMap { Int($0) }
                if let num { oldStart = max(1, num) }
            } else if token.hasPrefix("+") {
                let num = token.dropFirst().split(separator: ",").first.flatMap { Int($0) }
                if let num { newStart = max(1, num) }
            }
        }
        return (oldStart, newStart, "@@ \(body) @@", tail.isEmpty ? nil : tail)
    }
}

/// Strictly visible-range syntax tokenizer with a bounded LRU cache.
/// Only rows explicitly requested by the viewport (or narrow prefetch window) are ever tokenized.
public final class VisibleRangeDiffHighlighter {
    public let layout: DiffLayout
    public let language: DiffSyntaxLanguage
    public let capacity: Int

    /// Total number of individual line tokenizations performed (used to verify visible-range laziness).
    public private(set) var tokenizedRowCount = 0

    private var cache: [Int: [DiffToken]] = [:]
    private var lruOrder: [Int] = []

    public init(layout: DiffLayout, language: DiffSyntaxLanguage, capacity: Int = 512) {
        self.layout = layout
        self.language = language
        self.capacity = max(32, capacity)
        self.cache.reserveCapacity(self.capacity)
    }

    /// Returns syntax tokens for `rowIndex`, tokenizing lazily on cache miss.
    public func tokens(forRow rowIndex: Int) -> [DiffToken] {
        guard layout.rows.indices.contains(rowIndex) else { return [] }
        let row = layout.rows[rowIndex]
        guard row.kind != .hunk, language != .plain else { return [] }
        if let cached = cache[rowIndex] {
            touchLRU(rowIndex)
            return cached
        }
        let startsInBlockComment = language.usesBlockComments && isInsideBlockComment(beforeRow: rowIndex)
        let tokens = DiffSyntaxTokenizer.tokenize(row.displayText, language: language, startsInBlockComment: startsInBlockComment).tokens
        tokenizedRowCount += 1
        insertCache(tokens, for: rowIndex)
        return tokens
    }

    /// Pre-tokenizes strictly the clamped `range` (e.g. visible rows ± small overscan).
    public func prefetch(rows range: Range<Int>) {
        guard !layout.rows.isEmpty, language != .plain else { return }
        let lower = max(0, range.lowerBound)
        let upper = min(layout.rows.count, range.upperBound)
        guard lower < upper else { return }
        var inBlockComment = language.usesBlockComments && isInsideBlockComment(beforeRow: lower)
        for index in lower..<upper {
            let row = layout.rows[index]
            if row.kind == .hunk {
                inBlockComment = false
                continue
            }
            if cache[index] != nil {
                touchLRU(index)
                if language.usesBlockComments, row.kind != .removed {
                    inBlockComment = DiffSyntaxTokenizer.tracksBlockCommentEnd(row.displayText, startsInBlockComment: inBlockComment)
                }
                continue
            }
            let result = DiffSyntaxTokenizer.tokenize(row.displayText, language: language, startsInBlockComment: inBlockComment)
            if row.kind != .removed {
                inBlockComment = result.endsInBlockComment
            }
            tokenizedRowCount += 1
            insertCache(result.tokens, for: index)
        }
    }

    /// Returns the intra-line highlight range for `rowIndex` (computed lazily only for visible paired rows).
    public func intraLineRange(forRow rowIndex: Int) -> NSRange? {
        guard layout.rows.indices.contains(rowIndex) else { return nil }
        let row = layout.rows[rowIndex]
        guard let partnerIndex = row.pairedRowIndex, layout.rows.indices.contains(partnerIndex) else { return nil }
        let partner = layout.rows[partnerIndex]
        switch row.kind {
        case .removed:
            return DiffLayout.intraLineChangeRanges(old: row.displayText, new: partner.displayText).old
        case .added:
            return DiffLayout.intraLineChangeRanges(old: partner.displayText, new: row.displayText).new
        default:
            return nil
        }
    }

    private func isInsideBlockComment(beforeRow rowIndex: Int) -> Bool {
        // Bounded lookback within the current hunk (at most 48 rows) so random-access scroll stays O(1).
        let floor = max(0, rowIndex - 48)
        var start = rowIndex
        while start > floor, layout.rows[start - 1].kind != .hunk {
            start -= 1
        }
        var inComment = false
        for idx in start..<rowIndex {
            let row = layout.rows[idx]
            if row.kind == .removed { continue }
            inComment = DiffSyntaxTokenizer.tracksBlockCommentEnd(row.displayText, startsInBlockComment: inComment)
        }
        return inComment
    }

    private func touchLRU(_ key: Int) {
        if let position = lruOrder.firstIndex(of: key) {
            lruOrder.remove(at: position)
            lruOrder.append(key)
        }
    }

    private func insertCache(_ value: [DiffToken], for key: Int) {
        cache[key] = value
        lruOrder.append(key)
        while cache.count > capacity, !lruOrder.isEmpty {
            let evicted = lruOrder.removeFirst()
            cache.removeValue(forKey: evicted)
        }
    }
}

/// Fast, zero-regex single-line UTF-16 scanner producing `DiffToken` spans.
public enum DiffSyntaxTokenizer {
    public struct Result: Sendable, Equatable {
        public var tokens: [DiffToken]
        public var endsInBlockComment: Bool
    }

    public static func tokenize(_ line: String, language: DiffSyntaxLanguage, startsInBlockComment: Bool = false) -> Result {
        guard language != .plain, !line.isEmpty else { return Result(tokens: [], endsInBlockComment: startsInBlockComment) }
        if language == .markdown { return tokenizeMarkdown(line) }

        let units = Array(line.utf16)
        let count = units.count
        var tokens: [DiffToken] = []
        tokens.reserveCapacity(12)
        var i = 0
        var inBlockComment = startsInBlockComment
        let keywords = Self.keywords(for: language)

        if inBlockComment {
            let start = 0
            while i < count {
                if units[i] == 0x2A && i + 1 < count && units[i + 1] == 0x2F { // */
                    i += 2
                    inBlockComment = false
                    break
                }
                i += 1
            }
            tokens.append(DiffToken(location: start, length: i - start, kind: .comment))
            if inBlockComment { return Result(tokens: tokens, endsInBlockComment: true) }
        }

        while i < count {
            let c = units[i]

            // Whitespace
            if c == 0x20 || c == 0x09 || c == 0x0D {
                i += 1
                continue
            }

            // Line comments: // or # or -- (SQL)
            if language.usesSlashComments && c == 0x2F && i + 1 < count && units[i + 1] == 0x2F {
                tokens.append(DiffToken(location: i, length: count - i, kind: .comment))
                break
            }
            if language.usesHashComments && c == 0x23 {
                tokens.append(DiffToken(location: i, length: count - i, kind: .comment))
                break
            }
            if language == .sql && c == 0x2D && i + 1 < count && units[i + 1] == 0x2D {
                tokens.append(DiffToken(location: i, length: count - i, kind: .comment))
                break
            }

            // Block comments: /* ... */
            if language.usesBlockComments && c == 0x2F && i + 1 < count && units[i + 1] == 0x2A {
                let start = i
                i += 2
                var closed = false
                while i < count {
                    if units[i] == 0x2A && i + 1 < count && units[i + 1] == 0x2F {
                        i += 2
                        closed = true
                        break
                    }
                    i += 1
                }
                tokens.append(DiffToken(location: start, length: i - start, kind: .comment))
                if !closed { return Result(tokens: tokens, endsInBlockComment: true) }
                continue
            }

            // HTML / XML tags & comments
            if language == .html && c == 0x3C { // <
                let start = i
                if i + 3 < count && units[i + 1] == 0x21 && units[i + 2] == 0x2D && units[i + 3] == 0x2D {
                    i += 4
                    while i + 2 < count && !(units[i] == 0x2D && units[i + 1] == 0x2D && units[i + 2] == 0x3E) { i += 1 }
                    i = min(count, i + 3)
                    tokens.append(DiffToken(location: start, length: i - start, kind: .comment))
                    continue
                }
                i += 1
                if i < count && (units[i] == 0x2F || units[i] == 0x21 || units[i] == 0x3F) { i += 1 }
                let nameStart = i
                while i < count && isTagNameChar(units[i]) { i += 1 }
                if i > nameStart {
                    tokens.append(DiffToken(location: nameStart, length: i - nameStart, kind: .keyword))
                }
                continue
            }

            // Rust lifetimes/labels ('a, 'static, '_) vs character literals ('x', '\n', '\u{1F600}')
            if language == .rust && c == 0x27 {
                let start = i
                if i + 2 < count && units[i + 1] != 0x5C && units[i + 1] != 0x27 && units[i + 2] == 0x27 {
                    i += 3
                    tokens.append(DiffToken(location: start, length: i - start, kind: .string))
                    continue
                }
                if i + 2 < count && units[i + 1] == 0x5C {
                    var scan = i + 2
                    let limit = min(count, i + 14)
                    var closedAt: Int?
                    while scan < limit {
                        if units[scan] == 0x27 {
                            closedAt = scan + 1
                            break
                        }
                        if units[scan] == 0x20 || units[scan] == 0x09 || units[scan] == 0x0D { break }
                        scan += 1
                    }
                    if let closedAt {
                        i = closedAt
                        tokens.append(DiffToken(location: start, length: i - start, kind: .string))
                        continue
                    }
                }
                if i + 1 < count && isIdentStart(units[i + 1]) {
                    i += 2
                    while i < count && isIdentContinue(units[i]) { i += 1 }
                    tokens.append(DiffToken(location: start, length: i - start, kind: .attribute))
                    continue
                }
                i += 1
                continue
            }

            // Strings: ", ', `
            if c == 0x22 || c == 0x27 || (c == 0x60 && (language == .javascript || language == .typescript || language == .go || language == .shell)) {
                let quote = c
                let start = i
                i += 1
                while i < count {
                    if units[i] == 0x5C && i + 1 < count && quote != 0x60 { // backslash escape
                        i += 2
                        continue
                    }
                    if units[i] == quote {
                        i += 1
                        break
                    }
                    i += 1
                }
                // JSON keys: "key":
                var kind: DiffTokenKind = .string
                if language == .json {
                    var look = i
                    while look < count && (units[look] == 0x20 || units[look] == 0x09) { look += 1 }
                    if look < count && units[look] == 0x3A { kind = .property }
                }
                tokens.append(DiffToken(location: start, length: i - start, kind: kind))
                continue
            }

            // Attributes / directives: @MainActor, #if, #include
            if c == 0x40 || (c == 0x23 && (language == .swift || language == .cFamily || language == .rust)) {
                let start = i
                i += 1
                while i < count && isIdentContinue(units[i]) { i += 1 }
                if i > start + 1 {
                    tokens.append(DiffToken(location: start, length: i - start, kind: .attribute))
                }
                continue
            }

            // Numbers (hex, binary, floats, underscored literals)
            if isDigit(c) || (c == 0x2E && i + 1 < count && isDigit(units[i + 1])) {
                let start = i
                if c == 0x30 && i + 1 < count && (units[i + 1] == 0x78 || units[i + 1] == 0x58 || units[i + 1] == 0x62 || units[i + 1] == 0x42) {
                    i += 2
                    while i < count && (isHexDigit(units[i]) || units[i] == 0x5F) { i += 1 }
                } else {
                    i += 1
                    while i < count && (isDigit(units[i]) || units[i] == 0x5F || units[i] == 0x2E) { i += 1 }
                    if i < count && (units[i] == 0x65 || units[i] == 0x45) {
                        i += 1
                        if i < count && (units[i] == 0x2B || units[i] == 0x2D) { i += 1 }
                        while i < count && (isDigit(units[i]) || units[i] == 0x5F) { i += 1 }
                    }
                }
                tokens.append(DiffToken(location: start, length: i - start, kind: .number))
                continue
            }

            // Identifiers, keywords, types, functions, properties
            if isIdentStart(c) {
                let start = i
                let precededByDot = start > 0 && units[start - 1] == 0x2E
                i += 1
                while i < count && isIdentContinue(units[i]) { i += 1 }
                let word = String(decoding: units[start..<i], as: UTF16.self)
                let lookup = language == .sql ? word.lowercased() : word

                // YAML / TOML / CSS key before ':' or '='
                if (language == .yaml || language == .toml || language == .css) && !precededByDot {
                    var look = i
                    while look < count && (units[look] == 0x20 || units[look] == 0x09) { look += 1 }
                    if look < count && (units[look] == 0x3A || (language == .toml && units[look] == 0x3D)) {
                        tokens.append(DiffToken(location: start, length: i - start, kind: .property))
                        continue
                    }
                }

                if !precededByDot && keywords.contains(lookup) {
                    tokens.append(DiffToken(location: start, length: i - start, kind: .keyword))
                } else if i < count && units[i] == 0x28 { // followed by '(' -> function call/def
                    tokens.append(DiffToken(location: start, length: i - start, kind: isUpperASCII(units[start]) ? .type : .function))
                } else if isUpperASCII(units[start]) && word.count > 1 {
                    tokens.append(DiffToken(location: start, length: i - start, kind: .type))
                } else if precededByDot {
                    tokens.append(DiffToken(location: start, length: i - start, kind: .property))
                }
                continue
            }

            i += 1
        }

        return Result(tokens: tokens, endsInBlockComment: false)
    }

    static func tracksBlockCommentEnd(_ line: String, startsInBlockComment: Bool) -> Bool {
        let units = Array(line.utf16)
        let count = units.count
        var i = 0
        var inComment = startsInBlockComment
        var inString: UInt16?
        while i < count {
            let c = units[i]
            if inComment {
                if c == 0x2A && i + 1 < count && units[i + 1] == 0x2F {
                    inComment = false
                    i += 2
                    continue
                }
                i += 1
                continue
            }
            if let quote = inString {
                if c == 0x5C { i += 2; continue }
                if c == quote { inString = nil }
                i += 1
                continue
            }
            if c == 0x2F && i + 1 < count && units[i + 1] == 0x2F { break }
            if c == 0x2F && i + 1 < count && units[i + 1] == 0x2A {
                inComment = true
                i += 2
                continue
            }
            if c == 0x22 || c == 0x27 { inString = c }
            i += 1
        }
        return inComment
    }

    private static func tokenizeMarkdown(_ line: String) -> Result {
        let units = Array(line.utf16)
        let count = units.count
        var tokens: [DiffToken] = []
        var i = 0
        while i < count && units[i] == 0x20 { i += 1 }
        if i < count && units[i] == 0x23 { // Heading
            tokens.append(DiffToken(location: i, length: count - i, kind: .keyword))
            return Result(tokens: tokens, endsInBlockComment: false)
        }
        if i + 2 < count && units[i] == 0x60 && units[i + 1] == 0x60 && units[i + 2] == 0x60 {
            tokens.append(DiffToken(location: i, length: count - i, kind: .comment))
            return Result(tokens: tokens, endsInBlockComment: false)
        }
        while i < count {
            if units[i] == 0x60 { // `inline code`
                let start = i
                i += 1
                while i < count && units[i] != 0x60 { i += 1 }
                if i < count { i += 1 }
                tokens.append(DiffToken(location: start, length: i - start, kind: .string))
                continue
            }
            i += 1
        }
        return Result(tokens: tokens, endsInBlockComment: false)
    }

    private static func isDigit(_ u: UInt16) -> Bool { u >= 0x30 && u <= 0x39 }
    private static func isHexDigit(_ u: UInt16) -> Bool {
        isDigit(u) || (u >= 0x41 && u <= 0x46) || (u >= 0x61 && u <= 0x66)
    }
    private static func isUpperASCII(_ u: UInt16) -> Bool { u >= 0x41 && u <= 0x5A }
    private static func isIdentStart(_ u: UInt16) -> Bool {
        (u >= 0x41 && u <= 0x5A) || (u >= 0x61 && u <= 0x7A) || u == 0x5F || u == 0x24
    }
    private static func isIdentContinue(_ u: UInt16) -> Bool { isIdentStart(u) || isDigit(u) }
    private static func isTagNameChar(_ u: UInt16) -> Bool { isIdentContinue(u) || u == 0x2D || u == 0x3A }

    private static func keywords(for language: DiffSyntaxLanguage) -> Set<String> {
        switch language {
        case .swift: swiftKeywords
        case .typescript, .javascript: jsKeywords
        case .python: pythonKeywords
        case .rust: rustKeywords
        case .go: goKeywords
        case .cFamily: cKeywords
        case .json, .yaml, .toml: literalKeywords
        case .shell: shellKeywords
        case .sql: sqlKeywords
        case .kotlin, .java: jvmKeywords
        case .ruby: rubyKeywords
        case .dart: dartKeywords
        case .css, .html, .markdown, .plain: []
        }
    }

    private static let swiftKeywords: Set<String> = [
        "actor", "any", "as", "async", "await", "break", "case", "catch", "class", "continue",
        "default", "defer", "do", "else", "enum", "extension", "fallthrough", "false", "fileprivate",
        "final", "for", "func", "get", "guard", "if", "import", "in", "indirect", "init", "inout",
        "internal", "is", "isolated", "let", "mutating", "nil", "nonisolated", "open", "operator",
        "override", "private", "protocol", "public", "repeat", "required", "rethrows", "return",
        "self", "Self", "set", "some", "static", "struct", "subscript", "super", "switch", "throw",
        "throws", "true", "try", "typealias", "unowned", "var", "weak", "where", "while",
    ]
    private static let jsKeywords: Set<String> = [
        "abstract", "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
        "debugger", "declare", "default", "delete", "do", "else", "enum", "export", "extends", "false",
        "finally", "for", "from", "function", "get", "if", "implements", "import", "in", "instanceof",
        "interface", "is", "keyof", "let", "module", "namespace", "new", "null", "of", "override",
        "private", "protected", "public", "readonly", "return", "satisfies", "set", "static", "super",
        "switch", "this", "throw", "true", "try", "type", "typeof", "undefined", "var", "void", "while", "yield",
    ]
    private static let pythonKeywords: Set<String> = [
        "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif",
        "else", "except", "False", "finally", "for", "from", "global", "if", "import", "in", "is",
        "lambda", "match", "None", "nonlocal", "not", "or", "pass", "raise", "return", "self", "True",
        "try", "while", "with", "yield",
    ]
    private static let rustKeywords: Set<String> = [
        "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum", "extern",
        "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub",
        "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true", "type", "unsafe",
        "use", "where", "while",
    ]
    private static let goKeywords: Set<String> = [
        "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough", "false",
        "for", "func", "go", "goto", "if", "import", "interface", "map", "nil", "package", "range",
        "return", "select", "struct", "switch", "true", "type", "var",
    ]
    private static let cKeywords: Set<String> = [
        "auto", "bool", "break", "case", "catch", "char", "class", "const", "constexpr", "continue",
        "default", "delete", "do", "double", "else", "enum", "explicit", "extern", "false", "float",
        "for", "goto", "if", "inline", "int", "long", "namespace", "new", "noexcept", "nullptr", "NULL",
        "override", "private", "protected", "public", "return", "short", "signed", "sizeof", "static",
        "struct", "switch", "template", "this", "throw", "true", "try", "typedef", "typename", "union",
        "unsigned", "using", "virtual", "void", "volatile", "while",
    ]
    private static let literalKeywords: Set<String> = ["true", "false", "null", "yes", "no"]
    private static let shellKeywords: Set<String> = [
        "case", "do", "done", "elif", "else", "esac", "export", "fi", "for", "function", "if", "in",
        "local", "readonly", "return", "set", "then", "unset", "until", "while",
    ]
    private static let sqlKeywords: Set<String> = [
        "add", "all", "alter", "and", "as", "asc", "between", "by", "case", "create", "delete", "desc",
        "distinct", "drop", "else", "end", "exists", "false", "from", "group", "having", "in", "index",
        "inner", "insert", "into", "is", "join", "left", "limit", "not", "null", "offset", "on", "or",
        "order", "outer", "primary", "right", "select", "set", "table", "then", "true", "union", "unique",
        "update", "values", "when", "where",
    ]
    private static let jvmKeywords: Set<String> = [
        "abstract", "as", "break", "case", "catch", "class", "companion", "const", "continue", "data",
        "default", "do", "else", "enum", "extends", "false", "final", "finally", "for", "fun", "if",
        "implements", "import", "in", "init", "interface", "internal", "is", "lateinit", "new", "null",
        "object", "open", "override", "package", "private", "protected", "public", "return", "sealed",
        "static", "super", "suspend", "switch", "this", "throw", "throws", "true", "try", "val", "var",
        "void", "when", "while",
    ]
    private static let rubyKeywords: Set<String> = [
        "and", "begin", "break", "case", "class", "def", "do", "else", "elsif", "end", "ensure", "false",
        "for", "if", "in", "module", "next", "nil", "not", "or", "private", "protected", "public", "raise",
        "rescue", "return", "self", "super", "then", "true", "unless", "until", "when", "while", "yield",
    ]
    private static let dartKeywords: Set<String> = [
        "abstract", "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
        "default", "do", "else", "enum", "extends", "extension", "factory", "false", "final", "finally",
        "for", "get", "if", "implements", "import", "in", "is", "late", "mixin", "new", "null", "on",
        "override", "part", "required", "return", "sealed", "set", "static", "super", "switch", "this",
        "throw", "true", "try", "typedef", "var", "void", "while", "with", "yield",
    ]
}
