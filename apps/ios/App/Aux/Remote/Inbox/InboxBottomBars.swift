import AuxRemote
import SwiftUI

/// Search beside Code's composer, as Mail keeps it beside its own: a glass button the size of the capsule.
struct InboxSearchButton: View {
    @Environment(InboxState.self) private var inbox
    @Environment(\.palette) private var palette

    var body: some View {
        Button {
            Haptics.open()
            withAnimation(Motion.snappy) { inbox.beginSearch() }
        } label: {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 18, weight: .medium))
                .foregroundStyle(palette.ink)
                .frame(width: 52, height: 52)
                .workspaceGlass(interactive: true, in: .circle)
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .pointerHighlight(in: .circle)
        .accessibilityLabel("Search chats")
    }
}

/// The search field that takes the composer's place, with a close button beside it.
struct InboxSearchBar: View {
    var scope: String

    @Environment(InboxState.self) private var inbox
    @Environment(\.palette) private var palette
    @FocusState private var focused: Bool

    var body: some View {
        @Bindable var inbox = inbox
        HStack(spacing: 10) {
            HStack(spacing: 0) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(palette.inkSecondary)
                    .frame(width: 46, height: 46)
                    .accessibilityHidden(true)
                TextField("", text: $inbox.query, prompt: palette.prompt("Search \(scope)"))
                    .font(AuxFont.body)
                    .foregroundStyle(palette.ink)
                    .focused($focused)
                    .submitLabel(.search)
                    .autocorrectionDisabled()
                    .onSubmit { focused = false }
                    .accessibilityLabel("Search \(scope)")
                if !inbox.query.isEmpty {
                    Button {
                        Haptics.tap()
                        inbox.query = ""
                        focused = true
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 17, weight: .medium))
                            .foregroundStyle(palette.inkTertiary)
                            .frame(width: 46, height: 46)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear search")
                }
            }
            .modifier(ComposerCapsule())
            Button {
                Haptics.close()
                focused = false
                withAnimation(Motion.snappy) { inbox.endSearch() }
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(palette.ink)
                    .frame(width: 52, height: 52)
                    .workspaceGlass(interactive: true, in: .circle)
                    .contentShape(.circle)
            }
            .buttonStyle(.plain)
            .pointerHighlight(in: .circle)
            .accessibilityLabel("Close search")
        }
        .onAppear { focused = true }
    }
}

/// What can be done to the chosen chats at once, across Macs: Settle, Snooze, Mark read, Pin and Archive.
struct InboxBulkBar: View {
    @Environment(AppModel.self) private var model
    @Environment(InboxState.self) private var inbox
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let rows = inbox.selectedRows
        let allRead = rows.allSatisfy { !$0.session.unread }
        let allPinned = !rows.isEmpty && rows.allSatisfy(\.session.pinned)
        let allSettled = !rows.isEmpty && rows.allSatisfy(\.session.isSettledLifecycle)
        HStack(spacing: 0) {
            action(allSettled ? "Reopen" : "Settle", allSettled ? "arrow.uturn.backward" : "checkmark.circle") {
                model.settle(rows, settled: !allSettled)
            }
            Menu {
                ForEach(InboxSnoozeTime.allCases) { time in
                    Button(time.title, systemImage: time.symbol) { finish { model.snooze(rows, until: time.date()) } }
                }
                Button("Choose…", systemImage: "ellipsis") { finish { inbox.snoozing = rows } }
            } label: {
                label("Snooze", "moon.zzz")
            }
            .menuOrder(.fixed)
            action(allRead ? "Unread" : "Read", allRead ? "envelope.badge" : "envelope.open") {
                model.setUnread(rows, allRead)
            }
            action(allPinned ? "Unpin" : "Pin", allPinned ? "pin.slash" : "pin") {
                model.setPinned(rows, !allPinned)
            }
            action("Archive", "archivebox") { model.archive(rows) }
        }
        .disabled(rows.isEmpty)
        .padding(.horizontal, 6)
        .frame(minHeight: 58)
        .workspaceGlass(interactive: true, in: .rect(cornerRadius: 29))
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }

    private func action(_ title: String, _ symbol: String, run: @escaping () -> Void) -> some View {
        Button { finish(run) } label: { label(title, symbol) }
            .buttonStyle(.plain)
    }

    private func label(_ title: String, _ symbol: String) -> some View {
        VStack(spacing: 3) {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .medium))
                .frame(height: 24)
            Text(title)
                .font(AuxFont.label)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        .foregroundStyle(inbox.selection.isEmpty ? palette.inkTertiary : palette.ink)
        .frame(maxWidth: .infinity, minHeight: 52)
        .contentShape(.rect)
    }

    private func finish(_ run: () -> Void) {
        run()
        withAnimation(Motion.snappy) { inbox.endSelecting() }
    }
}
