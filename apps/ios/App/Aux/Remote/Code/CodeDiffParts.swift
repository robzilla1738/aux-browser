import AuxCore
import AuxRemote
import SwiftUI
import UIKit

extension DiffLayout {
    /// The chosen rows' line numbers as `L12` or `L12-L15`, the way the chat reads a place in a file.
    func lineLabel(for range: ClosedRange<Int>, firstLine: Int = 1) -> String {
        let rows = rows[max(0, range.lowerBound)...min(rows.count - 1, range.upperBound)]
        let numbers = rows.compactMap { ($0.newLineNumber ?? $0.oldLineNumber).map { $0 + firstLine - 1 } }
        guard let first = numbers.first, let last = numbers.last else { return "" }
        return first == last ? "L\(first)" : "L\(first)-L\(last)"
    }

    func selectionSummary(for range: ClosedRange<Int>, firstLine: Int = 1) -> String {
        let rows = rows[max(0, range.lowerBound)...min(rows.count - 1, range.upperBound)].filter { $0.kind != .hunk }
        if rows.count == 1, let line = rows[0].newLineNumber ?? rows[0].oldLineNumber { return "Line \(line + firstLine - 1)" }
        return rows.count == 1 ? "1 line" : "\(rows.count) lines"
    }
}

/// Where a line comment goes: a file and the lines chosen in it.
struct CodeLineTarget: Identifiable, Equatable {
    var path: String
    var lines: String
    var snippet: String

    var id: String { "\(path):\(lines)" }
}

/// The chosen lines: how many, and what to do with them.
struct DiffSelectionBar: View {
    let summary: String
    var commentTitle = "Comment"
    let comment: () -> Void
    let copy: () -> Void
    let clear: () -> Void

    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Group {
            // At the accessibility sizes Comment takes a line of its own under the count, Copy and Clear.
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        summaryText
                        Spacer(minLength: 4)
                        copyButton
                        clearButton
                    }
                    commentButton
                }
                .padding(.vertical, 8)
            } else {
                HStack(spacing: 6) {
                    summaryText
                    Spacer(minLength: 4)
                    copyButton
                    commentButton.fixedSize()
                    clearButton
                }
                .padding(.vertical, 4)
            }
        }
        .padding(.leading, 18)
        .padding(.trailing, 4)
        .readableGlass(palette, interactive: true, in: typeSize.isAccessibilitySize ? AnyShape(.rect(cornerRadius: 24, style: .continuous)) : AnyShape(.capsule))
    }

    private var summaryText: some View {
        Text(summary)
            .font(AuxFont.row)
            .foregroundStyle(palette.ink)
            .monospacedDigit()
            .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
            .minimumScaleFactor(typeSize.isAccessibilitySize ? 1 : 0.8)
            .accessibilityAddTraits(.isHeader)
    }

    private var copyButton: some View {
        Button("Copy", systemImage: "doc.on.doc", action: copy)
            .labelStyle(.iconOnly)
            .font(AuxFont.row)
            .foregroundStyle(palette.ink)
            .frame(width: 44, height: 44)
            .contentShape(.rect)
            .accessibilityLabel("Copy the chosen lines")
    }

    private var commentButton: some View {
        Button(commentTitle, systemImage: "text.bubble", action: comment)
            .buttonStyle(PrimaryButtonStyle(size: .compact))
    }

    private var clearButton: some View {
        Button("Clear", systemImage: "xmark") {
            Haptics.tick()
            clear()
        }
        .labelStyle(.iconOnly)
        .font(AuxFont.meta)
        .foregroundStyle(palette.inkSecondary)
        .frame(width: 44, height: 44)
        .contentShape(.rect)
        .accessibilityLabel("Clear the chosen lines")
    }
}

/// The line comments waiting to go to the chat as one review.
struct InlineCommentsBar: View {
    let count: Int
    let send: () -> Void
    let clear: () -> Void

    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let summary = count == 1 ? "1 line comment" : "\(count) line comments"
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 6))
        layout {
            Text(summary)
                .font(AuxFont.row)
                .foregroundStyle(palette.ink)
                .monospacedDigit()
                .fixedSize(horizontal: false, vertical: true)
            if !typeSize.isAccessibilitySize { Spacer(minLength: 4) }
            HStack(spacing: 6) {
                Button("Add to Chat", systemImage: "arrow.up.message") {
                    Haptics.success()
                    send()
                }
                .buttonStyle(PrimaryButtonStyle(size: .compact))
                .fixedSize(horizontal: !typeSize.isAccessibilitySize, vertical: false)
                Button("Clear", systemImage: "xmark") {
                    Haptics.tick()
                    clear()
                }
                .labelStyle(.iconOnly)
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkSecondary)
                .frame(width: 44, height: 44)
                .contentShape(.rect)
                .accessibilityLabel("Clear the line comments")
            }
        }
        .padding(.leading, 18)
        .padding(.trailing, 4)
        .padding(.vertical, typeSize.isAccessibilitySize ? 12 : 4)
        .readableGlass(palette, interactive: true, in: typeSize.isAccessibilitySize ? AnyShape(.rect(cornerRadius: 24, style: .continuous)) : AnyShape(.capsule))
    }
}

/// A small sheet for writing a comment on a line: the place, the lines, and the field.
struct CodeLineCommentSheet: View {
    let target: CodeLineTarget
    var title = "Comment on Line"
    var actionTitle = "Add Comment"
    var initial = ""
    let save: (String) -> Void

    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @FocusState private var focused: Bool

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 6) {
                    Text("\(target.path.split(separator: "/").last.map(String.init) ?? target.path) · \(target.lines)")
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if !target.snippet.isEmpty {
                        Text(target.snippet)
                            .font(AuxFont.code)
                            .foregroundStyle(palette.inkSecondary)
                            .lineLimit(3)
                            .truncationMode(.tail)
                    }
                }
                .accessibilityElement(children: .combine)
                TextField("Comment", text: $text, prompt: palette.prompt("What should change here?"), axis: .vertical)
                    .font(AuxFont.body)
                    .lineLimit(3...8)
                    .focused($focused)
                    .padding(14)
                    .background(palette.ink.opacity(palette.isDark ? 0.08 : 0.05), in: .rect(cornerRadius: 18, style: .continuous))
                Button(actionTitle) {
                    Haptics.success()
                    save(trimmed)
                    dismiss()
                }
                .buttonStyle(PrimaryButtonStyle())
                .disabled(trimmed.isEmpty)
                .opacity(trimmed.isEmpty ? 0.45 : 1)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 20)
            .padding(.top, 8)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
        .onAppear {
            text = initial
            focused = true
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
        .usesFullWidth()
    }
}

/// A short note in a code screen: why there's nothing to show, or what went wrong with a way to try again.
struct CodeNote: View {
    let text: String
    var systemImage: String?
    var retry: (() -> Void)?

    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label {
                Text(text).fixedSize(horizontal: false, vertical: true)
            } icon: {
                if let systemImage { Image(systemName: systemImage) }
            }
            .font(AuxFont.callout)
            .foregroundStyle(palette.inkSecondary)
            if let retry {
                Button("Try Again") {
                    Haptics.tap()
                    retry()
                }
                .buttonStyle(SecondaryButtonStyle(size: .compact))
                .fixedSize()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 20)
        .padding(.vertical, 16)
    }
}

extension UIPasteboard {
    @MainActor static func copy(_ text: String, model: AppModel) {
        general.string = text
        Haptics.success()
        model.showToast("doc.on.doc", "Copied")
    }
}

extension AgentStore {
    /// Quotes lines of a file into the chat's draft, named by path and lines, so the next message can ask about them.
    func appendCodeReference(path: String, lines: String, code: String) {
        let fence = code.contains("```") ? "````" : "```"
        let language = (path as NSString).pathExtension
        let block = "`\(path):\(lines)`\n\(fence)\(language)\n\(code)\n\(fence)"
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        draft = trimmed.isEmpty ? block : "\(draft)\n\n\(block)"
        Haptics.success()
    }
}
