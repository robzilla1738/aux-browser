import AuxCore
import AuxRemote
import SwiftUI
import UIKit

/// The diff's colors: syntax colors that pass WCAG AA on every row, and ink washes for what was added, removed or
/// chosen. Changes read by their sign, the weight of their wash and a removed line's muted text, never by red and green:
/// red is for failure.
struct DiffVisualTheme: Equatable {
    let isDark: Bool
    let plain: UIColor
    let secondary: UIColor
    let tertiary: UIColor
    let ground: UIColor
    let hairline: UIColor
    let hunkBackground: UIColor
    let addedWash: UIColor
    let addedEmphasis: UIColor
    let addedMark: UIColor
    let removedWash: UIColor
    let removedEmphasis: UIColor
    let removedMark: UIColor
    let selectedWash: UIColor
    let selectedMark: UIColor

    let keyword: UIColor
    let type: UIColor
    let string: UIColor
    let number: UIColor
    let comment: UIColor
    let function: UIColor
    let property: UIColor
    let attribute: UIColor

    init(palette: AuxPalette) {
        let dark = palette.isDark
        let traits = UITraitCollection(userInterfaceStyle: dark ? .dark : .light)
        func resolve(_ color: Color) -> UIColor { UIColor(color).resolvedColor(with: traits) }
        let ink = resolve(palette.ink)

        // Selection replaces a line wash. Inline emphasis is then drawn on top of either.
        func emphasized(_ scale: Double) -> RGBColor {
            palette.base.mixed(with: palette.inkRGB, amount: scale * (dark ? 0.16 : 0.11))
                .mixed(with: palette.inkRGB, amount: scale * (dark ? 0.22 : 0.15))
        }
        var scale = 1.0
        while scale > 0 && emphasized(scale).contrast(with: palette.inkRGB) < 4.65 {
            scale = max(0, scale - 0.025)
        }
        let surface = emphasized(scale)
        func syntax(_ red: Double, _ green: Double, _ blue: Double) -> UIColor {
            resolve(Color(palette.readable(.init(red: red / 255, green: green / 255, blue: blue / 255), on: surface)))
        }
        self.isDark = dark
        self.plain = resolve(Color(palette.readable(palette.inkRGB, on: surface)))
        self.secondary = resolve(palette.inkSecondary)
        self.tertiary = resolve(palette.inkTertiary)
        self.ground = resolve(palette.background)
        self.hairline = resolve(palette.hairline)
        self.hunkBackground = ink.withAlphaComponent(dark ? 0.05 : 0.035)
        self.addedWash = ink.withAlphaComponent(scale * (dark ? 0.10 : 0.065))
        self.addedEmphasis = ink.withAlphaComponent(scale * (dark ? 0.22 : 0.15))
        self.addedMark = ink.withAlphaComponent(dark ? 0.7 : 0.6)
        self.removedWash = ink.withAlphaComponent(scale * (dark ? 0.04 : 0.025))
        self.removedEmphasis = ink.withAlphaComponent(scale * (dark ? 0.12 : 0.08))
        self.removedMark = ink.withAlphaComponent(dark ? 0.28 : 0.22)
        self.selectedWash = ink.withAlphaComponent(scale * (dark ? 0.16 : 0.11))
        self.selectedMark = ink

        if dark {
            self.keyword = syntax(0xFF, 0x98, 0x92)
            self.type = syntax(0xFF, 0xB8, 0x70)
            self.string = syntax(0xA5, 0xD6, 0xFF)
            self.number = syntax(0x8A, 0xCA, 0xFF)
            self.comment = syntax(0xB8, 0xC0, 0xCC)
            self.function = syntax(0xDC, 0xB8, 0xFF)
            self.property = syntax(0x8A, 0xCA, 0xFF)
            self.attribute = syntax(0xF7, 0xD6, 0x70)
        } else {
            self.keyword = syntax(0xA6, 0x14, 0x14)
            self.type = syntax(0x8A, 0x2C, 0x0C)
            self.string = syntax(0x0A, 0x30, 0x69)
            self.number = syntax(0x05, 0x48, 0xA0)
            self.comment = syntax(0x48, 0x50, 0x58)
            self.function = syntax(0x5C, 0x2E, 0xB0)
            self.property = syntax(0x05, 0x48, 0xA0)
            self.attribute = syntax(0x76, 0x42, 0x0A)
        }
    }

    func color(for kind: DiffTokenKind) -> UIColor {
        switch kind {
        case .plain, .operator: plain
        case .keyword: keyword
        case .type: type
        case .string: string
        case .number: number
        case .comment: comment
        case .function: function
        case .property: property
        case .attribute: attribute
        }
    }
}

extension DiffLayout {
    init(remoteDiff: RemoteFileDiff) {
        self.init(lines: remoteDiff.lines.map { line in
            switch line {
            case .hunk(let text): .hunk(text)
            case .context(let text): .context(text)
            case .added(let text): .added(text)
            case .removed(let text): .removed(text)
            }
        })
    }

    /// A whole file as unchanged lines numbered from 1, for reading it in the same view.
    init(fileText: String) {
        var lines = fileText.split(separator: "\n", omittingEmptySubsequences: false).map { InputLine.context(String($0)) }
        if fileText.hasSuffix("\n") { lines.removeLast() }
        self.init(lines: lines)
    }
}

/// One file in the diff: a header naming it, then its rows, or a line saying why it has none.
struct DiffFileSection: Equatable, Identifiable {
    enum Content: Equatable {
        case loading
        case rows(DiffLayout, language: DiffSyntaxLanguage, truncated: Bool)
        case note(String)
    }

    var id: String
    var name: String
    var detail: String
    var added: Int?
    var removed: Int?
    var commentCount = 0
    /// The file line the first row is, for a piece of a file read on its own.
    var firstLine = 1
    var content: Content

    var layout: DiffLayout? { if case .rows(let layout, _, _) = content { layout } else { nil } }
}

/// Rows chosen in one file.
struct DiffSelection: Equatable {
    var section: Int
    var rows: ClosedRange<Int>
}

/// Capture the displayed patch when the table hands us row indices. A filter can renumber every section.
struct DiffReviewSelection {
    let path: String
    let patch: DiffLayout
    let rows: ClosedRange<Int>

    init?(_ selection: DiffSelection, in sections: [DiffFileSection]) {
        guard sections.indices.contains(selection.section) else { return nil }
        let section = sections[selection.section]
        guard let layout = section.layout, layout.rows.indices.contains(selection.rows.lowerBound),
              layout.rows.indices.contains(selection.rows.upperBound) else { return nil }
        path = section.id
        patch = layout
        rows = selection.rows
    }

    func visible(in sections: [DiffFileSection]) -> DiffSelection? {
        guard let index = sections.firstIndex(where: { $0.id == path }), sections[index].layout == patch else { return nil }
        return DiffSelection(section: index, rows: rows)
    }
}

/// Names one hunk of one file, as `stagedHunks` holds it: `"path#hunkIndex"`.
enum DiffHunkKey {
    static func make(path: String, hunk: Int) -> String { "\(path)#\(hunk)" }
}

/// Every file's diff in one natively recycled table: sticky file headers, syntax colors worked out only for the rows
/// coming into view, and one horizontal scroll shared by every line when lines don't wrap.
struct NativeDiffTableView: UIViewRepresentable {
    let sections: [DiffFileSection]
    let wrapLines: Bool
    @Binding var selection: DiffSelection?
    /// A file to bring to the top; cleared once it's there.
    @Binding var jump: String?
    var showsFileHeaders = true
    /// For a file read whole: one column of line numbers.
    var numbersOnly = false
    var bottomInset: CGFloat = 24
    var onRefresh: (@MainActor () async -> Void)?
    /// Hunks staged in git's index, keyed by `DiffHunkKey`; they offer Unstage instead of Stage.
    var stagedHunks: Set<String> = []
    /// Set where the rows are the working tree's: each hunk header offers Stage or Unstage.
    var onStageHunk: ((_ path: String, _ hunkIndex: Int, _ action: RemoteHunkStageAction) -> Void)?

    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> DiffScrollContainerView {
        let container = DiffScrollContainerView()
        context.coordinator.attach(to: container)
        apply(to: container, coordinator: context.coordinator)
        return container
    }

    func updateUIView(_ container: DiffScrollContainerView, context: Context) {
        apply(to: container, coordinator: context.coordinator)
    }

    private func apply(to container: DiffScrollContainerView, coordinator: Coordinator) {
        let traits = UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(typeSize))
        func scaled(_ name: String, _ size: CGFloat, _ style: UIFont.TextStyle) -> UIFont {
            UIFontMetrics(forTextStyle: style).scaledFont(for: UIFont(name: name, size: size) ?? .monospacedSystemFont(ofSize: size, weight: .regular),
                                                          compatibleWith: traits)
        }
        coordinator.selection = $selection
        coordinator.jump = $jump
        coordinator.onRefresh = onRefresh
        coordinator.onStageHunk = onStageHunk
        coordinator.configure(Coordinator.Configuration(
            sections: sections, wrapLines: wrapLines, showsFileHeaders: showsFileHeaders, numbersOnly: numbersOnly,
            theme: DiffVisualTheme(palette: palette),
            codeFont: scaled("GeistMono-Regular", 13, .body), gutterFont: scaled("GeistMono-Regular", 11, .caption1),
            nameFont: scaled("Geist-Medium", 15, .subheadline), metaFont: scaled("GeistMono-Regular", 12, .footnote),
            actionFont: scaled("Geist-Medium", 12, .caption1), bottomInset: bottomInset
        ), staging: onStageHunk == nil ? nil : stagedHunks, selection: selection, jump: jump, container: container)
    }

    @MainActor
    final class Coordinator: NSObject, UITableViewDataSource, UITableViewDelegate, UITableViewDataSourcePrefetching {
        struct Configuration: Equatable {
            var sections: [DiffFileSection]
            var wrapLines: Bool
            var showsFileHeaders: Bool
            var numbersOnly: Bool
            var theme: DiffVisualTheme
            var codeFont: UIFont
            var gutterFont: UIFont
            var nameFont: UIFont
            var metaFont: UIFont
            var actionFont: UIFont
            var bottomInset: CGFloat

            /// The bar under the rows coming and going moves the inset only; nothing has to be drawn again for it.
            static func == (lhs: Self, rhs: Self) -> Bool {
                lhs.sections == rhs.sections && lhs.wrapLines == rhs.wrapLines && lhs.showsFileHeaders == rhs.showsFileHeaders
                    && lhs.numbersOnly == rhs.numbersOnly && lhs.theme == rhs.theme && lhs.codeFont == rhs.codeFont
                    && lhs.gutterFont == rhs.gutterFont && lhs.nameFont == rhs.nameFont && lhs.metaFont == rhs.metaFont
                    && lhs.actionFont == rhs.actionFont
            }
        }

        var selection: Binding<DiffSelection?> = .constant(nil)
        var jump: Binding<String?> = .constant(nil)
        var onRefresh: (@MainActor () async -> Void)?
        var onStageHunk: ((_ path: String, _ hunkIndex: Int, _ action: RemoteHunkStageAction) -> Void)?
        /// The staged hunks while hunks can be staged; nil when they can't.
        private var staging: Set<String>?
        private var config: Configuration?
        private var highlighters: [Int: VisibleRangeDiffHighlighter] = [:]
        /// Each section's hunk header rows in order, so a header knows its zero-based hunk index.
        private var hunkRows: [Int: [Int]] = [:]
        private let attributed = NSCache<NSString, NSAttributedString>()
        private var attributedKeys: [Int: Set<NSString>] = [:]
        private var gutterWidth: CGFloat = 24
        private var shownSelection: DiffSelection?
        private weak var container: DiffScrollContainerView?

        override init() {
            attributed.countLimit = 600
            super.init()
        }

        func attach(to container: DiffScrollContainerView) {
            self.container = container
            let table = container.tableView
            table.dataSource = self
            table.delegate = self
            table.prefetchDataSource = self
            table.register(DiffCodeCell.self, forCellReuseIdentifier: DiffCodeCell.reuseID)
            table.register(DiffHunkCell.self, forCellReuseIdentifier: DiffHunkCell.reuseID)
            table.register(DiffNoteCell.self, forCellReuseIdentifier: DiffNoteCell.reuseID)
            table.register(DiffFileHeaderView.self, forHeaderFooterViewReuseIdentifier: DiffFileHeaderView.reuseID)
            container.onHorizontalScroll = { [weak self] in self?.pinHeaders() }
        }

        func configure(_ next: Configuration, staging: Set<String>?, selection: DiffSelection?, jump: String?, container: DiffScrollContainerView) {
            let previous = config
            let stagingChanged = self.staging != staging
            config = next
            self.staging = staging
            let canReloadIncrementally: Bool
            let changedSections: IndexSet
            if let previous,
               previous.sections.count == next.sections.count,
               previous.wrapLines == next.wrapLines,
               previous.showsFileHeaders == next.showsFileHeaders,
               previous.numbersOnly == next.numbersOnly,
               previous.theme == next.theme,
               previous.codeFont == next.codeFont,
               previous.gutterFont == next.gutterFont,
               previous.nameFont == next.nameFont,
               previous.metaFont == next.metaFont,
               zip(previous.sections, next.sections).allSatisfy({ $0.id == $1.id }) {
                canReloadIncrementally = true
                changedSections = IndexSet(next.sections.indices.filter { previous.sections[$0] != next.sections[$0] })
            } else {
                canReloadIncrementally = false
                changedSections = []
            }

            if canReloadIncrementally {
                for section in changedSections {
                    highlighters.removeValue(forKey: section)
                    hunkRows.removeValue(forKey: section)
                    if let keys = attributedKeys.removeValue(forKey: section) {
                        for key in keys { attributed.removeObject(forKey: key) }
                    }
                }
            } else {
                let rowsChanged = previous?.sections.map(\.content) != next.sections.map(\.content)
                if rowsChanged || previous?.theme != next.theme || previous?.codeFont != next.codeFont || previous?.wrapLines != next.wrapLines {
                    attributed.removeAllObjects()
                    attributedKeys.removeAll()
                }
                if rowsChanged {
                    highlighters.removeAll()
                    hunkRows.removeAll()
                }
            }

            let layouts = next.sections.compactMap(\.layout)
            let lastLines = next.sections.map { ($0.layout?.rows.count ?? 0) + $0.firstLine - 1 }
            let digits = max(layouts.map(\.lineNumberDigits).max() ?? 1, String(lastLines.max() ?? 1).count)
            let digitAdvance = ("8" as NSString).size(withAttributes: [.font: next.gutterFont]).width
            gutterWidth = max(20, ceil(digitAdvance * CGFloat(digits)) + 4)
            let codeAdvance = ("M" as NSString).size(withAttributes: [.font: next.codeFont]).width
            let longest = layouts.map(\.maxDisplayCharacters).max() ?? 0
            let gutters = next.numbersOnly ? gutterWidth : gutterWidth * 2 + 3
            container.updateLayout(wrapLines: next.wrapLines, unwrappedWidth: gutters + 34 + ceil(CGFloat(longest + 3) * codeAdvance),
                                   bottomInset: next.bottomInset)
            container.tableView.refreshControl = onRefresh == nil ? nil : (container.tableView.refreshControl ?? makeRefresh())
            container.tableView.refreshControl?.tintColor = next.theme.secondary

            let chosenElsewhere = shownSelection != selection
            if previous != next {
                if canReloadIncrementally {
                    if !changedSections.isEmpty {
                        UIView.performWithoutAnimation {
                            container.tableView.reloadSections(changedSections, with: .none)
                        }
                    }
                } else {
                    container.tableView.reloadData()
                }
            } else if chosenElsewhere {
                refreshSelection(in: container.tableView)
            }
            if stagingChanged, previous == next || canReloadIncrementally { reconfigureHunks(in: container.tableView) }
            shownSelection = selection
            if let jump {
                scroll(to: jump, in: container.tableView)
            } else if chosenElsewhere, let selection {
                reveal(selection, in: container.tableView)
            }
        }

        private func makeRefresh() -> UIRefreshControl {
            let refresh = UIRefreshControl()
            refresh.addAction(UIAction { [weak self, weak refresh] _ in
                Task { @MainActor in
                    await self?.onRefresh?()
                    refresh?.endRefreshing()
                }
            }, for: .valueChanged)
            return refresh
        }

        private func scroll(to fileID: String, in table: UITableView) {
            guard let index = config?.sections.firstIndex(where: { $0.id == fileID }) else { return }
            DispatchQueue.main.async { [weak self] in
                table.layoutIfNeeded()
                let top = table.rectForHeader(inSection: index).minY
                table.setContentOffset(CGPoint(x: 0, y: max(-table.adjustedContentInset.top, top - table.adjustedContentInset.top)), animated: true)
                self?.jump.wrappedValue = nil
            }
        }

        /// Brings lines chosen from outside the table, such as the lines a link points at, into view.
        private func reveal(_ chosen: DiffSelection, in table: UITableView) {
            DispatchQueue.main.async {
                guard chosen.section < table.numberOfSections, chosen.rows.lowerBound < table.numberOfRows(inSection: chosen.section) else { return }
                table.scrollToRow(at: IndexPath(row: chosen.rows.lowerBound, section: chosen.section), at: .middle, animated: false)
            }
        }

        private func pinHeaders() {
            guard let table = container?.tableView, let horizontal = container?.horizontalScrollView else { return }
            for section in 0..<table.numberOfSections {
                (table.headerView(forSection: section) as? DiffFileHeaderView)?.pin(offset: horizontal.contentOffset.x, width: horizontal.bounds.width)
            }
            for cell in table.visibleCells {
                (cell as? DiffHunkCell)?.pin(offset: horizontal.contentOffset.x, width: horizontal.bounds.width)
            }
        }

        /// Staging a hunk changes only its header's button, so just the hunk headers in view are drawn again.
        private func reconfigureHunks(in table: UITableView) {
            guard let config else { return }
            let paths = (table.indexPathsForVisibleRows ?? []).filter { path in
                guard config.sections.indices.contains(path.section), let rows = config.sections[path.section].layout?.rows,
                      rows.indices.contains(path.row) else { return false }
                return rows[path.row].kind == .hunk
            }
            guard !paths.isEmpty else { return }
            UIView.performWithoutAnimation { table.reconfigureRows(at: paths) }
        }

        /// The zero-based hunk index of the header at `row`, counted the way `RemoteFileDiff.hunkPatch(at:)` counts.
        private func hunkIndex(ofRow row: Int, section: Int, layout: DiffLayout) -> Int {
            let rows = hunkRows[section] ?? layout.rows.indices.filter { layout.rows[$0].kind == .hunk }
            hunkRows[section] = rows
            return rows.firstIndex(of: row) ?? 0
        }

        private func refreshSelection(in table: UITableView) {
            guard let config else { return }
            for cell in table.visibleCells {
                guard let path = table.indexPath(for: cell), let cell = cell as? DiffCodeCell,
                      let layout = config.sections[path.section].layout, layout.rows.indices.contains(path.row) else { continue }
                cell.applySelection(isSelected(path), row: layout.rows[path.row], theme: config.theme)
            }
        }

        private func isSelected(_ path: IndexPath) -> Bool {
            guard let chosen = selection.wrappedValue else { return false }
            return chosen.section == path.section && chosen.rows.contains(path.row)
        }

        private func highlighter(for section: Int) -> VisibleRangeDiffHighlighter? {
            if let known = highlighters[section] { return known }
            guard case .rows(let layout, let language, _)? = config?.sections[section].content else { return nil }
            let made = VisibleRangeDiffHighlighter(layout: layout, language: language)
            highlighters[section] = made
            return made
        }

        // MARK: Data source

        func numberOfSections(in tableView: UITableView) -> Int { config?.sections.count ?? 0 }

        func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
            guard let content = config?.sections[section].content else { return 0 }
            switch content {
            case .rows(let layout, _, let truncated): return layout.rows.count + (truncated ? 1 : 0)
            case .loading, .note: return 1
            }
        }

        func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
            let config = config!
            let section = config.sections[indexPath.section]
            guard case .rows(let layout, _, _) = section.content, layout.rows.indices.contains(indexPath.row) else {
                let cell = tableView.dequeueReusableCell(withIdentifier: DiffNoteCell.reuseID, for: indexPath) as! DiffNoteCell
                let text: String? = switch section.content {
                case .loading: nil
                case .note(let note): note
                case .rows: "The rest is too long to send. Open it on your Mac to read all of it."
                }
                cell.configure(text: text, theme: config.theme, font: config.metaFont)
                return cell
            }
            let row = layout.rows[indexPath.row]
            if row.kind == .hunk {
                let cell = tableView.dequeueReusableCell(withIdentifier: DiffHunkCell.reuseID, for: indexPath) as! DiffHunkCell
                var stage: DiffHunkCell.Stage?
                if let staging, let onStageHunk {
                    let path = section.id
                    let hunk = hunkIndex(ofRow: indexPath.row, section: indexPath.section, layout: layout)
                    let staged = staging.contains(DiffHunkKey.make(path: path, hunk: hunk))
                    stage = .init(staged: staged, font: config.actionFont) { onStageHunk(path, hunk, staged ? .unstage : .stage) }
                }
                cell.configure(row: row, theme: config.theme, font: config.gutterFont, stage: stage)
                if let horizontal = container?.horizontalScrollView { cell.pin(offset: horizontal.contentOffset.x, width: horizontal.bounds.width) }
                return cell
            }
            let cell = tableView.dequeueReusableCell(withIdentifier: DiffCodeCell.reuseID, for: indexPath) as! DiffCodeCell
            cell.configure(row: row, code: code(for: row, section: indexPath.section), wrapLines: config.wrapLines,
                           gutterWidth: gutterWidth, numbersOnly: config.numbersOnly, firstLine: section.firstLine, gutterFont: config.gutterFont,
                           codeFont: config.codeFont, theme: config.theme, isSelected: isSelected(indexPath))
            return cell
        }

        func tableView(_ tableView: UITableView, prefetchRowsAt indexPaths: [IndexPath]) {
            for (section, paths) in Dictionary(grouping: indexPaths, by: \.section) {
                guard let low = paths.map(\.row).min(), let high = paths.map(\.row).max() else { continue }
                highlighter(for: section)?.prefetch(rows: low..<(high + 1))
            }
        }

        // MARK: Delegate

        func tableView(_ tableView: UITableView, viewForHeaderInSection section: Int) -> UIView? {
            guard let config, config.showsFileHeaders else { return nil }
            let header = tableView.dequeueReusableHeaderFooterView(withIdentifier: DiffFileHeaderView.reuseID) as! DiffFileHeaderView
            header.configure(config.sections[section], theme: config.theme, nameFont: config.nameFont, metaFont: config.metaFont)
            if let horizontal = container?.horizontalScrollView { header.pin(offset: horizontal.contentOffset.x, width: horizontal.bounds.width) }
            return header
        }

        func tableView(_ tableView: UITableView, heightForHeaderInSection section: Int) -> CGFloat {
            config?.showsFileHeaders == true ? UITableView.automaticDimension : 0
        }

        func tableView(_ tableView: UITableView, estimatedHeightForHeaderInSection section: Int) -> CGFloat {
            config?.showsFileHeaders == true ? 56 : 0
        }

        func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
            tableView.deselectRow(at: indexPath, animated: false)
            guard let config, config.sections.indices.contains(indexPath.section), let layout = config.sections[indexPath.section].layout, layout.rows.indices.contains(indexPath.row),
                  layout.rows[indexPath.row].isSelectable else { return }
            Haptics.tick()
            let row = indexPath.row
            let next: DiffSelection? = if let current = selection.wrappedValue, current.section == indexPath.section,
                                          current.rows.lowerBound == current.rows.upperBound {
                current.rows.lowerBound == row ? nil : DiffSelection(section: indexPath.section, rows: min(current.rows.lowerBound, row)...max(current.rows.lowerBound, row))
            } else {
                DiffSelection(section: indexPath.section, rows: row...row)
            }
            selection.wrappedValue = next
            shownSelection = next
            refreshSelection(in: tableView)
        }

        private func code(for row: DiffRow, section: Int) -> NSAttributedString {
            let key = "\(section):\(row.id)" as NSString
            if let cached = attributed.object(forKey: key) { return cached }
            guard let config else { return NSAttributedString() }
            let text = row.displayText.isEmpty ? " " : row.displayText
            let paragraph = NSMutableParagraphStyle()
            paragraph.lineBreakMode = config.wrapLines ? .byCharWrapping : .byClipping
            paragraph.lineHeightMultiple = 1.18
            // A removed line reads quieter than the code that stays: the muted ink, without syntax colors.
            let removed = row.kind == .removed
            let result = NSMutableAttributedString(string: text, attributes: [
                .font: config.codeFont, .foregroundColor: removed ? config.theme.secondary : config.theme.plain, .paragraphStyle: paragraph,
            ])
            let length = (text as NSString).length
            let highlighter = highlighter(for: section)
            for token in removed ? [] : highlighter?.tokens(forRow: row.id) ?? [] where token.location >= 0 && token.length > 0 && token.location + token.length <= length {
                result.addAttribute(.foregroundColor, value: config.theme.color(for: token.kind), range: token.range)
            }
            if let emphasis = highlighter?.intraLineRange(forRow: row.id), emphasis.location >= 0, emphasis.location + emphasis.length <= length {
                result.addAttribute(.backgroundColor, value: row.kind == .added ? config.theme.addedEmphasis : config.theme.removedEmphasis, range: emphasis)
            }
            attributed.setObject(result, forKey: key)
            attributedKeys[section, default: []].insert(key)
            return result
        }
    }
}

/// Hosts the vertically recycled table inside a horizontal scroll view locked to one direction, so with wrapping off
/// every line scrolls sideways together.
final class DiffScrollContainerView: UIView, UIScrollViewDelegate {
    let horizontalScrollView = UIScrollView()
    let tableView = UITableView(frame: .zero, style: .plain)
    var onHorizontalScroll: (() -> Void)?

    private var wrapLines = true
    private var unwrappedWidth: CGFloat = 0

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        semanticContentAttribute = .forceLeftToRight
        horizontalScrollView.backgroundColor = .clear
        horizontalScrollView.semanticContentAttribute = .forceLeftToRight
        horizontalScrollView.isDirectionalLockEnabled = true
        horizontalScrollView.alwaysBounceVertical = false
        horizontalScrollView.showsVerticalScrollIndicator = false
        horizontalScrollView.showsHorizontalScrollIndicator = true
        horizontalScrollView.contentInsetAdjustmentBehavior = .never
        horizontalScrollView.delegate = self
        addSubview(horizontalScrollView)

        tableView.backgroundColor = .clear
        tableView.semanticContentAttribute = .forceLeftToRight
        tableView.separatorStyle = .none
        tableView.estimatedRowHeight = 22
        tableView.rowHeight = UITableView.automaticDimension
        tableView.sectionHeaderTopPadding = 0
        tableView.cellLayoutMarginsFollowReadableWidth = false
        tableView.alwaysBounceHorizontal = false
        tableView.contentInset = UIEdgeInsets(top: 0, left: 0, bottom: 24, right: 0)
        horizontalScrollView.addSubview(tableView)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func updateLayout(wrapLines: Bool, unwrappedWidth: CGFloat, bottomInset: CGFloat) {
        self.wrapLines = wrapLines
        self.unwrappedWidth = unwrappedWidth
        let bottom = max(24, bottomInset)
        if abs(tableView.contentInset.bottom - bottom) > 0.5 {
            tableView.contentInset.bottom = bottom
            tableView.verticalScrollIndicatorInsets.bottom = bottom
        }
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        horizontalScrollView.frame = bounds
        let width = wrapLines ? bounds.width : max(bounds.width, unwrappedWidth)
        let size = CGSize(width: width, height: bounds.height)
        if tableView.frame.size != size { tableView.frame = CGRect(origin: .zero, size: size) }
        horizontalScrollView.contentSize = size
        horizontalScrollView.isScrollEnabled = !wrapLines && width > bounds.width + 1
        if wrapLines && horizontalScrollView.contentOffset.x != 0 { horizontalScrollView.setContentOffset(.zero, animated: false) }
        onHorizontalScroll?()
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) { onHorizontalScroll?() }
}

/// A file's name, folder and counts, pinned while its rows scroll under it and kept in view when lines scroll sideways.
private final class DiffFileHeaderView: UITableViewHeaderFooterView {
    static let reuseID = "DiffFileHeaderView"

    private let content = UIView()
    private let name = UILabel()
    private let detail = UILabel()
    private let counts = UILabel()
    private let row = UIStackView()
    private let rule = UIView()
    private var offset: CGFloat = 0
    private var visibleWidth: CGFloat = 0

    override init(reuseIdentifier: String?) {
        super.init(reuseIdentifier: reuseIdentifier)
        backgroundConfiguration = .clear()
        name.adjustsFontForContentSizeCategory = true
        detail.adjustsFontForContentSizeCategory = true
        counts.setContentHuggingPriority(.required, for: .horizontal)
        counts.setContentCompressionResistancePriority(.required, for: .horizontal)
        let text = UIStackView(arrangedSubviews: [name, detail])
        text.axis = .vertical
        text.spacing = 1
        row.addArrangedSubview(text)
        row.addArrangedSubview(counts)
        row.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(row)
        content.addSubview(rule)
        contentView.addSubview(content)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 16),
            row.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -16),
            row.topAnchor.constraint(equalTo: content.topAnchor, constant: 10),
            row.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -10),
        ])
        content.translatesAutoresizingMaskIntoConstraints = true
        isAccessibilityElement = true
        accessibilityTraits = .header
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func configure(_ section: DiffFileSection, theme: DiffVisualTheme, nameFont: UIFont, metaFont: UIFont) {
        // At the accessibility sizes the counts drop under the name, which wraps whole rather than losing its middle.
        let large = traitCollection.preferredContentSizeCategory.isAccessibilityCategory
        row.axis = large ? .vertical : .horizontal
        row.alignment = large ? .leading : .firstBaseline
        row.spacing = large ? 2 : 12
        name.numberOfLines = large ? 0 : 1
        name.lineBreakMode = large ? .byCharWrapping : .byTruncatingMiddle
        detail.numberOfLines = large ? 0 : 1
        detail.lineBreakMode = large ? .byCharWrapping : .byTruncatingHead
        contentView.backgroundColor = theme.ground
        rule.backgroundColor = theme.hairline
        name.font = nameFont
        name.textColor = theme.plain
        name.text = section.name
        detail.font = metaFont
        detail.textColor = theme.secondary
        detail.text = section.detail
        detail.isHidden = section.detail.isEmpty
        counts.font = metaFont
        counts.textColor = theme.secondary
        var parts: [String] = []
        if section.commentCount > 0 { parts.append(section.commentCount == 1 ? "1 comment" : "\(section.commentCount) comments") }
        if let added = section.added, let removed = section.removed { parts.append("+\(added) −\(removed)") }
        counts.text = parts.joined(separator: "  ")
        let changed = section.added.map { added in "\(added) added, \(section.removed ?? 0) removed" }
        accessibilityLabel = [section.name, section.detail.isEmpty ? nil : section.detail, changed,
                              section.commentCount > 0 ? (section.commentCount == 1 ? "1 comment" : "\(section.commentCount) comments") : nil]
            .compactMap { $0 }.joined(separator: ", ")
    }

    func pin(offset: CGFloat, width: CGFloat) {
        guard self.offset != offset || visibleWidth != width else { return }
        self.offset = offset
        visibleWidth = width
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let width = visibleWidth > 0 ? min(visibleWidth, contentView.bounds.width) : contentView.bounds.width
        let x = min(max(0, offset), max(0, contentView.bounds.width - width))
        content.frame = CGRect(x: x, y: 0, width: width, height: contentView.bounds.height)
        rule.frame = CGRect(x: 0, y: content.bounds.height - 0.5, width: content.bounds.width, height: 0.5)
    }

    override func systemLayoutSizeFitting(_ target: CGSize, withHorizontalFittingPriority horizontal: UILayoutPriority,
                                          verticalFittingPriority vertical: UILayoutPriority) -> CGSize {
        let width = visibleWidth > 0 ? min(visibleWidth, target.width) : target.width
        content.frame.size.width = width
        let fitted = content.systemLayoutSizeFitting(CGSize(width: width, height: UIView.layoutFittingCompressedSize.height),
                                                     withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel)
        return CGSize(width: target.width, height: ceil(fitted.height))
    }
}

/// Loading, or why a file has no rows to show.
private final class DiffNoteCell: UITableViewCell {
    static let reuseID = "DiffNoteCell"
    private let label = UILabel()
    private let spinner = UIActivityIndicatorView(style: .medium)

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        selectionStyle = .none
        backgroundColor = .clear
        label.numberOfLines = 0
        label.adjustsFontForContentSizeCategory = true
        label.translatesAutoresizingMaskIntoConstraints = false
        spinner.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(label)
        contentView.addSubview(spinner)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 16),
            label.trailingAnchor.constraint(lessThanOrEqualTo: contentView.trailingAnchor, constant: -16),
            label.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 12),
            label.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -16),
            spinner.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 16),
            spinner.centerYAnchor.constraint(equalTo: label.centerYAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func configure(text: String?, theme: DiffVisualTheme, font: UIFont) {
        label.font = font
        label.textColor = theme.secondary
        label.text = text ?? " "
        spinner.color = theme.secondary
        if text == nil { spinner.startAnimating() } else { spinner.stopAnimating() }
        accessibilityLabel = text ?? "Loading"
    }
}

/// A hunk's line range and symbol, and where the rows are the working tree's, a quiet Stage or Unstage at its
/// trailing edge that stays in view while long lines scroll sideways.
private final class DiffHunkCell: UITableViewCell {
    static let reuseID = "DiffHunkCell"

    struct Stage {
        var staged: Bool
        var font: UIFont
        var toggle: () -> Void
    }

    private let rangeLabel = UILabel()
    private let contextLabel = UILabel()
    private let stageButton = UIButton(configuration: .plain())
    private var minHeight: NSLayoutConstraint!
    private var contextTrailing: NSLayoutConstraint!
    private var toggle: (() -> Void)?
    private var offset: CGFloat = 0
    private var visibleWidth: CGFloat = 0

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        selectionStyle = .none
        backgroundColor = .clear
        semanticContentAttribute = .forceLeftToRight
        contentView.semanticContentAttribute = .forceLeftToRight
        rangeLabel.translatesAutoresizingMaskIntoConstraints = false
        contextLabel.translatesAutoresizingMaskIntoConstraints = false
        rangeLabel.setContentHuggingPriority(.required, for: .horizontal)
        rangeLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        contextLabel.lineBreakMode = .byTruncatingTail
        stageButton.isHidden = true
        stageButton.addAction(UIAction { [weak self] _ in self?.toggle?() }, for: .primaryActionTriggered)
        contentView.addSubview(rangeLabel)
        contentView.addSubview(contextLabel)
        contentView.addSubview(stageButton)
        minHeight = contentView.heightAnchor.constraint(greaterThanOrEqualToConstant: 0)
        contextTrailing = contextLabel.trailingAnchor.constraint(lessThanOrEqualTo: contentView.trailingAnchor, constant: -12)
        // Gives way rather than conflict when the range itself reaches the pinned button.
        contextTrailing.priority = .init(999)
        NSLayoutConstraint.activate([
            rangeLabel.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 12),
            rangeLabel.topAnchor.constraint(greaterThanOrEqualTo: contentView.topAnchor, constant: 8),
            rangeLabel.bottomAnchor.constraint(lessThanOrEqualTo: contentView.bottomAnchor, constant: -6),
            rangeLabel.centerYAnchor.constraint(equalTo: contentView.centerYAnchor, constant: 1),
            contextLabel.leadingAnchor.constraint(equalTo: rangeLabel.trailingAnchor, constant: 8),
            contextTrailing,
            contextLabel.firstBaselineAnchor.constraint(equalTo: rangeLabel.firstBaselineAnchor),
            minHeight,
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func configure(row: DiffRow, theme: DiffVisualTheme, font: UIFont, stage: Stage? = nil) {
        contentView.backgroundColor = theme.hunkBackground
        rangeLabel.font = font
        rangeLabel.textColor = theme.secondary
        rangeLabel.text = row.displayText
        contextLabel.font = font
        contextLabel.textColor = theme.secondary
        contextLabel.text = row.hunkContext
        contextLabel.isHidden = row.hunkContext == nil
        toggle = stage?.toggle
        stageButton.isHidden = stage == nil
        minHeight.constant = stage == nil ? 0 : 44
        if let stage {
            var button = UIButton.Configuration.plain()
            button.image = UIImage(systemName: stage.staged ? "minus.circle" : "plus.circle",
                                   withConfiguration: UIImage.SymbolConfiguration(font: stage.font, scale: .small))
            button.imagePadding = 4
            button.attributedTitle = AttributedString(stage.staged ? "Unstage" : "Stage", attributes: .init([.font: stage.font]))
            button.baseForegroundColor = theme.plain
            button.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 12, bottom: 0, trailing: 12)
            stageButton.configuration = button
            rangeLabel.isAccessibilityElement = true
            rangeLabel.accessibilityLabel = "Lines \(row.displayText)"
            rangeLabel.accessibilityTraits = .header
            stageButton.accessibilityLabel = stage.staged ? "Unstage hunk" : "Stage hunk"
            stageButton.accessibilityHint = stage.staged ? "Takes these lines out of the next commit" : "Adds these lines to the next commit"
            isAccessibilityElement = false
            accessibilityElements = [rangeLabel, stageButton]
        } else {
            contextTrailing.constant = -12
            accessibilityElements = nil
            isAccessibilityElement = true
            accessibilityLabel = "Lines \(row.displayText)"
            accessibilityTraits = .header
        }
        setNeedsLayout()
    }

    func pin(offset: CGFloat, width: CGFloat) {
        guard self.offset != offset || visibleWidth != width else { return }
        self.offset = offset
        visibleWidth = width
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard !stageButton.isHidden else { return }
        let bounds = contentView.bounds
        let visible = visibleWidth > 0 ? min(visibleWidth, bounds.width) : bounds.width
        let trailing = min(max(0, offset), max(0, bounds.width - visible)) + visible
        let size = CGSize(width: stageButton.intrinsicContentSize.width, height: max(44, bounds.height))
        stageButton.frame = CGRect(x: trailing - size.width - 4, y: (bounds.height - size.height) / 2, width: size.width, height: size.height)
        // The symbol context stops short of the pinned button wherever the lines have scrolled to.
        let inset = -(bounds.width - stageButton.frame.minX + 8)
        if contextTrailing.constant != inset {
            contextTrailing.constant = inset
            contentView.layoutIfNeeded()
        }
    }
}

private final class DiffCodeCell: UITableViewCell {
    static let reuseID = "DiffCodeCell"

    private let mark = UIView()
    private let oldLabel = UILabel()
    private let newLabel = UILabel()
    private let signLabel = UILabel()
    private let codeLabel = UILabel()
    private var oldWidth: NSLayoutConstraint!
    private var newWidth: NSLayoutConstraint!
    private var newLeading: NSLayoutConstraint!
    private var lineOffset = 0

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        selectionStyle = .none
        backgroundColor = .clear
        semanticContentAttribute = .forceLeftToRight
        contentView.semanticContentAttribute = .forceLeftToRight
        for view in [mark, oldLabel, newLabel, signLabel, codeLabel] {
            view.translatesAutoresizingMaskIntoConstraints = false
            contentView.addSubview(view)
        }
        oldLabel.textAlignment = .right
        newLabel.textAlignment = .right
        signLabel.textAlignment = .center
        for label in [oldLabel, newLabel, signLabel] { label.setContentCompressionResistancePriority(.required, for: .horizontal) }
        oldWidth = oldLabel.widthAnchor.constraint(equalToConstant: 24)
        newWidth = newLabel.widthAnchor.constraint(equalToConstant: 24)
        newLeading = newLabel.leadingAnchor.constraint(equalTo: oldLabel.trailingAnchor, constant: 3)
        NSLayoutConstraint.activate([
            mark.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            mark.topAnchor.constraint(equalTo: contentView.topAnchor),
            mark.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
            mark.widthAnchor.constraint(equalToConstant: 3),
            oldLabel.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 6),
            oldLabel.firstBaselineAnchor.constraint(equalTo: codeLabel.firstBaselineAnchor),
            oldWidth,
            newLeading,
            newLabel.firstBaselineAnchor.constraint(equalTo: oldLabel.firstBaselineAnchor),
            newWidth,
            signLabel.leadingAnchor.constraint(equalTo: newLabel.trailingAnchor, constant: 4),
            signLabel.widthAnchor.constraint(equalToConstant: 12),
            signLabel.firstBaselineAnchor.constraint(equalTo: codeLabel.firstBaselineAnchor),
            codeLabel.leadingAnchor.constraint(equalTo: signLabel.trailingAnchor, constant: 4),
            codeLabel.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -12),
            codeLabel.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 2),
            codeLabel.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -2),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func configure(row: DiffRow, code: NSAttributedString, wrapLines: Bool, gutterWidth: CGFloat, numbersOnly: Bool, firstLine: Int,
                   gutterFont: UIFont, codeFont: UIFont, theme: DiffVisualTheme, isSelected: Bool) {
        lineOffset = firstLine - 1
        oldWidth.constant = numbersOnly ? 0 : gutterWidth
        newLeading.constant = numbersOnly ? 0 : 3
        newWidth.constant = gutterWidth
        for label in [oldLabel, newLabel] {
            label.font = gutterFont
            label.textColor = theme.secondary
        }
        oldLabel.text = numbersOnly ? nil : row.oldLineNumber.map(String.init)
        newLabel.text = (numbersOnly ? (row.newLineNumber ?? row.oldLineNumber).map { $0 + firstLine - 1 } : row.newLineNumber).map(String.init)
        signLabel.font = codeFont
        switch row.kind {
        case .added:
            signLabel.text = "+"
            signLabel.textColor = theme.plain
        case .removed:
            signLabel.text = "−"
            signLabel.textColor = theme.secondary
        case .context, .hunk:
            signLabel.text = nil
        }
        codeLabel.numberOfLines = wrapLines ? 0 : 1
        codeLabel.lineBreakMode = wrapLines ? .byCharWrapping : .byClipping
        codeLabel.attributedText = code
        applySelection(isSelected, row: row, theme: theme)
    }

    func applySelection(_ selected: Bool, row: DiffRow, theme: DiffVisualTheme) {
        switch (selected, row.kind) {
        case (true, _):
            contentView.backgroundColor = theme.selectedWash
            mark.backgroundColor = theme.selectedMark
        case (false, .added):
            contentView.backgroundColor = theme.addedWash
            mark.backgroundColor = theme.addedMark
        case (false, .removed):
            contentView.backgroundColor = theme.removedWash
            mark.backgroundColor = theme.removedMark
        case (false, _):
            contentView.backgroundColor = .clear
            mark.backgroundColor = .clear
        }
        isAccessibilityElement = true
        let prefix = switch row.kind {
        case .added: "Added, line \(row.newLineNumber ?? 0): "
        case .removed: "Removed, line \(row.oldLineNumber ?? 0): "
        case .context, .hunk: "Line \((row.newLineNumber ?? row.oldLineNumber ?? 0) + lineOffset): "
        }
        accessibilityLabel = prefix + row.displayText
        accessibilityHint = selected ? "Double tap to clear the selection" : "Double tap to choose this line"
        accessibilityTraits = selected ? [.selected] : []
    }
}
