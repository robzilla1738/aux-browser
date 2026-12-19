import Foundation

/// Checks that a quoted citation really appears in its source, and builds links that jump to it.
public enum QuoteCheck {
    /// The span of `source` that `quote` comes from, with the source's own casing and spacing, or nil when the
    /// quote isn't there. Ignores case, punctuation, quote styles and whitespace; quotes of four or more words may
    /// also differ slightly, as long as at least 80% of their four-word runs appear close together in the source.
    public static func locate(_ quote: String, in source: String) -> String? {
        let needle = words(in: quote).map(\.text)
        let haystack = words(in: source)
        let count = needle.count
        guard count > 0, haystack.count >= count else { return nil }

        for start in 0...(haystack.count - count) where haystack[start].text == needle[0] {
            if (1..<count).allSatisfy({ haystack[start + $0].text == needle[$0] }) {
                return span(of: haystack, from: start, through: start + count - 1, in: source)
            }
        }
        guard count >= shingle, haystack.count >= shingle else { return nil }

        var wanted: [String: Int] = [:]
        for index in 0...(count - shingle) {
            let key = needle[index..<index + shingle].joined(separator: " ")
            if wanted[key] == nil { wanted[key] = index }
        }
        let hits = (0...(haystack.count - shingle)).map { start in
            wanted[haystack[start..<start + shingle].map(\.text).joined(separator: " ")]
        }
        let window = count + max(2, count / 5)
        var best: (matched: Int, first: Int, last: Int)?
        for start in hits.indices where hits[start] != nil {
            var matched = Set<Int>()
            var last = start
            var index = start
            while index < hits.count, index + shingle <= start + window {
                if let hit = hits[index] {
                    matched.insert(hit)
                    last = index
                }
                index += 1
            }
            if matched.count > best?.matched ?? 0 { best = (matched.count, start, last) }
        }
        guard let best, Double(best.matched) >= 0.8 * Double(wanted.count), let head = hits[best.first], let tail = hits[best.last] else { return nil }
        // Stretch the span over quote words the matched runs missed at either end, such as a changed last word.
        let first = max(0, best.first - head)
        let last = min(haystack.count - 1, best.last + count - 1 - tail)
        return span(of: haystack, from: first, through: last, in: source)
    }

    /// A URL text-fragment directive (`#:~:text=…`) that highlights `span`. Spans longer than eight words use a
    /// start,end range of their first and last four words.
    public static func textFragment(for span: String) -> String {
        let words = span.split(whereSeparator: \.isWhitespace).map(String.init)
        let directive = words.count <= 8
            ? encode(words.joined(separator: " "))
            : encode(words.prefix(4).joined(separator: " ")) + "," + encode(words.suffix(4).joined(separator: " "))
        return "#:~:text=" + directive
    }

    /// Splits a finished or streaming answer into its visible body and the hidden `<quotes>` block, keyed by
    /// source number. A quote still being streamed is left out until its line is complete.
    public static func parseQuotes(_ answer: String) -> (body: String, quotes: [Int: [String]]) {
        let body = visibleText(answer).trimmingCharacters(in: .whitespacesAndNewlines)
        guard let open = answer.range(of: "<quotes>", options: .caseInsensitive) else { return (body, [:]) }
        let rest = answer[open.upperBound...]
        let close = rest.range(of: "</quotes>", options: .caseInsensitive)
        let lines = (close.map { rest[..<$0.lowerBound] } ?? rest).split(separator: "\n", omittingEmptySubsequences: false)

        var quotes: [Int: [String]] = [:]
        var number: Int?
        for (index, raw) in lines.enumerated() {
            let complete = close != nil || index < lines.count - 1
            var line = raw.drop(while: \.isWhitespace)
            if let (found, remainder) = leadingNumber(line) {
                number = found
                line = remainder
            }
            guard let number else { continue }
            for quote in quoted(line, complete: complete) where !(quotes[number]?.contains(quote) ?? false) {
                quotes[number, default: []].append(quote)
            }
        }
        return (body, quotes)
    }

    /// The part of a streaming answer to show: everything before `<quotes`, including a tag that has only partly
    /// arrived, such as a trailing `<quo`.
    public static func visibleText(_ streaming: String) -> String {
        let tag = "<quotes"
        if let start = streaming.range(of: tag, options: .caseInsensitive) {
            return trimmingTrailingWhitespace(streaming[..<start.lowerBound])
        }
        for length in stride(from: tag.count - 1, through: 1, by: -1) where streaming.suffix(length).lowercased() == tag.prefix(length) {
            return trimmingTrailingWhitespace(streaming.dropLast(length))
        }
        return streaming
    }

    // MARK: Matching

    private static let shingle = 4

    struct Word {
        var text: String
        var range: Range<String.Index>
    }

    /// Lowercased, accent-folded words with their ranges in `text`. Apostrophes inside a word are dropped, so
    /// "don’t" and "dont" match; every other non-alphanumeric character separates words.
    static func words(in text: String) -> [Word] {
        var result: [Word] = []
        var current = ""
        var start: String.Index?
        var end = text.startIndex
        var index = text.startIndex
        func finish() {
            guard let begin = start else { return }
            result.append(Word(text: current.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil), range: begin..<end))
            current = ""
            start = nil
        }
        while index < text.endIndex {
            let character = text[index]
            let next = text.index(after: index)
            if character.isLetter || character.isNumber {
                if start == nil { start = index }
                current.append(character)
                end = next
            } else if !(start != nil && "'’ʼ‘".contains(character) && next < text.endIndex && text[next].isLetter) {
                finish()
            }
            index = next
        }
        finish()
        return result
    }

    private static func span(of words: [Word], from first: Int, through last: Int, in source: String) -> String {
        String(source[words[first].range.lowerBound..<words[last].range.upperBound])
    }

    // MARK: Fragments

    /// Unreserved characters minus "-", which text fragments reserve along with "," and "&".
    private static let fragmentAllowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~")

    private static func encode(_ text: String) -> String {
        text.addingPercentEncoding(withAllowedCharacters: fragmentAllowed) ?? text
    }

    // MARK: Parsing

    private static let quoteMarks: Set<Character> = ["\"", "“", "”", "„", "«", "»"]

    /// A `[3]`, `3.`, `3:` or `3)` label at the start of a line.
    private static func leadingNumber(_ line: Substring) -> (Int, Substring)? {
        var rest = line
        let bracketed = rest.first == "["
        if bracketed { rest = rest.dropFirst() }
        let digits = rest.prefix { $0.isASCII && $0.isNumber }
        guard !digits.isEmpty, digits.count <= 4, let number = Int(digits) else { return nil }
        rest = rest.dropFirst(digits.count)
        if bracketed {
            guard rest.first == "]" else { return nil }
            rest = rest.dropFirst()
            if let mark = rest.first, ".:)".contains(mark) { rest = rest.dropFirst() }
        } else {
            guard let mark = rest.first, ".:)".contains(mark) else { return nil }
            rest = rest.dropFirst()
        }
        return (number, rest.drop(while: \.isWhitespace))
    }

    private static func quoted(_ line: Substring, complete: Bool) -> [String] {
        var found: [String] = []
        var rest = line
        guard rest.contains(where: quoteMarks.contains) else {
            let text = rest.trimmingCharacters(in: .whitespaces)
            return complete && !text.isEmpty ? [text] : []
        }
        while let open = rest.firstIndex(where: quoteMarks.contains) {
            let inside = rest[rest.index(after: open)...]
            guard let close = inside.firstIndex(where: quoteMarks.contains) else {
                if complete { found.append(inside.trimmingCharacters(in: .whitespaces)) }
                break
            }
            found.append(inside[..<close].trimmingCharacters(in: .whitespaces))
            rest = inside[inside.index(after: close)...]
        }
        return found.filter { !$0.isEmpty }
    }

    private static func trimmingTrailingWhitespace(_ text: Substring) -> String {
        var text = text
        while text.last?.isWhitespace == true { text.removeLast() }
        return String(text)
    }
}
