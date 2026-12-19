import AuxCore
import CoreGraphics
import SwiftUI
import Testing
@testable import Aux

@MainActor
/// An answer parsed as it grows comes out exactly as one parsed whole, at every length it passes through.
@Test func aGrowingAnswerParsesAsItWouldWhole() {
    let answer = """
    ## Plan

    First a **paragraph** with `code` and a citation [1].
    It runs onto a second line.

    - one bullet
    - another

    ```swift
    let x = 1

    print(x)
    ```

    | Name | Price |
    |---|---|
    | A | $1 |
    | B | $2 |

    1. first
    2. second

    > quoted

    The end, with a [link](https://example.com).
    """
    let cache = BlockCache()
    for end in answer.indices {
        let prefix = String(answer[...end])
        #expect(cache.blocks(of: prefix, live: true, generation: 0) == MarkdownText.Block.parse(Markdown.stabilize(prefix)), "\(prefix.count) characters in")
    }
    #expect(cache.blocks(of: answer, live: false, generation: 0) == MarkdownText.Block.parse(answer))
    // A reply that starts over (a retry) is read afresh.
    #expect(cache.blocks(of: "Again", live: false, generation: 1) == [.paragraph("Again")])
}

@MainActor
@Test func markdownParsesBlocks() {
    let blocks = MarkdownText.Block.parse("## Title\n\n- one\n- two\n\n```\ncode\n```\nPlain [1] text")
    #expect(blocks.first == .heading(2, "Title"))
    #expect(blocks.contains(.code("code")))
    #expect(blocks.last == .paragraph("Plain [1] text"))
}

@MainActor
@Test func citationsDoNotRewriteCodeOrTheLabelsOfLinks() {
    let palette = AuxPalette(theme: ThemePreset.all[0].theme, systemIsDark: false)
    let markdown = "Use `items[0]` and `` rows[1] `literal` ``. See [1][2] and [Link [3]](https://example.com)."
    for cited: Set<Int>? in [nil, [1, 2, 3]] {
        let inline = MarkdownText.styled(markdown, font: AuxFont.body, palette: palette, cited: cited)
        let code = inline.runs.filter { $0.inlinePresentationIntent?.contains(.code) == true }
        #expect(code.map { String(inline[$0.range].characters) } == ["items[0]", "rows[1] `literal`"])
        #expect(code.allSatisfy { $0.link == nil })
        #expect(inline.runs.compactMap { $0.link?.absoluteString } == ["aux-cite://1", "aux-cite://2", "https://example.com"])
    }
}

@MainActor
@Test func citationsUseFullSourceNumbersAndLeaveMissingSourcesAsText() {
    let source = "Read [99][105][118]. Missing [999]. A literal `records[105]` and [Link [118]](https://example.com)."
    let inline = MarkdownText.styled(source, font: AuxFont.body, palette: .aux, cited: [99, 105, 118])
    #expect(inline.runs.compactMap { $0.link?.absoluteString } == [
        "aux-cite://99", "aux-cite://105", "aux-cite://118", "https://example.com",
    ])
    #expect(String(inline.characters).contains("Missing [999]."))
    #expect(String(inline.characters).contains("records[105]"))
    let streamed = MarkdownText.styled("Source [118] and index [0].", font: AuxFont.body, palette: .aux, cited: nil)
    #expect(streamed.runs.compactMap { $0.link?.absoluteString } == ["aux-cite://118"])
}

@MainActor
@Test func inlineBoldAndItalicKeepTheSizeOfTheSurroundingBlock() throws {
    let palette = AuxPalette(theme: ThemePreset.all[0].theme, systemIsDark: false)
    for font in [AuxFont.title, AuxFont.body] {
        let inline = MarkdownText.styled("***Both***", font: font, palette: palette, cited: [])
        let emphasized = try #require(inline.runs.first)
        #expect(emphasized.font == font.weight(.semibold).italic())
    }
}

@MainActor
@Test func nestedAndTildeCodeFencesStayIntactWhileStreaming() {
    let markdown = """
    ````markdown
    ```swift
    items[0]
    ```

    | Name | Price |
    |---|---|
    | A | $1 |
    ````

    ~~~text
    hello[1]
    ~~~~~
    """
    let blocks: [MarkdownText.Block] = [.code("```swift\nitems[0]\n```\n\n| Name | Price |\n|---|---|\n| A | $1 |"), .code("hello[1]")]
    #expect(Markdown.narrowTables(markdown) == markdown)
    #expect(MarkdownText.Block.parse(markdown) == blocks)
    let cache = BlockCache()
    for index in markdown.indices {
        let prefix = String(markdown[...index])
        #expect(cache.blocks(of: prefix, live: true, generation: 0) == MarkdownText.Block.parse(Markdown.stabilize(prefix)))
    }
    #expect(cache.blocks(of: markdown, live: false, generation: 0) == blocks)
}

@MainActor
@Test func archMarkParsesBothPaths() {
    let rect = CGRect(x: 0, y: 0, width: 80, height: 80)
    let bounds = ArchMark().path(in: rect).boundingRect
    #expect(bounds.minX > 8 && bounds.minX < 9.5)
    #expect(bounds.maxX > 71 && bounds.maxX < 72.5)
    #expect(bounds.minY > 10 && bounds.minY < 11)
}

@MainActor
@Test func splashUsesTheSpacePaletteEvenWhenItOverridesSystemAppearance() throws {
    for systemIsDark in [false, true] {
        var theme = try #require(ThemePreset.named("Iris")).theme
        theme.mode = systemIsDark ? .light : .dark
        // Flat, so the one pixel is the ground rather than the Aura's light over it.
        theme.effect = .flat
        let palette = AuxPalette(theme: theme, systemIsDark: systemIsDark)
        let renderer = ImageRenderer(content: SplashView(tracesMark: false, ready: false) {}
            .frame(width: 1, height: 1)
            .environment(\.palette, palette)
            .environment(\.colorScheme, systemIsDark ? .dark : .light))
        let image = try #require(renderer.cgImage)
        let colorSpace = try #require(CGColorSpace(name: CGColorSpace.sRGB))
        let context = try #require(CGContext(data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
            space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.draw(image, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        let pixel = try #require(context.data).assumingMemoryBound(to: UInt8.self)
        let channels = [palette.base.red, palette.base.green, palette.base.blue]
        for (index, color) in channels.enumerated() {
            #expect(abs(Double(pixel[index]) / 255 - color) <= 1.0 / 255)
        }
        #expect(pixel[3] == 255)
    }
}

@MainActor
@Test func palettesHoldContrast() {
    for preset in ThemePreset.all {
        for systemIsDark in [false, true] {
            let palette = AuxPalette(theme: preset.theme, systemIsDark: systemIsDark)
            let ink: RGBColor = palette.isDark ? "#FAFAFA" : "#171717"
            #expect(palette.isDark == systemIsDark, "\(preset.name) follows the system")
            #expect(palette.base.contrast(with: ink) >= 7, "\(preset.name)")
            // Faint text sits on the Space itself or on a grouped row.
            let faint = Double(palette.inkTertiary.resolve(in: EnvironmentValues()).opacity)
            for surface in [palette.base, SpaceTheme.surface(.card, of: palette.base, isDark: palette.isDark)] {
                #expect(surface.mixed(with: ink, amount: faint).contrast(with: surface) >= 4.5, "\(preset.name) faint text")
            }
        }
    }
}

/// Status words are small text, so they need 4.5:1 on every designed Space; the unread dot is a
/// mark and needs 3:1.
@MainActor
@Test func statusColorsHoldContrast() {
    func rgb(_ color: Color) -> RGBColor {
        let resolved = color.resolve(in: EnvironmentValues())
        return RGBColor(red: Double(resolved.red), green: Double(resolved.green), blue: Double(resolved.blue))
    }
    for preset in ThemePreset.all {
        for dark in [false, true] {
            let base = AuxPalette(theme: preset.theme, systemIsDark: dark).base
            // Rows and buttons lay up to a 10% (dark) or 8% (light) ink wash under these words.
            let well = base.mixed(with: dark ? RGBColor("#FAFAFA") : RGBColor("#171717"), amount: dark ? 0.1 : 0.08)
            for surface in [base, well] {
                let badge = surface.mixed(with: rgb(RemoteTone.attentionWash), amount: dark ? 0.16 : 0.1)
                for word in [RemoteTone.attention(dark), RemoteTone.error(dark), Brand.warningText(isDark: dark), Brand.dangerText(isDark: dark)] {
                    #expect(rgb(word).contrast(with: surface) >= 4.5, "\(preset.name), dark: \(dark)")
                }
                #expect(rgb(RemoteTone.attention(dark)).contrast(with: badge) >= 4.5, "\(preset.name) badge, dark: \(dark)")
                #expect(rgb(RemoteTone.unread(dark)).contrast(with: surface) >= 3, "\(preset.name) unread, dark: \(dark)")
            }
        }
    }
}

/// Placeholders are small text on a sheet, or on a glass field that sits up to 16% (dark) or
/// 14% (light) toward the ink.
@MainActor
@Test func placeholdersHoldContrast() {
    for preset in ThemePreset.all {
        for dark in [false, true] {
            let palette = AuxPalette(theme: preset.theme, systemIsDark: dark)
            let ink: RGBColor = dark ? "#FAFAFA" : "#171717"
            let alpha = Double(palette.inkSecondary.resolve(in: EnvironmentValues()).opacity)
            let field = palette.base.mixed(with: ink, amount: dark ? 0.16 : 0.14)
            for surface in [palette.base, field] {
                #expect(surface.mixed(with: ink, amount: alpha).contrast(with: surface) >= 4.5, "\(preset.name), dark: \(dark)")
            }
        }
    }
}

@Test(arguments: [
    ("Best is **Roborock", "Best is **Roborock**"),
    ("Best is **", "Best is "),
    ("Best is *", "Best is "),
    ("Use `brew", "Use `brew`"),
    ("Use ``items[0", "Use ``items[0``"),
    ("Use `items[`", "Use `items[`"),
    ("~~~~text\nlet item = items[0", "~~~~text\nlet item = items[0"),
    ("Quiet and cheap [2", "Quiet and cheap "),
    ("See [the review](https://ex", "See the review"),
    ("See [the rev", "See the rev"),
    ("Intro\n- ", "Intro"),
    ("Intro\n12.", "Intro"),
    ("Done [1][2].", "Done [1][2]."),
    ("```\nlet x = **", "```\nlet x = **"),
])
func stabilizeHidesHalfWrittenMarkdown(input: String, expected: String) {
    #expect(Markdown.stabilize(input) == expected)
}

@MainActor
@Test func pacerParksAfterFadeAndResumesOnNewContent() async throws {
    let pacer = StreamPacer()
    pacer.start(text: "👩🏽‍💻你好", streaming: true, animated: true)
    for _ in 0..<40 where !pacer.isWaiting { try await Task.sleep(for: .milliseconds(50)) }
    #expect(pacer.isWaiting && !pacer.isPacing && !pacer.isRevealing)
    pacer.update(text: "👩🏽‍💻你好 " + String(repeating: "x", count: 80), streaming: true)
    #expect(!pacer.isWaiting && pacer.isPacing)
    pacer.stop()
}

@MainActor
@Test func pacerRevealsEvenlyAndFinishes() async throws {
    let pacer = StreamPacer()
    pacer.start(text: "", streaming: true, animated: true)
    pacer.update(text: String(repeating: "word ", count: 60), streaming: true)
    try await Task.sleep(for: .milliseconds(50))
    #expect(pacer.isRevealing)
    #expect(pacer.visible.count < 300)
    pacer.update(text: String(repeating: "word ", count: 60), streaming: false)
    // The test host app shares the main thread, so wait for the reveal rather than a fixed time.
    for _ in 0..<50 where pacer.isRevealing {
        try await Task.sleep(for: .milliseconds(100))
    }
    #expect(pacer.visible.count == 300)
    #expect(!pacer.isRevealing)
    #expect(pacer.hiddenTail == -StreamPacer.fadeWidth)
}

@MainActor
@Test func pacerMarksReplacementsSoTheBlockCacheStartsOver() {
    let pacer = StreamPacer()
    pacer.start(text: "", streaming: true, animated: true)
    pacer.update(text: "first opening words", streaming: true)
    let generation = pacer.generation
    pacer.update(text: "first opening words, still streaming", streaming: true)
    #expect(pacer.generation == generation)
    pacer.update(text: "replacement opening", streaming: true)
    #expect(pacer.generation == generation + 1)
}

@MainActor
@Test func blockCacheDoesNotCrashWhenTextShrinksOrChangesWithoutGenerationBump() {
    let cache = BlockCache()
    let long = "## First\n\nLong settled paragraph here.\n\nTail"
    #expect(cache.blocks(of: long, live: false, generation: nil).count == 3)
    // Shrinking or replacing text with nil generation (non-pacer render) or even same generation never traps.
    #expect(cache.blocks(of: "Short", live: false, generation: nil) == [.paragraph("Short")])
    #expect(cache.blocks(of: long, live: true, generation: 1).count == 3)
    #expect(cache.blocks(of: "Hi", live: true, generation: 1) == [.paragraph("Hi")])
}

@MainActor
@Test func blockCacheHandlesCanonicalUnicodeReplacementAtStreamEnd() {
    let cache = BlockCache()
    #expect(cache.blocks(of: "e\u{301}\n\n", live: true) == [.paragraph("e\u{301}")])
    #expect(cache.blocks(of: "é\n\n", live: false) == [.paragraph("é")])
}

@MainActor
@Test func replyDocumentsRenderOnlyExplicitVisualFencesAfterTheyClose() {
    let source = "<article class=\"aux-card\">Price $22</article>"
    let open = "```visual\n" + source
    #expect(MarkdownText.Block.parse(open) == [.visual(source, complete: false)])
    #expect(MarkdownText.Block.parse(open + "\n```") == [.visual(source, complete: true)])
    #expect(MarkdownText.Block.parse("```html\n" + source + "\n```") == [.code(source)])
    #expect(ReplyDocumentKind(filename: "draft.HTML") == .html)
    #expect(ReplyDocumentKind(filename: "notes.markdown") == .markdown)
    #expect(ReplyDocumentKind(filename: "notes.md.swift") == nil)
}

@MainActor
@Test func transcriptPreviewsStripMarkupBeforeClippingAndKeepPricesLiteral() {
    let source = """
    ## **Status**
    - [Two](https://example.com) _important_ tasks in release_1 [2]
    ~~~visual
    <html>ok</html>
    ~~~
    """
    #expect(RemotePlainText.line(source) == "Status Two important tasks in release_1 Visual")
    #expect(RemotePlainText.preview(source, limit: 18) == "Status Two import…")
    #expect(RemotePlainText.preview(source, limit: 0).isEmpty)
    let prices = "$47,404.68–$48,661.10, $42 and $x^2$"
    let inline = MarkdownText.styled(prices, font: AuxFont.body, palette: .aux, cited: nil)
    #expect(String(inline.characters) == prices)
}
