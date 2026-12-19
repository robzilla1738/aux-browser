import Foundation
import Testing
@testable import AuxCore

@Suite("Native VT100 terminal emulator")
struct TerminalEmulatorTests {
    @Test func sgrColorsStyles256AndTrueColorParseAccuratelyAcrossChunkSplits() {
        let term = TerminalEmulator(cols: 40, rows: 10)
        // Split ANSI escape sequences mid-token to prove streaming parser never corrupts state.
        let chunks = [
            "\u{1B}[1;32m",
            "ok",
            "\u{1B}[0m ",
            "\u{1B}[38;5;",
            "196mred256\u{1B}[0m ",
            "\u{1B}[38;2;12;134;255;48;2;10;20;30m",
            "rgb\u{1B}[0m",
        ]
        for chunk in chunks { term.feed(chunk) }

        let row = term.row(at: 0)
        #expect(row.plainText == "ok red256 rgb")
        #expect(row.cells[0].fg == .ansi(2))
        #expect(row.cells[0].style.contains(.bold))
        #expect(row.cells[3].fg == .palette256(196))
        #expect(row.cells[10].fg == .rgb(12, 134, 255))
        #expect(row.cells[10].bg == .rgb(10, 20, 30))
    }

    @Test func cursorMovementEraseAndScrollRegionWorkLikeVT100() {
        let term = TerminalEmulator(cols: 20, rows: 6)
        term.feed("hello world\r\nsecond line")
        // Move to row 1 col 7 and erase to end of line.
        term.feed("\u{1B}[1;7H\u{1B}[Kaux")
        #expect(term.row(at: 0).plainText == "hello aux")
        #expect(term.row(at: 1).plainText == "second line")

        // Set scroll region rows 2...4 and push lines within it; header row 0 stays pinned.
        term.feed("\u{1B}[2;4r\u{1B}[4;1Hline3\r\nline4\r\nline5")
        #expect(term.row(at: 0).plainText == "hello aux")
        #expect(term.row(at: 3).plainText == "line5")
    }

    @Test func alternateScreenPreservesAndRestoresMainScreenAndCursor() {
        let term = TerminalEmulator(cols: 30, rows: 5)
        term.feed("main prompt ❯ ")
        let savedCol = term.cursorCol
        term.feed("\u{1B}[?1049h\u{1B}[2J\u{1B}[Hvim buffer")
        #expect(term.isAlternateScreen)
        #expect(term.row(at: 0).plainText == "vim buffer")
        #expect(term.totalRows == 5)

        term.feed("\u{1B}[?1049l")
        #expect(!term.isAlternateScreen)
        #expect(term.row(at: 0).plainText == "main prompt ❯")
        #expect(term.cursorCol == savedCol)
    }

    @Test func scrollbackSoftWrapSelectionAndOsc7WorkCleanly() {
        let term = TerminalEmulator(cols: 10, rows: 3, scrollbackLimit: 20)
        // OSC 7 CWD + OSC 2 Title
        term.feed("\u{1B}]7;file://Mac.local/Users/demo/My%20Code\u{07}\u{1B}]2;swift test\u{1B}\\")
        #expect(term.workingDirectory == "/Users/demo/My Code")
        #expect(term.windowTitle == "swift test")

        // 15 characters wraps softly across row 0 (10 chars) + row 1 (5 chars).
        term.feed("abcdefghijklmno\r\nsecond\r\nthird\r\nfourth")
        #expect(term.scrollback.count == 2)
        // Selecting across wrapped rows 0 and 1 rejoins without inserting an artificial newline.
        let wrapped = term.selectedText(from: .init(row: 0, col: 0), to: .init(row: 1, col: 4))
        #expect(wrapped == "abcdefghijklmno")
        // Selecting across explicit newline inserts `\n`.
        let multi = term.selectedText(from: .init(row: 1, col: 0), to: .init(row: 2, col: 5))
        #expect(multi == "klmno\nsecond")
    }

    @Test func privateModesAndLiveVsReplayQueryResponsesBehaveSafely() {
        let term = TerminalEmulator(cols: 40, rows: 10)
        term.feed("\u{1B}[?1h\u{1B}[?2004h\u{1B}[?25l")
        #expect(term.applicationCursorKeys)
        #expect(term.bracketedPasteMode)
        #expect(!term.cursorVisible)

        // Replay suppresses DSR/DA1 replies.
        var replayReplies: [String] = []
        term.feed("\u{1B}[6n\u{1B}[c", respond: nil)
        #expect(replayReplies.isEmpty)

        // Live feed answers DSR cursor position accurately.
        term.feed("\u{1B}[3;5H\u{1B}[6n") { replayReplies.append($0) }
        #expect(replayReplies == ["\u{1B}[3;5R"])
    }
}
