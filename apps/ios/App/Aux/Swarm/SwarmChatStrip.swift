import AuxCore
import AuxRemote
import SwiftUI

/// Over a Mac chat that's part of a swarm: which swarm, what this chat is in it and how the team is doing. A tap opens
/// the board.
struct SwarmChatStrip: View {
    var sessionID: String

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize

    private var store: SwarmStore { model.swarm }

    var body: some View {
        VStack(spacing: 0) {
            if let membership = store.membership(forSession: sessionID),
               let summary = store.summary(membership.swarmID) {
                strip(membership, summary)
                    .frame(maxWidth: Layout.reading, alignment: .leading)
                    .padding(.horizontal, 20)
                    .padding(.top, 4)
                    .padding(.bottom, 6)
                    .frame(maxWidth: .infinity)
                    .motionTransition(.move(edge: .top).combined(with: .opacity))
                    .task(id: membership.swarmID) {
                        if store.details[membership.swarmID] == nil { await store.refreshDetail(membership.swarmID) }
                    }
            }
        }
        // Asked once the Mac has a swarm, and again when the first one appears.
        .task(id: "\(sessionID)/\(store.hasSwarms)") { await store.loadMembership(forSession: sessionID) }
    }

    private func strip(_ membership: SwarmMembership, _ summary: SwarmSummary) -> some View {
        let detail = store.details[summary.id]
        let member = membership.member.flatMap { detail?.member($0) }
        let isCoordinator = member?.role == .coordinator || membership.coordinatorID == sessionID
        let unread = store.unreadCount(summary.id)
        let status = subtitle(isCoordinator: isCoordinator, member: membership.member, summary: summary, detail: detail)
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
            : AnyLayout(HStackLayout(spacing: 8))
        return Button {
            model.openSwarms(summary.id)
        } label: {
            HStack(spacing: 10) {
                if !typeSize.isAccessibilitySize {
                    Image(systemName: "person.3.fill")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .frame(width: 28, height: 28)
                        .background(palette.muted, in: .circle)
                        .accessibilityHidden(true)
                }
                layout {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(summary.title)
                            .font(AuxFont.row)
                            .foregroundStyle(palette.ink)
                        Text(status)
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkSecondary)
                    }
                    .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if let pressure = detail?.storagePressure {
                        Label(pressure.freeLabel, systemImage: "externaldrive.badge.exclamationmark")
                            .font(AuxFont.meta)
                            .monospacedDigit()
                            .foregroundStyle(SwarmTone.warning(palette))
                            .fixedSize(horizontal: !typeSize.isAccessibilitySize, vertical: true)
                    }
                }
                if unread > 0 {
                    Text(unread > 99 ? "99+" : "\(unread)")
                        .font(AuxFont.label)
                        .monospacedDigit()
                        .foregroundStyle(palette.isDark ? Brand.night : Brand.paper)
                        .padding(.horizontal, 6)
                        .frame(minWidth: 20, minHeight: 20)
                        .background(palette.ink, in: .capsule)
                        .accessibilityLabel("\(unread) new posts")
                }
                if detail?.storagePressure == nil, !typeSize.isAccessibilitySize {
                    Text("Board")
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.ink)
                }
                Image(systemName: "chevron.forward")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(palette.inkTertiary)
            }
            .padding(.leading, typeSize.isAccessibilitySize ? 28 : 8)
            .padding(.trailing, typeSize.isAccessibilitySize ? 28 : 14)
            .padding(.vertical, typeSize.isAccessibilitySize ? 8 : 0)
            .frame(minHeight: 44)
            .readableGlass(palette, interactive: true, in: .capsule)
            .contentShape(.capsule)
        }
        .buttonStyle(.pressable)
        .accessibilityLabel("Swarm: \(summary.title)")
        .accessibilityValue([status, detail?.storagePressure?.headline, unread > 0 ? "\(unread) new posts" : nil]
            .compactMap { $0 }.joined(separator: ". "))
        .accessibilityHint("Opens the swarm’s board")
    }

    private func subtitle(isCoordinator: Bool, member: String?, summary: SwarmSummary, detail: SwarmDetail?) -> String {
        let counts = detail.map { SwarmCounts(members: $0.members) } ?? summary.counts
        var parts: [String] = [isCoordinator ? "This chat coordinates" : member.map { "This chat is @\($0)" } ?? "In a swarm"]
        if counts.working > 0 {
            parts.append("\(counts.working) working")
        } else {
            parts.append(summary.status.label)
        }
        return parts.joined(separator: " · ")
    }
}
