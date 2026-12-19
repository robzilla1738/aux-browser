import Foundation

/// Terminal cell foreground or background color.
public enum TerminalColor: Sendable, Equatable, Hashable {
    case `default`
    case ansi(UInt8)        // 0...15 (standard 0...7, bright 8...15)
    case palette256(UInt8)  // 0...255 xterm palette
    case rgb(UInt8, UInt8, UInt8)
}

/// SGR text attributes on one terminal cell.
public struct TerminalStyle: OptionSet, Sendable, Equatable, Hashable {
    public let rawValue: UInt8
    public init(rawValue: UInt8) { self.rawValue = rawValue }

    public static let bold          = Self(rawValue: 1 << 0)
    public static let dim           = Self(rawValue: 1 << 1)
    public static let italic        = Self(rawValue: 1 << 2)
    public static let underline     = Self(rawValue: 1 << 3)
    public static let inverse       = Self(rawValue: 1 << 4)
    public static let hidden        = Self(rawValue: 1 << 5)
    public static let strikethrough = Self(rawValue: 1 << 6)
}

/// One cell in the terminal screen buffer.
public struct TerminalCell: Sendable, Equatable {
    public var text: String
    public var fg: TerminalColor
    public var bg: TerminalColor
    public var style: TerminalStyle
    /// 1 = standard cell, 2 = leading half of wide glyph, 0 = trailing continuation cell.
    public var width: UInt8

    public init(text: String = " ", fg: TerminalColor = .default, bg: TerminalColor = .default,
                style: TerminalStyle = [], width: UInt8 = 1) {
        self.text = text
        self.fg = fg
        self.bg = bg
        self.style = style
        self.width = width
    }

    public static let blank = TerminalCell()
}

/// One row of terminal cells with soft-wrap metadata for accurate copy/selection.
public struct TerminalRow: Sendable, Equatable {
    public var cells: [TerminalCell]
    public var wrapped: Bool

    public init(cols: Int, fill: TerminalCell = .blank, wrapped: Bool = false) {
        self.cells = Array(repeating: fill, count: max(1, cols))
        self.wrapped = wrapped
    }

    public var plainText: String {
        var result = ""
        result.reserveCapacity(cells.count)
        for cell in cells where cell.width > 0 {
            result.append(cell.text.isEmpty ? " " : cell.text)
        }
        while result.last == " " { result.removeLast() }
        return result
    }
}

/// Grid coordinate across `scrollback + activeScreen` (0-based absolute row and column).
public struct TerminalGridPosition: Sendable, Equatable, Hashable, Comparable {
    public var row: Int
    public var col: Int

    public init(row: Int, col: Int) {
        self.row = row
        self.col = col
    }

    public static func < (lhs: Self, rhs: Self) -> Bool {
        lhs.row != rhs.row ? lhs.row < rhs.row : lhs.col < rhs.col
    }
}

/// Pure Swift VT100/ANSI/CSI/OSC/SGR terminal screen buffer with scrollback, alternate screen,
/// streaming escape parser, 256-color/TrueColor support, DECCKM, bracketed paste, and text selection.
public final class TerminalEmulator: @unchecked Sendable {
    private struct SavedCursor {
        var row: Int
        var col: Int
        var fg: TerminalColor
        var bg: TerminalColor
        var style: TerminalStyle
        var pendingWrap: Bool
    }

    private enum ParseState {
        case ground
        case escape
        case escapeIntermediate
        case csi
        case osc
        case oscEscape
        case dcs
        case dcsEscape
    }

    public private(set) var cols: Int
    public private(set) var rows: Int
    public let scrollbackLimit: Int

    public private(set) var scrollback: [TerminalRow] = []
    public private(set) var screen: [TerminalRow]
    public private(set) var cursorRow = 0
    public private(set) var cursorCol = 0
    public private(set) var cursorVisible = true
    public private(set) var isAlternateScreen = false
    public private(set) var applicationCursorKeys = false
    public private(set) var bracketedPasteMode = false
    public private(set) var autoWrapMode = true
    public private(set) var windowTitle: String?
    public private(set) var workingDirectory: String?

    private var savedMainScreen: [TerminalRow]?
    private var savedMainCursor: SavedCursor?
    private var savedCursor: SavedCursor?
    private var pendingWrap = false
    private var scrollTop = 0
    private var scrollBottom: Int

    private var currentFG: TerminalColor = .default
    private var currentBG: TerminalColor = .default
    private var currentStyle: TerminalStyle = []

    private var parseState: ParseState = .ground
    private var csiBuffer = ""
    private var oscBuffer = ""

    public init(cols: Int = 80, rows: Int = 24, scrollbackLimit: Int = 5_000) {
        let clampedCols = max(2, cols)
        let clampedRows = max(1, rows)
        self.cols = clampedCols
        self.rows = clampedRows
        self.scrollbackLimit = max(0, scrollbackLimit)
        self.scrollBottom = clampedRows - 1
        self.screen = (0..<clampedRows).map { _ in TerminalRow(cols: clampedCols) }
    }

    /// Total addressable rows (`scrollback + activeScreen`, or just `activeScreen` in alternate-screen mode).
    public var totalRows: Int {
        isAlternateScreen ? screen.count : scrollback.count + screen.count
    }

    /// Absolute row index of the cursor across `0..<totalRows`.
    public var absoluteCursorRow: Int {
        (isAlternateScreen ? 0 : scrollback.count) + cursorRow
    }

    public func row(at absoluteIndex: Int) -> TerminalRow {
        if isAlternateScreen {
            guard screen.indices.contains(absoluteIndex) else { return TerminalRow(cols: cols) }
            return screen[absoluteIndex]
        }
        if absoluteIndex < scrollback.count {
            return scrollback[max(0, absoluteIndex)]
        }
        let screenIndex = absoluteIndex - scrollback.count
        guard screen.indices.contains(screenIndex) else { return TerminalRow(cols: cols) }
        return screen[screenIndex]
    }

    /// Full reset (RIS): clears screen, scrollback, parser state, and terminal modes.
    public func reset() {
        scrollback.removeAll(keepingCapacity: true)
        savedMainScreen = nil
        savedMainCursor = nil
        savedCursor = nil
        isAlternateScreen = false
        screen = (0..<rows).map { _ in TerminalRow(cols: cols) }
        cursorRow = 0
        cursorCol = 0
        cursorVisible = true
        applicationCursorKeys = false
        bracketedPasteMode = false
        autoWrapMode = true
        pendingWrap = false
        scrollTop = 0
        scrollBottom = rows - 1
        currentFG = .default
        currentBG = .default
        currentStyle = []
        parseState = .ground
        csiBuffer.removeAll(keepingCapacity: true)
        oscBuffer.removeAll(keepingCapacity: true)
        windowTitle = nil
    }

    /// Resizes the active viewport while preserving visible content and scrollback.
    public func resize(cols newCols: Int, rows newRows: Int) {
        let clampedCols = max(2, newCols)
        let clampedRows = max(1, newRows)
        guard clampedCols != cols || clampedRows != rows else { return }

        // Adjust row widths on active screen.
        for index in screen.indices {
            resizeRow(&screen[index], to: clampedCols)
        }
        if var main = savedMainScreen {
            for index in main.indices {
                resizeRow(&main[index], to: clampedCols)
            }
            savedMainScreen = main
        }

        // Adjust row count.
        if clampedRows > rows {
            let needed = clampedRows - rows
            if !isAlternateScreen && !scrollback.isEmpty {
                let pull = min(needed, scrollback.count)
                let pulled = scrollback.suffix(pull).map { row -> TerminalRow in
                    var resized = row
                    resizeRow(&resized, to: clampedCols)
                    return resized
                }
                scrollback.removeLast(pull)
                screen.insert(contentsOf: pulled, at: 0)
                cursorRow += pull
                let remaining = needed - pull
                if remaining > 0 {
                    screen.append(contentsOf: (0..<remaining).map { _ in TerminalRow(cols: clampedCols) })
                }
            } else {
                screen.append(contentsOf: (0..<needed).map { _ in TerminalRow(cols: clampedCols) })
            }
        } else if clampedRows < rows {
            let excess = rows - clampedRows
            // Trim empty bottom rows first; push overflow top rows to scrollback if needed.
            var trimmedBottom = 0
            while trimmedBottom < excess && screen.count > clampedRows && cursorRow < screen.count - 1 {
                screen.removeLast()
                trimmedBottom += 1
            }
            let remaining = screen.count - clampedRows
            if remaining > 0 {
                if !isAlternateScreen {
                    pushToScrollback(screen.prefix(remaining))
                }
                screen.removeFirst(remaining)
                cursorRow = max(0, cursorRow - remaining)
            }
        }

        cols = clampedCols
        rows = clampedRows
        scrollTop = 0
        scrollBottom = rows - 1
        cursorRow = min(max(0, cursorRow), rows - 1)
        cursorCol = min(max(0, cursorCol), cols - 1)
        pendingWrap = false
    }

    /// Feeds raw UTF-8 terminal output into the streaming VT100/ANSI state machine.
    /// Pass `respond: nil` during historical replay so old terminal queries never type into the live shell.
    public func feed(_ text: String, respond: ((String) -> Void)? = nil) {
        for character in text {
            let scalars = character.unicodeScalars
            if scalars.count == 1, let scalar = scalars.first {
                processScalar(scalar, character: character, respond: respond)
            } else if let first = scalars.first, first.value < 0x20 || first.value == 0x7F {
                // Swift folds CRLF ("\r\n") into one extended grapheme cluster; process each control scalar individually.
                for scalar in scalars {
                    processScalar(scalar, character: Character(scalar), respond: respond)
                }
            } else {
                // Multi-scalar visible grapheme cluster (emoji, combining marks) belongs to ground/OSC text.
                if parseState == .osc {
                    oscBuffer.append(character)
                } else if parseState == .ground {
                    putCharacter(character, width: Self.displayWidth(of: character))
                }
            }
        }
    }

    /// Extracts selected text across `scrollback + screen`, rejoining soft-wrapped lines cleanly.
    public func selectedText(from a: TerminalGridPosition, to b: TerminalGridPosition) -> String {
        guard totalRows > 0 else { return "" }
        let start = min(a, b)
        let end = max(a, b)
        let startRow = min(max(0, start.row), totalRows - 1)
        let endRow = min(max(0, end.row), totalRows - 1)

        var output = ""
        for rowIndex in startRow...endRow {
            let row = self.row(at: rowIndex)
            let fromCol = rowIndex == startRow ? max(0, start.col) : 0
            let toCol = rowIndex == endRow ? min(row.cells.count - 1, end.col) : row.cells.count - 1
            var line = ""
            if fromCol <= toCol, !row.cells.isEmpty {
                for col in fromCol...toCol {
                    let cell = row.cells[col]
                    if cell.width > 0 {
                        line.append(cell.text.isEmpty ? " " : cell.text)
                    }
                }
            }
            if !row.wrapped || rowIndex == endRow {
                while line.last == " " { line.removeLast() }
            }
            output.append(line)
            if rowIndex < endRow && !row.wrapped {
                output.append("\n")
            }
        }
        return output
    }

    /// Plain text representation of the active screen for VoiceOver accessibility.
    public func visiblePlainText() -> String {
        let lines = screen.map(\.plainText)
        let lastNonEmpty = lines.lastIndex(where: { !$0.isEmpty }) ?? -1
        guard lastNonEmpty >= 0 else { return "" }
        return lines[0...lastNonEmpty].joined(separator: "\n")
    }

    // MARK: State Machine

    private func processScalar(_ scalar: UnicodeScalar, character: Character, respond: ((String) -> Void)?) {
        let value = scalar.value
        switch parseState {
        case .ground:
            if value == 0x1B { // ESC
                parseState = .escape
            } else if value < 0x20 || value == 0x7F {
                executeControl(value)
            } else {
                putCharacter(character, width: Self.displayWidth(of: character))
            }

        case .escape:
            switch value {
            case 0x5B: // '[' -> CSI
                csiBuffer.removeAll(keepingCapacity: true)
                parseState = .csi
            case 0x5D: // ']' -> OSC
                oscBuffer.removeAll(keepingCapacity: true)
                parseState = .osc
            case 0x50, 0x5E, 0x5F: // DCS, PM, APC
                parseState = .dcs
            case 0x20...0x2F: // Intermediate charset designation e.g. ESC ( B
                parseState = .escapeIntermediate
            case 0x37: // '7' DECSC
                saveCursor()
                parseState = .ground
            case 0x38: // '8' DECRC
                restoreCursor()
                parseState = .ground
            case 0x44: // 'D' IND
                indexDown()
                parseState = .ground
            case 0x45: // 'E' NEL
                cursorCol = 0
                pendingWrap = false
                indexDown()
                parseState = .ground
            case 0x4D: // 'M' RI
                reverseIndex()
                parseState = .ground
            case 0x63: // 'c' RIS
                reset()
            default:
                parseState = .ground
            }

        case .escapeIntermediate:
            if value >= 0x30 && value <= 0x7E {
                parseState = .ground
            } else if value == 0x1B {
                parseState = .escape
            }

        case .csi:
            if value == 0x18 || value == 0x1A { // CAN / SUB cancels sequence
                parseState = .ground
            } else if value == 0x1B {
                parseState = .escape
            } else if value >= 0x40 && value <= 0x7E {
                dispatchCSI(final: value, body: csiBuffer, respond: respond)
                parseState = .ground
            } else if value < 0x20 {
                executeControl(value)
            } else if csiBuffer.count < 256 {
                csiBuffer.unicodeScalars.append(scalar)
            }

        case .osc:
            if value == 0x07 || value == 0x9C { // BEL or ST
                dispatchOSC(oscBuffer)
                parseState = .ground
            } else if value == 0x1B {
                parseState = .oscEscape
            } else if value == 0x18 || value == 0x1A {
                parseState = .ground
            } else if oscBuffer.count < 4096 {
                oscBuffer.unicodeScalars.append(scalar)
            }

        case .oscEscape:
            if value == 0x5C { // ESC \ (ST)
                dispatchOSC(oscBuffer)
                parseState = .ground
            } else {
                dispatchOSC(oscBuffer)
                parseState = .escape
                processScalar(scalar, character: character, respond: respond)
            }

        case .dcs:
            if value == 0x1B {
                parseState = .dcsEscape
            } else if value == 0x07 || value == 0x9C || value == 0x18 || value == 0x1A {
                parseState = .ground
            }

        case .dcsEscape:
            parseState = value == 0x5C ? .ground : .dcs
        }
    }

    private func executeControl(_ value: UInt32) {
        switch value {
        case 0x08: // BS
            pendingWrap = false
            if cursorCol > 0 { cursorCol -= 1 }
        case 0x09: // HT (8-column tab stops)
            pendingWrap = false
            let nextStop = ((cursorCol / 8) + 1) * 8
            cursorCol = min(cols - 1, nextStop)
        case 0x0A, 0x0B, 0x0C: // LF, VT, FF
            pendingWrap = false
            indexDown()
        case 0x0D: // CR
            pendingWrap = false
            cursorCol = 0
        default:
            break
        }
    }

    private func putCharacter(_ character: Character, width: UInt8) {
        let cellWidth = Int(max(1, min(width, 2)))
        if pendingWrap && autoWrapMode {
            screen[cursorRow].wrapped = true
            cursorCol = 0
            pendingWrap = false
            indexDown()
        }
        if cellWidth == 2 && cursorCol == cols - 1 {
            if autoWrapMode {
                screen[cursorRow].cells[cursorCol] = blankCell()
                screen[cursorRow].wrapped = true
                cursorCol = 0
                indexDown()
            } else {
                return
            }
        }

        // Clear any wide glyph being partially overwritten.
        clearOverwrittenWideCell(atRow: cursorRow, col: cursorCol)
        if cellWidth == 2 && cursorCol + 1 < cols {
            clearOverwrittenWideCell(atRow: cursorRow, col: cursorCol + 1)
        }

        screen[cursorRow].cells[cursorCol] = TerminalCell(
            text: String(character),
            fg: currentFG,
            bg: currentBG,
            style: currentStyle,
            width: UInt8(cellWidth)
        )
        if cellWidth == 2 && cursorCol + 1 < cols {
            screen[cursorRow].cells[cursorCol + 1] = TerminalCell(
                text: "",
                fg: currentFG,
                bg: currentBG,
                style: currentStyle,
                width: 0
            )
        }

        if cursorCol + cellWidth >= cols {
            if autoWrapMode {
                cursorCol = cols - 1
                pendingWrap = true
            } else {
                cursorCol = cols - 1
            }
        } else {
            cursorCol += cellWidth
        }
    }

    private func clearOverwrittenWideCell(atRow row: Int, col: Int) {
        let cell = screen[row].cells[col]
        if cell.width == 0 && col > 0 {
            screen[row].cells[col - 1] = blankCell()
            screen[row].cells[col] = blankCell()
        } else if cell.width == 2 && col + 1 < cols {
            screen[row].cells[col + 1] = blankCell()
        }
    }

    private func blankCell() -> TerminalCell {
        TerminalCell(text: " ", fg: .default, bg: currentBG, style: [], width: 1)
    }

    private func indexDown() {
        if cursorRow == scrollBottom {
            scrollUp(lines: 1)
        } else if cursorRow < rows - 1 {
            cursorRow += 1
        }
    }

    private func reverseIndex() {
        if cursorRow == scrollTop {
            scrollDown(lines: 1)
        } else if cursorRow > 0 {
            cursorRow -= 1
        }
    }

    private func scrollUp(lines count: Int) {
        let amount = min(max(1, count), scrollBottom - scrollTop + 1)
        if !isAlternateScreen && scrollTop == 0 && scrollBottom == rows - 1 {
            pushToScrollback(screen.prefix(amount))
        }
        screen.removeSubrange(scrollTop..<(scrollTop + amount))
        let blanks = (0..<amount).map { _ in TerminalRow(cols: cols, fill: blankCell()) }
        screen.insert(contentsOf: blanks, at: scrollBottom - amount + 1)
    }

    private func scrollDown(lines count: Int) {
        let amount = min(max(1, count), scrollBottom - scrollTop + 1)
        screen.removeSubrange((scrollBottom - amount + 1)...scrollBottom)
        let blanks = (0..<amount).map { _ in TerminalRow(cols: cols, fill: blankCell()) }
        screen.insert(contentsOf: blanks, at: scrollTop)
    }

    private func pushToScrollback<S: Sequence>(_ pushed: S) where S.Element == TerminalRow {
        guard scrollbackLimit > 0 else { return }
        scrollback.append(contentsOf: pushed)
        if scrollback.count > scrollbackLimit {
            scrollback.removeFirst(scrollback.count - scrollbackLimit)
        }
    }

    private func saveCursor() {
        savedCursor = SavedCursor(row: cursorRow, col: cursorCol, fg: currentFG, bg: currentBG,
                                  style: currentStyle, pendingWrap: pendingWrap)
    }

    private func restoreCursor() {
        guard let saved = savedCursor else { return }
        cursorRow = min(max(0, saved.row), rows - 1)
        cursorCol = min(max(0, saved.col), cols - 1)
        currentFG = saved.fg
        currentBG = saved.bg
        currentStyle = saved.style
        pendingWrap = saved.pendingWrap
    }

    private func enterAlternateScreen(saveCursorFirst: Bool) {
        if saveCursorFirst { saveCursor() }
        guard !isAlternateScreen else { return }
        savedMainScreen = screen
        savedMainCursor = SavedCursor(row: cursorRow, col: cursorCol, fg: currentFG, bg: currentBG,
                                      style: currentStyle, pendingWrap: pendingWrap)
        isAlternateScreen = true
        screen = (0..<rows).map { _ in TerminalRow(cols: cols) }
        cursorRow = 0
        cursorCol = 0
        pendingWrap = false
        scrollTop = 0
        scrollBottom = rows - 1
    }

    private func leaveAlternateScreen(restoreCursorAfter: Bool) {
        guard isAlternateScreen else { return }
        isAlternateScreen = false
        if var restored = savedMainScreen {
            for index in restored.indices { resizeRow(&restored[index], to: cols) }
            while restored.count < rows { restored.append(TerminalRow(cols: cols)) }
            if restored.count > rows { restored = Array(restored.suffix(rows)) }
            screen = restored
        } else {
            screen = (0..<rows).map { _ in TerminalRow(cols: cols) }
        }
        savedMainScreen = nil
        if let saved = savedMainCursor {
            cursorRow = min(max(0, saved.row), rows - 1)
            cursorCol = min(max(0, saved.col), cols - 1)
            currentFG = saved.fg
            currentBG = saved.bg
            currentStyle = saved.style
            pendingWrap = saved.pendingWrap
        }
        savedMainCursor = nil
        if restoreCursorAfter { restoreCursor() }
        scrollTop = 0
        scrollBottom = rows - 1
    }

    // MARK: CSI Dispatch

    private func dispatchCSI(final: UInt32, body: String, respond: ((String) -> Void)?) {
        let isPrivate = body.hasPrefix("?")
        let isGreater = body.hasPrefix(">")
        let cleaned = (isPrivate || isGreater) ? String(body.dropFirst()) : body

        // Keep sub-parameters (`:`) intact for SGR extended color parsing.
        if final == 0x6D && !isPrivate && !isGreater { // 'm' SGR
            applySGR(cleaned)
            return
        }

        let params: [Int] = cleaned.isEmpty ? [] : cleaned.split(separator: ";", omittingEmptySubsequences: false).map { Int($0) ?? 0 }
        func param(_ index: Int, default fallback: Int = 1) -> Int {
            guard index < params.count else { return fallback }
            let val = params[index]
            return val == 0 ? fallback : val
        }

        if isPrivate {
            switch final {
            case 0x68, 0x6C: // 'h' DECSET / 'l' DECRST
                let enable = final == 0x68
                for mode in params {
                    switch mode {
                    case 1: applicationCursorKeys = enable
                    case 7: autoWrapMode = enable
                    case 25: cursorVisible = enable
                    case 47, 1047:
                        if enable { enterAlternateScreen(saveCursorFirst: false) }
                        else { leaveAlternateScreen(restoreCursorAfter: false) }
                    case 1049:
                        if enable { enterAlternateScreen(saveCursorFirst: true) }
                        else { leaveAlternateScreen(restoreCursorAfter: true) }
                    case 2004: bracketedPasteMode = enable
                    default: break
                    }
                }
            default:
                break
            }
            return
        }

        if isGreater {
            return
        }

        switch final {
        case 0x41: // 'A' CUU cursor up
            pendingWrap = false
            cursorRow = max(scrollTop, cursorRow - param(0))
        case 0x42: // 'B' CUD cursor down
            pendingWrap = false
            cursorRow = min(scrollBottom, cursorRow + param(0))
        case 0x43: // 'C' CUF cursor forward
            pendingWrap = false
            cursorCol = min(cols - 1, cursorCol + param(0))
        case 0x44: // 'D' CUB cursor backward
            pendingWrap = false
            cursorCol = max(0, cursorCol - param(0))
        case 0x45: // 'E' CNL cursor next line
            pendingWrap = false
            cursorRow = min(scrollBottom, cursorRow + param(0))
            cursorCol = 0
        case 0x46: // 'F' CPL cursor previous line
            pendingWrap = false
            cursorRow = max(scrollTop, cursorRow - param(0))
            cursorCol = 0
        case 0x47: // 'G' CHA cursor horizontal absolute
            pendingWrap = false
            cursorCol = min(cols - 1, max(0, param(0) - 1))
        case 0x48, 0x66: // 'H' CUP / 'f' HVP
            pendingWrap = false
            cursorRow = min(rows - 1, max(0, param(0) - 1))
            cursorCol = min(cols - 1, max(0, param(1) - 1))
        case 0x64: // 'd' VPA
            pendingWrap = false
            cursorRow = min(rows - 1, max(0, param(0) - 1))
        case 0x4A: // 'J' ED erase in display
            eraseDisplay(mode: params.first ?? 0)
        case 0x4B: // 'K' EL erase in line
            eraseLine(mode: params.first ?? 0)
        case 0x58: // 'X' ECH erase characters
            let count = min(param(0), cols - cursorCol)
            for offset in 0..<count {
                screen[cursorRow].cells[cursorCol + offset] = blankCell()
            }
        case 0x4C: // 'L' IL insert lines
            guard cursorRow >= scrollTop && cursorRow <= scrollBottom else { return }
            let count = min(param(0), scrollBottom - cursorRow + 1)
            screen.removeSubrange((scrollBottom - count + 1)...scrollBottom)
            screen.insert(contentsOf: (0..<count).map { _ in TerminalRow(cols: cols, fill: blankCell()) }, at: cursorRow)
            cursorCol = 0
            pendingWrap = false
        case 0x4D: // 'M' DL delete lines
            guard cursorRow >= scrollTop && cursorRow <= scrollBottom else { return }
            let count = min(param(0), scrollBottom - cursorRow + 1)
            screen.removeSubrange(cursorRow..<(cursorRow + count))
            screen.insert(contentsOf: (0..<count).map { _ in TerminalRow(cols: cols, fill: blankCell()) }, at: scrollBottom - count + 1)
            cursorCol = 0
            pendingWrap = false
        case 0x40: // '@' ICH insert blank chars
            let count = min(param(0), cols - cursorCol)
            screen[cursorRow].cells.insert(contentsOf: Array(repeating: blankCell(), count: count), at: cursorCol)
            screen[cursorRow].cells.removeLast(count)
        case 0x50: // 'P' DCH delete chars
            let count = min(param(0), cols - cursorCol)
            screen[cursorRow].cells.removeSubrange(cursorCol..<(cursorCol + count))
            screen[cursorRow].cells.append(contentsOf: Array(repeating: blankCell(), count: count))
        case 0x53: // 'S' SU scroll up
            scrollUp(lines: param(0))
        case 0x54: // 'T' SD scroll down
            scrollDown(lines: param(0))
        case 0x72: // 'r' DECSTBM set scroll margins
            let top = max(1, param(0, default: 1)) - 1
            let bottom = min(rows, param(1, default: rows)) - 1
            if top < bottom {
                scrollTop = top
                scrollBottom = bottom
                cursorRow = 0
                cursorCol = 0
                pendingWrap = false
            }
        case 0x73: // 's' SCP save cursor
            saveCursor()
        case 0x75: // 'u' RCP restore cursor
            restoreCursor()
        case 0x6E: // 'n' DSR device status report
            if let respond {
                if (params.first ?? 0) == 6 {
                    respond("\u{1B}[\(cursorRow + 1);\(cursorCol + 1)R")
                } else if (params.first ?? 0) == 5 {
                    respond("\u{1B}[0n")
                }
            }
        case 0x63: // 'c' DA1 primary device attributes
            if let respond, (params.first ?? 0) == 0 {
                respond("\u{1B}[?62;22c")
            }
        default:
            break
        }
    }

    private func eraseDisplay(mode: Int) {
        let blank = blankCell()
        switch mode {
        case 0: // cursor to end
            eraseLine(mode: 0)
            if cursorRow + 1 < rows {
                for r in (cursorRow + 1)..<rows { screen[r] = TerminalRow(cols: cols, fill: blank) }
            }
        case 1: // start to cursor
            if cursorRow > 0 {
                for r in 0..<cursorRow { screen[r] = TerminalRow(cols: cols, fill: blank) }
            }
            eraseLine(mode: 1)
        case 2: // entire screen
            for r in 0..<rows { screen[r] = TerminalRow(cols: cols, fill: blank) }
        case 3: // screen + scrollback
            scrollback.removeAll(keepingCapacity: true)
            for r in 0..<rows { screen[r] = TerminalRow(cols: cols, fill: blank) }
        default:
            break
        }
    }

    private func eraseLine(mode: Int) {
        let blank = blankCell()
        switch mode {
        case 0:
            for c in cursorCol..<cols { screen[cursorRow].cells[c] = blank }
            screen[cursorRow].wrapped = false
        case 1:
            for c in 0...cursorCol { screen[cursorRow].cells[c] = blank }
        case 2:
            screen[cursorRow] = TerminalRow(cols: cols, fill: blank)
        default:
            break
        }
    }

    // MARK: SGR Colors & Styles

    private func applySGR(_ body: String) {
        if body.isEmpty {
            resetAttributes()
            return
        }
        let parts = body.split(separator: ";", omittingEmptySubsequences: false).map(String.init)
        var i = 0
        while i < parts.count {
            let token = parts[i]
            // Colon sub-parameters (e.g. `38:2::255:128:0` or `38:5:196`)
            if token.contains(":") {
                let subs = token.split(separator: ":", omittingEmptySubsequences: false).compactMap { Int($0) }
                if let first = subs.first, first == 38 || first == 48 {
                    let isFG = first == 38
                    if subs.count >= 3 && subs[1] == 5 {
                        setColor(.palette256(UInt8(clamping: subs[2])), foreground: isFG)
                    } else if subs.count >= 5 && subs[1] == 2 {
                        let offset = subs.count >= 6 ? 3 : 2
                        setColor(.rgb(UInt8(clamping: subs[offset]), UInt8(clamping: subs[offset + 1]), UInt8(clamping: subs[offset + 2])), foreground: isFG)
                    }
                }
                i += 1
                continue
            }

            let code = Int(token) ?? 0
            switch code {
            case 0: resetAttributes()
            case 1: currentStyle.insert(.bold)
            case 2: currentStyle.insert(.dim)
            case 3: currentStyle.insert(.italic)
            case 4: currentStyle.insert(.underline)
            case 7: currentStyle.insert(.inverse)
            case 8: currentStyle.insert(.hidden)
            case 9: currentStyle.insert(.strikethrough)
            case 22: currentStyle.remove([.bold, .dim])
            case 23: currentStyle.remove(.italic)
            case 24: currentStyle.remove(.underline)
            case 27: currentStyle.remove(.inverse)
            case 28: currentStyle.remove(.hidden)
            case 29: currentStyle.remove(.strikethrough)
            case 30...37: currentFG = .ansi(UInt8(code - 30))
            case 39: currentFG = .default
            case 40...47: currentBG = .ansi(UInt8(code - 40))
            case 49: currentBG = .default
            case 90...97: currentFG = .ansi(UInt8(code - 90 + 8))
            case 100...107: currentBG = .ansi(UInt8(code - 100 + 8))
            case 38, 48:
                let isFG = code == 38
                if i + 2 < parts.count, Int(parts[i + 1]) == 5, let idx = Int(parts[i + 2]) {
                    setColor(.palette256(UInt8(clamping: idx)), foreground: isFG)
                    i += 2
                } else if i + 4 < parts.count, Int(parts[i + 1]) == 2,
                          let r = Int(parts[i + 2]), let g = Int(parts[i + 3]), let b = Int(parts[i + 4]) {
                    setColor(.rgb(UInt8(clamping: r), UInt8(clamping: g), UInt8(clamping: b)), foreground: isFG)
                    i += 4
                }
            default:
                break
            }
            i += 1
        }
    }

    private func setColor(_ color: TerminalColor, foreground: Bool) {
        if foreground { currentFG = color } else { currentBG = color }
    }

    private func resetAttributes() {
        currentFG = .default
        currentBG = .default
        currentStyle = []
    }

    // MARK: OSC Dispatch

    private func dispatchOSC(_ body: String) {
        guard let sep = body.firstIndex(of: ";") else { return }
        let code = body[..<sep]
        let value = String(body[body.index(after: sep)...])
        switch code {
        case "0", "2":
            windowTitle = value.isEmpty ? nil : value
        case "7":
            if let url = URL(string: value), url.scheme == "file" {
                workingDirectory = url.path(percentEncoded: false)
            }
        default:
            break
        }
    }

    private func resizeRow(_ row: inout TerminalRow, to newCols: Int) {
        if row.cells.count < newCols {
            row.cells.append(contentsOf: Array(repeating: TerminalCell.blank, count: newCols - row.cells.count))
        } else if row.cells.count > newCols {
            row.cells.removeLast(row.cells.count - newCols)
            if row.cells.last?.width == 2 {
                row.cells[newCols - 1] = .blank
            }
        }
    }

    private static func displayWidth(of character: Character) -> UInt8 {
        guard let scalar = character.unicodeScalars.first else { return 1 }
        if scalar.properties.isEmojiPresentation { return 2 }
        let v = scalar.value
        if (0x1100...0x115F).contains(v) || (0x2E80...0x303E).contains(v)
            || (0x3041...0x33FF).contains(v) || (0x3400...0x4DBF).contains(v)
            || (0x4E00...0xA4CF).contains(v) || (0xAC00...0xD7A3).contains(v)
            || (0xF900...0xFAFF).contains(v) || (0xFE10...0xFE6F).contains(v)
            || (0xFF00...0xFF60).contains(v) || (0xFFE0...0xFFE6).contains(v)
            || (0x20000...0x2FFFD).contains(v) || (0x30000...0x3FFFD).contains(v) {
            return 2
        }
        return 1
    }
}
