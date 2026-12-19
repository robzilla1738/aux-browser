import AuxRemote
import SwiftUI

/// Every CI check on a chat's pull request, failing first, then running, then the rest. A check opens its log, with the
/// errors pulled out and one tap to hand the log to the chat's agent.
struct CodePRChecksSheet: View {
    let session: RemoteSession
    /// Set when the screen under this one closes too once the log is in the chat.
    let sentToChat: (() -> Void)?

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var checks: RemotePRChecksResult
    @State private var path: [RemotePRCheck] = []

    init(session: RemoteSession, initialChecks: RemotePRChecksResult, sentToChat: (() -> Void)? = nil) {
        self.session = session
        self.sentToChat = sentToChat
        _checks = State(initialValue: initialChecks)
    }

    /// Failing, then running, then everything else, each group in the order GitHub gave.
    private var ordered: [RemotePRCheck] {
        func rank(_ status: RemotePRCheck.Status) -> Int {
            switch status {
            case .failing: 0
            case .pending: 1
            case .unknown: 2
            case .passing: 3
            case .neutral: 4
            case .skipped: 5
            }
        }
        return checks.checks.enumerated()
            .sorted { (rank($0.element.status), $0.offset) < (rank($1.element.status), $1.offset) }
            .map(\.element)
    }

    var body: some View {
        NavigationStack(path: $path) {
            List {
                Section {
                    ForEach(ordered) { check in
                        NavigationLink(value: check) { CodePRCheckRow(check: check) }
                    }
                } header: {
                    Text(checks.title).textCase(nil)
                }
                if let url = checks.url {
                    Section {
                        Link(destination: url) {
                            Label("Open Pull Request in GitHub", systemImage: "arrow.up.right.square")
                                .font(AuxFont.row)
                                .foregroundStyle(palette.ink)
                                .frame(minHeight: 44)
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .themedRows()
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .refreshable { await refresh() }
            .navigationTitle("PR #\(checks.number) Checks")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: RemotePRCheck.self) { check in
                CodePRCheckLogView(session: session, number: checks.number, check: check, send: sendToChat)
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(role: .close) { dismiss() }.accessibilityLabel("Close checks")
                }
            }
            #if DEBUG
            .task {
                guard UserDefaults.standard.bool(forKey: "AuxPRCheckLogDemo"), path.isEmpty,
                      let failing = ordered.first(where: { $0.status == .failing }) else { return }
                path = [failing]
            }
            #endif
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
    }

    private func refresh() async {
        if let fresh = try? await model.remote.prChecks(of: session.id, number: checks.number) { checks = fresh }
    }

    /// Puts the log's prompt in the chat's composer, after anything already typed, and goes back to the chat.
    private func sendToChat(_ log: RemotePRCheckLog) {
        let prompt = log.promptForChat
        let draft = model.agent.draft
        model.agent.draft = draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? prompt : "\(draft)\n\n\(prompt)"
        Haptics.success()
        model.showToast("text.bubble", "CI log added to chat")
        if let sentToChat { sentToChat() } else { dismiss() }
    }
}

/// A check's name and where it stands: red only when it failed, a spinner while it runs.
private struct CodePRCheckRow: View {
    let check: RemotePRCheck

    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        HStack(spacing: 12) {
            CodePRCheckMark(status: check.status)
            VStack(alignment: .leading, spacing: 2) {
                Text(check.name)
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .lineLimit(typeSize.isAccessibilitySize ? 4 : 2)
                Text(detail)
                    .font(AuxFont.meta)
                    .foregroundStyle(check.status == .failing ? RemoteTone.error(palette.isDark) : palette.inkSecondary)
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .frame(minHeight: 44)
        .accessibilityElement(children: .combine)
        .accessibilityHint(check.hasLog ? "Shows its log" : "Shows its details")
    }

    private var detail: String {
        [CodePRCheckMark.title(check.status, raw: check.rawStatus), check.required ? "Required" : nil].compactMap { $0 }.joined(separator: " · ")
    }
}

private struct CodePRCheckMark: View {
    let status: RemotePRCheck.Status

    @Environment(\.palette) private var palette
    @ScaledMetric(relativeTo: .body) private var size: CGFloat = 16

    var body: some View {
        Group {
            switch status {
            case .pending:
                RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5).frame(width: size - 2, height: size - 2)
            case .failing:
                Image(systemName: "xmark.circle.fill").foregroundStyle(RemoteTone.error(palette.isDark))
            case .passing:
                Image(systemName: "checkmark.circle").foregroundStyle(palette.inkSecondary)
            case .skipped:
                Image(systemName: "minus.circle").foregroundStyle(palette.inkSecondary)
            case .neutral, .unknown:
                Image(systemName: "circle").foregroundStyle(palette.inkSecondary)
            }
        }
        .font(.system(size: size))
        .frame(width: size + 4, height: size + 4)
        .accessibilityHidden(true)
    }

    static func title(_ status: RemotePRCheck.Status, raw: String) -> String {
        switch status {
        case .failing: "Failing"
        case .pending: "Running"
        case .passing: "Passed"
        case .skipped: "Skipped"
        case .neutral: "Neutral"
        case .unknown: raw.capitalized
        }
    }
}

/// One check's log from the Mac: the errors it found first, then the log itself in the code face, selectable.
private struct CodePRCheckLogView: View {
    let session: RemoteSession
    let number: Int
    let check: RemotePRCheck
    let send: (RemotePRCheckLog) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var log: RemotePRCheckLog?
    @State private var problem: String?

    private var webURL: URL? { log?.url ?? check.url }

    var body: some View {
        List {
            Section {
                CodePRCheckRow(check: check)
                if let webURL {
                    Link(destination: webURL) {
                        Label("Open in GitHub", systemImage: "arrow.up.right.square")
                            .font(AuxFont.row)
                            .foregroundStyle(palette.ink)
                            .frame(minHeight: 44)
                    }
                }
            }
            if let log {
                if !log.errors.isEmpty {
                    Section("Errors") {
                        ForEach(Array(log.errors.enumerated()), id: \.offset) { _, error in
                            Text(error)
                                .font(AuxFont.code)
                                .foregroundStyle(palette.ink)
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                Section {
                    if log.log.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text("GitHub sent no log for this check.")
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.inkSecondary)
                    } else {
                        ScrollView(.horizontal) {
                            Text(log.log)
                                .font(AuxFont.code)
                                .foregroundStyle(palette.ink)
                                .textSelection(.enabled)
                                .fixedSize()
                                .padding(.vertical, 4)
                        }
                        .environment(\.layoutDirection, .leftToRight)
                    }
                } header: {
                    Text("Log")
                } footer: {
                    if log.truncated { Text("This is the end of a longer log. Open it in GitHub to read all of it.") }
                }
            } else if let problem {
                Section {
                    Label(problem, systemImage: "exclamationmark.triangle")
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                    Button("Retry") { Task { await load() } }
                        .font(AuxFont.row)
                        .frame(minHeight: 44)
                }
            } else {
                HStack(spacing: 8) {
                    RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5).frame(width: 14, height: 14)
                    Text("Reading the log…").font(AuxFont.callout).foregroundStyle(palette.inkSecondary)
                }
                .frame(minHeight: 44)
                .accessibilityElement(children: .combine)
            }
        }
        .scrollContentBackground(.hidden)
        .themedRows()
        .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
        .safeAreaBar(edge: .bottom, spacing: 0) {
            if let log {
                Button {
                    send(log)
                } label: {
                    Label(check.status == .failing ? "Send Failing CI Log to Chat" : "Send CI Log to Chat", systemImage: "text.bubble")
                }
                .buttonStyle(PrimaryButtonStyle())
                .accessibilityHint("Adds this log to the chat’s message and returns to the chat")
                .frame(maxWidth: Layout.panel)
                .padding(.horizontal, 16)
                .padding(.bottom, 8)
            }
        }
        .navigationTitle(check.name)
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load() }
        .task { await load() }
    }

    private func load() async {
        problem = nil
        do {
            log = try await model.remote.prCheckLog(of: session.id, number: number, check: check.name, runID: check.runID, jobID: check.jobID)
        } catch is CancellationError {
            return
        } catch {
            problem = error.localizedDescription
        }
    }
}
