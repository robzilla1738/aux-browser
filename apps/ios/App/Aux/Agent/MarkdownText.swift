import AuxCore
import SwiftUI

/// Renders the Markdown the agent writes: headings, lists, quotes, code and inline styles.
/// Citations like [2] become small tappable chips, once the answer is done only those with a source to open;
/// a number without one stays plain text rather than a chip that goes nowhere.
///
/// While text streams in, a reveal front moves through it at an even pace no matter how the
/// network chunks it. Whole words are laid out before they show, so lines never reflow under
/// the reader; glyphs fade in just behind the front, and half-written syntax stays hidden.
struct MarkdownText: View {
    var text: String
    var citations: [Citation] = []
    var isStreaming = false

    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pacer = StreamPacer()
    @State private var parsed = BlockCache()

    var body: some View {
        let visible = reduceMotion ? text : (pacer.isActive ? pacer.visible : (isStreaming ? "" : text))
        let live = isStreaming || (!reduceMotion && pacer.isRevealing)
        let blocks = parsed.blocks(of: visible, live: live, generation: !reduceMotion && pacer.isActive ? pacer.generation : nil)
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
                let isFront = live && index == blocks.count - 1
                let paused = !isFront || !pacer.isRevealing || reduceMotion
                TimelineView(RevealSchedule(paused: paused)) { _ in
                    view(for: block, hidden: isFront && !reduceMotion ? pacer.hiddenTail : nil)
                }
                .padding(.top, index == 0 ? 0 : Self.gap(after: blocks[index - 1], before: block))
            }
            if !reduceMotion && pacer.isWaiting {
                StreamingPulse()
                    .padding(.top, blocks.isEmpty ? 0 : 14)
                    .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
        .animation(.easeOut(duration: 0.25), value: pacer.isWaiting)
        .onAppear {
            if !reduceMotion { pacer.start(text: text, streaming: isStreaming, animated: isStreaming) }
        }
        .onChange(of: text) {
            if !reduceMotion { pacer.update(text: text, streaming: isStreaming) }
        }
        .onChange(of: isStreaming) {
            if !reduceMotion { pacer.update(text: text, streaming: isStreaming) }
        }
        .onChange(of: reduceMotion) { _, reduced in
            if reduced { pacer.stop() }
            else { pacer.start(text: text, streaming: isStreaming, animated: false) }
        }
        .onDisappear { pacer.stop() }
    }

    /// Room between two blocks: a list's items sit close, a paragraph gets air, and a heading opens a new part.
    static func gap(after previous: Block, before block: Block) -> CGFloat {
        switch (previous, block) {
        case (_, .heading): 26
        case (.heading, _): 10
        case (.bullet, .bullet): 9
        default: 16
        }
    }

    @ViewBuilder
    private func view(for block: Block, hidden: Double?) -> some View {
        let reveal = RevealRenderer(hidden: hidden)
        switch block {
        case .heading(let level, let content):
            linked(content, font: level <= 2 ? AuxFont.title : AuxFont.headline, hidden: hidden)
                .foregroundStyle(palette.ink)
        case .paragraph(let content):
            linked(content, hidden: hidden)
                .lineSpacing(5)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
        case .bullet(let content, let marker, let depth):
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text(marker)
                    .font(marker == "•" ? AuxFont.headline : AuxFont.row)
                    .foregroundStyle(palette.inkTertiary)
                    .frame(minWidth: 14, alignment: .trailing)
                linked(content, hidden: hidden)
                    .lineSpacing(5)
                    .foregroundStyle(palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.leading, CGFloat(depth) * 18)
        case .quote(let content):
            linked(content, font: AuxFont.body, hidden: hidden)
                .foregroundStyle(palette.inkSecondary)
                .padding(.leading, 14)
                .overlay(alignment: .leading) {
                    Capsule().fill(palette.ink.opacity(0.25)).frame(width: 3)
                }
        case .visual(let source, true):
            ReplyVisualCard(source: source)
        case .visual(_, false) where isStreaming || pacer.isRevealing:
            VStack(spacing: 0) {
                LoadingSkeleton(.lines, count: 1)
                    .padding(.horizontal, 16)
                    .frame(height: ReplyVisualCard.toolbarHeight)
                LoadingSkeleton(.preview).frame(height: ReplyVisualCard.previewHeight)
            }
            .background(palette.ink.opacity(0.04), in: .rect(cornerRadius: 16))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Building visual")
        case .code(let code), .visual(let code, false):
            ScrollView(.horizontal, showsIndicators: false) {
                Text(code)
                    .font(AuxFont.code)
                    .foregroundStyle(palette.ink)
                    .textRenderer(reveal)
                    .padding(14)
            }
            .background(palette.ink.opacity(0.07), in: .rect(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(palette.ink.opacity(0.08), lineWidth: 0.5))
            .overlay(alignment: .topTrailing) {
                // Once it's written: a block still streaming in would copy half of itself.
                if hidden == nil { CopyCodeButton(code: code) }
            }
        case .rule:
            Divider().overlay(palette.hairline)
        }
    }

    /// A block's inline text, its links opening on a tap near them.
    private func linked(_ source: String, font: Font = AuxFont.body, hidden: Double?) -> LinkedText {
        let attributed = inline(source, font: font)
        var links: [LinkedText.Link] = []
        var seen = Set<URL>()
        for run in attributed.runs {
            guard let url = run.link, seen.insert(url).inserted else { continue }
            let title: String
            if url.scheme == "aux-cite", let id = url.host().flatMap(Int.init) {
                title = citations.first { $0.id == id }?.title ?? "Source \(id)"
            } else {
                title = String(attributed[run.range].characters).trimmingCharacters(in: .whitespaces)
            }
            links.append(.init(title: title, url: url))
        }
        return LinkedText(text: inlineText(attributed), links: links, hidden: hidden)
    }

    /// Inline text as one `Text`. Each link is its own piece tagged with where it goes, for `LinkedText` to find it,
    /// and a citation also for the renderer to draw it as a pill. Text's own link handling is left out: it answers only
    /// a touch right on the glyphs, too fine for a finger on a citation's number.
    private func inlineText(_ attributed: AttributedString) -> Text {
        var text = Text(verbatim: "")
        var pending = AttributedString()
        var chips = 0
        func flush() {
            guard !pending.characters.isEmpty else { return }
            text = Text("\(text)\(Text(pending))")
            pending = AttributedString()
        }
        for run in attributed.runs {
            var piece = AttributedString(attributed[run.range])
            guard let url = run.link else {
                if run.inlinePresentationIntent?.contains(.code) == true {
                    flush()
                    text = Text("\(text)\(Text(piece).customAttribute(CodeSpan(color: palette.ink.opacity(0.08))))")
                } else {
                    pending.append(piece)
                }
                continue
            }
            flush()
            piece.link = nil
            var link = Text(piece).customAttribute(LinkTarget(url: url))
            if url.scheme == "aux-cite" {
                chips += 1
                link = link.customAttribute(CitationChip(color: palette.ink, id: chips))
            }
            text = Text("\(text)\(link)")
        }
        flush()
        return text
    }

    /// Styled inline text, cached by source so streaming only re-parses the block that's growing.
    private func inline(_ source: String, font: Font = AuxFont.body) -> AttributedString {
        let cited = isStreaming || pacer.isRevealing ? nil : Set(citations.map(\.id))
        return InlineCache.shared.value(for: source, font: font, palette: palette, cited: cited) {
            Self.styled(source, font: font, palette: palette, cited: cited)
        }
    }
    /// `cited` is the numbers with a source; nil while the answer streams, when any number may be one.
    static func styled(_ source: String, font: Font, palette: AuxPalette, cited: Set<Int>?) -> AttributedString {
        let parsed = (try? AttributedString(markdown: source, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(source)
        var attributed = Markdown.citationLinks(in: parsed, cited: cited)
        attributed.font = font
        for run in attributed.runs {
            let intent = run.inlinePresentationIntent ?? []
            if intent.contains(.code) {
                // Its box is drawn by `RevealRenderer` (`CodeSpan`), so it grows with the reveal.
                attributed[run.range].font = AuxFont.code
            } else {
                var emphasized = font
                if intent.contains(.stronglyEmphasized) { emphasized = emphasized.weight(.semibold) }
                if intent.contains(.emphasized) { emphasized = emphasized.italic() }
                attributed[run.range].font = emphasized
            }
            if let link = run.link {
                if link.scheme == "aux-cite" {
                    attributed[run.range].font = .custom("Geist-SemiBold", size: 12)
                    attributed[run.range].foregroundColor = palette.inkSecondary
                    attributed[run.range].baselineOffset = 2
                } else {
                    attributed[run.range].foregroundColor = palette.ink
                    attributed[run.range].underlineStyle = .single
                }
            }
            if intent.contains(.strikethrough) {
                attributed[run.range].strikethroughStyle = .single
            }
        }
        return attributed
    }

    enum Block: Equatable {
        case heading(Int, String)
        case paragraph(String)
        case bullet(String, marker: String, depth: Int)
        case quote(String)
        case code(String)
        case visual(String, complete: Bool)
        case rule

        var isCode: Bool {
            switch self {
            case .code, .visual: true
            default: false
            }
        }

        /// Blocks whose text can carry the caret at its end.
        var isInline: Bool {
            switch self {
            case .code, .visual, .rule: false
            default: true
            }
        }

        static func parse(_ text: String) -> [Block] {
            var blocks: [Block] = []
            var paragraph: [String] = []
            var quote: [String] = []
            var fence: Markdown.Fence?
            var code: [String]?

            func flushParagraph() {
                if !paragraph.isEmpty {
                    blocks.append(.paragraph(paragraph.joined(separator: " ")))
                    paragraph = []
                }
            }

            func flushQuote() {
                if !quote.isEmpty {
                    blocks.append(.quote(quote.joined(separator: "\n")))
                    quote = []
                }
            }

            func flush() {
                flushParagraph()
                flushQuote()
            }

            for rawLine in Markdown.narrowTables(text).components(separatedBy: "\n") {
                let line = rawLine.trimmingCharacters(in: .whitespaces)
                let visual = fence?.visual == true
                if Markdown.Fence.consume(rawLine[...], open: &fence) {
                    if let open = code {
                        let source = open.joined(separator: "\n")
                        blocks.append(visual ? .visual(source, complete: true) : .code(source))
                        code = nil
                    } else {
                        flush()
                        code = []
                    }
                    continue
                }
                if code != nil {
                    code?.append(rawLine)
                    continue
                }
                if line.isEmpty {
                    flush()
                    continue
                }
                let depth = (rawLine.prefix { $0 == " " }.count) / 2
                if let match = line.firstMatch(of: /^(#{1,6})\s+(.*)$/) {
                    flush()
                    blocks.append(.heading(match.output.1.count, String(match.output.2)))
                } else if let match = line.firstMatch(of: /^[-*+•]\s+(.*)$/) {
                    flush()
                    blocks.append(.bullet(String(match.output.1), marker: "•", depth: depth))
                } else if let match = line.firstMatch(of: /^(\d+)[.)]\s+(.*)$/) {
                    flush()
                    blocks.append(.bullet(String(match.output.2), marker: "\(match.output.1).", depth: depth))
                } else if let match = line.firstMatch(of: /^>\s?(.*)$/) {
                    flushParagraph()
                    quote.append(String(match.output.1))
                } else if line.allSatisfy({ $0 == "-" || $0 == "*" || $0 == "_" }), line.count >= 3 {
                    flush()
                    blocks.append(.rule)
                } else {
                    flushQuote()
                    paragraph.append(line)
                }
            }
            if let open = code {
                let source = open.joined(separator: "\n")
                blocks.append(fence?.visual == true ? .visual(source, complete: false) : .code(source))
            }
            flush()
            return blocks
        }
    }
}

enum Markdown {
    /// All block passes share the CommonMark rule for opening and closing a fenced block.
    struct Fence {
        let marker: Character
        let width: Int
        let visual: Bool

        static func consume(_ raw: Substring, open: inout Fence?) -> Bool {
            let indent = raw.prefix { $0 == " " }.count
            guard indent <= 3 else { return false }
            let line = raw.dropFirst(indent)
            guard let marker = line.first, marker == "`" || marker == "~" else { return false }
            let width = line.prefix { $0 == marker }.count
            guard width >= 3 else { return false }
            let tail = line.dropFirst(width)
            if let fence = open {
                guard marker == fence.marker, width >= fence.width, tail.allSatisfy(\.isWhitespace) else { return false }
                open = nil
            } else {
                guard marker != "`" || !tail.contains("`") else { return false }
                open = Fence(marker: marker, width: width, visual: tail.trimmingCharacters(in: .whitespaces) == "visual")
            }
            return true
        }
    }

    /// The Markdown parser identifies literal code and real links before citations are styled.
    static func citationLinks(in parsed: AttributedString, cited: Set<Int>?) -> AttributedString {
        guard cited?.isEmpty != true else { return parsed }
        var result = AttributedString()
        var nextToCitation = false
        for run in parsed.runs {
            let piece = parsed[run.range]
            guard run.link == nil, run.inlinePresentationIntent?.contains(.code) != true else {
                result.append(AttributedString(piece))
                nextToCitation = false
                continue
            }
            let text = String(piece.characters)
            var start = text.startIndex
            for match in text.matches(of: /[ \t]*\[([0-9]+(?:[ \t]*,[ \t]*[0-9]+)*)\]/) {
                let numbers = match.output.1.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
                let valid = numbers.compactMap { number -> (String, URL)? in
                    guard let id = Int(number), id > 0, cited?.contains(id) ?? true,
                          let url = URL(string: "aux-cite://\(id)") else { return nil }
                    return (number, url)
                }
                guard !valid.isEmpty else { continue }
                let before = text[start..<match.range.lowerBound]
                result.append(AttributedString(String(before), attributes: run.attributes))
                for (offset, entry) in valid.enumerated() {
                    if offset > 0 || match.output.0.first?.isWhitespace == true || (before.isEmpty && nextToCitation) {
                        var space = AttributedString(" ", attributes: run.attributes)
                        space.kern = 3
                        result.append(space)
                    }
                    // The word joiners keep both padding spaces with the number when the line wraps.
                    var chip = AttributedString("\u{00A0}\u{2060}\(entry.0)\u{2060}\u{00A0}", attributes: run.attributes)
                    chip.link = entry.1
                    result.append(chip)
                }
                nextToCitation = true
                start = match.range.upperBound
            }
            if start < text.endIndex {
                result.append(AttributedString(String(text[start...]), attributes: run.attributes))
                nextToCitation = false
            }
        }
        return result
    }

    /// Wide AI tables become stacked entries that fit the phone without horizontal scrolling.
    static func narrowTables(_ source: String) -> String {
        let lines = source.components(separatedBy: "\n")
        var result: [String] = []
        var index = 0
        var fence: Fence?
        while index < lines.count {
            let line = lines[index]
            if Fence.consume(line[...], open: &fence) || fence != nil {
                result.append(line)
                index += 1
                continue
            }
            let headers = tableCells(line)
            if headers.count > 1, index + 1 < lines.count {
                let separator = tableCells(lines[index + 1])
                if separator.count == headers.count, separator.allSatisfy({ $0.wholeMatch(of: /:?-{1,}:?/) != nil }) {
                    index += 2
                    result.append("")
                    while index < lines.count {
                        let rawRow = lines[index]
                        var cells = tableCells(rawRow)
                        let trimmedRow = rawRow.trimmingCharacters(in: .whitespaces)
                        if cells.count == headers.count + 1,
                           !trimmedRow.hasPrefix("|"),
                           trimmedRow.hasSuffix("|") && !trimmedRow.hasSuffix("\\|"),
                           cells.last == "" {
                            cells.removeLast()
                        }
                        guard cells.count == headers.count else { break }
                        result.append("### \(cells[0])")
                        for column in 1..<headers.count {
                            let header = headers[column].replacingOccurrences(of: "**", with: "")
                            let value = cells[column]
                            guard !value.isEmpty else { continue }
                            result.append("- **\(header):** \(value)")
                        }
                        result.append("")
                        index += 1
                    }
                    continue
                }
            }
            result.append(line)
            index += 1
        }
        return result.joined(separator: "\n")
    }

    private static func tableCells(_ line: String) -> [String] {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        let hasLeadingPipe = trimmed.hasPrefix("|")
        let hasTrailingPipe = trimmed.hasSuffix("|") && !trimmed.hasSuffix("\\|")
        var cells = [""]
        var escaped = false
        var inCode = false
        for character in trimmed {
            if escaped {
                cells[cells.count - 1].append(character)
                escaped = false
            } else if character == "\\" {
                cells[cells.count - 1].append(character)
                escaped = true
            } else if character == "`" {
                inCode.toggle()
                cells[cells.count - 1].append(character)
            } else if character == "|", !inCode {
                cells.append("")
            } else {
                cells[cells.count - 1].append(character)
            }
        }
        cells = cells.map { $0.trimmingCharacters(in: .whitespaces) }
        if hasLeadingPipe && hasTrailingPipe {
            if cells.first == "" { cells.removeFirst() }
            if cells.last == "" { cells.removeLast() }
        } else if hasLeadingPipe, cells.count > 2, cells.first == "" {
            cells.removeFirst()
        }
        return cells
    }

    /// Makes a partly streamed answer render cleanly: closes open bold and code spans, and hides
    /// syntax that's only half there (a citation's "[1", a link's "](http…", a bare list marker).
    static func stabilize(_ source: String) -> String {
        let lines = source.split(separator: "\n", omittingEmptySubsequences: false)
        var fence: Fence?
        var lastIsFence = false
        for line in lines {
            lastIsFence = Fence.consume(line, open: &fence)
        }
        if fence != nil || lastIsFence { return source }
        guard let last = lines.last else { return source }
        if last.wholeMatch(of: /\s*([-*+•]|\d+[.)]|#{1,6}|>)\s*/) != nil {
            return lines.dropLast().joined(separator: "\n")
        }

        let tail = inlineCodeTail(of: last)
        if let width = tail.openWidth { return source + String(repeating: "`", count: width) }
        var line = String(source[tail.start...])
        if let r = line.range(of: #"\]\([^)\n]*$"#, options: .regularExpression) {
            line.removeSubrange(r)
            if let open = line.range(of: "[", options: .backwards) { line.remove(at: open.lowerBound) }
        }
        if let r = line.range(of: #"\[\d{0,2}$"#, options: .regularExpression) {
            line.removeSubrange(r)
        } else if let r = line.range(of: #"\[[^\]\n]*$"#, options: .regularExpression) {
            line.remove(at: r.lowerBound)
        }

        // A lone trailing "*" is usually the first half of "**".
        if line.hasSuffix("*"), !line.hasSuffix("**") { line.removeLast() }
        if line.components(separatedBy: "**").count % 2 == 0 {
            if line.hasSuffix("**") { line.removeLast(2) } else { line += "**" }
        }
        return source[..<tail.start] + line
    }

    /// The span at the end of the line, or the prose after the last closed code span.
    private static func inlineCodeTail(of line: Substring) -> (start: String.Index, openWidth: Int?) {
        var index = line.startIndex
        var start = index
        var openWidth: Int?
        while index < line.endIndex {
            if line[index] == "\\", openWidth == nil {
                line.formIndex(after: &index)
                if index < line.endIndex { line.formIndex(after: &index) }
                continue
            }
            guard line[index] == "`" else {
                line.formIndex(after: &index)
                continue
            }
            let delimiter = line[index...].prefix { $0 == "`" }
            index = delimiter.endIndex
            if delimiter.count == openWidth {
                openWidth = nil
                start = index
            } else if openWidth == nil {
                openWidth = delimiter.count
            }
        }
        return (start, openWidth)
    }
}

/// Styled inline text keyed by its source, so blocks that are done streaming aren't re-parsed.
@MainActor
final class InlineCache {
    static let shared = InlineCache()

    private final class CacheEntry {
        let value: AttributedString
        init(_ value: AttributedString) { self.value = value }
    }

    private final class CacheKey: NSObject {
        let isDark: Bool
        let accent: String
        let fontDescription: String
        let cited: Set<Int>?
        let source: String

        init(isDark: Bool, accent: String, fontDescription: String, cited: Set<Int>?, source: String) {
            self.isDark = isDark
            self.accent = accent
            self.fontDescription = fontDescription
            self.cited = cited
            self.source = source
        }

        override var hash: Int {
            var hasher = Hasher()
            hasher.combine(isDark)
            hasher.combine(accent)
            hasher.combine(fontDescription)
            hasher.combine(cited)
            hasher.combine(source)
            return hasher.finalize()
        }

        override func isEqual(_ object: Any?) -> Bool {
            guard let other = object as? CacheKey else { return false }
            return isDark == other.isDark
                && accent == other.accent
                && fontDescription == other.fontDescription
                && cited == other.cited
                && source == other.source
        }
    }

    private let store: NSCache<CacheKey, CacheEntry> = {
        let cache = NSCache<CacheKey, CacheEntry>()
        cache.countLimit = 600
        return cache
    }()

    func value(for source: String, font: Font, palette: AuxPalette, cited: Set<Int>?, make: () -> AttributedString) -> AttributedString {
        let key = CacheKey(
            isDark: palette.isDark,
            accent: String(describing: palette.accent),
            fontDescription: String(describing: font),
            cited: cited,
            source: source
        )
        if let hit = store.object(forKey: key) { return hit.value }
        let made = make()
        store.setObject(CacheEntry(made), forKey: key)
        return made
    }
}

/// Where a link in the text goes.
struct LinkTarget: TextAttribute {
    var url: URL
}

/// Where each link in a block of text was laid out, noted as the text draws, so a tap near one can open it.
final class LinkSpots: @unchecked Sendable {
    private var spots: [(rect: CGRect, url: URL)] = []

    func record(_ layout: Text.Layout) {
        var found: [(rect: CGRect, url: URL)] = []
        for line in layout {
            for run in line {
                if let target = run[LinkTarget.self] { found.append((run.typographicBounds.rect, target.url)) }
            }
        }
        spots = found
    }

    /// The link under `point`, or the closest one within a fingertip of it.
    func url(near point: CGPoint, reach: CGFloat = 16) -> URL? {
        var best: (distance: CGFloat, url: URL)?
        for spot in spots {
            let dx = max(spot.rect.minX - point.x, 0, point.x - spot.rect.maxX)
            let dy = max(spot.rect.minY - point.y, 0, point.y - spot.rect.maxY)
            let distance = (dx * dx + dy * dy).squareRoot()
            if distance <= reach, distance < best?.distance ?? .infinity { best = (distance, spot.url) }
        }
        return best?.url
    }
}

/// A block of the answer's text: revealed as it streams, and a tap on or near a link opens it, through the
/// environment's `openURL`. VoiceOver offers each link as an action.
struct LinkedText: View {
    struct Link: Equatable {
        var title: String
        var url: URL
    }

    var text: Text
    var links: [Link]
    var hidden: Double?
    @State private var spots = LinkSpots()
    @Environment(\.openURL) private var openURL

    var body: some View {
        text
            .textRenderer(RevealRenderer(hidden: hidden, spots: links.isEmpty ? nil : spots))
            .gesture(SpatialTapGesture().onEnded { tap in
                if let url = spots.url(near: tap.location) { openURL(url) }
            }, including: links.isEmpty ? .subviews : .all)
            .accessibilityActions {
                ForEach(links, id: \.url) { link in
                    Button(link.title) { openURL(link.url) }
                }
            }
    }
}

/// Marks inline code so `RevealRenderer` draws its box behind only the glyphs shown so far.
struct CodeSpan: TextAttribute {
    var color: Color
}

/// Marks a citation so `RevealRenderer` draws a rounded pill behind it. `id` tells one
/// citation from the next when layout splits them into several runs.
struct CitationChip: TextAttribute {
    var color: Color
    var id: Int
}

/// Draws text with its last `hidden` glyphs not yet shown and the ones just behind them fading in,
/// so new words appear like ink settling rather than popping in.
struct RevealRenderer: TextRenderer {
    /// Glyphs at the end still ahead of the reveal front. Fractional, so the front glides.
    /// Negative once the front has passed the end and the last glyphs are finishing their fade;
    /// nil when everything is fully drawn.
    var hidden: Double?
    /// Where the text's links land, kept for taps.
    var spots: LinkSpots?
    /// How many glyphs the fade spans behind the front.
    static let width = StreamPacer.fadeWidth

    func draw(layout: Text.Layout, in context: inout GraphicsContext) {
        spots?.record(layout)
        let width = Self.width
        guard let hidden, hidden > -width + 0.01 else {
            for line in layout {
                for chip in Self.chips(in: line) { chip.fill(in: context) }
                for run in line {
                    if let code = run[CodeSpan.self] { Self.fillCode(run.typographicBounds.rect, code.color, in: context) }
                }
                context.draw(line)
            }
            return
        }
        var total = 0
        for line in layout { for run in line { total += run.count } }
        var index = 0
        for line in layout {
            var starts: [Int] = []
            var cursor = index
            for run in line {
                starts.append(cursor)
                cursor += run.count
            }
            for chip in Self.chips(in: line) {
                let progress = (Double(total - 1 - starts[chip.firstRun]) - hidden + 1) / width
                guard progress > 0 else { continue }
                var faded = context
                faded.opacity = min(progress, 1)
                chip.fill(in: faded)
            }
            let lineCount = line.reduce(0) { $0 + $1.count }
            let lineEnd = index + lineCount - 1
            let lineIsRevealed = lineCount > 0 && (Double(total - 1 - lineEnd) - hidden + 1) / width >= 1
            if lineIsRevealed {
                for run in line {
                    if let code = run[CodeSpan.self] { Self.fillCode(run.typographicBounds.rect, code.color, in: context) }
                }
                context.draw(line)
                index += lineCount
                continue
            }
            for run in line {
                if let code = run[CodeSpan.self] {
                    // The box covers the glyphs the front has reached, at the opacity of the first one.
                    var shown: CGRect?
                    var first: Double?
                    for (offset, glyph) in run.enumerated() {
                        let progress = (Double(total - 1 - index - offset) - hidden + 1) / width
                        guard progress > 0 else { break }
                        if first == nil { first = progress }
                        shown = shown.map { $0.union(glyph.typographicBounds.rect) } ?? glyph.typographicBounds.rect
                    }
                    if let shown, let first {
                        var faded = context
                        faded.opacity = min(first, 1)
                        Self.fillCode(shown, code.color, in: faded)
                    }
                }
                for glyph in run {
                    let fromEnd = Double(total - 1 - index)
                    index += 1
                    let progress = (fromEnd - hidden + 1) / width
                    if progress <= 0 { continue }
                    if progress >= 1 {
                        context.draw(glyph)
                        continue
                    }
                    var faded = context
                    faded.opacity = progress * progress * (3 - 2 * progress)
                    faded.translateBy(x: 0, y: (1 - progress) * 2.5)
                    faded.draw(glyph)
                }
            }
        }
    }

    private static func fillCode(_ rect: CGRect, _ color: Color, in context: GraphicsContext) {
        let box = rect.insetBy(dx: -2, dy: -1)
        context.fill(Path(roundedRect: box, cornerRadius: 5, style: .continuous), with: .color(color))
    }

    private struct Chip {
        var rect: CGRect
        var color: Color
        var firstRun: Int

        func fill(in context: GraphicsContext) {
            var pill = rect.insetBy(dx: -0.5, dy: -1.5)
            if pill.width < pill.height {
                pill = pill.insetBy(dx: (pill.width - pill.height) / 2, dy: 0)
            }
            context.fill(Path(roundedRect: pill, cornerRadius: pill.height / 2, style: .continuous), with: .color(color.opacity(0.16)))
        }
    }

    /// One pill per citation on the line, spanning every run it was split into.
    private static func chips(in line: Text.Layout.Line) -> [Chip] {
        var chips: [Chip] = []
        var lastID: Int?
        for (offset, run) in line.enumerated() {
            guard let tag = run[CitationChip.self] else {
                lastID = nil
                continue
            }
            let bounds = run.typographicBounds.rect
            if tag.id == lastID, let last = chips.indices.last {
                chips[last].rect = chips[last].rect.union(bounds)
            } else {
                chips.append(Chip(rect: bounds, color: tag.color, firstRun: offset))
            }
            lastID = tag.id
        }
        return chips
    }
}
/// A 30Hz schedule for the reveal. Pausing stops the timeline rather than merely drawing the same frame,
/// so settled blocks don't invalidate with the display's refresh rate.
private struct RevealSchedule: TimelineSchedule {
    var paused: Bool

    func entries(from start: Date, mode: TimelineScheduleMode) -> Entries {
        Entries(next: paused ? nil : start)
    }

    struct Entries: Sequence, IteratorProtocol {
        var nextDate: Date?

        init(next: Date?) { nextDate = next }

        func makeIterator() -> Self { self }

        mutating func next() -> Date? {
            guard let date = nextDate else { return nil }
            nextDate = date.addingTimeInterval(1.0 / 30)
            return date
        }
    }
}

/// Moves a reveal front through streamed text at an even, readable pace. Big network chunks are
/// spread out, the pace picks up when it falls behind, and `visible` only grows a whole word at a
/// time so layout changes as little as possible.
@MainActor
@Observable
final class StreamPacer {
    /// The text through the end of the word the front is in.
    private(set) var visible = ""
    private(set) var isActive = false
    private(set) var isRevealing = false
    /// Caught up with a stream that's still going for a moment: the model is thinking.
    private(set) var isWaiting = false

    /// Glyphs the fade trails behind the front.
    nonisolated static let fadeWidth: Double = 14

    /// Incremented when the source is replaced rather than appended to. The block cache uses it
    /// instead of rescanning the settled prefix on every token.
    @ObservationIgnored private(set) var generation = 0

    /// Characters of `visible` the front hasn't reached yet, negative while the last glyphs finish
    /// fading. Read every frame while revealing.
    var hiddenTail: Double { max(-Self.fadeWidth, Double(visibleCount) - cursor) }

    @ObservationIgnored private var source = ""
    @ObservationIgnored private var chars: [Character] = []
    @ObservationIgnored private var cursor: Double = 0
    @ObservationIgnored private var visibleCount = 0
    @ObservationIgnored private var streaming = false
    @ObservationIgnored private var caughtUpAt: ContinuousClock.Instant?
    @ObservationIgnored private var waitingTask: Task<Void, Never>?
    var isPacing: Bool { loop != nil }
    @ObservationIgnored private var loop: Task<Void, Never>?

    func start(text: String, streaming: Bool, animated: Bool, reduceMotion: Bool = false) {
        if reduceMotion {
            stop()
            source = text
            chars = Array(text)
            visibleCount = chars.count
            visible = text
            cursor = Double(chars.count) + Self.fadeWidth
            self.streaming = streaming
            isActive = true
            settle()
            return
        }
        // Scrolled back into view: carry on from where the reveal was.
        if isActive {
            update(text: text, streaming: streaming)
            return
        }
        source = text
        chars = Array(text)
        generation += 1
        cursor = animated ? 0 : Double(chars.count) + Self.fadeWidth
        visibleCount = animated ? 0 : chars.count
        visible = String(chars[0..<visibleCount])
        self.streaming = streaming
        isActive = true
        kick()
    }

    func update(text: String, streaming: Bool) {
        guard isActive else { return }
        self.streaming = streaming
        if text != source {
            caughtUpAt = nil
            isWaiting = false
        }
        let prefixBytes = source.utf8.count
        if text.utf8.count >= prefixBytes,
           text.utf8.starts(with: source.utf8),
           let end = text.utf8.index(text.startIndex, offsetBy: prefixBytes).samePosition(in: text) {
            source = text
            chars.append(contentsOf: text[end...])
        } else {
            // The text was replaced (a step took the opening words): start over from what's kept.
            generation += 1
            source = text
            chars = Array(text)
            let common = min(visibleCount, chars.count)
            cursor = min(cursor, Double(common))
            visibleCount = common
            visible = String(chars[0..<visibleCount])
        }
        kick()
    }

    func stop() {
        waitingTask?.cancel()
        waitingTask = nil
        loop?.cancel()
        loop = nil
    }

    private func kick() {
        waitingTask?.cancel()
        waitingTask = nil
        guard loop == nil else { return }
        guard cursor < Double(chars.count) + Self.fadeWidth || streaming else {
            settle()
            return
        }
        loop = Task { [weak self] in
            let clock = ContinuousClock()
            var last = clock.now
            while let self, !Task.isCancelled {
                let now = clock.now
                let elapsed = min(last.duration(to: now), .milliseconds(50))
                guard self.tick(dt: Double(elapsed.components.attoseconds) / 1e18, now: now) else { break }
                last = now
                try? await Task.sleep(for: .milliseconds(16))
            }
            if !Task.isCancelled { self?.loop = nil }
        }
    }

    /// Advances the front; returns false once there's nothing left to do.
    private func tick(dt: TimeInterval, now: ContinuousClock.Instant) -> Bool {
        let total = Double(chars.count)
        let backlog = total - cursor
        if backlog > 0 {
            // ~55 characters a second at rest; never more than about half a second behind the
            // network, and the tail of a finished answer drains quickly.
            let rate = streaming ? max(55, backlog / 0.5) : max(200, backlog / 0.25)
            cursor = min(total, cursor + rate * dt)
            caughtUpAt = nil
        } else {
            if caughtUpAt == nil { caughtUpAt = now }
            // Run past the end so the last glyphs finish fading instead of popping in. Text that
            // arrives meanwhile starts partway into its fade, which keeps the front moving forward.
            cursor = min(total + Self.fadeWidth, cursor + 55 * dt)
        }
        let front = Int(min(cursor, total).rounded(.up))
        var end = min(front, chars.count)
        while end < chars.count, !chars[end].isWhitespace { end += 1 }
        if end != visibleCount {
            visibleCount = end
            visible = String(chars[0..<end])
        }
        let revealing = cursor < total + Self.fadeWidth
        if revealing != isRevealing { isRevealing = revealing }
        if !streaming || revealing { isWaiting = false }
        if streaming, !revealing, !isWaiting {
            let deadline = (caughtUpAt ?? now).advanced(by: .milliseconds(600))
            waitingTask = Task { [weak self] in
                try? await ContinuousClock().sleep(until: deadline)
                guard !Task.isCancelled, let self, self.streaming, !self.isRevealing else { return }
                self.isWaiting = true
            }
        }
        return revealing
    }

    private func settle() {
        if isRevealing { isRevealing = false }
        if isWaiting { isWaiting = false }
    }
}

/// Three soft dots that breathe under the text while the model is still thinking.
struct StreamingPulse: View {
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var lit = false

    private var moving: Bool { !reduceMotion && scenePhase == .active }

    var body: some View {
        HStack(spacing: 5) {
            ForEach(0..<3) { index in
                Circle()
                    .fill(palette.inkSecondary)
                    .frame(width: 6, height: 6)
                    .opacity(moving ? (lit ? 0.85 : 0.25) : 0.55)
                    .animation(
                        lit ? .easeInOut(duration: 0.8).repeatForever().delay(Double(index) * 0.2) : .default,
                        value: lit
                    )
            }
        }
        .padding(.vertical, 4)
        .onAppear { lit = moving }
        .onChange(of: moving) { lit = moving }
        .accessibilityHidden(true)
    }
}

/// Copies a code block whole, which selecting it by hand across a sideways scroll can't.
struct CopyCodeButton: View {
    let code: String
    @Environment(\.palette) private var palette
    @State private var copied = false

    var body: some View {
        Button {
            UIPasteboard.general.string = code
            Haptics.success()
            copied = true
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(palette.inkSecondary)
                .contentTransition(.symbolEffect(.replace))
                .frame(width: 44, height: 44)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copied ? "Copied" : "Copy code")
        .task(id: copied) {
            guard copied else { return }
            try? await Task.sleep(for: .seconds(1.6))
            copied = false
        }
    }
}

/// Parses a growing answer without re-reading what's settled. Nothing before a blank line outside a code fence
/// changes as more text arrives, so those blocks are parsed once and kept; only the block being written is read again.
@MainActor
final class BlockCache {
    private var settled = ""
    private var blocks: [MarkdownText.Block] = []
    private var generation: Int?
    private var lastText = ""
    private var lastLive = false
    private var lastResult: [MarkdownText.Block] = []

    func blocks(of text: String, live: Bool, generation: Int? = nil) -> [MarkdownText.Block] {
        if generation == self.generation, text == lastText, live == lastLive {
            return lastResult
        }
        let appendOnly = generation != nil && generation == self.generation
        let settledBytes = settled.utf8.count
        var tailStart: String.Index?
        if appendOnly || text.utf8.starts(with: settled.utf8),
           let candidate = text.utf8.index(text.startIndex, offsetBy: settledBytes, limitedBy: text.endIndex) {
            tailStart = candidate.samePosition(in: text)
        }
        self.generation = generation
        if tailStart == nil {
            settled = ""
            blocks = []
            tailStart = text.startIndex
        }
        var tail = text[tailStart!...]
        if let cut = Self.boundary(in: tail) {
            blocks += MarkdownText.Block.parse(String(tail[..<cut]))
            settled = String(text[..<cut])
            tail = tail[cut...]
        }
        let result = blocks + MarkdownText.Block.parse(live ? Markdown.stabilize(String(tail)) : String(tail))
        lastText = text
        lastLive = live
        lastResult = result
        return result
    }

    /// Just past the last blank line that isn't inside a code fence.
    private static func boundary(in text: Substring) -> String.Index? {
        var fence: Markdown.Fence?
        var cut: String.Index?
        var start = text.startIndex
        while let newline = text[start...].firstIndex(of: "\n") {
            let line = text[start..<newline]
            if !Markdown.Fence.consume(line, open: &fence), fence == nil, line.allSatisfy(\.isWhitespace) {
                cut = text.index(after: newline)
            }
            start = text.index(after: newline)
        }
        return cut
    }
}
