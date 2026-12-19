import AuxCore
import CoreTransferable
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// A reply as the share sheet hands it on: formatted text (headings, lists, bold, links) for apps that take it, like
/// Notes and Mail, and clean plain text with no Markdown marks for the rest, like Messages. Cited sources follow the
/// answer as a numbered list, so the numbers in it still lead somewhere.
struct ShareableReply: Transferable {
    let markdown: String
    let title: String
    let citations: [Citation]

    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: .rtf) { reply in try reply.richText() }
        ProxyRepresentation(exporting: \.plainText)
    }

    /// For Copy: the same two forms, so a paste into Notes keeps the formatting and a paste into a text field doesn't.
    var pasteboardItem: [String: Any] {
        var item: [String: Any] = [UTType.utf8PlainText.identifier: plainText]
        if let rich = try? richText() { item[UTType.rtf.identifier] = rich }
        return item
    }

    // MARK: Plain text

    var plainText: String {
        var lines: [String] = []
        var previous: MarkdownText.Block?
        for block in MarkdownText.Block.parse(markdown) {
            if let previous, Self.separated(previous, block) { lines.append("") }
            switch block {
            case .heading(_, let text), .paragraph(let text): lines.append(Self.plain(text))
            case .bullet(let text, let marker, let depth):
                lines.append(String(repeating: "    ", count: depth) + "\(marker) " + Self.plain(text))
            case .quote(let text): lines.append("“" + Self.plain(text) + "”")
            case .code(let code), .visual(let code, _): lines.append(code)
            case .rule: continue
            }
            previous = block
        }
        if !citations.isEmpty {
            lines.append("")
            lines.append("Sources")
            lines += citations.map { "[\($0.id)] \($0.title): \($0.url.absoluteString)" }
        }
        return lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// List items sit together; everything else is its own paragraph.
    private static func separated(_ previous: MarkdownText.Block, _ next: MarkdownText.Block) -> Bool {
        if case .bullet = previous, case .bullet = next { return false }
        return true
    }

    private static func inline(_ source: String) -> AttributedString {
        (try? AttributedString(markdown: source, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(source)
    }

    /// Inline Markdown with its marks taken out, preserving non-citation link destinations.
    private static func plain(_ source: String) -> String {
        let attributed = inline(source)
        var out = ""
        for run in attributed.runs {
            let text = String(attributed[run.range].characters)
            if let url = run.link, url.scheme != "aux-cite" {
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty || trimmed == url.absoluteString {
                    out += url.absoluteString
                } else {
                    out += "\(text) (\(url.absoluteString))"
                }
            } else {
                out += text
            }
        }
        return out
    }

    // MARK: Formatted text

    private func richText() throws -> Data {
        let body = UIFont.preferredFont(forTextStyle: .body)
        let result = NSMutableAttributedString()
        let blocks = MarkdownText.Block.parse(markdown)
        for (index, block) in blocks.enumerated() {
            let last = index == blocks.count - 1 && citations.isEmpty
            let paragraph = NSMutableParagraphStyle()
            paragraph.paragraphSpacing = last ? 0 : body.pointSize * 0.6
            switch block {
            case .heading(let level, let text):
                paragraph.paragraphSpacingBefore = index == 0 ? 0 : body.pointSize * 0.4
                let size = body.pointSize * (level <= 1 ? 1.45 : level == 2 ? 1.25 : 1.1)
                result.append(Self.rich(text, font: .systemFont(ofSize: size, weight: .semibold), paragraph: paragraph))
            case .paragraph(let text):
                result.append(Self.rich(text, font: body, paragraph: paragraph))
            case .bullet(let text, let marker, let depth):
                let indent = CGFloat(depth) * 18
                paragraph.headIndent = indent + 18
                paragraph.firstLineHeadIndent = indent
                paragraph.tabStops = [NSTextTab(textAlignment: .left, location: indent + 18)]
                if index + 1 < blocks.count, case .bullet = blocks[index + 1] { paragraph.paragraphSpacing = body.pointSize * 0.25 }
                let item = NSMutableAttributedString(string: "\(marker)\t", attributes: [.font: body, .paragraphStyle: paragraph])
                item.append(Self.rich(text, font: body, paragraph: paragraph, newline: false))
                item.append(NSAttributedString(string: "\n", attributes: [.paragraphStyle: paragraph]))
                result.append(item)
            case .quote(let text):
                paragraph.headIndent = 18
                paragraph.firstLineHeadIndent = 18
                let quote = Self.rich(text, font: body, paragraph: paragraph)
                quote.addAttribute(.foregroundColor, value: UIColor.secondaryLabel, range: NSRange(location: 0, length: quote.length))
                result.append(quote)
            case .code(let code), .visual(let code, _):
                result.append(NSAttributedString(string: code + "\n", attributes: [
                    .font: UIFont.monospacedSystemFont(ofSize: body.pointSize * 0.88, weight: .regular), .paragraphStyle: paragraph,
                ]))
            case .rule:
                continue
            }
        }
        if !citations.isEmpty {
            let heading = NSMutableParagraphStyle()
            heading.paragraphSpacingBefore = body.pointSize * 0.4
            heading.paragraphSpacing = body.pointSize * 0.3
            result.append(NSAttributedString(string: "Sources\n", attributes: [.font: UIFont.systemFont(ofSize: body.pointSize, weight: .semibold), .paragraphStyle: heading]))
            for (index, citation) in citations.enumerated() {
                let row = NSMutableAttributedString(string: "[\(citation.id)] ", attributes: [.font: body])
                row.append(NSAttributedString(string: citation.title, attributes: [.font: body, .link: citation.url]))
                if index < citations.count - 1 { row.append(NSAttributedString(string: "\n")) }
                result.append(row)
            }
        }
        return try result.data(from: NSRange(location: 0, length: result.length),
                               documentAttributes: [.documentType: NSAttributedString.DocumentType.rtf])
    }

    /// One block's inline Markdown as formatted text: bold, italic, code and links.
    private static func rich(_ source: String, font: UIFont, paragraph: NSParagraphStyle, newline: Bool = true) -> NSMutableAttributedString {
        let result = NSMutableAttributedString()
        let attributed = inline(source)
        for run in attributed.runs {
            let text = String(attributed[run.range].characters)
            let intent = run.inlinePresentationIntent ?? []
            var styled = font
            if intent.contains(.code) {
                styled = .monospacedSystemFont(ofSize: font.pointSize * 0.9, weight: .regular)
            } else {
                var traits = font.fontDescriptor.symbolicTraits
                if intent.contains(.stronglyEmphasized) { traits.insert(.traitBold) }
                if intent.contains(.emphasized) { traits.insert(.traitItalic) }
                if let descriptor = font.fontDescriptor.withSymbolicTraits(traits) { styled = UIFont(descriptor: descriptor, size: font.pointSize) }
            }
            var attributes: [NSAttributedString.Key: Any] = [.font: styled, .paragraphStyle: paragraph]
            if let link = run.link { attributes[.link] = link }
            if intent.contains(.strikethrough) { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            result.append(NSAttributedString(string: text, attributes: attributes))
        }
        if newline { result.append(NSAttributedString(string: "\n", attributes: [.font: font, .paragraphStyle: paragraph])) }
        return result
    }
}

extension ShareableReply {
    init(message: DisplayMessage, chatTitle: String) {
        let title = chatTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        self.init(markdown: message.text, title: title.isEmpty ? "Aux" : title, citations: message.citations)
    }
}
