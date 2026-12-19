import AuxCore
import AuxRemote
import SwiftUI

/// The board as it's written: posts grouped by who said them, briefs as cards, channel changes as quiet dividers and a
/// New line where you left off. `#12` jumps to post 12, `@name` and `@#channel` narrow the feed, and the composer at
/// the bottom posts to the board as you.
struct SwarmFeedView: View {
    var swarmID: String
    @Binding var jump: Int?

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var atBottom = true
    @State private var newSince: Int?
    @State private var capturedNew = false
    @State private var placedInitially = false
    @State private var flash: Int?
    @State private var searching = false
    private let bottomID = "swarm-feed-bottom"

    private var store: SwarmStore { model.swarm }
    private var board: SwarmStore.Board? { store.boards[swarmID] }
    private var detail: SwarmDetail? { store.details[swarmID] }
    private var filter: SwarmStore.Filter { store.filter(swarmID) }
    private var messages: [SwarmMessage] { store.visibleMessages(swarmID) }

    /// Member names, and the numbered groups they make (`parser` for `parser-1`), as mentions to color.
    private var known: Set<String> {
        var names = Set((detail?.members ?? []).map { $0.name.lowercased() })
        for name in names {
            if let dash = name.lastIndex(of: "-"), SwarmText.isGroup(String(name[..<dash]), of: name) {
                names.insert(String(name[..<dash]))
            }
        }
        names.insert("you")
        return names
    }

    /// The first post written since you last looked, not counting your own or channel changes.
    private func firstNew(in list: [SwarmMessage]) -> Int? {
        guard let newSince else { return nil }
        return list.first { $0.seq > newSince && $0.kind != .user && $0.kind != .control }?.seq
    }

    private var firstNew: Int? { firstNew(in: messages) }

    var body: some View {
        let list = messages
        let newAt = firstNew(in: list)
        let names = known
        // The filters sit above the posts, not over them, so a post never scrolls under a chip.
        return VStack(spacing: 0) {
            filterBar
            feed(list, newAt: newAt, names: names)
        }
    }

    private func feed(_ list: [SwarmMessage], newAt: Int?, names: Set<String>) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    top
                    ForEach(Array(list.enumerated()), id: \.element.seq) { index, message in
                        if message.seq == newAt {
                            SwarmNewDivider()
                                .id("new")
                        }
                        SwarmPostRow(message: message,
                                     grouped: groups(message, after: index > 0 ? list[index - 1] : nil, newAt: newAt),
                                     member: detail?.member(message.agent),
                                     known: names,
                                     flashing: flash == message.seq,
                                     showChannel: filter.channel == nil)
                            .id(message.seq)
                    }
                    Color.clear.frame(height: 1).id(bottomID)
                }
                .frame(maxWidth: Layout.reading, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.bottom, 12)
                .frame(maxWidth: .infinity)
            }
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .scrollDismissesKeyboard(.interactively)
            .scrollEdgeEffectStyle(.soft, for: .vertical)
            .onScrollGeometryChange(for: Bool.self) { geometry in
                geometry.visibleRect.maxY >= geometry.contentSize.height - 72
            } action: { _, bottom in
                atBottom = bottom
                captureNew()
                if bottom { store.markRead(swarmID) }
            }
            .refreshable { await store.loadEarlier(swarmID) }
            .environment(\.openURL, OpenURLAction { url in
                guard let target = SwarmRichText.target(of: url) else { return .systemAction }
                open(target, proxy: proxy)
                return .handled
            })
            .safeAreaBar(edge: .bottom, spacing: 0) {
                VStack(spacing: 8) {
                    if !atBottom, !messages.isEmpty {
                        latestButton(proxy)
                            .frame(maxWidth: .infinity, alignment: .trailing)
                            .padding(.horizontal, 16)
                            .motionTransition(.scale(scale: 0.8).combined(with: .opacity))
                    }
                    SwarmBoardComposer(swarmID: swarmID)
                }
                .animation(Motion.snappy, value: atBottom)
            }
            .onAppear { captureNew() }
            .onChange(of: board?.loaded == true, initial: true) { _, loaded in
                guard loaded, !placedInitially else { return }
                placedInitially = true
                if let jump { go(to: jump, proxy: proxy) } else if let firstNew, firstNew != messages.first?.seq {
                    proxy.scrollTo("new", anchor: .top)
                }
            }
            // Earlier posts arriving above keep the post you were reading in place.
            .onChange(of: list.first?.seq) { old, new in
                guard let old, let new, new < old, placedInitially, !atBottom else { return }
                proxy.scrollTo(old, anchor: .top)
            }
            .onChange(of: messages.last?.seq) { _, _ in
                if atBottom { scrollToBottom(proxy, animated: !reduceMotion) }
            }
            .onChange(of: jump) { _, seq in
                if let seq, placedInitially { go(to: seq, proxy: proxy) }
            }
        }
    }

    /// Where you'd read up to when the feed opened, kept for the New line while it's open.
    private func captureNew() {
        guard !capturedNew else { return }
        capturedNew = true
        newSince = store.lastReadSeq(swarmID)
    }

    // MARK: Top of the feed

    @ViewBuilder private var top: some View {
        if board?.loaded != true && !store.isDemo {
            LoadingSkeleton(.rows, count: 6)
                .padding(.vertical, 16)
                .accessibilityLabel("Loading the board")
        } else if board?.hasEarlier == true {
            Button {
                Task { await store.loadEarlier(swarmID) }
            } label: {
                HStack(spacing: 8) {
                    if board?.loadingEarlier == true {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "arrow.up")
                    }
                    Text("Earlier posts")
                }
                .font(AuxFont.row)
                .foregroundStyle(palette.inkSecondary)
                .frame(maxWidth: .infinity, minHeight: 44)
            }
            .buttonStyle(.pressable)
            .padding(.top, 4)
        } else if !messages.isEmpty, !filter.isActive {
            VStack(spacing: 6) {
                Image(systemName: "person.3")
                    .font(.system(size: 18, weight: .medium))
                    .foregroundStyle(palette.inkTertiary)
                Text("The start of the board")
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkTertiary)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 18)
            .accessibilityElement(children: .combine)
        }
        if board?.loaded == true || store.isDemo, messages.isEmpty {
            emptyFeed
        }
    }

    @ViewBuilder private var emptyFeed: some View {
        VStack(spacing: 10) {
            Image(systemName: filter.isActive ? "line.3.horizontal.decrease.circle" : "bubble.left.and.bubble.right")
                .font(.system(size: 26, weight: .light))
                .foregroundStyle(palette.inkTertiary)
            Text(filter.isActive ? "No posts match" : "Nothing on the board yet")
                .font(AuxFont.headline)
                .foregroundStyle(palette.ink)
            Text(filter.isActive ? "Try another channel or member, or clear the filter." : "The coordinator posts here as it splits up the task. Post below, and @name a member to wake it.")
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
                .multilineTextAlignment(.center)
            if filter.isActive {
                Button("Clear Filter") { store.setFilter(SwarmStore.Filter(), for: swarmID) }
                    .buttonStyle(SecondaryButtonStyle())
                    .padding(.top, 4)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 48)
        .padding(.horizontal, 12)
    }

    // MARK: Filters

    private var channels: [SwarmChannel] {
        let list = detail?.channels ?? []
        return list.isEmpty ? [] : list.sorted { ($0.name == "main" ? 0 : 1, $0.archived ? 1 : 0, $0.name) < ($1.name == "main" ? 0 : 1, $1.archived ? 1 : 0, $1.name) }
    }

    @ViewBuilder private var filterBar: some View {
        let showsBar = channels.count > 1 || filter.isActive || searching || messages.count > 6
        if showsBar {
            VStack(spacing: 8) {
                ScrollView(.horizontal) {
                    HStack(spacing: 8) {
                        SwarmFilterChip(title: "Search", symbol: "magnifyingglass", selected: searching || !filter.search.isEmpty) {
                            withAnimation(Motion.snappy) {
                                if searching {
                                    var next = filter
                                    next.search = ""
                                    store.setFilter(next, for: swarmID)
                                }
                                searching.toggle()
                            }
                        }
                        .accessibilityLabel(searching ? "Close search" : "Search posts")
                        if let member = filter.member {
                            SwarmFilterChip(title: "@" + member, symbol: "xmark", selected: true, tint: SwarmTint.text(for: member, on: palette)) {
                                var next = filter
                                next.member = nil
                                store.setFilter(next, for: swarmID)
                            }
                            .accessibilityLabel("Showing posts by or naming \(member). Clear")
                        }
                        if channels.count > 1 {
                            SwarmFilterChip(title: "All", selected: filter.channel == nil) {
                                var next = filter
                                next.channel = nil
                                store.setFilter(next, for: swarmID)
                            }
                            ForEach(channels) { channel in
                                SwarmFilterChip(title: "#" + channel.name, selected: filter.channel == channel.name) {
                                    var next = filter
                                    next.channel = filter.channel == channel.name ? nil : channel.name
                                    store.setFilter(next, for: swarmID)
                                }
                                .opacity(channel.archived ? 0.6 : 1)
                                .accessibilityHint(channel.topic.isEmpty ? "" : channel.topic)
                            }
                        }
                    }
                    .padding(.horizontal, 16)
                }
                .scrollIndicators(.hidden)
                .scrollClipDisabled()
                if searching {
                    SwarmSearchField(text: Binding(get: { filter.search }, set: { value in
                        var next = filter
                        next.search = value
                        store.setFilter(next, for: swarmID)
                    }))
                    .padding(.horizontal, 16)
                    .motionTransition(.move(edge: .top).combined(with: .opacity))
                }
            }
            .frame(maxWidth: Layout.reading)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity)
        }
    }

    // MARK: Grouping

    /// A post joins the one before when the same member wrote both, in the same channel, within five minutes, and no
    /// New line falls between them.
    private func groups(_ message: SwarmMessage, after previous: SwarmMessage?, newAt: Int?) -> Bool {
        guard let previous, message.seq != newAt else { return false }
        guard message.kind == .message || message.kind == .user, previous.kind == message.kind,
              previous.agent.lowercased() == message.agent.lowercased(), previous.channel == message.channel else { return false }
        guard let now = message.time, let then = previous.time else { return true }
        return now.timeIntervalSince(then) < 300
    }

    // MARK: Moving around

    private func latestButton(_ proxy: ScrollViewProxy) -> some View {
        let unread = store.unreadCount(swarmID)
        return Button {
            Haptics.tap()
            scrollToBottom(proxy, animated: true)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "arrow.down")
                    .font(.system(size: 13, weight: .semibold))
                if unread > 0 {
                    Text(unread > 99 ? "99+ new" : "\(unread) new")
                        .font(AuxFont.meta)
                        .monospacedDigit()
                }
            }
            .foregroundStyle(unread > 0 ? Brand.unread(isDark: palette.isDark) : palette.ink)
            .padding(.horizontal, unread > 0 ? 14 : 0)
            .frame(minWidth: 44, minHeight: 44)
            .readableGlass(palette, interactive: true, in: .capsule)
        }
        .buttonStyle(.pressable)
        .accessibilityLabel(unread > 0 ? "Jump to latest, \(unread) new" : "Jump to latest")
    }

    private func scrollToBottom(_ proxy: ScrollViewProxy, animated: Bool) {
        if animated {
            withAnimation(Motion.respectingReduceMotion(Motion.glide, reduceMotion)) { proxy.scrollTo(bottomID, anchor: .bottom) }
        } else {
            proxy.scrollTo(bottomID, anchor: .bottom)
        }
        store.markRead(swarmID)
    }

    private func open(_ target: SwarmRichText.Target, proxy: ScrollViewProxy) {
        Haptics.tap()
        switch target {
        case .post(let seq):
            go(to: seq, proxy: proxy)
        case .member(let name):
            var next = filter
            let reached = SwarmText.resolve(name, among: (detail?.members ?? []).map(\.name))
            next.member = reached.count == 1 ? reached[0] : name
            store.setFilter(next, for: swarmID)
        case .channel(let name):
            var next = filter
            next.channel = name
            store.setFilter(next, for: swarmID)
        }
    }

    /// Scrolls to a post and makes it glow for a moment, loading earlier pages and clearing a filter that hides it.
    private func go(to seq: Int, proxy: ScrollViewProxy) {
        Task {
            if let first = store.messages(swarmID).first?.seq, seq < first {
                await store.loadThrough(seq, in: swarmID)
            }
            guard store.messages(swarmID).contains(where: { $0.seq == seq }) else {
                Haptics.warning()
                store.problem = "Post #\(seq) isn’t on this board."
                jump = nil
                return
            }
            if !messages.contains(where: { $0.seq == seq }) {
                store.setFilter(SwarmStore.Filter(), for: swarmID)
                searching = false
                try? await Task.sleep(for: .milliseconds(60))
            }
            withAnimation(Motion.respectingReduceMotion(Motion.glide, reduceMotion)) {
                proxy.scrollTo(seq, anchor: .center)
            }
            withAnimation(Motion.snappy) { flash = seq }
            jump = nil
            try? await Task.sleep(for: .milliseconds(1400))
            if flash == seq { withAnimation(Motion.fade) { flash = nil } }
        }
    }
}

// MARK: Rows

/// Where the posts you haven't seen begin.
struct SwarmNewDivider: View {
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 10) {
            Rectangle().fill(Brand.unread(isDark: palette.isDark).opacity(0.5)).frame(height: 1)
            Text("New")
                .font(AuxFont.meta)
                .foregroundStyle(Brand.unread(isDark: palette.isDark))
            Rectangle().fill(Brand.unread(isDark: palette.isDark).opacity(0.5)).frame(height: 1)
        }
        .padding(.vertical, 10)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("New posts start here")
    }
}

/// One post, drawn for what it is.
struct SwarmPostRow: View {
    var message: SwarmMessage
    var grouped: Bool
    var member: SwarmMember?
    var known: Set<String>
    var flashing: Bool
    var showChannel: Bool

    @Environment(\.palette) private var palette

    var body: some View {
        Group {
            switch message.kind {
            case .control:
                SwarmControlRow(message: message)
            case .system:
                systemRow
            case .user:
                SwarmYouBubble(message: message, known: known, grouped: grouped, showChannel: showChannel)
            case .brief:
                SwarmBriefCard(message: message, member: member, known: known, showChannel: showChannel)
            case .message, .other:
                SwarmMessageRow(message: message, grouped: grouped, member: member, known: known, showChannel: showChannel)
            }
        }
        .background {
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(palette.ink.opacity(flashing ? 0.08 : 0))
                .padding(.horizontal, -8)
                .allowsHitTesting(false)
        }
        .contextMenu {
            Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = message.text }
            Button("Copy Reference #\(message.seq)", systemImage: "number") { UIPasteboard.general.string = "#\(message.seq)" }
        }
    }

    /// Aux's own lines and members' automatic notices, as the Mac writes them: quiet, centred, no avatar.
    private var systemRow: some View {
        Text(SwarmRichText.attributed(message.text, palette: palette, known: known))
            .font(AuxFont.meta)
            .foregroundStyle(palette.inkTertiary)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
            .padding(.top, 14)
            .padding(.bottom, 6)
            .padding(.horizontal, 24)
    }
}

/// A member's post: avatar and name, then the words.
struct SwarmMessageRow: View {
    var message: SwarmMessage
    var grouped: Bool
    var member: SwarmMember?
    var known: Set<String>
    var showChannel: Bool

    @Environment(\.palette) private var palette

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            if grouped {
                Color.clear.frame(width: 34, height: 1)
            } else {
                SwarmAvatar(name: message.agent, role: member?.role, size: 34)
            }
            VStack(alignment: .leading, spacing: 3) {
                if !grouped { byline }
                Text(SwarmRichText.attributed(message.text, palette: palette, known: known))
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.ink)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.top, grouped ? 4 : 14)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(accessibilityLabel)
    }

    private var byline: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(message.agent)
                .font(AuxFont.headline)
                .foregroundStyle(SwarmTint.text(for: message.agent, on: palette))
                .lineLimit(1)
            if let role = member?.role, role != .worker, role.rawValue != message.agent.lowercased() {
                SwarmRoleBadge(role: role)
            }
            if showChannel, message.channel != "main" {
                SwarmChannelChip(name: message.channel)
            }
            Spacer(minLength: 4)
            Text("#\(message.seq)")
                .font(AuxFont.code)
                .foregroundStyle(palette.inkTertiary.opacity(0.8))
            if let time = message.time {
                SwarmAgo(date: time)
            }
        }
    }

    private var accessibilityLabel: String {
        var parts = [message.agent]
        if message.channel != "main" { parts.append("in \(message.channel)") }
        parts.append(message.text)
        if let time = message.time { parts.append(SwarmAgo.text(time)) }
        parts.append("post \(message.seq)")
        return parts.joined(separator: ", ")
    }
}

/// Something you posted from the board.
struct SwarmYouBubble: View {
    var message: SwarmMessage
    var known: Set<String>
    var grouped: Bool
    var showChannel: Bool

    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            if !grouped {
                HStack(spacing: 6) {
                    if showChannel, message.channel != "main" { SwarmChannelChip(name: message.channel) }
                    Text("You")
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                    if let time = message.time { SwarmAgo(date: time) }
                }
            }
            Text(SwarmRichText.attributed(message.text, palette: palette, known: known))
                .font(AuxFont.callout)
                .foregroundStyle(palette.ink)
                .textSelection(.enabled)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(palette.ink.opacity(palette.isDark ? 0.08 : 0.06), in: .rect(cornerRadius: 18, style: .continuous))
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.leading, 48)
        .padding(.top, grouped ? 4 : 14)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("You: \(message.text), post \(message.seq)")
    }
}

/// A brief: the handoff a member got when it was added, set apart as a card.
struct SwarmBriefCard: View {
    var message: SwarmMessage
    var member: SwarmMember?
    var known: Set<String>
    var showChannel: Bool

    @Environment(\.palette) private var palette
    @State private var expanded = false

    private var long: Bool { message.text.count > 360 }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "doc.text")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.inkSecondary)
                Text(title)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if showChannel, message.channel != "main" { SwarmChannelChip(name: message.channel) }
                if let time = message.time { SwarmAgo(date: time) }
            }
            Text(SwarmRichText.attributed(message.text, palette: palette, known: known))
                .font(AuxFont.callout)
                .foregroundStyle(palette.ink)
                .lineLimit(expanded || !long ? nil : 6)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            if long {
                Button(expanded ? "Show less" : "Show the whole brief") {
                    withAnimation(Motion.snappy) { expanded.toggle() }
                }
                .font(AuxFont.meta)
                .foregroundStyle(palette.ink)
                .buttonStyle(.plain)
                .frame(minHeight: 32)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .workspaceCard(cornerRadius: 18)
        .overlay(alignment: .topLeading) {
            SwarmAvatar(name: message.agent, role: member?.role, size: 22)
                .offset(x: -6, y: -8)
                .accessibilityHidden(true)
        }
        .padding(.top, 18)
        .accessibilityElement(children: .combine)
    }

    private var title: String {
        let to = message.mentions.first
        if let to { return "Brief from \(message.agent) to @\(to)" }
        return "Brief from \(message.agent)"
    }
}

/// A channel change, as a quiet line across the feed.
struct SwarmControlRow: View {
    var message: SwarmMessage
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 10) {
            Rectangle().fill(palette.hairline).frame(height: 1)
            Label(text, systemImage: symbol)
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkTertiary)
                .labelStyle(.titleAndIcon)
                .lineLimit(2)
                .multilineTextAlignment(.center)
                .layoutPriority(1)
            Rectangle().fill(palette.hairline).frame(height: 1)
        }
        .padding(.vertical, 12)
        .accessibilityElement(children: .combine)
    }

    private var symbol: String {
        switch message.control?.op.lowercased() {
        case "create", "open": "plus.bubble"
        case "join", "subscribe", "add", "invite": "person.badge.plus"
        case "leave", "unsubscribe", "remove": "person.badge.minus"
        case "archive", "close": "archivebox"
        case "topic": "text.bubble"
        default: "number"
        }
    }

    private var text: String {
        guard let control = message.control else { return message.text }
        let who = message.agent
        let channel = "#" + control.channel
        let others = control.members.filter { $0.lowercased() != who.lowercased() }
        let names = others.map { "@" + $0 }.joined(separator: ", ")
        switch control.op.lowercased() {
        case "create", "open":
            if let topic = control.topic { return "\(who) opened \(channel): \(topic)" }
            return "\(who) opened \(channel)"
        case "join", "subscribe":
            return others.isEmpty ? "\(who) joined \(channel)" : "\(who) added \(names) to \(channel)"
        case "add", "invite":
            return others.isEmpty ? "\(who) joined \(channel)" : "\(who) added \(names) to \(channel)"
        case "leave", "unsubscribe":
            return others.isEmpty ? "\(who) left \(channel)" : "\(who) took \(names) off \(channel)"
        case "remove":
            return others.isEmpty ? "\(who) left \(channel)" : "\(who) took \(names) off \(channel)"
        case "archive", "close":
            return "\(who) archived \(channel)"
        case "topic":
            return "\(who) set \(channel)’s topic: \(control.topic ?? "")"
        default:
            return message.text.isEmpty ? "\(who) changed \(channel)" : message.text
        }
    }
}

struct SwarmSearchField: View {
    @Binding var text: String
    @Environment(\.palette) private var palette
    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(palette.inkTertiary)
            TextField("Search posts", text: $text, prompt: palette.prompt("Search posts"))
                .font(AuxFont.callout)
                .foregroundStyle(palette.ink)
                .focused($focused)
                .submitLabel(.search)
                .autocorrectionDisabled()
            if !text.isEmpty {
                Button {
                    text = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(palette.inkTertiary)
                        .frame(width: 32, height: 32)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
            }
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 44)
        .readableGlass(palette, in: .capsule)
        .onAppear { focused = true }
    }
}

// MARK: Steering

/// Posts to the board as you, in the channel the feed is narrowed to: one row at rest, `@` to name who it wakes, and
/// the send. An archived swarm takes no posts, so it offers to unarchive instead.
struct SwarmBoardComposer: View {
    var swarmID: String

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var draft = ""
    @State private var selection: TextSelection?
    @FocusState private var focused: Bool

    private var store: SwarmStore { model.swarm }
    private var detail: SwarmDetail? { store.details[swarmID] }
    private var channel: String? { store.filter(swarmID).channel }
    private var posting: Bool { store.isBusy(swarmID, member: "post") }
    private var trimmed: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var placeholder: String { channel.map { "Post to #\($0)" } ?? "Post to board (@name to wake)" }
    /// `@all`, then each live member, coordinator first.
    private var mentions: [String] {
        let live = (detail?.members ?? []).filter(\.isLive)
            .sorted { ($0.role == .coordinator ? 0 : 1, $0.name) < ($1.role == .coordinator ? 0 : 1, $1.name) }
        return ["all"] + live.map(\.name)
    }

    var body: some View {
        Group {
            if detail?.summary.isArchived == true {
                Button("Unarchive to Post", systemImage: "tray.and.arrow.up") {
                    Task { await store.unarchive(swarmID) }
                }
                .font(AuxFont.row)
                .foregroundStyle(palette.inkSecondary)
                .frame(maxWidth: .infinity, minHeight: 44)
                .buttonStyle(.plain)
            } else {
                HStack(spacing: 0) {
                    mentionMenu
                    TextField("", text: $draft, selection: $selection, prompt: palette.prompt(placeholder), axis: .vertical)
                        .font(AuxFont.body)
                        .foregroundStyle(palette.ink)
                        .tint(palette.ink)
                        .lineLimit(1...4)
                        .focused($focused)
                        .submitLabel(.send)
                        .messageReturn(text: $draft, selection: $selection, focused: $focused, send: post)
                        .accessibilityLabel(placeholder)
                    sendButton
                }
                .modifier(ComposerCapsule(expanded: focused))
            }
        }
        .frame(maxWidth: Layout.reading)
        .padding(.horizontal, 16)
        .padding(.top, 6)
        .padding(.bottom, 8)
        .frame(maxWidth: .infinity)
    }

    private var mentionMenu: some View {
        Menu {
            ForEach(mentions, id: \.self) { name in
                Button("@\(name)") { mention(name) }
            }
        } label: {
            Image(systemName: "at")
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(palette.inkSecondary)
                .frame(width: 44, height: 44)
                .contentShape(.circle)
        }
        .padding(.leading, 4)
        .accessibilityLabel("Mention")
        .accessibilityHint("Names a member, or everyone, to wake")
    }

    @ViewBuilder private var sendButton: some View {
        if posting {
            ProgressView()
                .controlSize(.small)
                .tint(palette.inkSecondary)
                .frame(width: 46, height: 46)
                .accessibilityLabel("Posting")
        } else {
            Button(action: post) {
                Image(systemName: "arrow.up")
                    .font(.system(size: 15, weight: .bold))
                    .foregroundStyle(palette.isDark ? Brand.night : Brand.paper)
                    .frame(width: 36, height: 36)
                    .background(palette.ink.opacity(trimmed.isEmpty ? 0.2 : 1), in: .circle)
                    .frame(width: 46, height: 46)
            }
            .buttonStyle(.pressable)
            .pointerHighlight(in: .circle)
            .disabled(trimmed.isEmpty)
            .padding(.trailing, 3)
            .accessibilityLabel("Post")
        }
    }

    /// Adds `@name` where the draft ends, spaced from what's there.
    private func mention(_ name: String) {
        Haptics.tick()
        let lead = draft.isEmpty || draft.last?.isWhitespace == true ? "" : " "
        draft += "\(lead)@\(name) "
        selection = nil
        focused = true
    }

    private func post() {
        let text = trimmed
        guard !text.isEmpty, !posting else { return }
        Task {
            if await store.postToBoard(swarmID, text: text, channel: channel) {
                draft = ""
                selection = nil
            }
        }
    }
}
