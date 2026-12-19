import AuxCore
import AuxRemote
import SwiftUI

/// The desktop's chat status colors (aux_chat_row.cc). The badge and error words step darker on a
/// light Space and the error lighter on a dark one, so they pass WCAG AA on every designed theme.
enum RemoteTone {
    static func unread(_ dark: Bool) -> Color { Brand.unread(isDark: dark) }
    static func attention(_ dark: Bool) -> Color { Color(dark ? "#4ADE80" : "#14532D" as RGBColor) }
    static func badgeInk(_ palette: AuxPalette) -> RGBColor {
        let card = palette.base.mixed(with: palette.inkRGB, amount: palette.isDark ? 0.05 : 0.04)
        let ground = card.mixed(with: RGBColor("#16A34A"), amount: palette.isDark ? 0.16 : 0.1)
        return palette.readable(palette.isDark ? "#4ADE80" : "#14532D", on: ground)
    }
    static let attentionWash = Color("#16A34A" as RGBColor)
    static func error(_ dark: Bool) -> Color { Brand.dangerText(isDark: dark) }
}

extension RemoteSession {
    /// The word badge a chat waiting on you wears in the list.
    var badge: String? {
        guard needsYou else { return nil }
        if handsOff { return "Your turn" }
        switch suspension?.kind {
        case .question: return "Answer"
        case .confirmation: return "Confirm"
        case .secretRequest: return "Secret"
        case .approval: return "Approval"
        default: break
        }
        switch needsYouReason {
        case "secret": return "Secret"
        case "question": return "Answer"
        case "pr-ready", "pr-review", "pr": return "PR ready"
        case "error", "failed": return "Failed"
        case .some: return "Needs you"
        case nil: return "Approval"
        }
    }

    /// The agent handed you a step (a sign-in, a code, a window it can't open) rather than asking permission.
    var handsOff: Bool { suspension?.approval.flatMap(RemoteHandoff.init) != nil }

    /// The row's second line, in the desktop's words where it has them.
    /// What the row says under the title: what it waits on or does, else the last reply as plain words, else the
    /// project when the list doesn't already name it. Nothing, rather than filler, when there's nothing to say.
    func secondLine(project: RemoteProject?, showsProject: Bool = true) -> String? {
        if needsYou {
            if suspension?.kind == .secretRequest || needsYouReason == "secret" { return "Needs a secret privately" }
            if suspension?.kind == .question || needsYouReason == "question" { return "Needs your answer" }
            if handsOff { return "Needs you for a step" }
            if needsYouReason == "pr-ready" || needsYouReason == "pr-review" || needsYouReason == "pr" { return "Pull request ready for review" }
            if needsYouReason == "error" || needsYouReason == "failed" { return "Stopped with an error" }
            return "Needs your approval"
        }
        if isSnoozed, let until = snoozedUntil {
            let when = Calendar.current.isDateInToday(until)
                ? until.formatted(date: .omitted, time: .shortened)
                : until.formatted(.dateTime.weekday(.abbreviated).hour().minute())
            return "Snoozed until \(when)"
        }
        if isWorking { return project.map { "Working in \($0.name)" } ?? "Working" }
        let preview = previewText.map(RemotePlainText.line)?.nilIfEmpty
        if failed { return preview ?? "Stopped with an error" }
        return preview ?? (showsProject ? project?.name : nil)
    }

    var statusDescription: String {
        if needsYou {
            if suspension?.kind == .secretRequest || needsYouReason == "secret" { return "Awaiting secret" }
            if suspension?.kind == .question || needsYouReason == "question" { return "Awaiting answer" }
            if handsOff { return "Needs you for a step" }
            if needsYouReason == "pr-ready" || needsYouReason == "pr-review" || needsYouReason == "pr" { return "Pull request ready" }
            if needsYouReason == "error" || needsYouReason == "failed" { return "Stopped with an error" }
            return "Awaiting approval"
        }
        if isSnoozed { return "Snoozed" }
        if isSettledLifecycle { return "Settled" }
        if isWorking { return "Working" }
        if failed { return "Stopped with an error" }
        if unread { return "Finished, not yet read" }
        return ""
    }
}

/// A thin ink arc that turns while the Mac works. Still, at a quarter turn, with Reduce Motion.
struct RemoteSpinner: View {
    var color: Color
    var lineWidth: CGFloat = 1.8
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var turning = false

    var body: some View {
        // A short arc running round a faint ring: next to a title, a long open arc reads as a letter C.
        ZStack {
            Circle()
                .stroke(color.opacity(0.22), lineWidth: lineWidth)
            Circle()
                .trim(from: 0, to: 0.28)
                .stroke(color, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
                .rotationEffect(.degrees(turning ? 360 : 0))
        }
        .padding(1.5)
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.linear(duration: 0.9).repeatForever(autoreverses: false)) { turning = true }
            }
    }
}

/// "Approval", "Answer": green words on a green wash, as the desktop's rows show them.
struct RemoteBadge: View {
    var text: String
    @Environment(\.palette) private var palette

    var body: some View {
        Text(text)
            .font(AuxFont.label)
            .lineLimit(1)
            .foregroundStyle(Color(RemoteTone.badgeInk(palette)))
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .frame(minHeight: 20)
            .background(RemoteTone.attentionWash.opacity(palette.isDark ? 0.16 : 0.1), in: .capsule)
    }
}

/// A chat that is one model's answer to a message sent to several, as an outlined badge naming that model, so the
/// rows of one compare group read apart.
struct RemoteCompareBadge: View {
    var model: String
    @Environment(\.palette) private var palette

    var body: some View {
        Text(model)
            .font(AuxFont.label)
            .foregroundStyle(palette.inkSecondary)
            .lineLimit(1)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .frame(minHeight: 20)
            .overlay(Capsule().strokeBorder(palette.ink.opacity(0.18), lineWidth: 1))
            .accessibilityLabel("Compared, answered by \(model)")
    }
}

/// Snoozes one chat or several, from any Mac: until a time, waking early on what you pick.
struct SnoozeThreadSheet: View {
    let rows: [InboxRow]
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var wakeOnError = true
    @State private var wakeOnApproval = true
    @State private var wakeOnPR = false

    private var selectedTriggers: [RemoteSnoozeWakeTrigger] {
        var list: [RemoteSnoozeWakeTrigger] = [.timer]
        if wakeOnError { list.append(.error) }
        if wakeOnApproval { list.append(.approval) }
        if wakeOnPR { list.append(.pr) }
        return list
    }

    var body: some View {
        NavigationStack {
            Form {
                Group {
                    Section("Snooze Until") {
                        ForEach(InboxSnoozeTime.allCases) { time in
                            snoozeOption(time)
                        }
                    }
                    Section("Wake Early On") {
                        Toggle("Errors", isOn: $wakeOnError)
                        Toggle("Approvals & Secrets", isOn: $wakeOnApproval)
                        Toggle("Pull Request Updates", isOn: $wakeOnPR)
                    }
                    .font(AuxFont.callout)
                    .toggleStyle(AuxSwitchToggleStyle(tint: palette.controlTintColor))
                    let snoozed = rows.filter(\.session.isSnoozed)
                    if !snoozed.isEmpty {
                        Section {
                            Button(snoozed.count == 1 ? "Wake Now" : "Wake \(snoozed.count) Now") {
                                snoozed.forEach { model.remote.snooze($0.session, until: nil, host: $0.host.id) }
                                dismiss()
                            }
                            .font(AuxFont.row)
                        }
                    }
                }
                .themedRows()
            }
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle(rows.count == 1 ? "Snooze Chat" : "Snooze \(rows.count) Chats")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
    }

    /// Each option names the moment it wakes, so the choice reads as a time rather than a duration.
    private func snoozeOption(_ time: InboxSnoozeTime) -> some View {
        let wake = time.date()
        let wakeText = Calendar.current.isDateInToday(wake)
            ? wake.formatted(date: .omitted, time: .shortened)
            : wake.formatted(.dateTime.weekday(.wide).hour().minute())
        return Button {
            model.snooze(rows, until: time.date(), wakeOn: selectedTriggers)
            dismiss()
        } label: {
            HStack(spacing: 12) {
                Image(systemName: time.symbol)
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(palette.inkSecondary)
                    .frame(width: 24)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(time.title).font(AuxFont.row).foregroundStyle(palette.ink)
                    Text("Until \(wakeText)").font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
                }
                Spacer(minLength: 0)
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }
}

/// A reply's first words as one plain line: Markdown marks, links and list bullets dropped, whitespace folded.
enum RemotePlainText {
    /// Lines already made, by their text: a list redraws every row on each change, and several expressions per row add up.
    /// NSCache is safe to share between threads.
    nonisolated(unsafe) private static let made = NSCache<NSString, NSString>()

    nonisolated static func preview(_ text: String, limit: Int) -> String {
        guard limit > 0 else { return "" }
        let value = line(text)
        return value.count <= limit ? value : String(value.prefix(limit - 1)) + "…"
    }

    nonisolated static func line(_ text: String) -> String {
        if let line = made.object(forKey: text as NSString) { return line as String }
        let line = plain(text)
        made.setObject(line as NSString, forKey: text as NSString)
        return line
    }

    nonisolated private static func plain(_ text: String) -> String {
        var line = RemoteCitations.passage(text)
        line = line.replacingOccurrences(of: #"(?ms)^ {0,3}(`{3,}|~{3,})visual[ \t]*\r?\n.*?(?:^ {0,3}\1[ \t]*$|\z)"#, with: "Visual", options: .regularExpression)
        line = line.replacingOccurrences(of: #"(?m)^ {0,3}(?:`{3,}|~{3,})[^\n]*"#, with: " ", options: .regularExpression)
        line = line.replacingOccurrences(of: #"\[\d+(?:,\s*\d+)*\](?!\()"#, with: "", options: .regularExpression)
        line = line.replacingOccurrences(of: #"!?\[([^\]]*)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
        line = line.replacingOccurrences(of: #"(?m)^\s*(#{1,6}|[-*+>]|\d+\.)\s+"#, with: "", options: .regularExpression)
        line = line.replacingOccurrences(of: #"(\*\*|`+|~~)"#, with: "", options: .regularExpression)
        line = line.replacingOccurrences(of: #"(?<![\p{L}\d])(_{1,2}|\*)(\S(?:[^\n]*?\S)?)\1(?![\p{L}\d])"#, with: "$2", options: .regularExpression)
        line = line.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        return line.trimmingCharacters(in: .whitespaces)
    }
}

/// The day groups a list of chats falls into, newest first, as chat apps list them.
enum RemoteChatDay: Int, CaseIterable {
    case today, yesterday, week, earlier

    var title: String {
        switch self {
        case .today: "Today"
        case .yesterday: "Yesterday"
        case .week: "Previous 7 days"
        case .earlier: "Earlier"
        }
    }

    static func of(_ date: Date, now: Date = .now, calendar: Calendar = .current) -> RemoteChatDay {
        // Use local days, including the shorter and longer days at daylight saving changes.
        let today = calendar.startOfDay(for: now)
        if date >= today { return .today }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: today), date >= yesterday { return .yesterday }
        if let week = calendar.date(byAdding: .day, value: -7, to: today), date >= week { return .week }
        return .earlier
    }

    /// The chats, kept in order, under the days they belong to; empty days left out.
    static func group(_ sessions: [RemoteSession], now: Date = .now) -> [(day: RemoteChatDay, sessions: [RemoteSession])] {
        let grouped = Dictionary(grouping: sessions) { of($0.lastActivity, now: now) }
        return allCases.compactMap { day in grouped[day].map { (day, $0) } }
    }
}

enum RemoteTime {
    /// "Now", "4m", "3h", "Yesterday", "Mon", "Nov 3".
    static func short(_ date: Date, now: Date = .now) -> String {
        let seconds = now.timeIntervalSince(date)
        let calendar = Calendar.current
        if seconds < 60 { return "Now" }
        if seconds < 3_600 { return "\(Int(seconds / 60))m" }
        if calendar.isDateInToday(date) { return "\(Int(seconds / 3_600))h" }
        if calendar.isDateInYesterday(date) { return "Yesterday" }
        if seconds < 6 * 86_400 { return date.formatted(.dateTime.weekday(.abbreviated)) }
        return date.formatted(.dateTime.month(.abbreviated).day())
    }
}

/// How an approval reads on its card and in a notification.
enum RemoteApprovalText {
    struct Scope {
        var symbol: String
        var label: String
        var detail: String?
        /// Commands and paths show in the mono face.
        var isCode: Bool
    }

    /// One line, for a notification: "Run a command: xcodebuild test …", "Pull request: Open “Fix the crash”".
    static func title(_ suspension: RemoteSuspension) -> String {
        if let secret = suspension.secretRequest { return "Secret: \(secret.label)" }
        if let confirmation = suspension.confirmation { return confirmation.title }
        guard let approval = suspension.approval else { return "" }
        let scope = scope(approval)
        guard let detail = scope.detail?.split(whereSeparator: \.isNewline).first else { return scope.label }
        return "\(scope.label): \(detail)"
    }

    /// The card's subject and detail. A request the Mac put in words (`reason`, as for a pull request, an issue or a
    /// routine) reads as the desktop's card does: the tool as its subject, then the reason and the request's own fields.
    static func scope(_ approval: RemoteSuspension.Approval) -> Scope {
        let read = scope(approval.scope)
        guard approval.reason != nil || !approval.patterns.isEmpty else { return read }
        let subject: String = switch approval.scope {
        case .tool(let name, _): name.replacingOccurrences(of: "_", with: " ")
        case .file(_, let write): write ? "Write file" : "Read file"
        case .network: "Access network"
        case .browser: read.label
        }
        return Scope(symbol: read.symbol, label: subject.prefix(1).uppercased() + subject.dropFirst(),
                     detail: approval.detailLines.joined(separator: "\n"), isCode: false)
    }

    static func scope(_ scope: RemoteSuspension.Approval.Scope) -> Scope {
        switch scope {
        case .tool(let name, let arguments):
            let tool = name.lowercased()
            let command = arguments["command"]?.text ?? arguments["cmd"]?.text
            let path = arguments["file_path"]?.text ?? arguments["path"]?.text ?? arguments["filePath"]?.text
            let url = arguments["url"]?.text
            if let command, tool.contains("bash") || tool.contains("shell") || tool.contains("exec") || tool.contains("command") || tool.contains("terminal") {
                return Scope(symbol: "terminal", label: "Run a command", detail: command, isCode: true)
            }
            if let path, tool.contains("edit") || tool.contains("write") || tool.contains("patch") || tool.contains("replace") {
                return Scope(symbol: "pencil", label: "Edit a file", detail: shortPath(path), isCode: true)
            }
            if let path, tool.contains("read") || tool == "view" {
                return Scope(symbol: "doc.text", label: "Read a file", detail: shortPath(path), isCode: true)
            }
            if tool == "mac_script" {
                if let shortcut = arguments["shortcut"]?.text {
                    return Scope(symbol: "macwindow", label: "Run a shortcut", detail: shortcut, isCode: false)
                }
                if let open = arguments["open"]?.text {
                    return Scope(symbol: "macwindow", label: "Open on your Mac", detail: open, isCode: false)
                }
                if let dictionary = arguments["dictionary"]?.text {
                    return Scope(symbol: "doc.text", label: "Read scripting commands", detail: dictionary, isCode: false)
                }
                if let script = arguments["script"]?.text {
                    return Scope(symbol: "terminal", label: "Run a Mac script", detail: script, isCode: true)
                }
            }
            if let url { return Scope(symbol: "globe", label: "Open a page", detail: url, isCode: false) }
            // Aux's own browser and Mac tools say what they're asking for ("Open www.apple.com") and why.
            if let action = arguments["action"]?.text, !action.isEmpty {
                let why = arguments["why"]?.text.map { $0.prefix(1).uppercased() + $0.dropFirst() + ($0.hasSuffix(".") ? "" : ".") }
                return Scope(symbol: tool.hasPrefix("browser") ? "globe" : tool.hasPrefix("mac") || tool.hasPrefix("computer") ? "macwindow" : "hand.raised",
                             label: action, detail: why, isCode: false)
            }
            return Scope(symbol: "wrench.and.screwdriver", label: "Use \(name)", detail: command ?? path, isCode: true)
        case .file(let path, let write):
            return Scope(symbol: write ? "pencil" : "doc.text", label: write ? "Write" : "Read", detail: shortPath(path), isCode: true)
        case .browser(let action, let url):
            let label = switch action {
            case "modify": "Modify"
            case "download": "Download from"
            default: "Read from"
            }
            return Scope(symbol: action == "download" ? "arrow.down.circle" : "globe", label: label, detail: url, isCode: false)
        case .network(let url):
            return Scope(symbol: "network", label: "Access network", detail: url.isEmpty ? nil : url, isCode: false)
        }
    }

    /// `/Users/demo/Code/aux/App.swift` as `~/Code/aux/App.swift`.
    static func shortPath(_ path: String) -> String {
        let parts = path.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count > 3, parts[1] == "Users" else { return path }
        return "~/" + parts.dropFirst(3).joined(separator: "/")
    }
}

/// On the home screen: the chats on every Mac that need you or are working, one tap from opening.
struct RemoteHomePreview: View {
    @Environment(AppModel.self) private var model

    static func isShown(_ remote: RemoteStore) -> Bool {
        remote.reachesMacs && !(remote.needsYouAcrossMacs.isEmpty && remote.working.isEmpty)
    }

    var body: some View {
        let remote = model.remote
        let shelves = InboxShelves(remote.inboxRows(allMacs: true, loaded: []), needsYou: remote.inboxNeedsYouIDs)
        let rows = Array((shelves.needsYou + shelves.working).prefix(3))
        VStack(alignment: .leading, spacing: 10) {
            SectionLabel(text: remote.hosts.count > 1 ? "On your Macs" : "On \(remote.host?.name ?? "your Mac")",
                         trailing: "All", action: { model.go(to: .code) })
            VStack(spacing: 0) {
                ForEach(rows) { row in
                    InboxRowView(row: row, showsMac: remote.hosts.count > 1)
                }
            }
            .padding(.vertical, 4)
            .glassEffect(.regular, in: .rect(cornerRadius: 22, style: .continuous))
        }
        .frame(maxWidth: Layout.onboarding)
        .padding(.horizontal, 24)
    }
}
