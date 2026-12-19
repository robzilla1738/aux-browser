import AuxCore
import AuxRemote
import SwiftUI

/// Each member's own color, the same on every screen and every launch: from its name, picked from a set of hues that
/// sit well together and with the Space's accent. Text in a member's color is stepped toward the ink until it reads at
/// 4.5:1 on the Space's ground.
enum SwarmTint {
    private static let hues: [RGBColor] = [
        RGBColor("#3D8BFF"), RGBColor("#2DD4BF"), RGBColor("#A875FF"), RGBColor("#FFB340"), RGBColor("#2CC6E0"),
        RGBColor("#34D07B"), RGBColor("#FF5A7A"), RGBColor("#6E7BFF"), RGBColor("#FF8A4C"), RGBColor("#9BD14B"),
    ]

    static func rgb(for name: String) -> RGBColor {
        let key = name.lowercased()
        if key == "coordinator" { return RGBColor("#6E7BFF") }
        if key == "you" { return RGBColor("#8E8E96") }
        let hash = key.unicodeScalars.reduce(UInt32(5381)) { ($0 &* 33) &+ $1.value }
        return hues[Int(hash % UInt32(hues.count))]
    }

    static func fill(for name: String) -> Color { Color(rgb(for: name)) }

    static func text(for name: String, on palette: AuxPalette) -> Color {
        let base = rgb(for: name)
        let ink = palette.isDark ? RGBColor("#FAFAFA") : RGBColor("#171717")
        var amount = 0.0
        var color = base
        while color.contrast(with: palette.base) < 4.5, amount < 0.9 {
            amount += 0.1
            color = base.mixed(with: ink, amount: amount)
        }
        return Color(color)
    }
}

extension SwarmMember.Role {
    var label: String {
        switch self {
        case .coordinator: "Coordinator"
        case .worker: "Worker"
        case .narrator: "Narrator"
        case .monitor: "Monitor"
        }
    }

    var symbol: String {
        switch self {
        case .coordinator: "star.fill"
        case .worker: "hammer.fill"
        case .narrator: "text.book.closed.fill"
        case .monitor: "eye.fill"
        }
    }
}

extension SwarmMember.State {
    var label: String {
        switch self {
        case .working: "Working"
        case .waiting: "Waiting"
        case .stopped: "Stopped"
        case .killed: "Retired"
        }
    }
}

extension SwarmSummary.Status {
    var label: String {
        switch self {
        case .working: "Working"
        case .waiting: "Waiting"
        case .stopped: "Stopped"
        case .done: "Done"
        }
    }
}

extension SwarmMember.Workspace.Mode {
    var label: String {
        switch self {
        case .inherit: "Same folder"
        case .share: "Own worktree"
        case .branch: "Own branch"
        }
    }

    var symbol: String {
        switch self {
        case .inherit: "folder"
        case .share: "arrow.triangle.branch"
        case .branch: "arrow.triangle.pull"
        }
    }
}

/// Swarm colors for state: ink for work under way and done, amber for what's stuck. Green is kept for what needs you,
/// as elsewhere in Aux, and nothing is red: a member that stopped says so in words.
enum SwarmTone {
    static func working(_ palette: AuxPalette) -> Color { palette.ink }
    static func workingFill(_ palette: AuxPalette) -> Color { palette.inkSecondary }
    static func warning(_ palette: AuxPalette) -> Color { Brand.warningText(isDark: palette.isDark) }
    static let warningFill = Brand.amber

    static func state(_ state: SwarmMember.State, _ palette: AuxPalette) -> Color {
        switch state {
        case .working: workingFill(palette)
        case .waiting: palette.inkTertiary
        case .stopped: warningFill
        case .killed: palette.ink.opacity(0.25)
        }
    }
}

/// A dot for a member's state. Working breathes, unless Reduce Motion is on.
struct SwarmStateDot: View {
    var state: SwarmMember.State
    var size: CGFloat = 8
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pulsing = false

    var body: some View {
        ZStack {
            if state == .working, !reduceMotion {
                Circle()
                    .fill(SwarmTone.workingFill(palette).opacity(0.45))
                    .scaleEffect(pulsing ? 2.2 : 1)
                    .opacity(pulsing ? 0 : 0.9)
            }
            Circle().fill(SwarmTone.state(state, palette))
        }
        .frame(width: size, height: size)
        .onAppear { startPulse() }
        .onChange(of: state) { startPulse() }
        .accessibilityHidden(true)
    }

    private func startPulse() {
        pulsing = false
        guard state == .working, !reduceMotion else { return }
        withAnimation(.easeOut(duration: 1.4).repeatForever(autoreverses: false)) { pulsing = true }
    }
}

/// A member as a colored monogram, ringed by its state: a turning arc while it works, amber when stopped, faded when
/// retired. Coordinators, narrators and monitors wear a small badge for their role.
struct SwarmAvatar: View {
    var name: String
    var role: SwarmMember.Role? = nil
    var state: SwarmMember.State? = nil
    var size: CGFloat = 34
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var turning = false

    private var symbol: String? { Self.symbol(for: name, role: role) }
    private var monogram: String { Self.monogram(for: name) }

    /// You and the coordinator wear a glyph, so the lead never reads as another member's initials (`coordinator`, `copy`).
    static func symbol(for name: String, role: SwarmMember.Role?) -> String? {
        switch name.lowercased() {
        case "you": "person.fill"
        case "coordinator": "person.3.fill"
        default: role == .coordinator ? "person.3.fill" : nil
        }
    }

    /// Two letters, or a numbered member's initial and number (`parser-2` is P2).
    static func monogram(for name: String) -> String {
        let parts = name.split(whereSeparator: { $0 == "-" || $0 == "_" })
        if parts.count >= 2, let last = parts.last, last.allSatisfy(\.isNumber) {
            return String(parts[0].prefix(1)).uppercased() + String(last.prefix(2))
        }
        return String(name.prefix(2)).capitalized
    }

    var body: some View {
        let fill = SwarmTint.fill(for: name)
        let glyph = Color(SwarmTint.rgb(for: name).contrastingGlyph)
        ZStack {
            Circle()
                .fill(LinearGradient(colors: [fill.opacity(0.95), fill.opacity(0.78)], startPoint: .top, endPoint: .bottom))
                .overlay(Circle().strokeBorder(.white.opacity(palette.isDark ? 0.18 : 0.35), lineWidth: 0.75))
            if let symbol {
                Image(systemName: symbol)
                    .font(.system(size: size * (symbol == "person.fill" ? 0.42 : 0.36), weight: .semibold))
                    .foregroundStyle(glyph)
            } else {
                // Sized to its circle, which doesn't grow with Dynamic Type; VoiceOver reads the member's name.
                Text(monogram)
                    .font(.custom("Geist-SemiBold", fixedSize: size * (monogram.count > 2 ? 0.3 : 0.38)))
                    .foregroundStyle(glyph)
                    .minimumScaleFactor(0.6)
                    .lineLimit(1)
            }
        }
        .frame(width: size, height: size)
        .saturation(state == .killed ? 0 : 1)
        .opacity(state == .killed ? 0.5 : 1)
        .padding(ringWidth + 1.5)
        .overlay { ring }
        .overlay(alignment: .bottomTrailing) { badge }
        .accessibilityHidden(true)
        .onAppear { spin() }
        .onChange(of: state) { spin() }
    }

    private var ringWidth: CGFloat { state == nil ? 0 : max(1.5, size * 0.06) }

    @ViewBuilder private var ring: some View {
        switch state {
        case .working?:
            ZStack {
                Circle().inset(by: ringWidth / 2).stroke(SwarmTone.workingFill(palette).opacity(0.25), lineWidth: ringWidth)
                Circle()
                    .inset(by: ringWidth / 2)
                    .trim(from: 0, to: reduceMotion ? 1 : 0.32)
                    .stroke(SwarmTone.workingFill(palette), style: StrokeStyle(lineWidth: ringWidth, lineCap: .round))
                    .rotationEffect(.degrees(turning ? 360 : 0))
            }
        case .stopped?:
            Circle().inset(by: ringWidth / 2).stroke(SwarmTone.warningFill, lineWidth: ringWidth)
        case .waiting?:
            Circle().inset(by: ringWidth / 2).stroke(palette.ink.opacity(0.14), lineWidth: ringWidth)
        case .killed?, nil:
            EmptyView()
        }
    }

    @ViewBuilder private var badge: some View {
        if let role, role != .worker {
            Image(systemName: role.symbol)
                .font(.system(size: max(7, size * 0.22), weight: .bold))
                .foregroundStyle(palette.isDark ? Brand.night : Brand.paper)
                .frame(width: max(14, size * 0.42), height: max(14, size * 0.42))
                .background(palette.ink, in: .circle)
                .overlay(Circle().strokeBorder(palette.background, lineWidth: 1.5))
                .offset(x: 2, y: 2)
        }
    }

    private func spin() {
        turning = false
        guard state == .working, !reduceMotion else { return }
        withAnimation(.linear(duration: 1.6).repeatForever(autoreverses: false)) { turning = true }
    }
}

/// Overlapping avatars, the first few members and a count for the rest.
struct SwarmAvatarStack: View {
    var members: [SwarmMember]
    var limit = 5
    var size: CGFloat = 26
    @Environment(\.palette) private var palette

    var body: some View {
        let shown = Array(members.prefix(limit))
        HStack(spacing: -size * 0.32) {
            ForEach(shown) { member in
                SwarmAvatar(name: member.name, state: member.state, size: size)
                    .background(palette.background, in: .circle)
            }
            if members.count > limit {
                // Sized to the avatars beside it; the stack's label says the count.
                Text("+\(members.count - limit)")
                    .font(.custom("Geist-Medium", fixedSize: size * 0.42))
                    .monospacedDigit()
                    .foregroundStyle(palette.inkSecondary)
                    .frame(minWidth: size, minHeight: size)
                    .padding(.horizontal, 2)
                    .background(palette.muted, in: .capsule)
                    .overlay(Capsule().strokeBorder(palette.background, lineWidth: 1.5))
            }
        }
        .accessibilityElement()
        .accessibilityLabel(members.count == 1 ? "1 member" : "\(members.count) members")
    }
}

/// "Working", "Done": a status word on its own wash, with a live dot while the swarm works.
struct SwarmStatusPill: View {
    var status: SwarmSummary.Status
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 5) {
            switch status {
            case .working: SwarmStateDot(state: .working, size: 6)
            case .done: Image(systemName: "checkmark").font(.system(size: 9, weight: .heavy))
            case .stopped: Image(systemName: "pause.fill").font(.system(size: 8, weight: .heavy))
            case .waiting: Circle().fill(palette.inkTertiary).frame(width: 6, height: 6)
            }
            Text(status.label)
                .font(AuxFont.label)
                .lineLimit(1)
        }
        .foregroundStyle(foreground)
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .frame(minHeight: 20)
        .background(background, in: .capsule)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(status.label)
    }

    private var foreground: Color {
        switch status {
        case .working, .done: SwarmTone.working(palette)
        case .stopped: SwarmTone.warning(palette)
        case .waiting: palette.inkSecondary
        }
    }

    private var background: Color {
        switch status {
        case .working, .done, .waiting: palette.ink.opacity(palette.isDark ? 0.08 : 0.06)
        case .stopped: SwarmTone.warningFill.opacity(palette.isDark ? 0.18 : 0.14)
        }
    }
}

/// A role word for members that aren't plain workers.
struct SwarmRoleBadge: View {
    var text: String
    @Environment(\.palette) private var palette

    init(role: SwarmMember.Role) { text = role.label }
    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text)
            .font(AuxFont.label)
            .lineLimit(1)
            .foregroundStyle(palette.inkSecondary)
            .padding(.horizontal, 6)
            .padding(.vertical, 1.5)
            .overlay(Capsule().strokeBorder(palette.ink.opacity(0.18), lineWidth: 0.75))
    }
}

/// `#channel`, quiet unless it's the one shown.
struct SwarmChannelChip: View {
    var name: String
    var selected = false
    var archived = false
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 3) {
            Text("#").foregroundStyle(selected ? (palette.isDark ? Brand.night : Brand.paper).opacity(0.7) : palette.inkTertiary)
            Text(name)
            if archived {
                Image(systemName: "archivebox").font(.system(size: 9, weight: .semibold))
            }
        }
        .font(AuxFont.meta)
        .lineLimit(1)
        .foregroundStyle(selected ? palette.isDark ? Brand.night : Brand.paper : palette.inkSecondary)
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(selected ? palette.ink : palette.ink.opacity(palette.isDark ? 0.08 : 0.06), in: .capsule)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(archived ? "Channel \(name), archived" : "Channel \(name)")
    }
}

/// A chip that filters, with a clear button when it's on.
struct SwarmFilterChip: View {
    var title: String
    var symbol: String? = nil
    var selected: Bool
    var tint: Color? = nil
    var action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button {
            Haptics.tick()
            action()
        } label: {
            HStack(spacing: 5) {
                if let tint {
                    Circle().fill(tint).frame(width: 7, height: 7)
                } else if let symbol {
                    Image(systemName: symbol).font(.system(size: 11, weight: .semibold))
                }
                Text(title).lineLimit(1)
            }
            .font(AuxFont.meta)
            .foregroundStyle(selected ? palette.isDark ? Brand.night : Brand.paper : palette.ink)
            .padding(.horizontal, 11)
            .frame(minHeight: 32)
            .background(selected ? palette.ink : palette.ink.opacity(palette.isDark ? 0.08 : 0.06), in: .capsule)
            .contentShape(.capsule)
        }
        .buttonStyle(.pressable)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// "4m ago", kept current.
struct SwarmAgo: View {
    var date: Date?
    @Environment(\.palette) private var palette

    var body: some View {
        if let date {
            TimelineView(.periodic(from: .now, by: 30)) { context in
                Text(Self.text(date, now: context.date))
                    .font(AuxFont.meta)
                    .monospacedDigit()
                    .foregroundStyle(palette.inkTertiary)
            }
        }
    }

    static func text(_ date: Date, now: Date = .now) -> String {
        let seconds = max(0, now.timeIntervalSince(date))
        if seconds < 45 { return "now" }
        return span(date, now: now) ?? date.formatted(.dateTime.month(.abbreviated).day())
    }

    /// How long ago, as "4m", "2h" or "3d"; nil under a minute or past a week.
    static func span(_ date: Date, now: Date = .now) -> String? {
        let seconds = max(0, now.timeIntervalSince(date))
        if seconds < 45 { return nil }
        if seconds < 3_600 { return "\(Int((seconds / 60).rounded()))m" }
        if seconds < 86_400 { return "\(Int(seconds / 3_600))h" }
        if seconds < 7 * 86_400 { return "\(Int(seconds / 86_400))d" }
        return nil
    }

    /// "just now", "4m ago" or "on Dec 3", to follow a verb.
    static func phrase(_ date: Date, now: Date = .now) -> String {
        if let span = span(date, now: now) { return "\(span) ago" }
        return now.timeIntervalSince(date) < 45 ? "just now" : "on " + date.formatted(.dateTime.month(.abbreviated).day())
    }
}

/// A post's words as the board reads them: inline Markdown, with `@members` in their own colors, `@all` and
/// `@#channels` in the accent, `#12` as a link to that post and `[done]`, `[stall]` tags set apart.
enum SwarmRichText {
    static let refScheme = "aux-swarm-post"
    static let memberScheme = "aux-swarm-member"
    static let channelScheme = "aux-swarm-channel"

    static func attributed(_ text: String, palette: AuxPalette, known: Set<String> = []) -> AttributedString {
        var out = AttributedString()
        for token in SwarmText.tokens(text) {
            switch token {
            case .text(let words):
                for (segment, marker) in markerSegments(words) {
                    if let marker {
                        var piece = AttributedString(segment)
                        piece.font = AuxFont.headline
                        piece.foregroundColor = marker.isProblem ? SwarmTone.warning(palette) : SwarmTone.working(palette)
                        out += piece
                    } else {
                        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace,
                                                                             failurePolicy: .returnPartiallyParsedIfPossible)
                        out += (try? AttributedString(markdown: segment, options: options)) ?? AttributedString(segment)
                    }
                }
            case .mention(let name):
                var piece = AttributedString("@" + name)
                let isKnown = known.isEmpty || known.contains(name.lowercased())
                piece.foregroundColor = isKnown ? SwarmTint.text(for: name, on: palette) : palette.inkSecondary
                piece.font = AuxFont.headline
                if isKnown { piece.link = URL(string: "\(memberScheme):\(name.lowercased())") }
                out += piece
            case .all:
                var piece = AttributedString("@all")
                piece.foregroundColor = palette.ink
                piece.font = AuxFont.headline
                out += piece
            case .channel(let name):
                var piece = AttributedString("@#" + name)
                piece.foregroundColor = palette.ink
                piece.font = AuxFont.headline
                piece.link = URL(string: "\(channelScheme):\(name)")
                out += piece
            case .ref(let seq):
                var piece = AttributedString("#\(seq)")
                piece.foregroundColor = palette.ink
                piece.font = AuxFont.row
                piece.underlineStyle = .single
                piece.link = URL(string: "\(refScheme):\(seq)")
                out += piece
            }
        }
        return out
    }

    /// Plain words split around `[done]`, `[stall]` and the other tags, each tag as written.
    static func markerSegments(_ words: String) -> [(String, SwarmMessage.Marker?)] {
        var segments: [(String, SwarmMessage.Marker?)] = []
        var rest = Substring(words)
        while !rest.isEmpty {
            var first: (Range<Substring.Index>, SwarmMessage.Marker)?
            for marker in SwarmMessage.Marker.allCases {
                if let range = rest.range(of: "[\(marker.rawValue)]", options: .caseInsensitive),
                   first == nil || range.lowerBound < first!.0.lowerBound {
                    first = (range, marker)
                }
            }
            guard let found = first else {
                segments.append((String(rest), nil))
                break
            }
            let (range, marker) = found
            if range.lowerBound > rest.startIndex { segments.append((String(rest[..<range.lowerBound]), nil)) }
            segments.append((String(rest[range]), marker))
            rest = rest[range.upperBound...]
        }
        return segments
    }

    /// What a link in a post asks for.
    enum Target: Equatable {
        case post(Int), member(String), channel(String)
    }

    static func target(of url: URL) -> Target? {
        let value = url.absoluteString.split(separator: ":", maxSplits: 1).last.map(String.init) ?? ""
        switch url.scheme {
        case refScheme: return Int(value).map(Target.post)
        case memberScheme: return value.isEmpty ? nil : .member(value)
        case channelScheme: return value.isEmpty ? nil : .channel(value)
        default: return nil
        }
    }
}

/// The Mac running low on disk while the swarm works: amber words on a faint amber wash, nothing to dismiss.
struct SwarmStoragePressureBanner: View {
    let pressure: SwarmStoragePressure
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: "externaldrive.badge.exclamationmark")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(SwarmTone.warning(palette))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(pressure.headline)
                    .font(AuxFont.row)
                    .monospacedDigit()
                    .foregroundStyle(SwarmTone.warning(palette))
                Text(pressure.detail)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(SwarmTone.warningFill.opacity(palette.isDark ? 0.14 : 0.1), in: .rect(cornerRadius: 18, style: .continuous))
        .accessibilityElement(children: .combine)
        .motionTransition(.opacity)
    }
}

/// A short notice that the Mac refused something, with a way to put it away.
struct SwarmProblemBanner: View {
    var text: String
    var dismiss: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(SwarmTone.warning(palette))
                .accessibilityHidden(true)
            Text(text)
                .font(AuxFont.callout)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button(action: dismiss) {
                Image(systemName: "xmark")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(palette.inkTertiary)
                    .frame(width: 32, height: 32)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss")
        }
        .padding(.leading, 14)
        .padding(.vertical, 6)
        .padding(.trailing, 4)
        .readableGlass(palette, in: .rect(cornerRadius: 18, style: .continuous))
        .motionTransition(.move(edge: .top).combined(with: .opacity))
    }
}

extension AppModel {
    /// Opens a Mac chat that belongs to a swarm, on the Mac it's on, with `draft` in its composer for you to send.
    func openSwarmChat(_ sessionID: String?, draft: String? = nil) async {
        guard let sessionID, !sessionID.isEmpty else { return }
        if remote.isDemo {
            guard let chat = remote.session(sessionID) else {
                return showToast("person.3", "The sample swarm’s workers have no chats to open")
            }
            sheet = nil
            showChat(chatID: chat.id)
            await agent.openRemote(chat)
        } else if let host = remote.host?.id {
            await remote.openChat(sessionID, host: host)
        }
        if let draft, agent.remoteSession?.id == sessionID, agent.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            agent.draft = draft
        }
    }

    /// The swarm screen, open on one swarm when given.
    func openSwarms(_ swarmID: String? = nil) {
        Haptics.open()
        if presentedTabID != nil { hideBrowser() }
        sheet = .swarm(swarmID: swarmID)
    }
}
