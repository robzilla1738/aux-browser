import AuxRemote
import SwiftUI

/// A chat in the Code inbox: its title and when it last moved, then where it stands ("Working 3m", "Needs approval
/// 12m"), its Mac when there's more than one, and its last reply or project. Swipe for the quick actions, touch and
/// hold (or VoiceOver's actions) for all of them.
struct InboxRowView: View {
    var row: InboxRow
    var showsMac: Bool
    var showsProject = true
    var isArchived = false

    @Environment(AppModel.self) private var model
    @Environment(InboxState.self) private var inbox
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    /// The status mark grows with the line it leads.
    @ScaledMetric(relativeTo: .footnote) private var glyphSize: CGFloat = 12

    private var session: RemoteSession { row.session }
    private var remote: RemoteStore { model.remote }

    var body: some View {
        InboxSwipeRow(id: row.id, leading: isArchived ? [] : leadingActions, trailing: isArchived ? [] : trailingActions,
                      enabled: !inbox.selecting && !isArchived) {
            content
        }
        .contextMenu { if !inbox.selecting { menu } }
        .accessibilityActions { if !inbox.selecting { accessibilityActionList } }
    }

    // MARK: Row

    private var content: some View {
        let selected = inbox.selection.contains(row.id)
        let status = isArchived ? nil : InboxStatus(session)
        return Button {
            if inbox.selecting {
                Haptics.tick()
                inbox.toggle(row)
            } else {
                model.open(row)
            }
        } label: {
            HStack(alignment: .top, spacing: 10) {
                if inbox.selecting { selectionMark(selected) }
                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(session.displayTitle)
                            .font(AuxFont.row)
                            .foregroundStyle(palette.ink)
                            .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                        if session.compare != nil { RemoteCompareBadge(model: compareModel) }
                        Spacer(minLength: 6)
                        if status?.since == nil {
                            Text(RemoteTime.short(session.lastActivity))
                                .font(AuxFont.meta)
                                .monospacedDigit()
                                .foregroundStyle(palette.inkTertiary)
                                .layoutPriority(1)
                        }
                    }
                    detailLine(status)
                }
            }
            .padding(.horizontal, 22)
            .padding(.vertical, 14)
            // The unread dot hangs centred in the margin, clear of the card's edge, so the title starts where every
            // other card's rows do.
            .overlay(alignment: .topLeading) {
                if !inbox.selecting {
                    Circle()
                        .fill(session.unread ? palette.ink : .clear)
                        .frame(width: 7, height: 7)
                        .frame(width: 22, height: 20)
                        .padding(.top, 14)
                        .accessibilityHidden(true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(selected ? palette.ink.opacity(palette.isDark ? 0.1 : 0.06) : .clear)
            .contentShape(.rect)
        }
        .buttonStyle(PressableStyle(scale: 0.98))
        .pointerHighlight(in: .rect(cornerRadius: 18, style: .continuous))
        .accessibilityElement(children: .combine)
        .accessibilityValue(accessibilityValue(status))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityHint(inbox.selecting ? "Selects this chat" : "")
    }

    private func selectionMark(_ selected: Bool) -> some View {
        Image(systemName: selected ? "checkmark.circle.fill" : "circle")
            .font(.system(size: 20, weight: .regular))
            .foregroundStyle(selected ? palette.ink : palette.inkTertiary)
            .frame(width: 22, height: 22)
            .accessibilityHidden(true)
            .transition(.opacity)
    }

    /// One line: the state with its timer, then the Mac and the last reply or project, each only when it says something.
    private func detailLine(_ status: InboxStatus?) -> some View {
        TimelineView(.everyMinute) { context in
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                glyph(status)
                (statusText(status, now: context.date) + Text(rest(status)).foregroundStyle(palette.inkTertiary))
                    .font(AuxFont.meta)
                    .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
            }
        }
    }

    @ViewBuilder
    private func glyph(_ status: InboxStatus?) -> some View {
        if let status, status.isWorking {
            RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5)
                .frame(width: glyphSize, height: glyphSize)
                .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 1 }
        } else if let status {
            Image(systemName: status.symbol)
                .font(.system(size: glyphSize - 1, weight: .semibold))
                .foregroundStyle(tone(status))
                .accessibilityHidden(true)
        } else if let provider = session.model?.provider {
            ProviderTile(provider: provider, size: glyphSize + 1)
                .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 1 }
        }
    }

    private func statusText(_ status: InboxStatus?, now: Date) -> Text {
        guard let status else { return Text("") }
        return Text(status.text(now: now)).foregroundStyle(tone(status))
    }

    private func tone(_ status: InboxStatus) -> Color {
        switch status.tone {
        case .attention: RemoteTone.attention(palette.isDark)
        case .failure: RemoteTone.error(palette.isDark)
        case .plain: palette.inkSecondary
        }
    }

    private func rest(_ status: InboxStatus?) -> String {
        let project = showsProject ? remote.project(session.projectID, on: row.host.id)?.name : nil
        let detail = status == nil
            ? session.previewText.map(RemotePlainText.line)?.nilIfEmpty ?? project
            : project
        let parts = [showsMac ? row.host.name : nil, detail].compactMap { $0 }
        guard !parts.isEmpty else { return "" }
        return (status == nil ? "" : " · ") + parts.joined(separator: " · ")
    }

    private var compareModel: String {
        guard let selection = session.model else { return "Compared" }
        return remote.model(for: selection)?.name ?? selection.modelId
    }

    private func accessibilityValue(_ status: InboxStatus?) -> String {
        [status.map { $0.text(now: .now) }, session.unread ? "Unread" : nil, session.pinned ? "Pinned" : nil, showsMac ? row.host.name : nil]
            .compactMap { $0 }
            .joined(separator: ", ")
    }

    // MARK: Swipes

    private var leadingActions: [InboxSwipeAction] {
        let read = InboxSwipeAction(title: session.unread ? "Read" : "Unread", symbol: session.unread ? "envelope.open" : "envelope.badge") {
            model.setUnread([row], !session.unread)
        }
        if row.canApproveFromList {
            let approve = InboxSwipeAction(title: "Approve", symbol: "checkmark", tint: .attention) { model.approve(row) }
            guard row.canDeclineFromList else { return [approve, read] }
            return [approve, InboxSwipeAction(title: "Decline", symbol: "xmark") { model.decline(row) }, read]
        }
        if row.canQuickAnswerQuestion {
            return [InboxSwipeAction(title: "Answer", symbol: "questionmark.bubble", tint: .attention) { inbox.answeringQuestion = row }, read]
        }
        if session.isSettledLifecycle {
            return [InboxSwipeAction(title: "Reopen", symbol: "arrow.uturn.backward") { model.settle([row], settled: false) }, read]
        }
        return [InboxSwipeAction(title: "Settle", symbol: "checkmark.circle") { model.settle([row]) }, read]
    }

    private var trailingActions: [InboxSwipeAction] {
        let snooze = session.isSnoozed
            ? InboxSwipeAction(title: "Wake", symbol: "bell") { remote.snooze(session, until: nil, host: row.host.id) }
            : InboxSwipeAction(title: "Snooze", symbol: "moon.zzz") { inbox.snoozing = [row] }
        return [snooze, InboxSwipeAction(title: "Archive", symbol: "archivebox") { model.archive([row]) }]
    }

    // MARK: Menu

    @ViewBuilder
    private var menu: some View {
        if isArchived {
            Button("Restore", systemImage: "arrow.uturn.backward") { remote.unarchive(session, host: row.host.id) }
        } else {
            if row.canApproveFromList {
                Button("Allow Once", systemImage: "checkmark") { model.approve(row) }
            }
            if row.canDeclineFromList {
                Button("Decline", systemImage: "xmark.circle", role: .destructive) { model.decline(row) }
            }
            if row.canQuickAnswerQuestion {
                Button("Answer Question…", systemImage: "questionmark.bubble") { inbox.answeringQuestion = row }
            }
            Button(session.pinned ? "Unpin" : "Pin", systemImage: session.pinned ? "pin.slash" : "pin") {
                model.setPinned([row], !session.pinned)
            }
            Button(session.unread ? "Mark as Read" : "Mark as Unread", systemImage: session.unread ? "envelope.open" : "envelope.badge") {
                model.setUnread([row], !session.unread)
            }
            Button("Rename…", systemImage: "pencil") { inbox.renaming = row }
            Button("Select", systemImage: "checkmark.circle") {
                withAnimation(Motion.snappy) { inbox.beginSelecting(row) }
            }
            Divider()
            Button(session.isSettledLifecycle ? "Reopen" : "Settle",
                   systemImage: session.isSettledLifecycle ? "arrow.uturn.backward" : "checkmark.circle") {
                model.settle([row], settled: !session.isSettledLifecycle)
            }
            if session.isSnoozed {
                Button("Wake Now", systemImage: "bell") { remote.snooze(session, until: nil, host: row.host.id) }
            } else {
                Menu("Snooze", systemImage: "moon.zzz") {
                    ForEach(InboxSnoozeTime.allCases) { time in
                        Button(time.title, systemImage: time.symbol) { model.snooze([row], until: time.date()) }
                    }
                    Button("Choose…", systemImage: "ellipsis") { inbox.snoozing = [row] }
                }
            }
            Menu("Group", systemImage: "folder.badge.gearshape") {
                ForEach(remote.inboxGroups(on: row.host.id), id: \.id) { group in
                    Button {
                        remote.setGroup(session, groupID: group.id, groupName: group.name, host: row.host.id)
                    } label: {
                        Label(group.name, systemImage: session.groupID == group.id ? "checkmark" : "folder")
                    }
                }
                Button("New Group…", systemImage: "plus") { inbox.grouping = [row] }
                if session.groupID != nil {
                    Divider()
                    Button("Remove from Group", systemImage: "folder.badge.minus", role: .destructive) {
                        remote.setGroup(session, groupID: nil, groupName: nil, host: row.host.id)
                    }
                }
            }
            if session.needsYou, session.suspension?.isOpen != true {
                Button("Dismiss Needs You", systemImage: "bell.slash") { remote.dismissNeedsYou(session, host: row.host.id) }
            }
            Divider()
            Button("Archive", systemImage: "archivebox", role: .destructive) { model.archive([row]) }
            Button("Delete", systemImage: "trash", role: .destructive) { remote.delete(session, host: row.host.id) }
        }
    }

    @ViewBuilder
    private var accessibilityActionList: some View {
        if isArchived {
            Button("Restore") { remote.unarchive(session, host: row.host.id) }
        } else {
            if row.canApproveFromList { Button("Allow Once") { model.approve(row) } }
            if row.canDeclineFromList { Button("Decline") { model.decline(row) } }
            if row.canQuickAnswerQuestion { Button("Answer Question") { inbox.answeringQuestion = row } }
            Button(session.isSettledLifecycle ? "Reopen" : "Settle") { model.settle([row], settled: !session.isSettledLifecycle) }
            if session.isSnoozed {
                Button("Wake Now") { remote.snooze(session, until: nil, host: row.host.id) }
            } else {
                Button("Snooze") { inbox.snoozing = [row] }
            }
            Button("Archive") { model.archive([row]) }
            Button("Delete") { remote.delete(session, host: row.host.id) }
            Button(session.pinned ? "Unpin" : "Pin") { model.setPinned([row], !session.pinned) }
            Button(session.unread ? "Mark as Read" : "Mark as Unread") { model.setUnread([row], !session.unread) }
            Button("Rename") { inbox.renaming = row }
            Button("Group") { inbox.grouping = [row] }
            if session.needsYou, session.suspension?.isOpen != true {
                Button("Dismiss Needs You") { remote.dismissNeedsYou(session, host: row.host.id) }
            }
            Button("Select") { inbox.beginSelecting(row) }
        }
    }
}
