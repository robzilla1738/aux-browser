import AuxCore
import AuxRemote
import ImageIO
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

extension DisplayMessage {
    init(remote item: RemoteChatItem) {
        let shownText = item.role == .user ? AgentStore.userDisplayText(of: item.text) : item.text
        self.init(id: item.id, role: item.role == .user ? .user : .assistant, text: shownText,
                  citations: item.sources.map { Citation(id: $0.number, title: $0.title ?? OmniboxInput.displayHost($0.url), url: $0.url) })
        if text.isEmpty, item.imageCount > 0 {
            text = item.imageCount == 1 ? "Sent an image" : "Sent \(item.imageCount) images"
        }
        attachments = item.attachments
        generatedImages = item.generatedImages
        steps = item.steps.map { step in
            let state: Step.State = switch step.state {
            case .running: .running
            case .ok: .ok
            case .failed: .failed
            }
            let kind = step.isNote ? Step.note : RemoteStepKind.name(for: step.tool)
            // A page the step opened or read carries its site's icon.
            let site = kind == "open_url" || kind == "read_page" ? step.detail.flatMap(URL.init(string:)).flatMap { $0.host() == nil ? nil : $0 } : nil
            return Step(id: step.id, name: kind, summary: step.summary, state: state, site: site,
                        detail: step.detail, tool: step.tool, subagent: step.subagent, mcpApp: step.mcpApp,
                        output: step.output, outputTotalBytes: step.outputTotalBytes,
                        outputTruncated: step.outputTruncated, outputDeferred: step.outputDeferred)
        }
        isStreaming = item.isStreaming
        error = item.error
        verifyEvidence = item.verifyEvidence
        telemetry = item.telemetry
    }

    /// Drops the step a card stands in for, like the command an approval is about.
    mutating func hideStep(_ id: String) {
        steps.removeAll { $0.id == id }
    }
}

/// Folds the many names agent CLIs give their tools into the few the chat draws.
enum RemoteStepKind {
    static func name(for tool: String) -> String {
        let name = tool.lowercased()
        // Aux's own: opening a site, then working in it, reading a page, and the Mac's apps.
        switch name {
        case "browser_open": return "open_url"
        case "browser_observe", "browser_look", "browser_act", "browser_close", "repl": return "use_page"
        case "webfetch": return "read_page"
        case "get_time": return "get_time"
        case "simulator", "pull_request", "issue", "routine_update", "workflow", "generate_image": return name
        case "automation_create", "automation_delete", "automation_list": return "routine_update"
        case "history_search", "browsing_history_search", "history_read": return "search_history"
        case "memory_search", "memory_read": return "memory"
        case "aux_settings": return "settings"
        case "bg_start", "bg_monitor", "bg_status", "bg_kill", "bg_list": return "background_command"
        case "start_coder": return "delegate"
        default:
            if name.hasPrefix("mac_") || name.hasPrefix("computer_") { return "use_mac" }
        }
        if name.contains("bash") || name.contains("shell") || name.contains("exec") || name.contains("terminal") || name.contains("command") { return "run_command" }
        if name.contains("web_search") || name.contains("websearch") || name == "search_web" { return "search_web" }
        // Looking after sub-agents: the sub-agent rows above the answer already tell that story.
        if name == "subagent" || name == "subagent_wait" || name == "message_agent" { return "manage_agents" }
        if name.contains("todo") || name.contains("plan") { return "update_plan" }
        if name.contains("edit") || name.contains("patch") || name.contains("replace") { return "edit_file" }
        if name.contains("write") || name.contains("create") { return "write_file" }
        if name.contains("read") || name == "view" || name.contains("open_file") { return "read_file" }
        if name.contains("grep") || name.contains("search") || name.contains("find") { return "search_files" }
        if name.contains("glob") || name == "ls" || name.contains("list") { return "list_files" }
        if name.contains("fetch") || name.contains("browse") || name.contains("url") { return "open_url" }
        if name.contains("question") || name.contains("ask") { return "ask_user" }
        if name.contains("task") || name.contains("agent") || name.contains("delegate") { return "delegate" }
        return tool
    }
}

/// A file that went with a message to the Mac, by name, over the message's bubble.
struct SentAttachment: View {
    let attachment: RemoteAttachment
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: attachment.isImage ? "photo" : "doc")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(palette.inkTertiary)
            Text(attachment.name)
                .font(AuxFont.meta)
                .foregroundStyle(palette.ink)
                .lineLimit(1)
                .truncationMode(.middle)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .frame(minHeight: 30)
        .background(palette.ink.opacity(0.06), in: .rect(cornerRadius: 10, style: .continuous))
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Attached \(attachment.name)")
    }
}

// MARK: Cards for what a Mac chat is waiting on

/// The Mac chat's open approval, questions or final confirm, answered right in the chat.
struct RemoteSuspensionCard: View {
    let suspension: RemoteSuspension
    var revealQuestionActions: () -> Void
    @Environment(AppModel.self) private var model

    var body: some View {
        card.id(suspension.id)
    }

    @ViewBuilder private var card: some View {
        switch suspension.kind {
        case .approval:
            if let approval = suspension.approval(chatMode: model.agent.remoteSession?.permissionMode) {
                if let handoff = RemoteHandoff(approval) {
                    RemoteHandoffCard(suspension: suspension, handoff: handoff, allowsReply: approval.allowsReply)
                } else {
                    RemoteApprovalCard(suspension: suspension, approval: approval)
                }
            }
        case .question:
            if !suspension.questions.isEmpty {
                RemoteQuestionCard(suspension: suspension, revealActions: revealQuestionActions)
            }
        case .confirmation:
            if let confirmation = suspension.confirmation { RemoteConfirmationCard(suspension: suspension, confirmation: confirmation) }
        case .secretRequest:
            if let secret = suspension.secretRequest { RemoteSecretRequestCard(suspension: suspension, secret: secret) }
        case .other:
            EmptyView()
        }
    }
}

/// A card's frame: the green badge, what it's about, then its content.
struct SuspensionCardFrame<Content: View, Accessory: View>: View {
    var badge: String
    var caption: String? = nil
    @ViewBuilder var content: Content
    /// A small control at the header's end, like the approval's menu of other answers.
    @ViewBuilder var accessory: Accessory
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let headerLayout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
            : AnyLayout(HStackLayout(spacing: 8))
        VStack(alignment: .leading, spacing: 14) {
            headerLayout {
                RemoteBadge(text: badge)
                if let caption {
                    Text(caption)
                        .font(AuxFont.meta)
                        .monospacedDigit()
                        .foregroundStyle(palette.inkTertiary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if !typeSize.isAccessibilitySize { Spacer(minLength: 0) }
                accessory
            }
            content
        }
        .padding(14)
        .background(palette.ink.opacity(palette.isDark ? 0.05 : 0.04), in: .rect(cornerRadius: 20, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(palette.hairline, lineWidth: 0.5))
    }
}

extension SuspensionCardFrame where Accessory == EmptyView {
    init(badge: String, caption: String? = nil, @ViewBuilder content: () -> Content) {
        self.init(badge: badge, caption: caption, content: content, accessory: { EmptyView() })
    }
}

extension EnvironmentValues {
    /// Puts the caret in the chat's composer, for a card's "tell it what to do instead".
    @Entry var focusComposer: () -> Void = {}
}

/// One height for every answer button. The first answer is filled.
struct RemoteChoiceStyle: ButtonStyle {
    var prominent = false
    @Environment(\.palette) private var palette
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.dynamicTypeSize) private var typeSize

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(AuxFont.row)
            .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
            .minimumScaleFactor(typeSize.isAccessibilitySize ? 1 : 0.85)
            .multilineTextAlignment(.center)
            .foregroundStyle(prominent ? (palette.isDark ? Brand.night : Brand.paper) : palette.ink)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 44)
            .background(prominent ? palette.ink.opacity(palette.isDark ? 0.9 : 0.95) : palette.ink.opacity(palette.isDark ? 0.08 : 0.06),
                        in: .rect(cornerRadius: 14, style: .continuous))
            .opacity(isEnabled ? 1 : 0.55)
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(Motion.bouncy, value: configuration.isPressed)
    }
}

/// A label that keeps its width while its answer is on the way.
private struct PendingLabel: View {
    var text: String
    var pending: Bool

    var body: some View {
        ZStack {
            Text(text).opacity(pending ? 0 : 1)
            if pending { ProgressView().controlSize(.small) }
        }
    }
}

/// An approval in the transcript: what it wants to do, then three equal answers, Allow once, the standing allow (the
/// CLI's own "Allow for this chat", or Aux's "Don’t ask again") and Decline. Decline and stop, and the CLI's other
/// answers, wait in the card's menu with a way to type what to do instead.
private struct RemoteApprovalCard: View {
    let suspension: RemoteSuspension
    let approval: RemoteSuspension.Approval
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.focusComposer) private var focusComposer
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var tapped: String?
    @State private var expanded = false
    @State private var answersWidth: CGFloat = 0

    var body: some View {
        let scope = RemoteApprovalText.scope(approval)
        let busy = model.agent.answeringSuspension == suspension.id
        SuspensionCardFrame(badge: "Approval", caption: approval.sourceTaskID != nil ? "Asked by a subagent" : nil) {
            Text("Allow \(agentName) to do this action?")
                .font(AuxFont.headline)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)

            VStack(alignment: .leading, spacing: 8) {
                Label(scope.label, systemImage: scope.symbol)
                    .font(AuxFont.row)
                    .foregroundStyle(palette.inkSecondary)
                if let detail = scope.detail {
                    Text(detail)
                        .font(scope.isCode ? AuxFont.code : AuxFont.callout)
                        .foregroundStyle(palette.ink)
                        .lineLimit(expanded ? nil : 4)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                        .background(palette.ink.opacity(palette.isDark ? 0.07 : 0.05), in: .rect(cornerRadius: 14, style: .continuous))
                        .onTapGesture {
                            Haptics.tick()
                            withAnimation(Motion.snappy) { expanded.toggle() }
                        }
                        .accessibilityHint(expanded ? "" : "Shows all of it")
                }
                if let refusal = approval.refusal {
                    Text(refusal)
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            // One row of three equal answers, the standing allow taking two lines when it must; stacked at the largest
            // sizes, or where even Allow once or Decline would break onto a second line (a small phone).
            let stacked = typeSize.isAccessibilitySize || shortAnswersWrap
            let row = stacked ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
            row { answers(busy: busy) }
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { answersWidth = $0 }
                .disabled(busy)
        } accessory: {
            if !moreChoices.isEmpty || approval.allowsReply {
                Menu {
                    ForEach(moreChoices) { choice in
                        Button(choice.label) { answer(choice.id, .choice(choice)) }
                    }
                    if approval.allowsReply {
                        Button("Tell It What to Do Instead", systemImage: "text.bubble") { focusComposer() }
                    }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(AuxFont.row.weight(.semibold))
                        .foregroundStyle(palette.inkSecondary)
                        .frame(width: 44, height: 32)
                        .contentShape(.rect)
                }
                .disabled(busy)
                .accessibilityLabel("More answers")
            }
        }
        .accessibilityAction(named: "Allow once") { decide(.allowOnce) }
        .accessibilityAction(named: "Decline") { decide(.decline) }
    }

    @ViewBuilder
    private func answers(busy: Bool) -> some View {
        let chatMode = model.agent.remoteSession?.permissionMode
        Button { decide(.allowOnce) } label: {
            PendingLabel(text: "Allow once", pending: busy && tapped == "allowOnce").lineLimit(2).frame(maxHeight: .infinity)
        }
        .buttonStyle(PrimaryButtonStyle(size: .compact))
        .disabled(suspension.quickAnswer(.allowOnce, chatMode: chatMode) == nil)
        if let standing = suspension.standingAllowLabel(chatMode: chatMode) {
            Button { decide(.allowStanding) } label: {
                PendingLabel(text: standing, pending: busy && tapped == "allowStanding").lineLimit(2).frame(maxHeight: .infinity)
            }
            .buttonStyle(SecondaryButtonStyle(size: .compact))
        }
        Button { decide(.decline) } label: {
            PendingLabel(text: "Decline", pending: busy && tapped == "decline").lineLimit(2).frame(maxHeight: .infinity)
        }
        .buttonStyle(SecondaryButtonStyle(size: .compact))
    }

    /// Whether Allow once or Decline would need two lines in an equal third (or half) of the row.
    private var shortAnswersWrap: Bool {
        guard answersWidth > 0 else { return false }
        let count: CGFloat = suspension.standingAllowLabel(chatMode: model.agent.remoteSession?.permissionMode) == nil ? 2 : 3
        let room = (answersWidth - 8 * (count - 1)) / count - 2 * AuxButtonSize.compact.horizontal
        let font = AuxFont.uiFont("Geist-Medium", size: 15, style: .subheadline)
        let widest = ["Allow once", "Decline"].map { ceil(($0 as NSString).size(withAttributes: [.font: font]).width) }.max() ?? 0
        return widest > room
    }

    /// The CLI's answers beyond the three, like Decline and stop.
    private var moreChoices: [RemoteSuspension.Approval.Choice] {
        guard approval.isCLI else { return [] }
        let chatMode = model.agent.remoteSession?.permissionMode
        let shown = RemoteApprovalDecision.allCases.compactMap { decision -> String? in
            if case .choice(let choice) = suspension.quickAnswer(decision, chatMode: chatMode) { choice.id } else { nil }
        }
        return approval.choices.filter { !shown.contains($0.id) }
    }

    /// The agent CLI asking, like Claude or Codex, else the Mac's own agent.
    private var agentName: String {
        if approval.isCLI, let provider = model.agent.remoteSession?.model?.provider, RemoteProviders.isAgentCLI(provider) {
            return RemoteProviders.name(for: provider)
        }
        return "Aux"
    }

    private func decide(_ decision: RemoteApprovalDecision) {
        tapped = decision.rawValue
        model.agent.answerApproval(suspension.id, decision: decision)
    }

    private func answer(_ id: String, _ response: RemoteSuspensionResponse) {
        tapped = id
        model.agent.respond(to: suspension, with: response)
    }
}

/// A step the agent hands to you (`computer_handoff`, or a tab you took over): sign in, a code, a window it can't open.
/// It isn't a permission, so no mode answers it and there's nothing to remember: Done says you did it, Skip leaves it out.
struct RemoteHandoff {
    var step: String
    var why: String?

    init?(_ approval: RemoteSuspension.Approval) {
        guard case .tool(_, let arguments) = approval.scope, arguments["risk"]?.text == "needs-you" else { return nil }
        step = arguments["action"]?.text ?? "Finish this step"
        why = arguments["why"]?.text
    }
}

private struct RemoteHandoffCard: View {
    let suspension: RemoteSuspension
    let handoff: RemoteHandoff
    var allowsReply: Bool
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var tapped: String?

    var body: some View {
        let busy = model.agent.answeringSuspension == suspension.id
        let actionPair = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(spacing: 8))
            : AnyLayout(HStackLayout(spacing: 8))
        SuspensionCardFrame(badge: "Needs you") {
            VStack(alignment: .leading, spacing: 6) {
                Text(handoff.step)
                    .font(AuxFont.headline)
                    .foregroundStyle(palette.ink)
                if let why = handoff.why {
                    Text(why.prefix(1).uppercased() + why.dropFirst())
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            actionPair {
                Button {
                    tapped = "done"
                    model.agent.respond(to: suspension, with: .permission(allow: true))
                } label: {
                    PendingLabel(text: "Done", pending: busy && tapped == "done")
                }
                .buttonStyle(RemoteChoiceStyle(prominent: true))
                Button {
                    tapped = "skip"
                    model.agent.respond(to: suspension, with: .permission(allow: false))
                } label: {
                    PendingLabel(text: "Skip", pending: busy && tapped == "skip")
                }
                .buttonStyle(RemoteChoiceStyle())
            }
            .disabled(busy)
        }
    }
}

/// A square that checks, for the desktop's "Do not ask again" option.
private struct CheckboxToggleStyle: ToggleStyle {
    @Environment(\.palette) private var palette

    func makeBody(configuration: Configuration) -> some View {
        Button {
            Haptics.tick()
            configuration.isOn.toggle()
        } label: {
            HStack(spacing: 10) {
                Image(systemName: configuration.isOn ? "checkmark.square.fill" : "square")
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(configuration.isOn ? palette.ink : palette.inkTertiary)
                    .contentTransition(.symbolEffect(.replace))
                configuration.label
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
                Spacer(minLength: 0)
            }
            .frame(minHeight: 32)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(.isToggle)
        .accessibilityValue(configuration.isOn ? "On" : "Off")
    }
}

/// The desktop's stepped questions: one at a time, the first option picked, or a typed answer.
struct RemoteProviderQuestionCard: View {
    let question: RemoteProviderQuestion
    var revealActions: () -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        let agent = model.agent
        let matches = agent.providerQuestionMatchesModel(question)
        let busy = agent.answeringQuestion(question.suspension)
        if question.status == .pending && matches {
            RemoteQuestionCard(suspension: question.suspension, independent: question, revealActions: revealActions)
        } else {
            SuspensionCardFrame(badge: "Codex question") {
                if let prompt = question.suspension.questions.first?.question {
                    Text(prompt).font(AuxFont.headline).foregroundStyle(palette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if matches {
                    Text("Your answer is saved on your Mac. Retry sending it to Codex.")
                        .font(AuxFont.callout).foregroundStyle(palette.inkSecondary)
                } else if let provider = question.provider {
                    Text("Switch the chat to \(model.remote.providerDisplayName(provider)) to answer this question.")
                        .font(AuxFont.callout).foregroundStyle(palette.inkSecondary)
                }
                if let scope = agent.questionScope(for: question.suspension), let problem = agent.questionDrafts.problems[scope] {
                    Text(problem).font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
                }
                if question.status == .sending && matches {
                    Button { Task { await agent.resumeProviderQuestion(question) } } label: {
                        PendingLabel(text: "Retry Sending", pending: busy)
                    }
                    .buttonStyle(RemoteChoiceStyle(prominent: true))
                } else if question.status == .pending {
                    Button { Task { await agent.dismissProviderQuestion(question) } } label: {
                        PendingLabel(text: "Dismiss Question", pending: busy)
                    }
                    .buttonStyle(RemoteChoiceStyle())
                }
            }
            .disabled(busy)
        }
    }
}

private struct RemoteQuestionCard: View {
    let suspension: RemoteSuspension
    var independent: RemoteProviderQuestion?
    var revealActions: () -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.openURL) private var openURL
    private struct EvidenceTarget {
        let scope: RemoteQuestionDrafts.Scope
        let question: String
    }

    @State private var cancelling = false
    @State private var actionsVisible = false
    @State private var evidenceTarget: EvidenceTarget?
    @State private var showsFiles = false
    @State private var showsPhotos = false
    @State private var pickedPhotos: [PhotosPickerItem] = []

    private var agent: AgentStore { model.agent }
    private var store: RemoteQuestionDrafts { agent.questionDrafts }
    private var scope: RemoteQuestionDrafts.Scope? { agent.questionScope(for: suspension) }
    private var draft: RemoteQuestionDrafts.Draft { scope.map(store.draft) ?? .init() }
    private var questions: [RemoteSuspension.Question] { suspension.questions }
    private var index: Int { max(0, min(draft.index, questions.count - 1)) }
    private var importing: Bool { scope.map(store.isImporting) ?? false }
    private var acceptsEvidence: Bool { model.remote.features.contains(.questionEvidence) }

    var body: some View {
        let question = questions[min(index, questions.count - 1)]
        let isLast = index >= questions.count - 1
        let busy = agent.answeringQuestion(suspension)
        let elicitation = suspension.mcpElicitation
        SuspensionCardFrame(badge: independent == nil ? "Answer" : "Codex question", caption: questions.count > 1 ? "\(index + 1)/\(questions.count)" : nil) {
            if let elicitation {
                VStack(alignment: .leading, spacing: 6) {
                    Label {
                        Text(verbatim: "MCP · \(elicitation.server)")
                    } icon: {
                        Image(systemName: "puzzlepiece.extension")
                    }
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    if let message = elicitation.message?.nilIfEmpty, message != question.question {
                        Text(message)
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.inkSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .accessibilityElement(children: .combine)
            }
            VStack(alignment: .leading, spacing: 6) {
                if question.header != question.question {
                    Text(question.header)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkTertiary)
                }
                Text(question.question)
                    .font(AuxFont.headline)
                    .foregroundStyle(palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                if question.multiple {
                    Text("Pick any that apply.")
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkTertiary)
                }
            }

            if let elicitation, elicitation.mode == .url, let url = elicitation.url {
                Button {
                    Haptics.open()
                    openURL(url)
                } label: {
                    Label("Open \(url.host() ?? elicitation.server)", systemImage: "arrow.up.right.square")
                        .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                        .truncationMode(.middle)
                }
                .buttonStyle(SecondaryButtonStyle(size: .compact))
                .accessibilityHint("Opens the page \(elicitation.server) needs. Answer here when you’re done.")
            }

            VStack(spacing: 6) {
                ForEach(question.options.indices, id: \.self) { index in
                    optionRow(index, in: question)
                }
                Group {
                    if question.secret {
                        SecureField("Your answer", text: typedBinding(question), prompt: palette.prompt("Your answer"))
                            .autocorrectionDisabled()
                            .textInputAutocapitalization(.never)
                    } else {
                        TextField("Something else", text: typedBinding(question), prompt: palette.prompt("Something else"), axis: .vertical)
                    }
                }
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.ink)
                    .tint(palette.ink)
                    .accessibilityLabel("Your own answer")
                    .lineLimit(1...4)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 11)
                    .background(palette.ink.opacity(palette.isDark ? 0.07 : 0.05), in: .rect(cornerRadius: 14, style: .continuous))
                    .submitLabel(isLast ? .send : .next)
                    .onSubmit { advance(isLast: isLast) }
            }
            .id(question.id)

            if acceptsEvidence || !draft.answer(question.id).files.isEmpty {
                evidenceSection(question)
            }
            if let scope, let problem = store.problems[scope] {
                Text(problem).font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
            }

            let actionPair = typeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(spacing: 8))
                : AnyLayout(HStackLayout(spacing: 8))
            actionPair {
                Button {
                    if index == 0 {
                        cancelling = true
                        if let independent { Task { await agent.dismissProviderQuestion(independent) } }
                        else { agent.cancelQuestions(suspension) }
                    } else {
                        Haptics.tick()
                        withAnimation(Motion.snappy) { move(to: index - 1) }
                        revealActions()
                    }
                } label: {
                    PendingLabel(text: index == 0 ? (independent == nil ? "Cancel" : "Dismiss") : "Back", pending: busy && cancelling)
                }
                .buttonStyle(SecondaryButtonStyle(size: .compact))
                Button {
                    advance(isLast: isLast)
                } label: {
                    PendingLabel(text: isLast ? "Submit" : "Next", pending: busy && !cancelling)
                }
                .buttonStyle(PrimaryButtonStyle(size: .compact))
                .disabled(importing || !canAnswer(question))
            }
            .disabled(busy)
            .onScrollVisibilityChange(threshold: 0.9) { actionsVisible = $0 }
        }
        .disabled(busy || scope == nil)
        .fileImporter(isPresented: $showsFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            switch result {
            case .success(let urls):
                addEvidence(urls.map { url in { try await AttachmentFile.copy(of: url, maxBytes: RemoteControl.questionEvidenceCap) } })
            case .failure(let error):
                if let scope = evidenceTarget?.scope { store.note(error.localizedDescription, scope: scope) }
            }
        }
        .photosPicker(isPresented: $showsPhotos, selection: $pickedPhotos,
                      maxSelectionCount: max(1, RemoteQuestionDrafts.maxFiles - draft.fileCount), matching: .images)
        .onChange(of: pickedPhotos) { _, photos in
            guard !photos.isEmpty else { return }
            addEvidence(photos.map { photo in { try await AttachmentFile.photo(photo, maxBytes: RemoteControl.questionEvidenceCap) } })
            pickedPhotos = []
        }
        #if DEBUG
        .task {
            if model.remote.isDemo, UserDefaults.standard.bool(forKey: "AuxQuestionEvidenceDemo"),
               let scope, let question = questions.first, store.draft(scope).fileCount == 0 {
                let file = URL.temporaryDirectory.appending(path: "\(UUID().uuidString)/sync-checkout.log")
                try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
                try? Data("Sync reproduces only on a fresh preview branch.".utf8).write(to: file)
                store.updateAnswer(question, in: scope) { $0.typed = "Use Postgres with a separate database for previews." }
                await store.importFiles([{ try AttachmentFile.attachment(for: file) }], into: question.id, scope: scope)
            }
        }
        #endif
    }

    private func evidenceSection(_ question: RemoteSuspension.Question) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(draft.answer(question.id).files) { evidence in
                HStack(spacing: 10) {
                    Label(evidence.name, systemImage: "paperclip")
                        .lineLimit(2)
                    Spacer(minLength: 0)
                    Button {
                        if let scope { store.remove(evidence.id, from: question.id, scope: scope) }
                    } label: {
                        Image(systemName: "xmark.circle")
                            .frame(minWidth: 44, minHeight: 44)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Remove \(evidence.name)")
                }
                .font(AuxFont.row)
                .foregroundStyle(palette.ink)
                .padding(.leading, 10)
                .background(palette.ink.opacity(0.05), in: .rect(cornerRadius: 12))
            }
            if acceptsEvidence {
                Menu {
                    Button("Photo Library", systemImage: "photo.on.rectangle") {
                        guard let scope else { return }
                        evidenceTarget = .init(scope: scope, question: question.id)
                        showsPhotos = true
                    }
                    Button("Choose Files", systemImage: "folder") {
                        guard let scope else { return }
                        evidenceTarget = .init(scope: scope, question: question.id)
                        showsFiles = true
                    }
                } label: {
                    if importing {
                        ProgressView("Adding Evidence…")
                    } else {
                        Label("Attach Evidence", systemImage: "paperclip")
                    }
                }
                .font(AuxFont.callout)
                .foregroundStyle(palette.ink)
                .frame(minHeight: 44, alignment: .leading)
                .disabled(importing || draft.fileCount >= RemoteQuestionDrafts.maxFiles)
            }
        }
    }

    private func addEvidence(_ sources: [@Sendable () async throws -> PendingAttachment]) {
        guard let target = evidenceTarget, scope == target.scope else { return }
        evidenceTarget = nil
        Task { await store.importFiles(sources, into: target.question, scope: target.scope) }
    }

    private func optionRow(_ index: Int, in question: RemoteSuspension.Question) -> some View {
        let option = question.options[index]
        let typedAnswer = draft.answer(question.id).hasTypedAnswer(for: question)
        let on = !typedAnswer && selection(for: question).contains(index)
        return Button {
            Haptics.tick()
            guard let scope else { return }
            var chosen = selection(for: question)
            if question.multiple {
                if let at = chosen.firstIndex(of: index) { chosen.remove(at: at) } else { chosen.append(index) }
            } else {
                chosen = [index]
            }
            withAnimation(Motion.snappy) {
                store.updateAnswer(question, in: scope) {
                    $0.typed = ""
                    $0.indices = chosen
                    $0.picks = nil
                }
            }
            if !actionsVisible { revealActions() }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Image(systemName: question.multiple ? (on ? "checkmark.square.fill" : "square") : (on ? "largecircle.fill.circle" : "circle"))
                    .font(AuxFont.headline.weight(.medium))
                    .foregroundStyle(on ? palette.ink : palette.inkTertiary)
                VStack(alignment: .leading, spacing: 3) {
                    Text(option.label)
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                    if let detail = option.detail, !detail.isEmpty {
                        Text(detail)
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkSecondary)
                    }
                }
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .padding(12)
            .background(on ? palette.ink.opacity(palette.isDark ? 0.1 : 0.07) : .clear, in: .rect(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(on ? palette.ink.opacity(0.35) : palette.hairline, lineWidth: on ? 1 : 0.5))
            .contentShape(.rect)
        }
        .buttonStyle(PressableStyle(scale: 0.98))
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    /// The desktop picks the first option until you choose.
    private func selection(for question: RemoteSuspension.Question) -> [Int] {
        draft.answer(question.id).selection(for: question)
    }

    private func typedBinding(_ question: RemoteSuspension.Question) -> Binding<String> {
        Binding(get: { draft.answer(question.id).typed }, set: { value in
            if let scope { store.updateAnswer(question, in: scope) { $0.typed = value } }
        })
    }

    private func answer(for question: RemoteSuspension.Question) -> String {
        draft.answer(question.id).response(for: question)
    }

    private func move(to index: Int) {
        if let scope { store.update(scope) { $0.index = index } }
    }

    private func canAnswer(_ question: RemoteSuspension.Question) -> Bool {
        !answer(for: question).isEmpty || (independent != nil && !draft.answer(question.id).files.isEmpty)
    }

    private func advance(isLast: Bool) {
        let question = questions[min(index, questions.count - 1)]
        guard !importing, canAnswer(question) else { return }
        if isLast {
            cancelling = false
            agent.submitQuestions(suspension)
        } else {
            Haptics.tick()
            withAnimation(Motion.snappy) { move(to: index + 1) }
            revealActions()
        }
    }
}

private struct RemoteConfirmationCard: View {
    let suspension: RemoteSuspension
    let confirmation: RemoteSuspension.Confirmation
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var tapped: Bool?

    var body: some View {
        let busy = model.agent.answeringSuspension == suspension.id
        let actionPair = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(spacing: 8))
            : AnyLayout(HStackLayout(spacing: 8))
        SuspensionCardFrame(badge: "Confirm") {
            VStack(alignment: .leading, spacing: 6) {
                Text(confirmation.title)
                    .font(AuxFont.headline)
                    .foregroundStyle(palette.ink)
                if !confirmation.message.isEmpty {
                    Text(confirmation.message)
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            if let path = confirmation.screenshotPath, let session = model.agent.remoteSession?.id {
                RemoteConfirmShot(path: path, session: session, alt: confirmation.screenshotAlt ?? "The page the agent is about to act on")
            }
            actionPair {
                Button {
                    tapped = false
                    model.agent.respond(to: suspension, with: .confirmation(confirm: false))
                } label: {
                    PendingLabel(text: confirmation.recovery ? "Continue without retrying" : "Cancel", pending: busy && tapped == false)
                }
                .buttonStyle(RemoteChoiceStyle())
                Button {
                    tapped = true
                    model.agent.respond(to: suspension, with: .confirmation(confirm: true))
                } label: {
                    PendingLabel(text: confirmation.recovery ? "Retry action" : "Confirm", pending: busy && tapped == true)
                }
                .buttonStyle(RemoteChoiceStyle(prominent: true))
            }
            .disabled(busy)
        }
    }
}

/// Private secret entry card (`request_secret` tool): sends a raw value or 1Password `op://` reference directly
/// over the sealed channel without ever storing the secret in chat history, drafts, logs, or model context.
private struct RemoteSecretRequestCard: View {
    private enum EntryMode { case value, onePassword }
    private enum Action { case send, cancel }

    let suspension: RemoteSuspension
    let secret: RemoteSuspension.SecretRequest
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var mode: EntryMode = .value
    @State private var secretValue = ""
    @State private var opReference = ""
    @State private var revealed = false
    @State private var expanded = false
    @State private var tapped: Action?
    @FocusState private var fieldFocused: Bool

    private var busy: Bool { model.agent.answeringSuspension == suspension.id }
    // Earlier Macs omit the lifetime and can have a different retention policy.
    private var hasWeekLimit: Bool { suspension.request["lifetimeSeconds"]?.double == 604_800 }
    private var canSubmit: Bool {
        switch mode {
        case .value: !secretValue.isEmpty
        case .onePassword: RemoteSuspension.SecretRequest.isValidOnePasswordReference(opReference)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 4) {
                Text(secret.label)
                    .font(AuxFont.headline)
                    .foregroundStyle(palette.ink)
                    .accessibilityAddTraits(.isHeader)
                if let description = secret.description, !description.isEmpty {
                    Text(description)
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                        .lineLimit(expanded ? nil : 2)
                }
            }
            .fixedSize(horizontal: false, vertical: true)

            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) {
                    disclosure.fixedSize(horizontal: true, vertical: false)
                    Spacer(minLength: 0)
                    switchSource.fixedSize(horizontal: true, vertical: false)
                }
                VStack(alignment: .leading, spacing: 0) {
                    disclosure
                    switchSource
                }
            }
            .font(AuxFont.meta)
            .buttonStyle(.plain)

            if expanded { details.padding(.bottom, 12) }
            entry.disabled(busy)
            actions.padding(.top, 10)
        }
        .padding(14)
        .background(palette.ink.opacity(palette.isDark ? 0.05 : 0.04), in: .rect(cornerRadius: 20, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(palette.hairline, lineWidth: 0.5))
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { revealed = false }
        }
        .onDisappear { scrub() }
    }

    private var disclosure: some View {
        Button {
            withAnimation(reduceMotion ? nil : Motion.snappy) { expanded.toggle() }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "lock")
                Text(hasWeekLimit ? "Private · Up to 7 days" : "Private to your Mac")
                Image(systemName: expanded ? "chevron.up" : "chevron.down")
                    .font(AuxFont.label)
            }
            .foregroundStyle(palette.inkSecondary)
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .accessibilityLabel(hasWeekLimit ? "Private to your Mac for up to 7 days, delivery details" : "Private to your Mac, delivery details")
        .accessibilityValue(expanded ? "Expanded" : "Collapsed")
        .accessibilityHint(expanded ? "Hides the details" : "Shows the full request and how your Mac receives the secret")
        .accessibilityIdentifier("secret.details")
    }

    @ViewBuilder private var switchSource: some View {
        if secret.supportsOnePassword {
            Button {
                Haptics.tick()
                revealed = false
                mode = mode == .value ? .onePassword : .value
            } label: {
                Text(mode == .value ? "Use 1Password" : "Enter manually")
                    .foregroundStyle(palette.ink)
                    .frame(minHeight: 44)
                    .contentShape(.rect)
            }
            .disabled(busy)
            .accessibilityIdentifier("secret.source")
        }
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(secret.delivery == .file ? "Private temporary file" : "Environment variable")
                .font(AuxFont.meta)
            Text(secret.deliveryBadge)
                .font(AuxFont.code)
                .foregroundStyle(palette.ink)
            if let format = secret.format, !format.isEmpty {
                Text("Requested format · \(format)")
            }
            Text("Aux keeps the secret out of chat history and model input.")
            if hasWeekLimit {
                Text("Access for this chat ends sooner if Aux stops running on your Mac or the account closes.")
            }
        }
        .font(AuxFont.callout)
        .foregroundStyle(palette.inkSecondary)
        .fixedSize(horizontal: false, vertical: true)
    }

    private var entry: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Group {
                    if mode == .onePassword {
                        TextField("1Password reference", text: $opReference, prompt: palette.prompt("op://vault/item/field"))
                            .keyboardType(.URL)
                            .accessibilityLabel("\(secret.label), 1Password reference")
                    } else {
                        Group {
                            if revealed {
                                TextField("Enter secret", text: $secretValue, prompt: palette.prompt("Enter secret"))
                            } else {
                                SecureField("Enter secret", text: $secretValue, prompt: palette.prompt("Enter secret"))
                            }
                        }
                        .textContentType(.password)
                        .accessibilityLabel(secret.label)
                    }
                }
                .font(AuxFont.code)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .foregroundStyle(palette.ink)
                .privacySensitive()
                .opacity(scenePhase == .active ? 1 : 0)
                .submitLabel(.send)
                .focused($fieldFocused)
                .onSubmit(submitSecret)
                .accessibilityIdentifier("secret.entry")

                if mode == .value {
                    Button {
                        Haptics.tick()
                        let keepFocus = fieldFocused
                        revealed.toggle()
                        // Swapping secure and plain fields replaces the keyboard's first responder.
                        if keepFocus { Task { fieldFocused = true } }
                    } label: {
                        Image(systemName: revealed ? "eye.slash" : "eye")
                            .font(AuxFont.row)
                            .foregroundStyle(palette.inkSecondary)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(revealed ? "Hide secret" : "Reveal secret")
                    .accessibilityIdentifier("secret.visibility")
                }
            }
            .padding(.leading, 12)
            .padding(.trailing, mode == .value ? 2 : 12)
            .frame(minHeight: 44)
            .background(palette.ink.opacity(palette.isDark ? 0.08 : 0.05), in: .rect(cornerRadius: 14, style: .continuous))
            if mode == .onePassword, !opReference.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !canSubmit {
                Text("Use a reference like op://vault/item/field.")
                    .font(AuxFont.meta)
                    .foregroundStyle(RemoteTone.error(palette.isDark))
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("secret.reference-error")
            }
        }
    }

    private var actions: some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(spacing: 8))
            : AnyLayout(HStackLayout(spacing: 8))
        return layout {
            Button {
                tapped = .cancel
                scrub()
                model.agent.respond(to: suspension, with: .secretCancel)
            } label: {
                PendingLabel(text: "Cancel", pending: busy && tapped == .cancel)
                    .frame(maxHeight: .infinity)
            }
            .buttonStyle(SecondaryButtonStyle(size: .compact))
            .accessibilityLabel("Cancel secret request")
            .accessibilityIdentifier("secret.cancel")

            Button(action: submitSecret) {
                PendingLabel(text: "Send to Mac", pending: busy && tapped == .send)
                    .frame(maxHeight: .infinity)
            }
            .buttonStyle(PrimaryButtonStyle(size: .compact))
            .disabled(!canSubmit)
            .opacity(canSubmit || (busy && tapped == .send) ? 1 : 0.55)
            .accessibilityLabel(mode == .value ? "Send secret to Mac" : "Send 1Password reference to Mac")
            .accessibilityIdentifier("secret.send")
        }
        .fixedSize(horizontal: false, vertical: true)
        .disabled(busy)
    }

    private func submitSecret() {
        guard !busy, canSubmit else { return }
        tapped = .send
        let response: RemoteSuspensionResponse = switch mode {
        case .value: .secretValue(secretValue)
        case .onePassword: .secretOnePassword(opReference.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        scrub()
        model.agent.respond(to: suspension, with: response)
    }

    private func scrub() {
        fieldFocused = false
        secretValue = ""
        opReference = ""
        revealed = false
    }
}

/// Compact monochrome PR/Issue header chip on linked coding threads; zero pixels when unlinked.
struct RemoteCodeSubjectChip: View {
    let subject: RemoteCodeSubject
    var openChanges: () -> Void
    var openURL: (URL) -> Void
    @Environment(\.palette) private var palette
    /// The icons and dot match the label's size (AuxFont.meta, 13pt on footnote) and grow with it.
    @ScaledMetric(relativeTo: .footnote) private var iconSize: CGFloat = 13
    @ScaledMetric(relativeTo: .footnote) private var dotSize: CGFloat = 7

    /// Ink while things are fine or still running, red only when checks fail; the label says which in words.
    private var statusColor: Color {
        switch subject {
        case .pull(_, _, _, let state, let checks, _, _):
            switch checks?.lowercased() {
            case "failing", "failure", "failed", "error": return RemoteTone.error(palette.isDark)
            case "pending", "running": return palette.inkSecondary
            default: return state.lowercased() == "closed" ? palette.inkTertiary : palette.ink
            }
        case .issue(_, _, _, let state):
            return state.lowercased() == "closed" ? palette.inkTertiary : palette.ink
        }
    }

    private var titleText: String {
        switch subject {
        case .pull(_, let title, _, _, _, _, _), .issue(_, let title, _, _): title
        }
    }

    var body: some View {
        HStack(spacing: 4) {
            Button {
                Haptics.tap()
                openChanges()
            } label: {
                HStack(spacing: 7) {
                    Circle()
                        .fill(statusColor)
                        .frame(width: dotSize, height: dotSize)
                    // The pull glyph is narrow and thin, so it takes the label's ink and a touch more size to read at its height.
                    Image(systemName: subject.isPullRequest ? "arrow.triangle.pull" : "exclamationmark.circle")
                        .font(.system(size: iconSize * 1.15, weight: .semibold))
                        .foregroundStyle(palette.ink)
                    Text(subject.chipLabel)
                        .font(AuxFont.meta.weight(.medium))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                        .frame(maxWidth: 220, alignment: .leading)
                }
                .padding(.leading, 14)
                .padding(.trailing, subject.url == nil ? 14 : 0)
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(subject.chipLabel), \(titleText)")
            .accessibilityHint("Opens changes and pull request controls")

            if let url = subject.url {
                Button {
                    Haptics.open()
                    openURL(url)
                } label: {
                    Image(systemName: "arrow.up.right")
                        .font(.system(size: iconSize, weight: .semibold))
                        .foregroundStyle(palette.inkSecondary)
                        .frame(width: 44, height: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open #\(subject.number) in browser")
            }
        }
        .readableGlass(palette, interactive: true, in: .capsule)
    }
}

/// Whisper-minimal 1-tap jump pill shown right after answering a suspension when other threads still wait in Needs You.
struct NextNeedsYouPill: View {
    let remaining: Int
    var action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button {
            action()
        } label: {
            HStack(spacing: 6) {
                Circle()
                    .fill(RemoteTone.attention(palette.isDark))
                    .frame(width: 6, height: 6)
                Text(remaining == 1 ? "Next waiting thread" : "Next waiting · \(remaining)")
                    .font(AuxFont.meta.weight(.medium))
                    .foregroundStyle(palette.ink)
                    .monospacedDigit()
                Image(systemName: "arrow.right")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(palette.inkSecondary)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 34)
            .readableGlass(palette, interactive: true, in: .capsule)
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.pressable)
        .accessibilityLabel("Open next waiting thread, \(remaining) waiting")
    }
}

/// The page a confirm card is about, as the Mac saw it. Tap to see it full size.
private struct RemoteConfirmShot: View {
    private static let pictureHeight: CGFloat = 320
    private static let inset: CGFloat = 6
    let path: String
    let session: String
    let alt: String
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var image: UIImage?
    @State private var failed = false
    @State private var enlarged = false
    @State private var retry = 0

    private struct LoadKey: Hashable {
        let path: String
        let session: String
        let retry: Int
    }

    var body: some View {
        Group {
            if let image {
                Button {
                    Haptics.open()
                    enlarged = true
                } label: {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: .infinity)
                        .frame(height: Self.pictureHeight)
                        .padding(Self.inset)
                        .background(palette.card, in: .rect(cornerRadius: 14, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(palette.hairline, lineWidth: 0.5))
                }
                .buttonStyle(PressableStyle(scale: 0.98))
                .accessibilityLabel(alt)
                .accessibilityHint("Shows it full size")
                .sheet(isPresented: $enlarged) {
                    RemoteImagePreviewSheet(image: image, title: "Screenshot", accessibilityLabel: alt)
                        .environment(\.palette, palette)
                }
            } else if failed {
                Button {
                    Haptics.tap()
                    retry += 1
                } label: {
                    Label("Retry Screenshot", systemImage: "arrow.clockwise")
                        .font(AuxFont.callout.weight(.medium))
                        .foregroundStyle(palette.inkSecondary)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .background(palette.ink.opacity(palette.isDark ? 0.07 : 0.05), in: .rect(cornerRadius: 14, style: .continuous))
                }
                .buttonStyle(.pressable)
                .accessibilityLabel("Retry loading the page’s screenshot")
            } else {
                LoadingSkeleton(.preview)
                    .frame(height: Self.pictureHeight + 2 * Self.inset)
                    .accessibilityLabel("Loading the page’s screenshot")
            }
        }
        .task(id: LoadKey(path: path, session: session, retry: retry)) {
            failed = false
            do {
                let loaded = UIImage(data: try await model.remote.file(path, in: session))
                try Task.checkCancellation()
                image = loaded
                failed = loaded == nil
            } catch is CancellationError {
                return
            } catch {
                failed = true
            }
        }
    }
}

/// Enlarged Space-themed image sheet with pinch-to-zoom, bounded panning, and ShareLink.
/// Keep original bytes available for the lifetime of the tile and any open share sheet.
private final class RemoteImageFile {
    private let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    let url: URL

    init(path: String) throws {
        url = folder.appending(component: (path as NSString).lastPathComponent)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
    }

    deinit { try? FileManager.default.removeItem(at: folder) }
}

private struct RemoteImagePreviewSheet: View {
    let image: UIImage
    let title: String
    let accessibilityLabel: String
    var original: RemoteImageFile?
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var zoom: CGFloat = 1
    @GestureState private var pinch: CGFloat = 1
    @State private var pan: CGSize = .zero
    @GestureState private var drag: CGSize = .zero

    var body: some View {
        NavigationStack {
            GeometryReader { geometry in
                let viewport = geometry.size
                let scale = min(4, max(1, zoom * pinch))
                let offset = RemoteLiveFullScreen.clampedPan(
                    CGSize(width: pan.width + drag.width, height: pan.height + drag.height),
                    scale: scale, viewport: viewport, picture: image.size
                )
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .scaleEffect(scale)
                    .offset(offset)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .clipped()
                    .contentShape(.rect)
                    .accessibilityLabel(accessibilityLabel)
                    .gesture(MagnifyGesture()
                        .updating($pinch) { value, state, _ in state = value.magnification }
                        .onEnded { value in
                            withAnimation(Motion.snappy) {
                                let next = min(4, max(1, zoom * value.magnification))
                                zoom = next
                                pan = next <= 1 ? .zero : RemoteLiveFullScreen.clampedPan(pan, scale: next, viewport: viewport, picture: image.size)
                            }
                        })
                    .simultaneousGesture(DragGesture(minimumDistance: 4)
                        .updating($drag) { value, state, _ in state = value.translation }
                        .onEnded { value in
                            let proposed = CGSize(width: pan.width + value.translation.width, height: pan.height + value.translation.height)
                            withAnimation(Motion.snappy) {
                                pan = RemoteLiveFullScreen.clampedPan(proposed, scale: zoom, viewport: viewport, picture: image.size)
                            }
                        }, isEnabled: zoom > 1)
                    .onTapGesture(count: 2) {
                        withAnimation(Motion.snappy) {
                            zoom = zoom > 1 ? 1 : 2
                            pan = .zero
                        }
                    }
            }
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    let preview = Image(uiImage: image)
                    if let original {
                        ShareLink(item: original.url, preview: SharePreview(title, image: preview))
                    } else {
                        ShareLink(item: preview, preview: SharePreview(title, image: preview))
                    }
                }
            }
        }
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
        .usesFullWidth()
    }
}

struct RemoteGeneratedImageScope: Hashable {
    let account: String
    let host: String
    let session: String

    @MainActor static func active(in model: AppModel) -> Self? {
        guard let account = model.remote.account, let host = model.remote.host?.id,
              let chat = model.agent.remoteSession?.id, model.agent.isViewingRemoteChat(chat, host: host) else { return nil }
        return .init(account: account, host: host, session: chat)
    }
}

struct RemoteGeneratedImageTile: View {
    let receipt: RemoteGeneratedImage
    let scope: RemoteGeneratedImageScope
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var image: UIImage?
    @State private var original: RemoteImageFile?
    private var available: Bool { receipt.inlineData != nil || model.remote.isReady }
    private var title: String {
        if receipt.path.hasPrefix("attachments/") { return (receipt.path as NSString).lastPathComponent }
        if receipt.path.hasPrefix("artifacts/aux-image-") { return "Screenshot" }
        return "Chat Image"
    }
    @State private var failed = false
    @State private var enlarged = false
    @State private var retry = 0

    private struct Load: Hashable {
        let scope: RemoteGeneratedImageScope
        let path: String
        let connected: Bool
        let retry: Int
    }

    var body: some View {
        Group {
            if let image {
                Button {
                    Haptics.open()
                    enlarged = true
                } label: {
                    previewSlot
                        .overlay { Image(uiImage: image).resizable().scaledToFit().clipShape(.rect(cornerRadius: 14)) }
                }
                .buttonStyle(PressableStyle(scale: 0.98))
                .accessibilityLabel(title)
                .accessibilityHint("Opens a larger preview")
                .sheet(isPresented: $enlarged) {
                    RemoteImagePreviewSheet(image: image, title: title, accessibilityLabel: title, original: original)
                        .environment(\.palette, palette)
                }
            } else if failed || !available {
                Button { retry += 1 } label: {
                    Label(available ? "Retry Image" : "Image on Your Mac", systemImage: "photo")
                        .font(AuxFont.callout.weight(.medium))
                        .foregroundStyle(palette.inkSecondary)
                        .frame(minHeight: 44, alignment: .leading)
                }
                .buttonStyle(.plain)
                .disabled(!available)
            } else {
                previewSlot.overlay { LoadingSkeleton(.preview) }
                    .accessibilityLabel("Loading image")
            }
        }
        .task(id: Load(scope: scope, path: receipt.path, connected: available, retry: retry)) {
            await load()
        }
    }

    private var previewSlot: some View {
        Color.clear.aspectRatio(1, contentMode: .fit)
            .frame(maxWidth: 512, maxHeight: 440)
    }

    private func load() async {
        guard image == nil, available, RemoteGeneratedImageScope.active(in: model) == scope else { return }
        failed = false
        do {
            let original = try RemoteImageFile(path: receipt.path)
            let file = original.url
            #if DEBUG
            if model.remote.isDemo, receipt.path == RemoteDemo.codexImagePath || RemoteDemo.capturePaths.contains(receipt.path) {
                try RemoteDemo.codexImagePNG.write(to: file)
            } else {
                try await read(to: file)
            }
            #else
            try await read(to: file)
            #endif
            let thumbnail = await Task.detached(priority: .utility) {
                guard let source = CGImageSourceCreateWithURL(file as CFURL, nil) else { return nil as UIImage? }
                let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                                                kCGImageSourceCreateThumbnailWithTransform: true,
                                                kCGImageSourceThumbnailMaxPixelSize: 2048]
                return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary).map { UIImage(cgImage: $0) }
            }.value
            try Task.checkCancellation()
            guard RemoteGeneratedImageScope.active(in: model) == scope else { return }
            if thumbnail != nil { self.original = original }
            image = thumbnail
            failed = thumbnail == nil
        } catch {
            if !Task.isCancelled, RemoteGeneratedImageScope.active(in: model) == scope { failed = true }
        }
    }

    private func read(to file: URL) async throws {
        if let data = receipt.inlineData {
            try await Task.detached(priority: .utility) { try data.write(to: file) }.value
            return
        }
        guard await model.remote.client.account == scope.account, RemoteGeneratedImageScope.active(in: model) == scope else {
            throw CancellationError()
        }
        let bytes = try await model.remote.client.downloadFile(receipt.path, in: scope.session, host: scope.host, to: file, maxBytes: receipt.bytes)
        if let expected = receipt.expectedBytes, bytes != expected {
            throw RemoteError(code: "BAD_ATTACHMENT", message: "The image does not match the chat’s receipt.")
        }
    }
}

// MARK: The composer's project, model and access


/// A Mac chat's title in the bar: what it's called, and where it stands on which Mac.
struct RemoteChatTitle: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.horizontalSizeClass) private var sizeClass

    var body: some View {
        label
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .frame(minHeight: 44)
            .contentShape(.capsule)
            .glassEffect(.clear, in: .capsule)
    }

    /// The title, and under it the device the chat runs on with how it stands: a spinner while it works
    /// or reconnects, a dot when it waits for you or the Mac is away.
    private var label: some View {
        let host = model.remote.host
        let waiting = model.agent.pendingSuspension != nil
        let offline = host?.state != .online
        let busy = !offline && (model.agent.isRunning && !waiting || model.agent.remoteLinkState == .connecting || model.agent.remoteLinkState == .reconnecting)
        return VStack(spacing: 1) {
            Text(model.agent.chatTitle.nilIfEmpty ?? "New chat")
                .font(AuxFont.headline)
                .foregroundStyle(palette.ink)
                .lineLimit(1)
            HStack(spacing: 5) {
                if busy {
                    RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.4)
                        .frame(width: 10, height: 10)
                } else if waiting || offline {
                    Circle()
                        .fill(waiting ? RemoteTone.attention(palette.isDark) : palette.inkTertiary)
                        .frame(width: 6, height: 6)
                }
                Text(model.agent.isSubagentChat ? "Sub-agent" : host?.name ?? "Your Mac")
                    .font(AuxFont.label)
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 6)
        .frame(maxWidth: sizeClass == .regular ? 340 : 180)
        .accessibilityElement(children: .combine)
        .accessibilityValue(accessibilityStatus)
    }

    private var accessibilityStatus: String {
        if let suspension = model.agent.pendingSuspension {
            switch suspension.kind {
            case .question: return "Needs your answer"
            case .secretRequest: return "Needs a secret privately"
            default: return "Needs your approval"
            }
        }
        if model.remote.host?.state != .online { return "Offline" }
        switch model.agent.remoteLinkState {
        case .connecting: return "Connecting"
        case .reconnecting: return "Reconnecting"
        case .idle, .live: return model.agent.isRunning ? "Working" : ""
        }
    }
}
