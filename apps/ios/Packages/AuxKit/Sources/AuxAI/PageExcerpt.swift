import Foundation

/// Trims a long page to the parts that answer a question, so a small context budget still holds the answer.
public enum PageExcerpt {
    static let gap = "\n[…]\n"
    private static let targetChunk = 550
    private static let maxChunk = 700
    private static let headingBreak = 200

    /// The page text cut to `budget` characters: an outline of its headings, the intro, and the chunks that best
    /// match `query` (BM25), in page order. Returns `text` unchanged when it already fits.
    public static func focus(_ text: String, on query: String, budget: Int) -> String {
        guard text.count > budget else { return text }
        guard budget > 0 else { return "" }
        let terms = Array(Set(tokens(query))).sorted()
        let (chunks, headings) = split(text)
        guard !terms.isEmpty, !chunks.isEmpty else { return clip(text, to: budget) }

        let outline = outline(headings, limit: min(600, budget / 4))
        var room = budget - (outline.isEmpty ? 0 : outline.count + 1) - "\n[…]".count
        let intro = chunks[0].rendered
        guard intro.count < room else {
            return outline.isEmpty ? clip(text, to: budget) : outline + "\n" + clip(intro, to: budget - outline.count - 1)
        }
        room -= intro.count

        let scores = score(chunks, terms: terms, numeric: wantsNumbers(query))
        var chosen: Set<Int> = [0]
        let ranked = chunks.indices.dropFirst().sorted { scores[$0] != scores[$1] ? scores[$0] > scores[$1] : $0 < $1 }
        for index in ranked {
            let cost = chunks[index].rendered.count + gap.count
            if cost <= room {
                chosen.insert(index)
                room -= cost
            }
        }

        var body = ""
        var previous: Int?
        for index in chosen.sorted() {
            let chunk = chunks[index]
            if let previous, previous == index - 1 {
                body += "\n" + (chunk.heading == chunks[previous].heading ? chunk.body : chunk.rendered)
            } else if previous != nil {
                body += gap + chunk.rendered
            } else {
                body += chunk.rendered
            }
            previous = index
        }
        if previous != chunks.count - 1 { body += "\n[…]" }
        let result = outline.isEmpty ? body : outline + "\n" + body
        return result.count <= budget ? result : clip(result, to: budget)
    }

    /// Cuts on a word boundary and marks the cut with " […]".
    static func clip(_ text: String, to limit: Int) -> String {
        guard text.count > limit else { return text }
        let marker = " […]"
        guard limit > marker.count else { return String(text.prefix(max(limit, 0))) }
        let head = text.prefix(limit - marker.count)
        var cut = head
        if let space = head.lastIndex(where: \.isWhitespace), head.distance(from: head.startIndex, to: space) > head.count / 2 {
            cut = head[..<space]
        }
        return cut.trimmingCharacters(in: .whitespacesAndNewlines) + marker
    }

    // MARK: Chunking

    struct Chunk {
        var heading: String?
        var lines: [String] = []
        var count = 0

        var body: String { lines.joined(separator: "\n") }
        /// The chunk with its section heading in front, so a chunk from deep in a section keeps its context.
        var rendered: String {
            guard let heading, lines.first != heading else { return body }
            return heading + "\n" + body
        }

        mutating func append(_ line: String) {
            count += line.count + (lines.isEmpty ? 0 : 1)
            lines.append(line)
        }
    }

    static func isHeading(_ line: String) -> Bool {
        let hashes = line.prefix { $0 == "#" }.count
        return (1...6).contains(hashes) && line.dropFirst(hashes).first == " "
    }

    static func split(_ text: String) -> (chunks: [Chunk], headings: [String]) {
        var chunks: [Chunk] = []
        var headings: [String] = []
        var heading: String?
        var current = Chunk()
        func close() {
            if !current.lines.isEmpty { chunks.append(current) }
            current = Chunk(heading: heading)
        }
        for raw in text.split(whereSeparator: \.isNewline) {
            let line = raw.trimmingCharacters(in: .whitespaces)
            guard !line.isEmpty else { continue }
            if isHeading(line) {
                headings.append(line.drop { $0 == "#" }.trimmingCharacters(in: .whitespaces))
                heading = line
                if current.count >= headingBreak { close() }
                if current.lines.isEmpty { current.heading = line }
            }
            for piece in line.count > maxChunk ? pieces(line) : [line] {
                if current.count > 0, current.count >= targetChunk || current.count + piece.count > maxChunk { close() }
                current.append(piece)
            }
        }
        close()
        return (chunks, headings)
    }

    /// Splits one long line at sentence ends, or failing that at spaces.
    static func pieces(_ line: String) -> [String] {
        var result: [String] = []
        var rest = Substring(line)
        while rest.count > targetChunk {
            let window = rest.prefix(targetChunk)
            let floor = window.index(window.startIndex, offsetBy: targetChunk / 2)
            var cut = window.endIndex
            if let sentence = window.range(of: ". ", options: .backwards), sentence.upperBound > floor {
                cut = sentence.upperBound
            } else if let cjkStop = window.lastIndex(where: { $0 == "。" || $0 == "！" || $0 == "？" }), cjkStop > floor {
                cut = window.index(after: cjkStop)
            } else if let space = window.lastIndex(where: \.isWhitespace), space > floor {
                cut = space
            }
            let piece = rest[..<cut].trimmingCharacters(in: .whitespaces)
            if !piece.isEmpty { result.append(piece) }
            rest = rest[cut...]
        }
        let tail = rest.trimmingCharacters(in: .whitespaces)
        if !tail.isEmpty { result.append(tail) }
        return result
    }

    static func outline(_ headings: [String], limit: Int) -> String {
        guard !headings.isEmpty, limit >= 40 else { return "" }
        return clip("Outline: " + headings.prefix(25).joined(separator: " / "), to: limit)
    }

    // MARK: Scoring

    static func score(_ chunks: [Chunk], terms: [String], numeric: Bool) -> [Double] {
        let k1 = 1.2, b = 0.75
        let documents = chunks.map { tokens($0.rendered) }
        let average = max(1, Double(documents.reduce(0) { $0 + $1.count }) / Double(documents.count))
        let wanted = Set(terms)
        var frequency: [String: Int] = [:]
        for document in documents {
            for term in Set(document).intersection(wanted) { frequency[term, default: 0] += 1 }
        }
        let total = Double(documents.count)
        let numbers = numeric ? numberPattern : nil
        return documents.indices.map { index in
            let document = documents[index]
            var counts: [String: Int] = [:]
            for token in document where wanted.contains(token) { counts[token, default: 0] += 1 }
            var score = 0.0
            for term in terms {
                guard let count = counts[term], let found = frequency[term] else { continue }
                let idf = log((total - Double(found) + 0.5) / (Double(found) + 0.5) + 1)
                let tf = Double(count)
                let norm: Double = 1 - b + b * Double(document.count) / average
                score += idf * tf * (k1 + 1) / (tf + k1 * norm)
            }
            if let numbers, chunks[index].body.firstMatch(of: numbers) != nil { score += 0.5 }
            return score
        }
    }

    private static let numericCues = ["price", "pricing", "cost", "how much", "cheap", "expensive", "fee", "when", "date", "release", "deadline", "schedule", "what time"]

    static func wantsNumbers(_ query: String) -> Bool {
        let lowered = query.lowercased()
        return numericCues.contains { lowered.contains($0) }
    }

    private static var numberPattern: Regex<AnyRegexOutput>? {
        try? Regex(#"[$€£¥]\s?\d|\d[\d,.]*\s?(usd|eur|gbp|dollars?)\b|\b(19|20)\d{2}\b|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}\b|\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b"#)
            .ignoresCase()
    }

    // MARK: Terms

    static func tokens(_ text: String) -> [String] {
        let lowered = text.lowercased()
        var result: [String] = []
        var index = lowered.startIndex
        while index < lowered.endIndex {
            let character = lowered[index]
            if character.isUnspacedScript {
                var run: [Character] = []
                while index < lowered.endIndex, lowered[index].isUnspacedScript {
                    run.append(lowered[index])
                    index = lowered.index(after: index)
                }
                if run.count == 1 {
                    result.append(String(run[0]))
                } else {
                    for offset in 0..<(run.count - 1) {
                        result.append(String(run[offset...offset + 1]))
                    }
                }
            } else if character.isLetter || character.isNumber {
                let start = index
                while index < lowered.endIndex {
                    let ch = lowered[index]
                    guard !ch.isUnspacedScript, ch.isLetter || ch.isNumber else { break }
                    index = lowered.index(after: index)
                }
                let word = String(lowered[start..<index])
                guard word.count > 1 || word.allSatisfy(\.isNumber), !stopwords.contains(word) else { continue }
                result.append(stem(word))
            } else {
                index = lowered.index(after: index)
            }
        }
        return result
    }

    /// Crude suffix stripping, enough that "prices", "priced" and "pricing" all meet "price".
    static func stem(_ word: String) -> String {
        guard word.count > 3, word.allSatisfy({ $0.isASCII && $0.isLetter }) else { return word }
        var stem = word
        if stem.hasSuffix("ies"), stem.count > 4 {
            stem = String(stem.dropLast(3)) + "y"
        } else if stem.hasSuffix("sses") {
            stem.removeLast(2)
        } else if ["ches", "shes", "xes", "zes"].contains(where: stem.hasSuffix) {
            stem.removeLast(2)
        } else if stem.hasSuffix("s"), !stem.hasSuffix("ss"), !stem.hasSuffix("us"), !stem.hasSuffix("is") {
            stem.removeLast()
        } else if stem.hasSuffix("ing"), stem.count > 5 {
            stem.removeLast(3)
        } else if stem.hasSuffix("ed"), stem.count > 4 {
            stem.removeLast(2)
        }
        if stem.hasSuffix("e"), stem.count > 4 { stem.removeLast() }
        return stem
    }

    static let stopwords: Set<String> = [
        "a", "about", "above", "after", "again", "against", "all", "am", "an", "and", "any", "are", "as", "at",
        "be", "because", "been", "before", "being", "below", "between", "both", "but", "by", "can", "could",
        "did", "do", "does", "doing", "down", "during", "each", "few", "for", "from", "further", "had", "has",
        "have", "having", "he", "her", "here", "hers", "him", "his", "how", "i", "if", "in", "into", "is", "it",
        "its", "itself", "just", "me", "more", "most", "much", "my", "no", "nor", "not", "now", "of", "off", "on",
        "once", "only", "or", "other", "our", "ours", "out", "over", "own", "please", "same", "she", "should",
        "so", "some", "such", "tell", "than", "that", "the", "their", "theirs", "them", "then", "there", "these",
        "they", "this", "those", "through", "to", "too", "under", "until", "up", "us", "very", "was", "we",
        "were", "what", "when", "where", "which", "while", "who", "whom", "why", "will", "with", "would", "you",
        "your", "yours", "page", "site",
    ]
}
