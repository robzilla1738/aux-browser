import AuxCore
import AuxRemote
import SwiftUI

/// Where the swarm stands, as its narrator tells it: the goal, what needs you, each thread of work and what's done.
/// Without a narrator it reads the same story off the board itself: who's working, what's finished, what's stuck.
struct SwarmOverviewView: View {
    var swarmID: String
    var show: (SwarmRichText.Target) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.openURL) private var openURL

    private var store: SwarmStore { model.swarm }
    private var detail: SwarmDetail? { store.details[swarmID] }
    private var view: SwarmView? { detail?.view.flatMap { $0.isEmpty ? nil : $0 } }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                if detail == nil {
                    LoadingSkeleton(.lines, count: 6)
                        .padding(.top, 8)
                        .accessibilityLabel("Loading the overview")
                } else if let view {
                    narrated(view)
                } else {
                    unnarrated
                }
            }
            .frame(maxWidth: Layout.panel, alignment: .leading)
            .padding(.horizontal, 20)
            .padding(.top, 4)
            .padding(.bottom, 28)
            .frame(maxWidth: .infinity)
        }
        .refreshable { await store.refreshDetail(swarmID) }
    }

    // MARK: Narrated

    @ViewBuilder private func narrated(_ view: SwarmView) -> some View {
        SwarmGoalCard(view: view, messages: store.messages(swarmID), show: show)
        let attention = view.rankedAttention
        if !attention.isEmpty {
            SectionLabel(text: "Needs attention")
                .padding(.top, 6)
            ForEach(attention) { item in
                SwarmAttentionCard(item: item, show: show, perform: { perform($0) })
            }
        }
        let threads = view.orderedThreads
        if !threads.isEmpty {
            SectionLabel(text: "Threads")
                .padding(.top, 6)
            ForEach(threads) { thread in
                SwarmThreadCard(thread: thread, workstreams: view.workstreams(in: thread),
                                attention: view.attention(in: thread).count, show: show)
            }
        } else if !view.workstreams.isEmpty {
            SectionLabel(text: "Work")
                .padding(.top, 6)
            VStack(spacing: 0) {
                let ordered = view.workstreams.sorted { ($0.state.order, $0.title) < ($1.state.order, $1.title) }
                ForEach(Array(ordered.enumerated()), id: \.element.id) { index, workstream in
                    if index > 0 { Divider().overlay(palette.hairline).padding(.leading, 16) }
                    SwarmWorkstreamRow(workstream: workstream, show: show)
                }
            }
            .workspaceCard(cornerRadius: 20)
        }
        if !view.milestones.isEmpty {
            SectionLabel(text: "Milestones")
                .padding(.top, 6)
            SwarmItemList(items: view.milestones, symbol: "flag.checkered", tint: SwarmTone.working(palette), show: show)
        }
        if !view.risks.isEmpty {
            SectionLabel(text: "Risks")
                .padding(.top, 6)
            SwarmItemList(items: view.risks, symbol: "exclamationmark.triangle", tint: SwarmTone.warning(palette), show: show)
        }
        HStack(spacing: 6) {
            Image(systemName: "text.book.closed")
            Text(footer(view))
        }
        .font(AuxFont.meta)
        .foregroundStyle(palette.inkTertiary)
        .padding(.top, 6)
    }

    private func footer(_ view: SwarmView) -> String {
        var parts = ["Written by the narrator"]
        if view.asOfSeq > 0 { parts.append("as of #\(view.asOfSeq)") }
        if let updated = view.updatedAt { parts.append("updated " + SwarmAgo.phrase(updated)) }
        return parts.joined(separator: " · ")
    }

    /// The narrator's actions only move around: to a chat, a post or a web page.
    private func perform(_ action: SwarmView.Action) {
        Haptics.tap()
        switch action.type.lowercased() {
        case "open_conv":
            let target = action.target.lowercased()
            let member = target == "coordinator" ? detail?.coordinator : detail?.member(action.target)
            Task { await model.openSwarmChat(member?.sessionID ?? (target == "coordinator" ? detail?.summary.coordinatorID : nil)) }
        case "board_post":
            if let seq = Int(action.target.trimmingCharacters(in: CharacterSet(charactersIn: "# "))) { show(.post(seq)) }
        case "url":
            if let url = URL(string: action.target), url.scheme?.lowercased() == "https" { openURL(url) }
        default:
            break
        }
    }

    // MARK: Without a narrator

    @ViewBuilder private var unnarrated: some View {
        let members = detail?.members ?? []
        let messages = store.messages(swarmID)
        let glance = SwarmGlance(members: members, messages: messages)
        SwarmGlanceCard(title: store.summary(swarmID)?.title ?? "This swarm", glance: glance, show: show)
        if !glance.problems.isEmpty {
            SectionLabel(text: "Stuck")
                .padding(.top, 6)
            ForEach(glance.problems, id: \.seq) { message in
                SwarmPostPeek(message: message, show: show)
            }
        }
        if !glance.done.isEmpty {
            SectionLabel(text: "Done")
                .padding(.top, 6)
            ForEach(glance.done, id: \.seq) { message in
                SwarmPostPeek(message: message, show: show)
            }
        }
        if !members.contains(where: { $0.role == .narrator && $0.isLive }) {
            narratorPitch
        } else {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("The narrator is reading the board. Its overview shows here once it’s written.")
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkTertiary)
            }
            .padding(.top, 6)
        }
    }

    private var narratorPitch: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "text.book.closed")
                    .foregroundStyle(palette.inkSecondary)
                Text("Want a running overview?")
                    .font(AuxFont.headline)
                    .foregroundStyle(palette.ink)
            }
            Text("A narrator reads the whole board and keeps this page current: the goal, what needs you, each thread of work and what’s done. It only reads, and rests between posts.")
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
                .fixedSize(horizontal: false, vertical: true)
            // The coordinator adds members: ask it in its chat, with the request written out for you to send.
            Button {
                Haptics.open()
                Task {
                    await model.openSwarmChat(detail?.summary.coordinatorID,
                                              draft: "Please add a narrator to keep the swarm's overview current.")
                }
            } label: {
                Label("Ask the Coordinator", systemImage: "bubble.left.and.text.bubble.right")
            }
            .buttonStyle(SecondaryButtonStyle())
            .disabled(detail?.summary.coordinatorID.isEmpty != false)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .workspaceCard(cornerRadius: 22)
        .padding(.top, 8)
    }
}

// MARK: Narrator cards

/// The goal, the headline and how far along it is.
struct SwarmGoalCard: View {
    var view: SwarmView
    var messages: [SwarmMessage]
    var show: (SwarmRichText.Target) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let phase = view.phase {
                Text(phase.total > 0 ? "Phase \(phase.index) of \(phase.total) · \(phase.label)" : phase.label)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .background(palette.ink.opacity(palette.isDark ? 0.08 : 0.06), in: .capsule)
            }
            if let goal = view.goal {
                Text(goal.title)
                    .font(AuxFont.display)
                    .displayTracking()
                    .foregroundStyle(palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                if let line = goal.line {
                    Text(line)
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            if let headline = view.headline {
                Text(SwarmRichText.attributed(headline, palette: palette))
                    .font(view.goal == nil ? AuxFont.title : AuxFont.callout)
                    .foregroundStyle(palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let progress = view.progress, progress.total > 0 {
                VStack(alignment: .leading, spacing: 6) {
                    ProgressView(value: progress.fraction)
                        .tint(palette.ink)
                    Text("\(progress.done) of \(progress.total) done")
                        .font(AuxFont.meta)
                        .monospacedDigit()
                        .foregroundStyle(palette.inkTertiary)
                }
                .accessibilityElement(children: .combine)
            }
            if let summary = view.runningSummary {
                HStack(alignment: .top, spacing: 8) {
                    SwarmStateDot(state: .working, size: 7)
                        .padding(.top, 6)
                    Text(SwarmRichText.attributed(summary, palette: palette))
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .workspaceCard(cornerRadius: 24)
        .environment(\.openURL, OpenURLAction { url in
            guard let target = SwarmRichText.target(of: url) else { return .systemAction }
            show(target)
            return .handled
        })
    }
}

/// Something that needs you: a decision, a failure, a review.
struct SwarmAttentionCard: View {
    var item: SwarmView.Item
    var show: (SwarmRichText.Target) -> Void
    var perform: (SwarmView.Action) -> Void
    @Environment(\.palette) private var palette

    private var tint: Color {
        switch item.severity {
        case .high: SwarmTone.warningFill
        case .medium: palette.inkSecondary
        case .low: palette.inkTertiary
        }
    }

    private var kindLabel: String {
        switch item.kind {
        case "decision": "Decision"
        case "failure", "failed": "Failure"
        case "review": "Review"
        case "stuck", "stall": "Stuck"
        case "quota": "Quota"
        case "error": "Error"
        case "fyi": "FYI"
        case .some(let other): other.capitalized
        case nil: "Note"
        }
    }

    private var symbol: String {
        switch item.kind {
        case "decision": "arrow.triangle.branch"
        case "failure", "failed", "error": "exclamationmark.octagon"
        case "review": "eye"
        case "stuck", "stall": "pause.circle"
        case "quota": "gauge.with.dots.needle.100percent"
        default: "info.circle"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            // How pressing it is reads from this pill, not from a stripe on the card.
            HStack(spacing: 5) {
                Image(systemName: symbol)
                    .font(.system(size: 11, weight: .semibold))
                Text(kindLabel)
                    .font(AuxFont.meta)
            }
            .foregroundStyle(item.severity == .high ? SwarmTone.warning(palette) : item.severity == .low ? palette.inkSecondary : tint)
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(tint.opacity(palette.isDark ? 0.18 : 0.12), in: .capsule)
            Text(item.shortTitle)
                .font(AuxFont.headline)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            if let line = item.shortLine {
                Text(line)
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !item.refs.isEmpty || !item.actions.isEmpty {
                FlowLayout(spacing: 6) {
                    SwarmRefChips(refs: item.refs, show: show)
                    ForEach(Array(item.actions.enumerated()), id: \.offset) { _, action in
                        if let label = label(action) {
                            Button {
                                perform(action)
                            } label: {
                                Text(label)
                                    .font(AuxFont.meta)
                                    .foregroundStyle(palette.isDark ? Brand.night : Brand.paper)
                                    .padding(.horizontal, 12)
                                    .frame(minHeight: 32)
                                    .background(palette.ink, in: .capsule)
                            }
                            .buttonStyle(.pressable)
                        }
                    }
                }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .workspaceCard(cornerRadius: 20)
    }

    /// Only the actions the phone can take: a chat, a post, a web page.
    private func label(_ action: SwarmView.Action) -> String? {
        switch action.type.lowercased() {
        case "open_conv": action.label ?? "Open chat"
        case "board_post": action.label ?? "Go to #\(action.target)"
        case "url": action.target.lowercased().hasPrefix("https://") ? (action.label ?? "Open link") : nil
        default: nil
        }
    }
}

/// A thread of work: its goal, what it's doing now and its workstreams.
struct SwarmThreadCard: View {
    var thread: SwarmView.Thread
    var workstreams: [SwarmView.Workstream]
    var attention: Int
    var show: (SwarmRichText.Target) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    Text(thread.title)
                        .font(AuxFont.headline)
                        .foregroundStyle(palette.ink)
                    if attention > 0 {
                        Text("\(attention)")
                            .font(AuxFont.label)
                            .monospacedDigit()
                            .foregroundStyle(Brand.night)
                            .frame(minWidth: 18, minHeight: 18)
                            .background(SwarmTone.warningFill, in: .capsule)
                            .accessibilityLabel("\(attention) need attention")
                    }
                    Spacer(minLength: 0)
                    if let state = summaryState {
                        SwarmWorkstreamStateChip(state: state)
                    }
                }
                if let goal = thread.goal {
                    Text(goal)
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                }
                if let now = thread.now {
                    HStack(spacing: 6) {
                        SwarmStateDot(state: .working, size: 6)
                        Text(now)
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkSecondary)
                    }
                    .padding(.top, 2)
                }
            }
            .padding(16)
            ForEach(workstreams) { workstream in
                Divider().overlay(palette.hairline).padding(.leading, 16)
                SwarmWorkstreamRow(workstream: workstream, show: show)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .workspaceCard(cornerRadius: 20)
    }

    /// The thread's state is its most pressing workstream's.
    private var summaryState: SwarmView.Workstream.State? {
        workstreams.map(\.state).min { $0.order < $1.order }
    }
}

struct SwarmWorkstreamRow: View {
    var workstream: SwarmView.Workstream
    var show: (SwarmRichText.Target) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(workstream.short?.title ?? workstream.title)
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .strikethrough(workstream.state == .done, color: palette.inkTertiary)
                Spacer(minLength: 4)
                SwarmWorkstreamStateChip(state: workstream.state)
            }
            if let line = workstream.short?.line ?? workstream.note {
                Text(line)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !workstream.owners.isEmpty || !workstream.refs.isEmpty {
                FlowLayout(spacing: 6) {
                    ForEach(workstream.owners, id: \.self) { owner in
                        Button {
                            show(.member(owner))
                        } label: {
                            HStack(spacing: 4) {
                                SwarmAvatar(name: owner, size: 18)
                                Text(owner)
                                    .font(AuxFont.meta)
                                    .foregroundStyle(SwarmTint.text(for: owner, on: palette))
                            }
                            .frame(minHeight: 28)
                        }
                        .buttonStyle(.plain)
                    }
                    SwarmRefChips(refs: workstream.refs.filter { $0.seq != nil }, show: show)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .accessibilityElement(children: .contain)
    }
}

struct SwarmWorkstreamStateChip: View {
    var state: SwarmView.Workstream.State
    @Environment(\.palette) private var palette

    var body: some View {
        Text(label)
            .font(AuxFont.label)
            .foregroundStyle(foreground)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(background, in: .capsule)
    }

    private var label: String {
        switch state {
        case .queued: "Queued"
        case .active: "Active"
        case .blocked: "Blocked"
        case .review: "In review"
        case .done: "Done"
        case .failed: "Failed"
        }
    }

    private var foreground: Color {
        switch state {
        case .active, .done: SwarmTone.working(palette)
        case .blocked, .failed: SwarmTone.warning(palette)
        case .review: palette.ink
        case .queued: palette.inkSecondary
        }
    }

    private var background: Color {
        switch state {
        case .active, .done: palette.ink.opacity(0.06)
        case .blocked, .failed: SwarmTone.warningFill.opacity(0.16)
        case .review: palette.ink.opacity(0.1)
        case .queued: palette.ink.opacity(0.06)
        }
    }
}

/// `#12` and `@member` refs as small buttons that go there.
struct SwarmRefChips: View {
    var refs: [SwarmView.Ref]
    var show: (SwarmRichText.Target) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        ForEach(Array(refs.enumerated()), id: \.offset) { _, ref in
            if let seq = ref.seq {
                Button {
                    show(.post(seq))
                } label: {
                    Text("#\(seq)")
                        .font(AuxFont.meta)
                        .monospacedDigit()
                        .foregroundStyle(palette.ink)
                        .padding(.horizontal, 9)
                        .frame(minHeight: 28)
                        .background(palette.ink.opacity(palette.isDark ? 0.08 : 0.06), in: .capsule)
                }
                .buttonStyle(.pressable)
                .accessibilityLabel("Go to post \(seq)")
            } else if let member = ref.member {
                Button {
                    show(.member(member))
                } label: {
                    Text("@" + member)
                        .font(AuxFont.meta)
                        .foregroundStyle(SwarmTint.text(for: member, on: palette))
                        .padding(.horizontal, 9)
                        .frame(minHeight: 28)
                        .background(SwarmTint.fill(for: member).opacity(0.12), in: .capsule)
                }
                .buttonStyle(.pressable)
                .accessibilityLabel("Posts by \(member)")
            }
        }
    }
}

/// Milestones or risks: a line each, with the posts behind them.
struct SwarmItemList: View {
    var items: [SwarmView.Item]
    var symbol: String
    var tint: Color
    var show: (SwarmRichText.Target) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                if index > 0 { Divider().overlay(palette.hairline).padding(.leading, 44) }
                HStack(alignment: .top, spacing: 12) {
                    Image(systemName: symbol)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(tint)
                        .frame(width: 20)
                        .padding(.top, 2)
                    VStack(alignment: .leading, spacing: 6) {
                        Text(item.shortTitle)
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.ink)
                            .fixedSize(horizontal: false, vertical: true)
                        if !item.refs.isEmpty {
                            FlowLayout(spacing: 6) { SwarmRefChips(refs: item.refs, show: show) }
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 12)
            }
        }
        .workspaceCard(cornerRadius: 20)
    }
}

// MARK: Read off the board

/// What the board says without a narrator: who's doing what, what's finished and what's stuck.
struct SwarmGlance {
    var working: [SwarmMember]
    var waiting: [SwarmMember]
    var stopped: [SwarmMember]
    /// The latest `[done]` post from each member, newest first.
    var done: [SwarmMessage]
    /// Each member's latest `[stall]`, `[error]`, `[quota]` or `[blocked]` post, unless they've since posted `[done]`.
    var problems: [SwarmMessage]
    var posts: Int

    init(members: [SwarmMember], messages: [SwarmMessage]) {
        let live = members.filter(\.isLive)
        working = live.filter { $0.state == .working }
        waiting = live.filter { $0.state == .waiting }
        stopped = live.filter { $0.state == .stopped }
        var latestDone: [String: SwarmMessage] = [:]
        var latestProblem: [String: SwarmMessage] = [:]
        for message in messages {
            guard let marker = message.marker else { continue }
            let who = message.agent.lowercased()
            if marker.isProblem {
                latestProblem[who] = message
            } else {
                latestDone[who] = message
                latestProblem[who] = nil
            }
        }
        done = Array(latestDone.values.sorted { $0.seq > $1.seq }.prefix(6))
        problems = latestProblem.values.sorted { $0.seq > $1.seq }
        posts = messages.filter { $0.kind != .control }.count
    }
}

struct SwarmGlanceCard: View {
    var title: String
    var glance: SwarmGlance
    var show: (SwarmRichText.Target) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("At a glance")
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkTertiary)
            Text(title)
                .font(AuxFont.display)
                .displayTracking()
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 0) {
                stat(glance.working.count, "working", SwarmTone.working(palette))
                stat(glance.waiting.count, "waiting", palette.inkSecondary)
                stat(glance.stopped.count, "stopped", glance.stopped.isEmpty ? palette.inkSecondary : SwarmTone.warning(palette))
                stat(glance.posts, glance.posts == 1 ? "post" : "posts", palette.inkSecondary)
            }
            if !glance.working.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(glance.working) { member in
                        Button {
                            show(.member(member.name))
                        } label: {
                            HStack(spacing: 8) {
                                SwarmAvatar(name: member.name, role: member.role, state: member.state, size: 24)
                                Text(member.name)
                                    .font(AuxFont.row)
                                    .foregroundStyle(SwarmTint.text(for: member.name, on: palette))
                                if let now = member.now {
                                    Text(now)
                                        .font(AuxFont.meta)
                                        .foregroundStyle(palette.inkSecondary)
                                        .lineLimit(1)
                                }
                                Spacer(minLength: 0)
                            }
                            .frame(minHeight: 32)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .workspaceCard(cornerRadius: 24)
    }

    private func stat(_ value: Int, _ label: String, _ tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("\(value)")
                .font(AuxFont.title)
                .monospacedDigit()
                .foregroundStyle(value == 0 ? palette.inkTertiary : tint)
                .contentTransition(.numericText())
            Text(label)
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkTertiary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

/// A post in brief, that opens in the feed.
struct SwarmPostPeek: View {
    var message: SwarmMessage
    var show: (SwarmRichText.Target) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button {
            show(.post(message.seq))
        } label: {
            HStack(alignment: .top, spacing: 10) {
                // Aux's own lines have no member behind them, so no avatar.
                if !message.isFromAux { SwarmAvatar(name: message.agent, size: 28) }
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(message.isFromAux ? "Aux" : message.agent)
                            .font(AuxFont.row)
                            .foregroundStyle(message.isFromAux ? palette.inkSecondary : SwarmTint.text(for: message.agent, on: palette))
                        Text("#\(message.seq)")
                            .font(AuxFont.code)
                            .foregroundStyle(palette.inkTertiary)
                        Spacer(minLength: 0)
                        if let time = message.time { SwarmAgo(date: time) }
                    }
                    Text(peekText)
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.ink)
                        .lineLimit(3)
                        .multilineTextAlignment(.leading)
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .workspaceCard(cornerRadius: 18)
            .contentShape(.rect(cornerRadius: 18))
        }
        .buttonStyle(.pressable)
        .accessibilityHint("Shows it in the feed")
    }

    private var peekText: AttributedString {
        var text = SwarmRichText.attributed(message.text, palette: palette)
        text.link = nil
        return text
    }
}
