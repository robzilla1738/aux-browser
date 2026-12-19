import AuxCore
import AuxRemote
import SwiftUI

/// Who's in the swarm and what each is doing now, with a way into each member's chat and the controls the desktop has:
/// wake, switch model, retire.
struct SwarmMembersView: View {
    var swarmID: String
    var show: (SwarmRichText.Target) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var retiring: SwarmMember?
    @State private var showsRetired = false

    private var store: SwarmStore { model.swarm }
    private var detail: SwarmDetail? { store.details[swarmID] }

    private var members: [SwarmMember] {
        (detail?.members ?? []).sorted { lhs, rhs in
            (rank(lhs), lhs.name.lowercased()) < (rank(rhs), rhs.name.lowercased())
        }
    }

    private func rank(_ member: SwarmMember) -> Int {
        if member.state == .killed { return 5 }
        switch member.role {
        case .coordinator: return 0
        case .worker: return member.state == .working ? 1 : 2
        case .narrator: return 3
        case .monitor: return 4
        }
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                if detail == nil {
                    LoadingSkeleton(.rows, count: 6)
                        .padding(.top, 8)
                        .accessibilityLabel("Loading members")
                } else {
                    let live = members.filter(\.isLive)
                    let retired = members.filter { !$0.isLive }
                    ForEach(live) { member in
                        card(member)
                    }
                    if !retired.isEmpty {
                        Button {
                            withAnimation(Motion.snappy) { showsRetired.toggle() }
                        } label: {
                            HStack {
                                SectionLabel(text: retired.count == 1 ? "1 retired" : "\(retired.count) retired")
                                Spacer()
                                Image(systemName: "chevron.down")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(palette.inkTertiary)
                                    .rotationEffect(.degrees(showsRetired ? 180 : 0))
                            }
                            .frame(minHeight: 44)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .padding(.top, 8)
                        .accessibilityLabel(showsRetired ? "Hide retired members" : "Show \(retired.count) retired members")
                        if showsRetired {
                            ForEach(retired) { member in
                                card(member)
                            }
                        }
                    }
                }
            }
            .frame(maxWidth: Layout.panel, alignment: .leading)
            .padding(.horizontal, 20)
            .padding(.top, 4)
            .padding(.bottom, 28)
            .frame(maxWidth: .infinity)
        }
        .refreshable { await store.refreshDetail(swarmID) }
        .confirmationDialog("Retire @\(retiring?.name ?? "")?",
                            isPresented: Binding(get: { retiring != nil }, set: { if !$0 { retiring = nil } }),
                            titleVisibility: .visible) {
            Button("Retire", role: .destructive) {
                if let member = retiring { Task { await store.kill(member.name, in: swarmID) } }
            }
        } message: {
            Text("Its run stops and it leaves the swarm for good. Its chat and its posts stay.")
        }
    }

    private func card(_ member: SwarmMember) -> some View {
        let id = swarmID
        var actions = SwarmMemberCard.Actions(showPosts: { show(.member(member.name)) })
        if let session = member.sessionID {
            actions.openChat = { Task { await model.openSwarmChat(session) } }
        }
        if member.state == .waiting || member.state == .stopped {
            actions.wake = { Task { await store.wake(member.name, in: id) } }
        }
        if member.isLive {
            actions.setModel = { selection in Task { await store.setModel(selection, for: member.name, in: id) } }
        }
        if member.canBeKilled {
            actions.retire = {
                Haptics.warning()
                retiring = member
            }
        }
        return SwarmMemberCard(member: member,
                               now: detail?.view?.now[member.name] ?? member.now,
                               busy: store.isBusy(swarmID, member: member.name),
                               actions: actions)
    }
}

/// One member as a card.
struct SwarmMemberCard: View {
    struct Actions {
        var showPosts: () -> Void
        var openChat: (() -> Void)?
        var wake: (() -> Void)?
        var setModel: ((RemoteModelSelection) -> Void)?
        var retire: (() -> Void)?
    }

    var member: SwarmMember
    var now: String?
    var busy: Bool
    var actions: Actions

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize

    private var remoteModel: RemoteModel? { model.remote.model(for: member.model) }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 12) {
                SwarmAvatar(name: member.name, role: member.role, state: member.state, size: 44)
                VStack(alignment: .leading, spacing: 4) {
                    nameLine
                    stateLine
                }
                Spacer(minLength: 0)
                if busy {
                    ProgressView().controlSize(.small)
                        .accessibilityLabel("Updating")
                }
            }
            if let now, member.isLive {
                Text(now)
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(palette.muted.opacity(0.6), in: .rect(cornerRadius: 14, style: .continuous))
                    .accessibilityLabel("Now: \(now)")
            }
            facts
            actionRow
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .workspaceCard(cornerRadius: 22)
        .opacity(member.isLive ? 1 : 0.65)
        .animation(Motion.snappy, value: member.state)
    }

    private var nameLine: some View {
        HStack(spacing: 6) {
            Text(member.name)
                .font(AuxFont.headline)
                .foregroundStyle(SwarmTint.text(for: member.name, on: palette))
                .lineLimit(1)
            if member.role != .worker, member.role.rawValue != member.name.lowercased() { SwarmRoleBadge(role: member.role) }
            if member.joined { SwarmRoleBadge("Your chat") }
        }
    }

    private var stateLine: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            // The dot sits on the first line when the state wraps.
            SwarmStateDot(state: member.state, size: 7)
                .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4 }
            Text(stateText)
                .font(AuxFont.meta)
                .foregroundStyle(member.state == .stopped || outOfQuota ? SwarmTone.warning(palette) : palette.inkSecondary)
                .lineLimit(2)
        }
        .accessibilityElement(children: .combine)
    }

    /// Waiting because its provider ran out, not for work: a new model gets it going again.
    private var outOfQuota: Bool { member.state == .waiting && member.quotaPaused }

    private var stateText: String {
        var text = outOfQuota ? "Out of quota" : member.state.label
        switch member.state {
        case .waiting:
            if let since = member.waitSince, let span = SwarmAgo.span(since) { text += " for \(span)" }
            if outOfQuota {
                text += " · change its model to go on"
            } else {
                text += member.wakeMode == .anything ? " · wakes on any post" : " · wakes when named"
            }
        case .killed:
            if let killed = member.killedAt { text += " " + SwarmAgo.phrase(killed) }
        case .working, .stopped:
            break
        }
        if let last = member.lastPostSeq { text += " · last post #\(last)" }
        return text
    }

    @ViewBuilder private var facts: some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
            : AnyLayout(HStackLayout(spacing: 8))
        layout {
            if let selection = member.model {
                HStack(spacing: 5) {
                    ProviderTile(provider: selection.provider, size: 14)
                    Text(remoteModel?.shortName ?? selection.modelId)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .lineLimit(1)
                }
                .accessibilityElement(children: .combine)
                .accessibilityLabel("Model \(remoteModel?.name ?? selection.modelId)")
            }
            if member.workspace.mode != .inherit {
                Label(member.workspace.mode.label, systemImage: member.workspace.mode.symbol)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
            }
            if !member.channels.isEmpty {
                HStack(spacing: 4) {
                    ForEach(member.channels.prefix(3), id: \.self) { SwarmChannelChip(name: $0) }
                    if member.channels.count > 3 {
                        Text("+\(member.channels.count - 3)")
                            .font(AuxFont.label)
                            .foregroundStyle(palette.inkTertiary)
                    }
                }
            }
        }
    }

    private var actionRow: some View {
        HStack(spacing: 8) {
            if let openChat = actions.openChat {
                chip("Chat", symbol: "bubble.left.and.text.bubble.right", action: openChat)
                    .accessibilityLabel("Open \(member.name)’s chat")
            }
            chip("Posts", symbol: "text.bubble", action: actions.showPosts)
            if let wake = actions.wake {
                chip("Wake", symbol: "bell", action: { Haptics.tap(); wake() })
            }
            Spacer(minLength: 0)
            if actions.setModel != nil || actions.retire != nil {
                moreMenu
            }
        }
    }

    private func chip(_ title: String, symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: symbol)
                .labelStyle(.titleAndIcon)
                .font(AuxFont.meta)
                .foregroundStyle(palette.ink)
                .lineLimit(1)
                .fixedSize()
                .padding(.horizontal, 12)
                .frame(minHeight: 36)
                .background(palette.ink.opacity(palette.isDark ? 0.1 : 0.06), in: .capsule)
        }
        .buttonStyle(.pressable)
    }

    private var moreMenu: some View {
        Menu {
            if let setModel = actions.setModel, !model.remote.models.isEmpty {
                Menu("Switch Model", systemImage: "cpu") {
                    ForEach(model.remote.models) { option in
                        Button {
                            Haptics.tap()
                            setModel(option.selection(thinkingLevel: member.model?.thinkingLevel, fast: member.model?.fastMode ?? false))
                        } label: {
                            if option.matches(member.model) {
                                Label(option.name, systemImage: "checkmark")
                            } else {
                                Text(option.name)
                            }
                        }
                    }
                }
            }
            if let retire = actions.retire {
                Divider()
                Button("Retire…", systemImage: "person.crop.circle.badge.xmark", role: .destructive, action: retire)
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(palette.inkSecondary)
                .frame(width: 44, height: 36)
                .contentShape(.rect)
        }
        .accessibilityLabel("More for \(member.name)")
    }
}
