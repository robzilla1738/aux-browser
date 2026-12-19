import AuxAI
import AuxCore
import AuxLink
import AuxRemote
import SwiftUI

/// One message as the chat screen draws it, including the Mac agent's tool steps
/// and any approval it's waiting on.
struct DisplayMessage: Identifiable, Equatable {
    struct Step: Identifiable, Equatable {
        var id: String
        var name: String
        var summary: String
        var state: State
        /// A page the step opened, so it can be tapped.
        var url: URL?
        /// The site the step is about, for its icon.
        var site: URL?
        /// The command or path behind a Mac step, to copy.
        var detail: String?
        /// A Mac step's own tool name, before it's folded into `name` (browser_open, mac_click…).
        var tool: String?
        /// Set when the step started a sub-agent on the Mac.
        var subagent: RemoteChatItem.Subagent?
        var mcpApp: RemoteMcpAppReceipt?
        /// Live stdout/stderr or final output captured for command/CLI steps.
        var output: String?
        var outputTotalBytes: Int?
        var outputTruncated = false
        var outputDeferred = false
        enum State: Equatable { case running, ok, failed }
        /// What the model said before it reached for a tool; shown with the steps, not the answer.
        static let note = "note"

        /// Whether this step can stream live stdout/stderr via `subscribe_output` / `commandOutput`.
        var supportsLiveOutput: Bool {
            RemoteTranscript.isCommandOutputTool(tool ?? name)
        }
    }

    var id: String = UUID().uuidString
    var role: ChatRole
    var text: String
    var citations: [Citation] = []
    var steps: [Step] = []
    var approval: LinkApproval?
    var question: AgentQuestion?
    /// What a Mac chat is waiting on: an approval, questions or a final confirm.
    var suspension: RemoteSuspension?
    var isStreaming = false
    var error: String?
    /// The run used every step it had (`AgentStore.stepLimit`) and wrapped up; the chat offers Continue.
    var reachedStepLimit = false
    /// The files sent with a message to a Mac chat.
    var attachments: [RemoteAttachment] = []
    var generatedImages: [RemoteGeneratedImage] = []
    /// A settled Mac turn has more activity to read on demand.
    var historyTurnID: String?
    /// The Mac's durable transcript row ID (JSONL offset string) when known, used by `chats.fork` and `chats.rewind`.
    var remoteMessageID: String?
    /// The Mac's epoch-ms timestamp for this message when known, used by `sessions.setMessageControl`.
    var remoteTimestampMs: Int?
    /// Verify-on-Stop check evidence attached to this turn.
    var verifyEvidence: RemoteVerifyEvidence?
    /// Live or final generation telemetry (TTFT, tok/s, output tokens, cost).
    var telemetry: RemoteLiveTelemetry?
}

/// A rich `@` context item attached inside the composer (`@diff`, `@staged`, `@commits`, `@symbols`, `@console`, `@network`, `@mcp`).
struct ComposerMention: Identifiable, Equatable, Hashable, Sendable {
    enum Kind: String, CaseIterable, Identifiable, Sendable {
        case diff, staged, commits, symbols, console, network, mcp
        var id: String { rawValue }
        var token: String { "@\(rawValue)" }
        var title: String {
            switch self {
            case .diff: "Unstaged Diff"
            case .staged: "Staged Diff"
            case .commits: "Recent Commits"
            case .symbols: "Symbol"
            case .console: "Browser Console"
            case .network: "Browser Network"
            case .mcp: "MCP Resource"
            }
        }
        var symbolName: String {
            switch self {
            case .diff, .staged: "plus.forwardslash.minus"
            case .commits: "clock.arrow.circlepath"
            case .symbols: "curlybraces"
            case .console: "terminal"
            case .network: "network"
            case .mcp: "puzzlepiece.extension"
            }
        }
    }

    var id: String
    var kind: Kind
    var label: String
    var detail: String?
    var content: String

    var formattedContextBlock: String {
        let escapedLabel = label.replacingOccurrences(of: "\"", with: "'")
        return "<context kind=\"\(kind.rawValue)\" label=\"\(escapedLabel)\">\n\(content)\n</context>"
    }
}

/// An inline review comment collected from the native diff viewer and queued to insert into chat.
struct DiffLineComment: Identifiable, Equatable, Hashable, Sendable {
    var id = UUID()
    var filePath: String
    var lineLabel: String
    var snippet: String?
    var text: String

    var formattedMarkdown: String {
        let location = lineLabel.isEmpty ? "`\(filePath)`" : "`\(filePath):\(lineLabel)`"
        return "- \(location): \(text.trimmingCharacters(in: .whitespacesAndNewlines))"
    }
}

/// Something the agent needs from the user mid-task.
struct AgentQuestion: Identifiable, Equatable {
    enum Kind: String {
        /// Sign in on the page; a password manager fills it.
        case signIn = "sign_in"
        /// A code, CAPTCHA or security check on the page.
        case verify
        /// A decision only the user can make.
        case choice
        case info
    }

    var id = UUID().uuidString
    var text: String
    var kind: Kind
    var options: [String] = []
    /// Filled in once answered, so the chat keeps the exchange.
    var answer: String?

    var needsPage: Bool { kind == .signIn || kind == .verify }
}

enum AgentTarget: String, Codable, CaseIterable, Identifiable {
    case phone, mac
    var id: String { rawValue }
}

@MainActor
@Observable
final class AgentStore {
    /// Tool rounds one run takes before it stops to report: room for a long multi-site task. Reaching it says so and
    /// offers Continue, which carries on from where it stopped.
    static let stepLimit = 200

    enum RemoteLinkState { case idle, connecting, live, reconnecting }

    var chatID: String?
    var chatTitle = ""
    /// The project on this device a chat here belongs to (`LocalProject`).
    var phoneProjectID: String?
    var target: AgentTarget = .phone
    /// Set when the person picked where this chat runs, so the default doesn't move it.
    var targetIsChosen = false
    var messages: [DisplayMessage] = []
    /// Exact phone-model turns for this chat, including tool results. Display messages stay the people-facing transcript.
    @ObservationIgnored private var localTurns: [AITurn] = []
    /// Tool calls that typed into a private field; the saved chat keeps them with the value masked.
    @ObservationIgnored private var privateCalls: Set<String> = []
    var isRunning = false {
        didSet { if !isRunning { stopRequest = nil } }
    }
    private var stopRequest: UUID?
    var isStopping: Bool { stopRequest != nil }
    var attachedPage: PageContext?
    enum PageReadState { case reading, failed }
    var pageReadState: PageReadState?
    var draft = "" {
        didSet {
            guard draft != oldValue else { return }
            // Anything but the field's own words, set here on purpose (sent, rewound, quoted, another chat), takes the
            // draft back from the field.
            if let typing, typing.text != draft { self.typing = nil }
            keepDraft()
        }
    }
    /// What was sent while this device's agent was working. It goes as the next message once the reply ends.
    private(set) var queuedPrompt: String?
    /// The photos and files picked for the next message to a Mac chat.
    let attachments = RemoteAttachments()
    let promptStash = PromptStash()
    let questionDrafts = RemoteQuestionDrafts()
    private var changingSavedDraft = false
    /// Attachments can go without words, as on the desktop, but not as the answer to an open card.
    var canSendAttachmentsAlone: Bool { target == .mac && !attachments.items.isEmpty && pendingSuspension == nil }
    @ObservationIgnored private var pendingRender: Task<Void, Never>?
    /// What's typed and not sent, per chat, kept between launches. A chat with no ID yet shares one.
    @ObservationIgnored private var drafts = UserDefaults.standard.dictionary(forKey: "chat.drafts") as? [String: String] ?? [:]
    /// What the composer's field holds this moment, kept as each key lands and without redrawing anything. From the first
    /// key the field's words are the draft, until something sets the draft on purpose: showing the same chat again, as
    /// when the Mac's copy replaces this device's, keeps them.
    @ObservationIgnored private var typing: (chat: String, text: String)?
    @ObservationIgnored private var pendingDraftsSave: Task<Void, Never>?
    @ObservationIgnored private var savesDraftsOnLeaving = false
    /// The tab the phone agent is working in or just finished in, for the tab's result banner until dismissed.
    var drivingTabID: UUID?
    /// The tab currently owned by an active agent run; cleared immediately when the run ends, fails, cancels, or switches.
    private(set) var activeDrivingTabID: UUID?
    /// What the agent is doing right now, in a few words.
    var activity = ""
    var pendingQuestion: AgentQuestion? { messages.last(where: { $0.role == .assistant })?.question.flatMap { $0.answer == nil ? $0 : nil } }
    var pendingApproval: LinkApproval? { messages.last(where: { $0.role == .assistant })?.approval }
    var isDriving: Bool { activeDrivingTabID != nil && isRunning }

    /// Whether an active agent run currently owns `tabID` (governing dialog suppression and link handling).
    func isActivelyDriving(_ tabID: UUID) -> Bool { activeDrivingTabID == tabID && isRunning }

    private func releaseDriveOwnership() {
        if let id = activeDrivingTabID { app?.sessions[id]?.clearAgentDialogState() }
        if let id = drivingTabID, id != activeDrivingTabID { app?.sessions[id]?.clearAgentDialogState() }
        activeDrivingTabID = nil
    }

    /// The chat on the Mac this conversation is, once it exists there.
    private(set) var remoteSession: RemoteSession?
    private var swarmTask: Task<Void, Never>?
    var startingSwarm: Bool { swarmTask != nil }
    private var goalTask: Task<Void, Never>?
    var changingGoal: Bool { goalTask != nil }
    /// The chats a sub-agent's chat was opened from, nearest last. Back to the main chat walks up it.
    private(set) var parentTrail: [RemoteSession] = []
    private(set) var remoteLinkState: RemoteLinkState = .idle
    /// A coding CLI's retries, limits and context in the open Mac chat, as its Mac last said.
    private(set) var remoteCLIStatus: RemoteCLIStatus?
    @ObservationIgnored private var cliStatusRevision = 0
    private var providerOptionChange: ProviderDraftKey?
    var changingProviderOption: Bool { providerOptionChange != nil && providerOptionChange == providerDraftKey }
    private var providerDeliveryID: UUID?
    var sendingProviderCommand: Bool { providerDeliveryID != nil }

    var activeProviderRuntime: RemoteProviderRuntime? {
        guard let remote = app?.remote, remote.isReady, remote.features.contains(.acpThreadControls),
              remoteLinkState == .live || remote.isDemo, providerDraftKey != nil,
              let runtime = remoteCLIStatus?.runtime, runtime.matches(remoteSession?.model) else { return nil }
        return runtime
    }
    /// The open Mac chat's sub-agents as their own chats stand: status, model and what each said last.
    private(set) var subagentPreviews: [String: RemoteSession] = [:]
    @ObservationIgnored private var childrenByCallID: [String: RemoteSession] = [:]
    @ObservationIgnored private var subagentRefresh: UUID?
    var subagentSteps: [DisplayMessage.Step] {
        let steps = messages.flatMap(\.steps).filter { $0.subagent != nil }
        let attached = Set(steps.compactMap { $0.subagent?.sessionID })
        let tracked = remoteSession?.subagents.filter { !attached.contains($0.id) } ?? []
        return steps + tracked.map {
            DisplayMessage.Step(id: $0.id, name: "manage_agents", summary: $0.description, state: $0.isRunning ? .running : .ok,
                                subagent: .init(description: $0.description, sessionID: $0.id, model: $0.model,
                                                startedAt: $0.startedAt, latestAction: $0.latestAction, steps: $0.steps))
        }
    }
    /// Services known from the selected Mac's sealed response for this chat.
    private(set) var developmentPreviews: [RemoteDevelopmentPreview] = []
    private(set) var pairedDevelopmentPreviews: [RemotePairedDevelopmentPreview] = []
    /// The dev servers the open Mac chat's agent started that still run, each with its Stop where the Mac offers one.
    private(set) var devServers: [RemoteDevServer] = []
    var chatDevServers: [RemoteDevServer] { target == .mac && usesRemote ? devServers : [] }
    private(set) var stoppingDevServers: Set<String> = []
    /// Linked PR/Issue and stacked-branch metadata for coding threads (nil when unlinked).
    private(set) var codeSubject: RemoteCodeSubject?
    private(set) var codeStack: RemoteStackStatus?
    /// Verify-on-Stop toggle state for the open Mac chat (nil when unsupported or unloaded).
    private(set) var verifyOnStop: RemoteVerifyOnStopConfig?
    private(set) var changingVerifyOnStop = false
    /// Structured context breakdown (`sessions.contextUsage`) for the open Mac chat (works for API & CLI chats; nil on older Macs).
    private(set) var contextUsage: RemoteContextUsage?
    private(set) var loadingContextUsage = false
    /// Per-chat MCP server toggle list (`mcp.chatServers`) for the open Mac chat (nil on older Macs or when none configured).
    private(set) var chatMcpServers: RemoteChatMcpServers?
    private(set) var changingMcpServers = false
    /// Active Mixture-of-Agents (`/moa`) synthesis call in flight.
    private(set) var runningMoa = false
    /// Custom slash commands (`projects.listAgentFiles`) and MCP prompts/resources for the composer.
    private(set) var agentCommands: [RemoteAgentCommand] = []
    private(set) var mcpPrompts: [RemoteMcpPrompt] = []
    private(set) var mcpResources: [RemoteMcpResource] = []
    /// Rich `@` context mentions attached to the next Mac message (cleared on send or chat switch).
    var attachedMentions: [ComposerMention] = []
    private(set) var loadingMentionKind: ComposerMention.Kind?
    /// Tool call IDs whose live stdout/stderr output panel is currently expanded on screen.
    @ObservationIgnored private var subscribedOutputToolIDs: Set<String> = []
    /// Interactive Canvas artifacts attached to the open Mac chat (`canvas.list` + `session:canvas-updated`).
    private(set) var canvasArtifacts: [RemoteCanvasArtifactSummary] = []
    private(set) var lastCanvasUpdate: RemoteCanvasUpdatedEvent?
    /// Per-message context controls (`pinned` / `excluded`) persisted on the Mac chat.
    private(set) var messageControls: RemoteMessageControls = .empty
    private(set) var changingMessageControl: Set<String> = []
    /// Workspace custom tools (`.aux/tools/`, `.opencode/tools/`, global) and trust state (`code.customTools`).
    private(set) var customTools: RemoteCustomToolsResult?
    private(set) var changingCustomToolsTrust = false
    /// Eligibility preview for compiling the settled Mac chat into a $0 Fast Action.
    private(set) var playbookCompilePreview: RemotePlaybookCompilePreview?
    /// True right after answering a suspension so the chat can offer a 1-tap jump to the next waiting thread.
    private(set) var justAnsweredNeedsYou = false
    var activePairedPreview: PairedPreviewPresentation?
    private let previewPreferences = RemotePreviewPreferences()
    private var changingPreviewAlerts = Set<RemotePreviewPreferences.Key>()
    @ObservationIgnored private var previewTabs: [RemotePreviewPreferences.Key: UUID] = [:]

    /// A response belongs to the exact card, even if another chat opens before the Mac replies.
    private struct SuspensionAction: Hashable {
        let host: String
        let session: String
        let suspension: String
    }
    private var suspensionActions: Set<SuspensionAction> = []
    var answeringSuspension: String? {
        guard let suspension = pendingSuspension, let action = suspensionAction(for: suspension),
              suspensionActions.contains(action) else { return nil }
        return suspension.id
    }
    private var providerQuestionActions: Set<RemoteQuestionDrafts.Scope> = []
    @ObservationIgnored private var providerQuestionRevision = 0
    var activeProviderQuestions: [RemoteProviderQuestion] {
        guard let remote = app?.remote, remote.features.contains(.codexAsyncQuestions),
              let host = remote.host?.id, let session = remoteSession, isViewingRemoteChat(session.id, host: host) else { return [] }
        return session.providerQuestions.filter { $0.status.isOpen }
    }

    /// What the Mac holds to send into the open chat, as the desktop lists it over its composer. One sent from here
    /// already shows as its own bubble.
    var macHeldMessages: [RemoteHeldMessage] {
        guard target == .mac, let session = remoteSession else { return [] }
        let sent = Set(transcript.localPromptTexts + pendingOutbox.map(\.text))
        return session.heldMessages.filter { !sent.contains($0.text) }
    }

    /// The open chat's record as the Mac's feed brought it, in place of asking the Mac: what it holds to send into the
    /// chat, its title, questions and sub-agents, and its status once the record is newer than what the chat shows, so
    /// the composer never stays stuck thinking work is running and an approval shows the moment it's asked.
    func remoteRecordArrived(_ record: RemoteSession, host: String) {
        guard goneRemoteChat != record.id, isViewingRemoteChat(record.id, host: host), let before = remoteSession else { return }
        // The whole record, held messages included; the sample Mac has no account, so no question drafts to clear.
        var next = app?.remote.account.map { reconcileProviderQuestions(record, account: $0, host: host, revision: providerQuestionRevision) } ?? record
        next.status = before.status
        next.suspension = before.suspension
        next.updatedAt = before.updatedAt
        remoteSession = next
        if record.title != nil { chatTitle = next.displayTitle }
        defer { if remoteSession != before { renderRemoteSoon() } }
        let newer = record.updatedAt.map { updated in before.updatedAt.map { updated >= $0 } ?? true } ?? false
        if !startingRemote, record.needsYou, newer, !before.needsYou || before.suspension?.id != record.suspension?.id {
            remoteSession?.status = record.status
            remoteSession?.suspension = record.suspension
            remoteSession?.updatedAt = record.updatedAt
            if let latest = remoteSession { announceSuspension(latest) }
            return
        }
        // Answered somewhere else and back at work: the card goes.
        if !startingRemote, before.needsYou, !record.needsYou, !record.status.isSettled, newer {
            remoteSession?.status = record.status
            remoteSession?.suspension = record.suspension
            remoteSession?.updatedAt = record.updatedAt
            return
        }
        if !startingRemote, record.status.isSettled {
            let previousUpdated = remoteSession?.updatedAt
            if !transcript.isRunning {
                let fresh = previousUpdated.map { prev in record.updatedAt.map { $0 >= prev } ?? true } ?? true
                if fresh,
                   remoteSession?.status != record.status || remoteSession?.suspension != record.suspension || remoteSession?.updatedAt != record.updatedAt {
                    remoteSession?.status = record.status
                    remoteSession?.suspension = record.suspension
                    if let updatedAt = record.updatedAt { remoteSession?.updatedAt = updatedAt }
                    renderRemote()
                }
                app?.remote.outbox.chatSettled(record.id, host: host, account: app?.remote.account)
            } else if RemoteTranscript.shouldSettleRunning(
                previousStatus: before.status,
                previousUpdatedAt: previousUpdated,
                recordUpdatedAt: record.updatedAt,
                workingSince: transcript.workingSince
            ) {
                remoteSession?.status = record.status
                remoteSession?.suspension = record.suspension
                if let updatedAt = record.updatedAt { remoteSession?.updatedAt = updatedAt }
                transcript.setRunning(false)
                renderRemote()
                app?.remote.outbox.chatSettled(record.id, host: host, account: app?.remote.account)
                Task { await self.runEnded() }
            }
        }
    }

    /// A sub-agent's chat as the Mac's feed brought it: the chat that started it shows how it's going.
    func remoteChildArrived(_ child: RemoteSession, host: String) {
        guard let parent = remoteSession?.id, child.parentID == parent, isViewingRemoteChat(parent, host: host) else { return }
        if let call = child.triggerToolCallID { childrenByCallID[call] = child }
        app?.remote.retainActivityChild(child, on: host)
        guard subagentPreviews[child.id] != child else { return }
        subagentPreviews[child.id] = child
        renderRemoteSoon()
    }

    /// The open Mac chat was permanently deleted on the Mac: clear cached history so it cannot linger or resurface.
    func remoteChatDeleted(_ id: String, host: String) {
        guard isViewingRemoteChat(id, host: host) else { return }
        goneRemoteChat = id
        // The record also drives approval cards, working indicators and held messages.
        // Clear those without discarding the user's unsent local draft.
        remoteSession?.status = .idle
        remoteSession?.suspension = nil
        remoteSession?.providerQuestions = []
        remoteSession?.heldMessages = []
        remoteSession?.needsYouReason = nil
        providerQuestionRevision += 1
        startingRemote = false
        currentHistoryRequest = nil
        openingRemoteChat = nil
        detachRemote()
        remoteHistory = RemoteHistoryWindow()
        seededRemoteHistory = []
        stagedRewind = nil
        transcript.load([], running: false)
        transcript.fail(Self.chatGone)
        renderRemote()
        remoteLinkState = .idle
    }

    /// The Mac chat's open approval, questions or confirm.
    var pendingSuspension: RemoteSuspension? {
        remoteSession?.needsYou == true ? remoteSession?.suspension : nil
    }
    /// Who answers in a Mac chat: the agent CLI it runs, like Claude Code, else the Mac's own agent.
    var remoteAgentName: String {
        if let provider = remoteAgentCLI { return app?.remote.providerDisplayName(provider) ?? RemoteProviders.name(for: provider) }
        return "Aux"
    }
    /// The agent CLI a Mac chat runs, like `claude-code`, when it isn't the Mac's own agent.
    var remoteAgentCLI: String? {
        guard let provider = remoteComposerSelection()?.provider, RemoteProviders.isAgentCLI(provider) else { return nil }
        return provider
    }

    @ObservationIgnored private weak var app: AppModel?
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var titleTask: Task<Void, Never>?
    @ObservationIgnored private var pageReadTask: Task<Void, Never>?
    @ObservationIgnored private var sharedCaption: String?
    @ObservationIgnored private var macTurn: (chatID: String, turnID: String)?
    @ObservationIgnored private var approvalWaiter: (id: String, resume: CheckedContinuation<Bool, Never>)?
    @ObservationIgnored private var questionWaiter: CheckedContinuation<String?, Never>?
    @ObservationIgnored private var doneWaiters: [CheckedContinuation<Void, Never>] = []
    /// Keeps a phone task going after the user locks the phone or leaves Aux.
    @ObservationIgnored private var background: BackgroundRun?
    @ObservationIgnored private var transcript = RemoteTranscript()
    private(set) var remoteWorkingSince: Date?
    private(set) var localWorkingSince: Date?
    private(set) var localStopped = false
    @ObservationIgnored private var phoneRunToken: UInt64 = 0
    @ObservationIgnored private var macLinkRunToken: UInt64 = 0
    private(set) var stagedRewind: RemoteRewindBoundary?
    private(set) var mutatingRemoteChat = false
    @ObservationIgnored private var shownRemoteHistory: [DisplayMessage] = []
    @ObservationIgnored private var seededRemoteHistory: [DisplayMessage] = []
    @ObservationIgnored private var lastSentAttachedPage: PageContext?
    @ObservationIgnored private var readsLegacyHistory = false
    private var remoteHistory = RemoteHistoryWindow() { didSet { projectRemoteHistory() } }
    private var loadingActivities: Set<String> = []
    private(set) var loadingEarlierHistory = false
    var hasEarlierRemoteHistory: Bool { remoteHistory.olderCursor != nil }
    @ObservationIgnored private var currentHistoryRequest: UUID?
    /// The chat being opened, until the Mac's copy of it is in: its socket may say it's idle before then, which isn't a
    /// run ending.
    private var openingRemoteChat: String?
    var openingTranscript: Bool { openingRemoteChat != nil && openingRemoteChat == chatID }
    /// The last approval or question announced, so the feed and the run's end don't both announce it.
    @ObservationIgnored private var announcedSuspension: String?

    @ObservationIgnored private var socket: RemoteChatSocket?
    @ObservationIgnored private var socketReady = false
    @ObservationIgnored private var lastSocketFrameAt: ContinuousClock.Instant?
    @ObservationIgnored private var readyWaiters: [UUID: CheckedContinuation<Bool, Never>] = [:]
    /// The open Mac chat the Mac said it no longer has: nothing more is sent to it.
    @ObservationIgnored private var goneRemoteChat: String?
    private static let chatGone = "That chat isn't on your Mac anymore."
    @ObservationIgnored private var remoteTasks: [Task<Void, Never>] = []
    /// Set when the person sends, so the chat lifts their message to the top; opening a chat doesn't.
    var pendingSend: UUID?
    /// Set while `sessions.createAndPrompt` is out, before the Mac has the chat.
    @ObservationIgnored private var startingRemote = false
    /// A new outbox chat has a fixed Mac chat ID before the Mac is reachable.
    private var outboxSession: String?
    private var remoteHostID: String?
    private(set) var changingRemotePlan = false

    var pendingOutbox: [OutboxPrompt] {
        guard let remote = app?.remote, let host = remoteHostID,
              let session = remoteSession?.id ?? outboxSession else { return [] }
        return remote.outbox.forAccount(remote.account).filter { $0.host == host && $0.session == session }
    }

    var outboxWaitingForMac: Bool {
        guard let remote = app?.remote, remote.host != nil, !remote.isDemo else { return false }
        return !remote.isReady || remoteLinkState == .reconnecting
    }

    enum OutboxBanner: Equatable {
        case failed(Int)
        case queued(Int)
    }

    /// Only show a queue or error banner when prompts are actually waiting or failed — never flash "Queued" while a
    /// normal message is actively sending to an online, idle Mac.
    var outboxBanner: OutboxBanner? {
        let pending = pendingOutbox
        guard !pending.isEmpty, let remote = app?.remote else { return nil }
        let failed = pending.filter { $0.problem != nil }.count
        if failed > 0 { return .failed(failed) }
        let waiting = outboxWaitingForMac || !remote.isReady || remote.isDemo || pending.count > 1
            || pending.contains { remote.outbox.isDeferred($0.id) }
        return waiting ? .queued(pending.count) : nil
    }

    func attach(to app: AppModel) { self.app = app }

    /// Mac chats go through Remote Control once the phone is signed in to the Aux account or paired with a Mac on its
    /// own; the old Aux Link path stays for a Mac that speaks it.
    var usesRemote: Bool { app?.remote.reachesMacs == true }

    var canUseMac: Bool { app?.remote.isReady == true || app?.link.state == .connected }

    /// A message typed while a chat runs joins a Mac run or queues cleanly on this device.
    var canSteer: Bool { target == .phone || !usesRemote || remoteSession != nil }

    /// Takes back what's waiting to go next into the composer without losing any unsent draft.
    func unqueuePrompt() {
        guard let queued = queuedPrompt else { return }
        queuedPrompt = nil
        if draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            draft = queued
        } else {
            draft = "\(queued)\n\(draft)"
        }
    }

    #if DEBUG
    func queuePromptForTesting(_ text: String) { queuedPrompt = text }
    #endif

    /// The phone is an extension of the Mac: when the Mac is connected its agent answers,
    /// unless the user turned that off and has a model on the phone.
    var routesToMac: Bool {
        guard let app, canUseMac else { return false }
        return app.settings.preferMac || effectiveModel == nil
    }

    /// Page summaries go to the Mac only over Aux Link; through Remote Control each would leave a chat
    /// in the Mac's list.
    var summarizesOnMac: Bool { routesToMac && app?.link.state == .connected }

    /// Browse for me goes out through the Mac's browser and agent.
    var browsesOnMac: Bool {
        guard let app, canUseMac, app.link.canBrowseOnMac else { return false }
        return app.settings.browseOnMac || effectiveModel == nil
    }

    /// Whether a task like "add this to my cart" can be done: the Mac's agent, or a phone model that
    /// can use tools. With no model at all the agent still runs, to say how to add one.
    var canDoTasks: Bool {
        routesToMac || effectiveModel?.provider != .onDevice
    }

    var effectiveModel: AIModelChoice? {
        guard let app else { return nil }
        if let chosen = app.settings.model, app.ai.isConfigured(chosen.provider) {
            return chosen
        }
        guard let provider = app.ai.configuredProviders().first else { return nil }
        return AIModelChoice(provider: provider, modelID: AIService.defaultModel(for: provider))
    }

    /// The optional faster model for in-between steps, when it's set, usable and not the main model.
    var stepModel: AIModelChoice? {
        guard let app, let step = app.settings.stepModel, step.provider != .onDevice,
              app.ai.isConfigured(step.provider), step != effectiveModel
        else { return nil }
        return step
    }

    /// The account's chosen Mac changed: a chat on the old one can't follow it there, so it closes, and anything
    /// showing it goes back to the new Mac's chats.
    func macChanged() {
        guard target == .mac, remoteSession != nil || startingRemote || outboxSession != nil else { return }
        newChat(target: .mac)
        app?.chatRoute = nil
        if case .agent = app?.sheet { app?.sheet = nil }
    }

    private struct ProviderDraftKey: Codable, Hashable {
        let account: String
        let host: String
        let chat: String
    }

    private struct ProviderDraft: Codable {
        struct Admission: Codable {
            let id: String
            let created: Date
            let text: String
            let files: [String]
        }

        let invocations: [RemoteProviderInvocation]
        var admission: Admission?
    }

    @ObservationIgnored private var providerDrafts: [ProviderDraftKey: ProviderDraft] = {
        guard let data = UserDefaults.standard.data(forKey: "chat.providerDrafts") else { return [:] }
        return (try? JSONDecoder().decode([ProviderDraftKey: ProviderDraft].self, from: data)) ?? [:]
    }()

    private var providerDraftKey: ProviderDraftKey? {
        guard let remote = app?.remote, let account = remote.account, let host = remote.host?.id,
              let chat = remoteSession?.id, isViewingRemoteChat(chat, host: host) else { return nil }
        return .init(account: account, host: host, chat: chat)
    }

    var selectedProviderCommands: [RemoteProviderInvocation] {
        guard let key = providerDraftKey else { return [] }
        return (providerDrafts[key]?.invocations ?? []).filter { $0.isPresent(in: draft) }
    }

    func selectProviderCommand(_ invocation: RemoteProviderInvocation) {
        guard activeProviderRuntime?.admit(invocation) == true, invocation.isPresent(in: draft) else { return }
        let previous = selectedProviderCommands.filter { $0.token != invocation.token }
        setProviderDraft(previous + [invocation])
    }

    private func setProviderDraft(_ invocations: [RemoteProviderInvocation]) {
        guard let key = providerDraftKey, providerDrafts[key]?.invocations != invocations else { return }
        providerDrafts[key] = invocations.isEmpty ? nil : ProviderDraft(invocations: invocations)
        keepProviderDrafts()
    }

    private func keepProviderDrafts() {
        if let data = try? JSONEncoder().encode(providerDrafts) {
            UserDefaults.standard.set(data, forKey: "chat.providerDrafts")
        }
    }

    private var draftKey: String { chatID ?? "new" }

    private func keepDraft() {
        let text = typing.flatMap { $0.chat == draftKey ? $0.text : nil } ?? draft
        drafts[draftKey] = text.isEmpty ? nil : text
        saveDraftsSoon()
        if let key = providerDraftKey, providerDrafts[key] != nil { setProviderDraft(selectedProviderCommands) }
    }

    /// The chat on screen changed: its own unsent words come back.
    private func showDraft() {
        if let typing, typing.chat == draftKey {
            draft = typing.text
        } else {
            typing = nil
            draft = drafts[draftKey] ?? ""
        }
    }

    /// The composer's field took a key: its words are kept at once, and win over the chat being shown again.
    func noteTyped(_ text: String) {
        typing = (draftKey, text)
        drafts[draftKey] = text.isEmpty ? nil : text
        saveDraftsSoon()
    }

    /// The composer's field catching the draft up with its words. Its keys reach `noteTyped` as they land and its saves
    /// come after, so a save can be a key behind the field: the newest key wins, and the save never takes the draft back
    /// from the field, as setting `draft` on purpose would.
    func fieldSaved(_ text: String) {
        if let typing, typing.chat == draftKey { draft = typing.text } else { draft = text }
    }

    /// The draft as the composer's field should show it: the words being typed in this chat, or the draft.
    var currentDraft: String {
        let shown = draft
        guard let typing, typing.chat == draftKey else { return shown }
        return typing.text
    }

    /// A new chat just got its ID: what's been typed since goes with it.
    private func rekeyDraft() {
        if typing?.chat == "new" { typing?.chat = draftKey }
        drafts["new"] = nil
        keepDraft()
    }

    func deleteLocalDraft(for id: String) {
        drafts[id] = nil
        saveDrafts()
    }

    /// A keystroke keeps the draft in memory at once and on disk at most half a second later, so typing never waits
    /// on a write; the app leaving the screen writes whatever is still waiting straight away.
    private func saveDraftsSoon() {
        if !savesDraftsOnLeaving {
            savesDraftsOnLeaving = true
            NotificationCenter.default.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.saveDrafts() }
            }
        }
        guard pendingDraftsSave == nil else { return }
        pendingDraftsSave = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(500))
            guard !Task.isCancelled else { return }
            self?.saveDrafts()
        }
    }

    private func saveDrafts() {
        pendingDraftsSave?.cancel()
        pendingDraftsSave = nil
        UserDefaults.standard.set(drafts, forKey: "chat.drafts")
    }

    var promptScope: SavedPrompt.Scope? {
        guard let app else { return nil }
        if target == .phone {
            return .phone(chat: chatID, space: chatID == nil ? app.activeSpace.id : nil)
        }
        let remote = app.remote
        guard let account = remote.account, let host = remote.host?.id else { return nil }
        if let chat = remoteSession?.id {
            guard isViewingRemoteChat(chat, host: host) else { return nil }
            return .mac(account: account, host: host, chat: chat, project: nil)
        }
        return .mac(account: account, host: host, chat: nil, project: remote.newChat.projectID)
    }

    private var draftForStash: PromptStash.Draft {
        .init(text: draft, page: attachedPage, files: attachments.items, providerInvocations: selectedProviderCommands)
    }

    private var stashEditorIsReady: Bool {
        promptScope != nil && attachments.isReady && pageReadState != .reading && app?.voice.isActive != true
            && !startingRemote && !sendingProviderCommand
    }

    var canModifyStashedDraft: Bool { stashEditorIsReady && !changingSavedDraft }
    var canStashDraft: Bool { canModifyStashedDraft && !draftForStash.isEmpty }

    func stashDraft() async throws {
        guard canStashDraft, let scope = promptScope else {
            throw RemoteError(code: "DRAFT_UNAVAILABLE", message: "Wait for the composer to be ready and try again.")
        }
        let original = draftForStash
        changingSavedDraft = true
        defer { changingSavedDraft = false }
        try await promptStash.save(original, in: scope)
        // It is safe to keep the saved copy if the person edited or changed chats during the file copy.
        if promptScope == scope, stashEditorIsReady, original == draftForStash { discardDraftForStash() }
    }

    func restoreStashedDraft(_ id: UUID, in scope: SavedPrompt.Scope) async throws {
        guard promptScope == scope else {
            throw RemoteError(code: "DRAFT_SCOPE_CHANGED", message: "Open the chat this prompt belongs to and try again.")
        }
        guard canModifyStashedDraft else {
            throw RemoteError(code: "DRAFT_UNAVAILABLE", message: "Wait for the composer to be ready and try again.")
        }
        let original = draftForStash
        changingSavedDraft = true
        defer { changingSavedDraft = false }
        let restored = try await promptStash.restore(id, in: scope)
        do {
            try checkDraftRestore(expected: original, in: scope)
            if !original.isEmpty { try await promptStash.save(original, in: scope) }
            try checkDraftRestore(expected: original, in: scope)
        } catch {
            restored.draft.files.forEach(AttachmentFile.discard)
            throw error
        }
        cancelPageRead()
        sharedCaption = nil
        draft = restored.draft.text
        setProviderDraft(restored.draft.providerInvocations)
        attachedPage = restored.draft.page
        attachments.restore(restored.draft.files, missing: restored.missing)
    }

    private func checkDraftRestore(expected: PromptStash.Draft, in scope: SavedPrompt.Scope) throws {
        try Task.checkCancellation()
        guard promptScope == scope, stashEditorIsReady, draftForStash == expected else {
            throw RemoteError(code: "DRAFT_CHANGED", message: "The composer changed while restoring. Try again.")
        }
    }

    private func discardDraftForStash() {
        cancelPageRead()
        sharedCaption = nil
        draft = ""
        attachedPage = nil
        attachments.clear()
    }

    /// Starts over. Pass a target to pin where the chat runs; otherwise it follows the default.
    func newChat(page: PageContext? = nil, target chosen: AgentTarget? = nil) {
        parentTrail = []
        cancel()
        leaveRemote()
        localStopped = false
        localWorkingSince = nil
        releaseDriveOwnership()
        drivingTabID = nil
        chatID = nil
        phoneProjectID = nil
        showDraft()
        chatTitle = ""
        messages = []
        localTurns = []
        privateCalls = []
        attachedPage = page
        sharedCaption = nil
        targetIsChosen = chosen != nil
        target = chosen ?? (routesToMac ? .mac : .phone)
    }

    func openLocal(_ chat: LocalChat) {
        cancel()
        leaveRemote()
        localStopped = false
        localWorkingSince = nil
        target = .phone
        targetIsChosen = true
        chatID = chat.id
        phoneProjectID = chat.projectID
        showDraft()
        chatTitle = chat.title
        attachedPage = nil
        localTurns = chat.agentTurns ?? []
        privateCalls = []
        messages = chat.messages.map { DisplayMessage(id: $0.id, role: $0.role, text: $0.text, citations: $0.citations) }
    }

    func openMac(_ chat: LinkChat) async {
        cancel()
        leaveRemote()
        localStopped = false
        localWorkingSince = nil
        target = .mac
        targetIsChosen = true
        chatID = chat.id
        showDraft()
        chatTitle = chat.title
        attachedPage = nil
        messages = []
        guard let app else { return }
        do {
            let history = try await app.link.chatMessages(chatID: chat.id)
            messages = history.map { DisplayMessage(id: $0.id, role: $0.role, text: $0.text, citations: $0.citations) }
        } catch {
            messages = [DisplayMessage(role: .assistant, text: "", error: error.localizedDescription)]
        }
    }

    func send(_ raw: String? = nil, followUp: ChatFollowUp = .steer) {
        guard pageReadState != .reading else { return }
        // What's sent is what the field holds: its last keys can still be on their way to `draft`.
        if raw == nil { draft = currentDraft }
        let text = (raw ?? draft).trimmingCharacters(in: .whitespacesAndNewlines)
        let clearsDraft = raw == nil
        if pendingQuestion != nil, !text.isEmpty {
            if clearsDraft { draft = "" }
            answer(text)
            return
        }
        if target == .mac, usesRemote {
            // An answer to the open card is on its way: what's typed waits in the composer until it lands.
            guard !text.isEmpty || canSendAttachmentsAlone, answeringSuspension == nil, attachments.isReady,
                  !sendingProviderCommand, !changingRemotePlan, !changingGoal, !startingSwarm, !runningMoa else { return }
            let invocations = clearsDraft ? selectedProviderCommands : []
            if clearsDraft, invocations.isEmpty, pendingSuspension == nil,
               let moaPrompt = Self.moaPrompt(from: text) {
                runMoa(moaPrompt, draft: draft)
                return
            }
            if clearsDraft, invocations.isEmpty, pendingSuspension == nil,
               app?.remote.features.contains(.chatGoals) == true, let goal = RemoteGoalCommand(draft: text) {
                controlGoal(goal, fromDraft: draft)
                return
            }
            if invocations.isEmpty {
                let exactAnswer = pendingSuspension?.questions.count == 1 ? (raw ?? draft) : text
                sendRemote(exactAnswer, clearDraft: clearsDraft, followUp: followUp)
            }
            else { sendProviderCommands(text, invocations: invocations) }
            return
        }
        guard !text.isEmpty else { return }
        if isRunning && task != nil {
            if clearsDraft { draft = "" }
            Haptics.tap()
            queuedPrompt = queuedPrompt.map { "\($0)\n\(text)" } ?? text
            return
        }
        if isRunning && task == nil {
            isRunning = false
            localWorkingSince = nil
        }
        if clearsDraft { draft = "" }
        Haptics.tap()
        pendingSend = UUID()
        localStopped = false
        localWorkingSince = .now
        let firstTitlePrompt = chatTitle.isEmpty && messages.isEmpty ? text : nil
        messages.append(DisplayMessage(role: .user, text: text))
        if chatTitle.isEmpty { chatTitle = AuxPrompts.chatTitle(for: text) }
        messages.append(DisplayMessage(role: .assistant, text: "", isStreaming: true))
        isRunning = true
        // Every phone turn, not just tasks: research and long answers should keep going after the
        // user switches apps, and iOS cuts the network of a suspended app. Mac chats run on the Mac.
        if target == .phone { keepGoingInBackground() }
        Task { await Notifier.shared.requestIfNeeded() }
        switch target {
        case .phone:
            runOnPhone(firstTitlePrompt: firstTitlePrompt)
        case .mac:
            runOnMac(text)
        }
    }

    /// Returns once the current reply or task has finished.
    func untilDone() async {
        guard isRunning else { return }
        await withCheckedContinuation { doneWaiters.append($0) }
    }

    /// The stop button: ends the run, on the Mac too when the chat lives there.
    func stop() {
        if attachments.isSending { return takeBackSend() }
        guard target == .mac, usesRemote, remoteSession != nil else { return cancel() }
        stopRemote()
    }

    /// Lets go of the current work. A Mac chat keeps running on the Mac; this only stops following it.
    func cancel() {
        let wasLocalRunning = isRunning && (target == .phone || !usesRemote)
        let wasPhoneRunning = isRunning && target == .phone
        phoneRunToken &+= 1
        macLinkRunToken &+= 1
        if wasLocalRunning { localStopped = true }
        titleTask?.cancel()
        titleTask = nil
        unqueuePrompt()
        detachRemote()
        cancelPageRead()
        approvalWaiter?.resume.resume(returning: false)
        approvalWaiter = nil
        questionWaiter?.resume(returning: nil)
        questionWaiter = nil
        updateLast { message in
            message.approval = nil
            if message.question?.answer == nil { message.question = nil }
        }
        task?.cancel()
        task = nil
        if let turn = macTurn, let app {
            Task { try? await app.link.cancelTurn(chatID: turn.chatID, turnID: turn.turnID) }
        }
        macTurn = nil
        if wasPhoneRunning { localTurns = Self.settledLocalTurns(localTurns) }
        finishStreaming()
        if wasPhoneRunning { saveLocal() }
    }

    func cancelPageRead() {
        pageReadTask?.cancel()
        pageReadTask = nil
        pageReadState = nil
    }

    func readSharedPage(at url: URL, prompt: String?, sharedText: String? = nil) {
        pageReadTask?.cancel()
        sharedCaption = sharedText ?? sharedCaption
        pageReadState = .reading
        pageReadTask = Task {
            var page: PageContext?
            if let session = app?.sessions.values.first(where: { !$0.isPrivate && $0.url.map { AppModel.samePage($0, url) } == true }) {
                page = await session.pageContext()
                if page?.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false { page = nil }
            }
            if page == nil {
                let reader = HeadlessReader(siteSettings: { [weak app] host in app?.siteSettings(for: host) ?? SiteSettings() })
                page = await reader.page(of: url)
            }
            guard !Task.isCancelled, attachedPage?.url == url else { return }
            guard var page else {
                pageReadState = .failed
                return
            }
            if let caption = sharedCaption, !caption.isEmpty {
                page.text = "Text included with the shared link (not independently verified):\n\(caption)\n\nPage contents:\n\(page.text)"
            }
            attachedPage = page
            pageReadState = nil
            if let prompt, draft == prompt, messages.isEmpty {
                if let app { await app.settleMacLink() }
                guard !Task.isCancelled, messages.isEmpty, draft == prompt else { return }
                send(prompt)
            }
        }
    }

    func respond(to approval: LinkApproval, allow: Bool) {
        guard let app else { return }
        allow ? Haptics.success() : Haptics.close()
        updateLast { $0.approval = nil }
        if let waiter = approvalWaiter, waiter.id == approval.id {
            approvalWaiter = nil
            waiter.resume.resume(returning: allow)
            return
        }
        Task {
            do { try await app.link.respond(toApproval: approval.id, allow: allow) }
            catch { updateLast { $0.error = error.localizedDescription } }
        }
    }

    /// Answers the agent's open question; an empty answer means "done, carry on".
    func answer(_ text: String) {
        guard let waiter = questionWaiter else { return }
        Haptics.success()
        questionWaiter = nil
        updateLast { $0.question?.answer = text }
        waiter.resume(returning: text)
    }

    /// Clears a finished task's result from its tab.
    func dismissDrive() {
        guard !isRunning else { return }
        releaseDriveOwnership()
        withAnimation(Motion.snappy) { drivingTabID = nil }
    }

    #if DEBUG
    /// Puts a tab into a driving state for screenshots: `running`, `approval`, `signin` or `done`.
    func demoDrive(_ id: UUID, mode: String) {
        target = .phone
        chatTitle = "Add AirPods Pro to my cart"
        var reply = DisplayMessage(role: .assistant, text: "", isStreaming: mode != "done")
        reply.steps = [
            .init(id: "1", name: "open_url", summary: "Opened amazon.com", state: .ok),
            .init(id: "2", name: "type_text", summary: "Typed “airpods pro”", state: .ok),
            .init(id: "3", name: "click", summary: "Tapped “Add to Cart”", state: mode == "running" ? .running : .ok),
        ]
        switch mode {
        case "approval":
            reply.approval = LinkApproval(id: "local-demo", title: "Place your order?", detail: "Aux wants to tap “Place your order” on amazon.com.\nOrder total: $249.00")
        case "signin":
            reply.question = AgentQuestion(text: "Amazon wants you to sign in. Use AutoFill or 1Password, then tap I'm done.", kind: .signIn)
        case "done":
            reply.text = "AirPods Pro are in your cart. Nothing was bought."
        default: break
        }
        messages = [DisplayMessage(role: .user, text: chatTitle), reply]
        isRunning = mode != "done"
        activity = mode == "approval" ? "Waiting for you" : "Tapping “Add to Cart”"
        activeDrivingTabID = mode == "done" ? nil : id
        drivingTabID = id
    }
    /// A research chat for screenshots: `working` mid-way or `done` with a cited answer.
    func demoChat(mode: String) {
        target = .phone
        chatTitle = "Best espresso grinder under $300"
        var reply = DisplayMessage(role: .assistant, text: "", isStreaming: mode == "working")
        let sites = ["https://www.nytimes.com/wirecutter/", "https://www.seriouseats.com/", "https://coffeegeek.com/", "https://www.baratza.com/"].compactMap(URL.init(string:))
        reply.steps = [
            .init(id: "1", name: "search_web", summary: "Found 8 results for “espresso grinder under $300”", state: .ok),
            .init(id: "n", name: DisplayMessage.Step.note, summary: "Wirecutter and Serious Eats both tested grinders this year. Reading them first.", state: .ok),
            .init(id: "2", name: "read_page", summary: "Read nytimes.com", state: .ok, site: sites[0]),
            .init(id: "3", name: "read_page", summary: "Read seriouseats.com", state: .ok, site: sites[1]),
            .init(id: "4", name: "read_page", summary: mode == "working" ? "Reading coffeegeek.com" : "Read coffeegeek.com", state: mode == "working" ? .running : .ok, site: sites[2]),
        ]
        if mode != "working" {
            reply.steps.append(.init(id: "5", name: "read_page", summary: "Read baratza.com", state: .ok, site: sites[3]))
            reply.text = """
            **The Baratza Encore ESP** is the pick for most people under $300. It grinds fine enough for espresso, switches to filter in seconds, and every part can be replaced. [1][4]

            ## Worth a look
            - **Breville Smart Grinder Pro:** timed dosing and a display, at the cost of a noisier motor. [2]
            - **Fellow Opus:** the quietest of the group, and it's easy to clean. [3]

            Good beans matter as much as the grinder, so budget for fresh coffee too. [2] All four are on [Wirecutter’s grinder guide](https://www.nytimes.com/wirecutter/reviews/best-coffee-grinder/).
            """
            reply.citations = sites.enumerated().map { Citation(id: $0.offset + 1, title: OmniboxInput.displayHost($0.element), url: $0.element) }
        }
        messages = [DisplayMessage(role: .user, text: chatTitle), reply]
        isRunning = mode == "working"
    }
    #endif

    private var hooks: AgentHooks {
        AgentHooks(
            drive: { [weak self] id in self?.drive(id) },
            confirm: { [weak self] approval in await self?.confirm(approval) ?? false },
            ask: { [weak self] question in await self?.ask(question) }
        )
    }

    /// Shows the tab the agent works in, so the user can watch and step in, or clears it when the driven tab closes.
    func drive(_ id: UUID?) {
        guard let id else {
            releaseDriveOwnership()
            withAnimation(Motion.snappy) { drivingTabID = nil }
            return
        }
        guard let app else { return }
        if let previous = activeDrivingTabID, previous != id {
            app.sessions[previous]?.clearAgentDialogState()
        }
        if UIApplication.shared.applicationState == .active { keepGoingInBackground() }
        let first = drivingTabID != id
        activeDrivingTabID = isRunning ? id : nil
        withAnimation(Motion.snappy) { drivingTabID = id }
        guard first || app.presentedTabID != id else { return }
        if app.presentedTabID != id {
            if case .agent = app.sheet { app.sheet = nil }
            app.show(id)
        }
    }

    private func confirm(_ approval: LinkApproval) async -> Bool {
        guard !Task.isCancelled else { return false }
        Haptics.warning()
        background?.waiting("Waiting for your OK")
        notifyIfAway(id: "approval", title: "Aux needs your approval", body: [approval.title, approval.detail].filter { !$0.isEmpty }.joined(separator: "\n"), category: .approval, info: ["approval": approval.id])
        approvalWaiter?.resume.resume(returning: false)
        return await withCheckedContinuation { continuation in
            approvalWaiter = (approval.id, continuation)
            updateLast { $0.approval = approval }
        }
    }

    private func ask(_ question: AgentQuestion) async -> String? {
        guard !Task.isCancelled else { return nil }
        Haptics.warning()
        background?.waiting("Waiting for you")
        notifyIfAway(id: "question", title: "Aux needs you", body: question.text, category: .questionReply)
        questionWaiter?.resume(returning: nil)
        return await withCheckedContinuation { continuation in
            questionWaiter = continuation
            updateLast { $0.question = question }
        }
    }

    // MARK: Running on the phone

    private func runOnPhone(firstTitlePrompt: String?) {
        guard let app else { return }
        releaseDriveOwnership()
        guard let model = effectiveModel else {
            if app.remote.reachesMacs {
                fail("\(app.remote.host?.name ?? "Your Mac") isn’t reachable right now, so this chat stays on your \(Device.kind). Open Aux on your Mac, or add an AI key in Settings › AI.")
            } else if app.isPaired {
                fail("Your Mac is offline. Open Aux on your Mac, or add an AI key in Settings › AI to chat on your \(Device.kind).")
            } else {
                fail("Add an AI key or turn on Apple Intelligence in Settings › AI to chat on your \(Device.kind).")
            }
            return
        }
        let id = chatID ?? UUID().uuidString
        chatID = id
        phoneRunToken &+= 1
        let runToken = phoneRunToken
        localWorkingSince = localWorkingSince ?? .now
        localStopped = false
        rekeyDraft()
        // Saved as it goes, not only at the end: a run iOS ends, or one that fails, keeps what was asked and found.
        saveLocal()
        if let firstTitlePrompt, app.settings.autoChatTitles {
            let fallback = chatTitle
            let titleModel = AIModelChoice(provider: model.provider, modelID: model.modelID, thinking: .off)
            titleTask = Task { [weak self, weak app] in
                guard let ai = app?.ai, let title = await ai.proposeChatTitle(for: firstTitlePrompt, model: titleModel),
                      !Task.isCancelled, let self, app?.settings.autoChatTitles == true,
                      self.target == .phone, self.chatID == id, self.chatTitle == fallback else { return }
                self.chatTitle = title
                self.saveLocal()
            }
        }
        // Every cloud model gets the tools, as in 709; one whose provider turns them down answers without them.
        let canAct = model.provider != .onDevice
        let page = attachedPage
        attachedPage = nil
        let tools = PhoneAgentTools(app: app, page: page, hooks: hooks)
        tools.question = messages.last(where: { $0.role == .user })?.text ?? ""
        tools.model = model
        tools.userTexts = messages.filter { $0.role == .user }.map(\.text)
        if canAct { ReaderPool.shared.warm() }
        let palette = app.palette
        PageDriver.tint = AgentOrb.colors(for: app.agentIdentity.look, palette: palette) + [palette.accent]
        let customization = app.settings.chatCustomization.agentInstructions(skills: app.settings.skills)
        let instructions = AuxPrompts.system(device: Device.kind, canAct: canAct, canDrive: canAct)
        let context = page.map { AuxPrompts.pageContext($0, model: model) } ?? ""
        let project = app.localProject(phoneProjectID)?.prompt ?? ""
        let system = [instructions, customization, project].filter { !$0.isEmpty }.joined(separator: "\n\n")
        var history = messages.dropLast().compactMap { message -> AIMessage? in
            guard message.error == nil, !message.text.isEmpty else { return nil }
            return AIMessage(role: message.role == .user ? .user : .assistant, text: message.text)
        }
        if !context.isEmpty, let current = history.indices.last, history[current].role == .user {
            history[current].text += "\n\n" + context
        }
        let priorTurns = Self.settledLocalTurns(localTurns)
        let continuing: [AITurn]? = priorTurns.isEmpty ? nil : priorTurns + [.user(history.last?.text ?? "")]
        activity = ""
        let stream = app.ai.agent(
            system: system,
            messages: history,
            tools: canAct ? PhoneAgentTools.definitions(canDrive: true) : [],
            model: model,
            conversationID: id,
            stepModel: stepModel,
            maxSteps: Self.stepLimit,
            serialTools: PhoneAgentTools.serialTools,
            continuing: continuing
        ) { call in
            await tools.run(call)
        }
        task = Task {
            defer { if isCurrentPhoneRun(runToken, chatID: id) { task = nil } }
            #if DEBUG
            let clock = ContinuousClock()
            let began = clock.now
            var mark = began
            var toolTime: Duration = .zero
            #endif
            do {
                for try await event in stream {
                    try Task.checkCancellation()
                    guard isCurrentPhoneRun(runToken, chatID: id) else { throw CancellationError() }
                    switch event {
                    case .text(let delta):
                        updateLast { $0.text += delta }
                    case .telemetry(let stats):
                        let live = RemoteLiveTelemetry(
                            ttftMs: stats.ttftMs,
                            elapsedMs: stats.elapsedMs,
                            outputTokens: stats.outputTokens,
                            tokensPerSec: stats.tokensPerSec,
                            estimated: stats.estimated
                        )
                        updateLast { $0.telemetry = live }
                    case .stepLimitReached:
                        updateLast { $0.reachedStepLimit = true }
                    case .retrying:
                        updateLast { $0.text = "" }
                        activity = "Reconnecting"
                        background?.waiting("Reconnecting")
                    case .checkpoint(let turns):
                        localTurns = turns
                    case .toolStarted(let call):
                        #if DEBUG
                        print("[timing] model \(clock.now - mark)")
                        mark = clock.now
                        #endif
                        Haptics.tick()
                        background?.step(tools.label(for: call))
                        updateLast { message in
                            let said = message.text.trimmingCharacters(in: .whitespacesAndNewlines)
                            if !said.isEmpty {
                                message.steps.append(.init(id: UUID().uuidString, name: DisplayMessage.Step.note, summary: said, state: .ok))
                                message.text = ""
                            }
                            let site = call.input["url"]?.string.flatMap(URL.init(string:)).flatMap { $0.scheme?.hasPrefix("http") == true ? $0 : nil }
                            message.steps.append(.init(id: call.id, name: call.name, summary: tools.label(for: call), state: .running, site: site))
                        }
                        activity = tools.label(for: call)
                    case .toolFinished(let call, let output):
                        privateCalls.formUnion(tools.privateCalls)
                        updateLast { message in
                            guard let index = message.steps.firstIndex(where: { $0.id == call.id }) else { return }
                            message.steps[index].state = output.ok ? .ok : .failed
                            message.steps[index].summary = output.summary
                            message.steps[index].url = tools.opened[call.id]
                            // Every source so far, so a citation works mid-answer or after a stop, not only once it's done.
                            message.citations = tools.sources.map { Citation(id: $0.index, title: $0.title, url: $0.url) }
                        }
                        saveLocal()
                        activity = output.summary
                        #if DEBUG
                        print("[timing] tool \(call.name) \(clock.now - mark)")
                        toolTime += clock.now - mark
                        mark = clock.now
                        print("[agent] \(call.name) \(call.name == "type_text" ? "{text hidden}" : call.arguments) -> \(output.ok ? "ok" : "FAILED") \(output.summary)\n\(output.content.prefix(1500))\n")
                        #endif
                    }
                }
                try Task.checkCancellation()
                guard isCurrentPhoneRun(runToken, chatID: id) else { return }
                updateLast { $0.citations = AuxPrompts.citations(in: $0.text, sources: tools.sources) }
                #if DEBUG
                print("[timing] total \(clock.now - began), tools \(toolTime)")
                print("[agent] done: \(messages.last?.text ?? "")")
                #endif
                notifyIfAway(id: "done", title: chatTitle.isEmpty ? "Done" : chatTitle, body: Self.preview(of: messages.last?.text ?? ""), category: .taskDone)
                finishStreaming()
                Haptics.success()
                saveLocal()
            } catch is CancellationError {
                guard isCurrentPhoneRun(runToken, chatID: id) else { return }
                localTurns = Self.settledLocalTurns(localTurns)
                localStopped = true
                finishStreaming()
                saveLocal()
            } catch {
                guard isCurrentPhoneRun(runToken, chatID: id) else { return }
                localTurns = Self.settledLocalTurns(localTurns)
                fail(error.localizedDescription)
            }
        }
    }

    private func isCurrentPhoneRun(_ token: UInt64, chatID: String) -> Bool {
        phoneRunToken == token && target == .phone && self.chatID == chatID
    }

    /// Drops any trailing unfinished tool-call/image exchange so a later turn never sends `.user` right after `.tool`.
    static func settledLocalTurns(_ turns: [AITurn]) -> [AITurn] {
        var settled = turns
        while let last = settled.last {
            switch last {
            case .assistant(_, let calls, _) where calls.isEmpty:
                return settled
            default:
                settled.removeLast()
            }
        }
        return settled
    }

    /// Replaces raw JPEG bytes before writing monolithic `aux-state.json` so disk state stays lean across turns.
    /// The turns a saved chat keeps: screenshots as a note, and what a call typed into a private field as "•••".
    static func persistedLocalTurns(_ turns: [AITurn], masking privateCalls: Set<String> = []) -> [AITurn]? {
        let settled = settledLocalTurns(turns)
        guard !settled.isEmpty else { return nil }
        return settled.map { turn in
            switch turn {
            case .image: return .user(AIService.outdatedScreenshot)
            case .assistant(let text, let calls, let thinking) where calls.contains(where: { privateCalls.contains($0.id) }):
                return .assistant(text, calls: calls.map { call in
                    guard privateCalls.contains(call.id), case .object(var input) = call.input else { return call }
                    input["text"] = .string("•••")
                    var masked = call
                    masked.arguments = (try? JSONEncoder().encode(AuxAI.JSONValue.object(input))).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
                    return masked
                }, thinking: thinking)
            default: return turn
            }
        }
    }

    func renameLocal(to rawTitle: String) {
        let title = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard target == .phone, chatID != nil, !title.isEmpty else { return }
        titleTask?.cancel()
        titleTask = nil
        chatTitle = title
        saveLocal()
    }

    /// Keeps this device's chat as it stands now. Aux calls it before it leaves the screen, too.
    func saveLocal() {
        guard target == .phone, let app, let chatID, !messages.isEmpty else { return }
        let stored = messages.filter { $0.error == nil && !$0.text.isEmpty }.map {
            ChatMessage(id: $0.id, role: $0.role, text: $0.text, citations: $0.citations)
        }
        app.upsertChat(LocalChat(id: chatID, title: chatTitle.isEmpty ? "New chat" : chatTitle, updatedAt: .now, messages: stored,
                                 agentTurns: Self.persistedLocalTurns(localTurns, masking: privateCalls), projectID: phoneProjectID))
    }

    // MARK: Running on the Mac

    private func runOnMac(_ text: String) {
        guard let app else { return }
        macLinkRunToken &+= 1
        let runToken = macLinkRunToken
        let request = app.settings.chatCustomization.macRequest(text, skills: app.settings.skills)
        let stream = app.link.sendToAgent(text: request, chatID: chatID, context: attachedPage)
        task = Task {
            defer { if macLinkRunToken == runToken, target == .mac { task = nil } }
            do {
                for try await event in stream {
                    try Task.checkCancellation()
                    guard macLinkRunToken == runToken, target == .mac else { throw CancellationError() }
                    handle(event)
                }
                try Task.checkCancellation()
                guard macLinkRunToken == runToken, target == .mac else { return }
                finishStreaming()
            } catch is CancellationError {
                guard macLinkRunToken == runToken, target == .mac else { return }
                localStopped = true
                finishStreaming()
            } catch {
                guard macLinkRunToken == runToken, target == .mac else { return }
                if let turn = macTurn, Self.isDrop(error) {
                    await recoverMacTurn(turn)
                } else {
                    fail(error.localizedDescription)
                }
            }
        }
    }

    private static func isDrop(_ error: Error) -> Bool {
        switch error as? LinkError {
        case .remote, .rejected, .notPaired, .unsupportedVersion: false
        default: true
        }
    }

    /// The link dropped mid-turn, usually because iOS suspended Aux. The Mac keeps working,
    /// so once the link is back this waits for the turn to end there and shows its reply.
    private func recoverMacTurn(_ turn: (chatID: String, turnID: String)) async {
        guard let app else { return }
        activity = "Reconnecting to \(app.link.pairedMac?.name ?? "your Mac")"
        background?.waiting("Reconnecting to your Mac")
        let deadline = ContinuousClock.now + .seconds(15 * 60)
        while ContinuousClock.now < deadline, !Task.isCancelled {
            if app.link.state == .connected, let history = try? await app.link.chatMessages(chatID: turn.chatID) {
                let status = app.macSnapshot?.chats.first(where: { $0.id == turn.chatID })?.status
                if status != .working {
                    macTurn = nil
                    if let reply = history.last, reply.role == .assistant, !reply.text.isEmpty {
                        updateLast { message in
                            message.text = reply.text
                            message.citations = reply.citations
                            for index in message.steps.indices where message.steps[index].state == .running {
                                message.steps[index].state = .ok
                            }
                        }
                        notifyIfAway(id: "done", title: chatTitle.isEmpty ? "Done" : chatTitle, body: Self.preview(of: reply.text), category: .taskDone)
                        finishStreaming()
                        Haptics.success()
                    } else {
                        fail("Lost the connection to \(app.link.pairedMac?.name ?? "your Mac") before the reply finished. Try again.")
                    }
                    return
                }
                if let reply = history.last, reply.role == .assistant {
                    updateLast { $0.text = reply.text }
                }
            }
            try? await Task.sleep(for: .seconds(2))
        }
        if !Task.isCancelled {
            macTurn = nil
            fail("Lost the connection to \(app.link.pairedMac?.name ?? "your Mac"). The reply may still be in this chat on your Mac.")
        }
    }

    private func handle(_ event: AgentTurnEvent) {
        switch event {
        case .started(let chatID, let turnID):
            self.chatID = chatID
            rekeyDraft()
            macTurn = (chatID, turnID)
        case .textDelta(let delta):
            appendDelta(delta)
        case .toolStarted(let id, let name, let summary):
            Haptics.tick()
            background?.step(summary.isEmpty ? name : summary)
            activity = summary
            updateLast { $0.steps.append(.init(id: id, name: name, summary: summary, state: .running)) }
        case .toolFinished(let id, let ok, let summary):
            updateLast { message in
                if let index = message.steps.firstIndex(where: { $0.id == id }) {
                    message.steps[index].state = ok ? .ok : .failed
                    if !summary.isEmpty { message.steps[index].summary = summary }
                }
            }
        case .approvalRequested(let approval):
            Haptics.warning()
            background?.waiting("Waiting for your OK")
            notifyIfAway(id: "approval", title: "Aux needs your approval", body: [approval.title, approval.detail].filter { !$0.isEmpty }.joined(separator: "\n"), category: .approval, info: ["approval": approval.id])
            updateLast { $0.approval = approval }
        case .done:
            macTurn = nil
            notifyIfAway(id: "done", title: chatTitle.isEmpty ? "Done" : chatTitle, body: Self.preview(of: messages.last?.text ?? ""), category: .taskDone)
            finishStreaming()
            Haptics.success()
        case .failed(let message):
            macTurn = nil
            fail(message)
        }
    }

    // MARK: Running on the Mac through Remote Control

    func isViewingRemoteChat(_ chat: String, host: String) -> Bool {
        target == .mac && remoteSession?.id == chat && remoteHostID == host
    }

    /// The Mac chat this store shows, to open again on the next launch.
    var openMacChat: MacCache.OpenChat? {
        guard target == .mac, let chat = remoteSession?.id, goneRemoteChat != chat, let host = remoteHostID else { return nil }
        return MacCache.OpenChat(host: host, chat: chat)
    }

    /// Opens one of the Mac's chats: drawn at once from what this device kept of it, then from the Mac's copy, with its
    /// live run following over the chat socket meanwhile.
    func openRemote(_ session: RemoteSession, keepingTrail: Bool = false, cached: MacChatOpening? = nil) async {
        guard await showRemote(session, keepingTrail: keepingTrail, cached: cached) else { return }
        await catchUpRemote(session)
    }

    /// Puts one of the Mac's chats on screen from what this device kept of it, asking the Mac for nothing; true while
    /// it is still the chat showing.
    func showRemote(_ session: RemoteSession, keepingTrail: Bool = false, cached: MacChatOpening? = nil) async -> Bool {
        guard let app, let host = app.remote.host?.id, !app.remote.wasDeleted(session.id, host: host) else { return false }
        SpeedMarks.open(session.id)
        if !keepingTrail { parentTrail = [] }
        cancel()
        leaveRemote()
        localStopped = false
        localWorkingSince = nil
        target = .mac
        targetIsChosen = true
        chatID = session.id
        showDraft()
        chatTitle = session.displayTitle
        attachedPage = nil
        remoteSession = session
        remoteHostID = host
        openingRemoteChat = session.id
        renderRemote()
        if !app.remote.isDemo, let account = app.remote.account {
            let opening = if let cached { cached } else { await app.remote.cache.opening(of: session.id, account: account, host: host) }
            if let opening, opening.record.id == session.id, app.remote.account == account, app.remote.host?.id == host,
               goneRemoteChat != session.id, isViewingRemoteChat(session.id, host: host), remoteHistory.revision == nil {
                applyOpening(opening, record: session, cursor: transcript.cursor)
                renderRemote()
            }
        }
        return goneRemoteChat != session.id && isViewingRemoteChat(session.id, host: host) && app.remote.host?.id == host
    }

    /// The chat `showRemote` drew follows the Mac: its live run over the chat socket, then the Mac's copy of it.
    func catchUpRemote(_ session: RemoteSession) async {
        guard let app, let host = app.remote.host?.id, isViewingRemoteChat(session.id, host: host) else { return }
        attachRemote()
        await loadRemote()
        if openingRemoteChat == session.id { openingRemoteChat = nil }
        guard isViewingRemoteChat(session.id, host: host), app.remote.host?.id == host else { return }
        if session.unread { app.remote.markRead(session) }
    }

    /// Changes a new chat's project, or nothing once the chat exists (the Mac can't move it).
    func setRemoteProject(_ id: String?) {
        guard remoteSession == nil else { return }
        Haptics.tick()
        app?.remote.newChat.projectID = id
        if id == nil {
            app?.remote.newChat.worktreeBranch = nil
            app?.remote.newChat.worktreeBase = nil
        }
    }

    func setNewChatWorktree(branch: String?, base: String? = nil) {
        guard remoteSession == nil else { return }
        Haptics.tick()
        app?.remote.newChat.worktreeBranch = branch
        app?.remote.newChat.worktreeBase = base
    }

    /// Formats inline diff review comments into the chat composer draft without clobbering unsent text.
    func appendDiffComments(_ comments: [DiffLineComment]) {
        let valid = comments.filter { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        guard !valid.isEmpty else { return }
        let block = "Review comments:\n" + valid.map(\.formattedMarkdown).joined(separator: "\n")
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        draft = trimmed.isEmpty ? block : "\(draft)\n\n\(block)"
        Haptics.success()
    }

    /// Inserts a terminal selection or error snippet into the chat composer without clobbering existing text.
    func appendTerminalSnippet(_ text: String, heading: String = "Terminal output") {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty else { return }
        let block = "\(heading):\n```\n\(body)\n```"
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        draft = trimmed.isEmpty ? block : "\(draft)\n\n\(block)"
        Haptics.success()
    }

    /// Starts or switches to a Mac chat pre-filled with a focused prompt for a GitHub PR or Issue.
    func workOnGitHubItem(kind: String, number: Int, title: String, url: URL?, projectID: String?) {
        guard let app else { return }
        let normalizedKind = kind.lowercased() == "pr" || kind.lowercased() == "pull" ? "PR" : "Issue"
        var lines = ["Work on GitHub \(normalizedKind) #\(number): \(title)"]
        if let url { lines.append("URL: \(url.absoluteString)") }
        lines.append(normalizedKind == "PR"
            ? "Inspect the PR diff, check CI status and review comments, fix any issues, and summarize your changes."
            : "Investigate the issue, implement a clean fix with tests, and summarize your changes.")
        let prompt = lines.joined(separator: "\n")
        if let projectID { app.remote.newChat.projectID = projectID }
        newChat(target: .mac)
        draft = prompt
        app.sheet = nil
        app.showChat(chatID: nil)
        Haptics.open()
    }

    // MARK: Composer Mentions, Custom Commands, MCP & MoA

    static func moaPrompt(from draft: String) -> String? {
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        guard lower == "/moa" || lower.hasPrefix("/moa ") || lower.hasPrefix("/moa\n") else { return nil }
        return String(trimmed.dropFirst(4)).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func attachMention(_ mention: ComposerMention) {
        if let index = attachedMentions.firstIndex(where: { $0.id == mention.id }) {
            attachedMentions[index] = mention
        } else {
            attachedMentions.append(mention)
        }
        Haptics.tick()
    }

    func removeMention(_ id: String) {
        attachedMentions.removeAll { $0.id == id }
        Haptics.tick()
    }

    /// Fetches rich context (`@diff`, `@staged`, `@commits`, `@symbols`, `@console`, `@network`, `@mcp`) and attaches it.
    func attachContextMention(_ kind: ComposerMention.Kind, symbol: RemoteCodeSymbol? = nil,
                              resource: RemoteMcpResource? = nil) async {
        guard let app, target == .mac, usesRemote else { return }
        if let symbol {
            let lineSuffix = symbol.line.map { ":\($0)" } ?? ""
            let detail = "\(symbol.path)\(lineSuffix)"
            let content = "Symbol `\(symbol.name)` (\(symbol.kind ?? "symbol")) at `\(detail)`"
            attachMention(ComposerMention(id: "symbol:\(symbol.id)", kind: .symbols, label: "@\(symbol.name)", detail: detail, content: content))
            return
        }
        if let resource {
            loadingMentionKind = .mcp
            defer { loadingMentionKind = nil }
            do {
                let text: String
                if app.remote.isDemo {
                    text = "Resource \(resource.name) (\(resource.uri))\n\(resource.description ?? "Sample MCP resource payload.")"
                } else if let host = remoteHostID ?? app.remote.host?.id {
                    text = try await app.remote.client.mcpReadResource(server: resource.server, uri: resource.uri, sessionID: remoteSession?.id, host: host)
                } else {
                    throw RemoteError(code: "HOST_OFFLINE", message: "Your Mac isn’t reachable right now.")
                }
                attachMention(ComposerMention(id: "mcp:\(resource.id)", kind: .mcp, label: "@mcp \(resource.name)",
                                              detail: resource.server, content: text.isEmpty ? resource.uri : text))
            } catch {
                app.showToast("exclamationmark.triangle", error.localizedDescription)
            }
            return
        }
        guard let session = remoteSession?.id else {
            app.showToast("info.circle", "Send a first message or open a project chat to attach \(kind.token).")
            return
        }
        loadingMentionKind = kind
        defer { loadingMentionKind = nil }
        do {
            let mention: ComposerMention
            switch kind {
            case .diff:
                let result = try await app.remote.contextDiff(of: session, scope: "unstaged")
                let detail = result.files.isEmpty ? "Clean" : "\(result.files.count) \(result.files.count == 1 ? "file" : "files")"
                mention = ComposerMention(id: "diff:unstaged", kind: .diff, label: "@diff", detail: detail, content: result.formattedForPrompt)
            case .staged:
                let result = try await app.remote.contextDiff(of: session, scope: "staged")
                let detail = result.files.isEmpty ? "None staged" : "\(result.files.count) staged"
                mention = ComposerMention(id: "diff:staged", kind: .staged, label: "@staged", detail: detail, content: result.formattedForPrompt)
            case .commits:
                let result = try await app.remote.contextCommits(of: session)
                let detail = result.branch ?? "\(result.commits.count) commits"
                mention = ComposerMention(id: "commits:recent", kind: .commits, label: "@commits", detail: detail, content: result.formattedForPrompt)
            case .console:
                let result = try await app.remote.contextConsole(of: session)
                let detail = result.errorCount > 0 ? "\(result.errorCount) errors" : "\(result.entries.count) entries"
                mention = ComposerMention(id: "console:recent", kind: .console, label: "@console", detail: detail, content: result.formattedForPrompt)
            case .network:
                let result = try await app.remote.contextNetwork(of: session)
                let detail = result.failedCount > 0 ? "\(result.failedCount) failed" : "\(result.entries.count) requests"
                mention = ComposerMention(id: "network:recent", kind: .network, label: "@network", detail: detail, content: result.formattedForPrompt)
            case .symbols, .mcp:
                return
            }
            attachMention(mention)
        } catch {
            app.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    /// Searches repository symbols for `@symbols` mention completion (`code.searchFiles` with `@query`).
    func searchCodeSymbols(_ query: String) async -> [RemoteCodeSymbol] {
        guard let app, target == .mac, usesRemote else { return [] }
        let scope: RemoteRepositoryScope?
        if let session = remoteSession?.id {
            scope = .chat(session)
        } else if let projectID = app.remote.newChat.projectID {
            scope = .project(projectID)
        } else {
            scope = nil
        }
        guard let scope else { return [] }
        let clean = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let wireQuery = clean.hasPrefix("@") ? clean : "@\(clean)"
        return (try? await app.remote.searchFiles(in: scope, query: wireQuery).symbols) ?? []
    }

    /// Expands an MCP prompt template (`mcp.getPrompt`) into composer draft text.
    func expandMcpPrompt(_ prompt: RemoteMcpPrompt, arguments: [String: String] = [:]) async -> String? {
        guard let app, target == .mac, usesRemote else { return nil }
        if app.remote.isDemo {
            return "/\(prompt.server):\(prompt.name) — \(prompt.description ?? prompt.name)"
        }
        guard let host = remoteHostID ?? app.remote.host?.id else { return nil }
        do {
            return try await app.remote.client.mcpGetPrompt(server: prompt.server, name: prompt.name, arguments: arguments,
                                                            sessionID: remoteSession?.id, host: host)
        } catch {
            app.showToast("exclamationmark.triangle", error.localizedDescription)
            return nil
        }
    }

    /// Refreshes custom Mac slash commands (`projects.listAgentFiles`) and MCP prompts/resources for the composer.
    func refreshComposerCatalog() async {
        guard let app, target == .mac, usesRemote else { return }
        if app.remote.isDemo {
            agentCommands = RemoteDemo.agentCommands
            mcpPrompts = RemoteDemo.mcpPrompts
            mcpResources = RemoteDemo.mcpResources
            return
        }
        guard app.remote.isReady, let host = remoteHostID ?? app.remote.host?.id else { return }
        let projectID = remoteComposerProject()?.id
        let sessionID = remoteSession?.id
        async let fetchedCommands = (try? await app.remote.client.listAgentCommands(projectID: projectID, host: host)) ?? []
        async let fetchedPrompts = (try? await app.remote.client.mcpListPrompts(sessionID: sessionID, host: host)) ?? []
        async let fetchedResources = (try? await app.remote.client.mcpListResources(sessionID: sessionID, host: host)) ?? []
        let (cmds, prompts, resources) = await (fetchedCommands, fetchedPrompts, fetchedResources)
        guard !Task.isCancelled else { return }
        agentCommands = cmds
        mcpPrompts = prompts
        mcpResources = resources
    }

    /// Loads per-chat MCP servers and duplicate-in-CLI hints (`mcp.chatServers` / `mcp.newChatServers`).
    func refreshMcpServers() async {
        guard let app, target == .mac, usesRemote else { return }
        if app.remote.isDemo {
            if chatMcpServers == nil { chatMcpServers = RemoteDemo.chatMcpServers }
            return
        }
        guard app.remote.isReady, let host = remoteHostID ?? app.remote.host?.id else { return }
        if let session = remoteSession?.id {
            let fetched = try? await app.remote.client.mcpChatServers(of: session, host: host)
            guard !Task.isCancelled, isViewingRemoteChat(session, host: host) else { return }
            chatMcpServers = fetched
        } else {
            let fetched = try? await app.remote.client.mcpNewChatServers(
                projectID: app.remote.newChat.projectID,
                provider: remoteComposerSelection(forNewChat: true)?.provider,
                host: host
            )
            guard !Task.isCancelled, remoteSession == nil else { return }
            chatMcpServers = fetched
        }
    }

    /// Toggles one MCP server on or off for the open Mac chat (`mcp.setChatServers` with fallback to `sessions.update`).
    func toggleMcpServer(_ name: String) async {
        guard let app, let session = remoteSession?.id, let host = remoteHostID,
              isViewingRemoteChat(session, host: host), !changingMcpServers,
              var current = chatMcpServers,
              let index = current.servers.firstIndex(where: { $0.name == name }) else { return }
        let previous = current
        current.servers[index].on.toggle()
        chatMcpServers = current
        Haptics.tick()
        if app.remote.isDemo { return }
        changingMcpServers = true
        defer { changingMcpServers = false }
        do {
            let off = current.disabledNames
            if let confirmed = try await app.remote.client.setMcpChatServers(of: session, off: off, host: host),
               isViewingRemoteChat(session, host: host) {
                chatMcpServers = confirmed
            }
        } catch {
            if isViewingRemoteChat(session, host: host) { chatMcpServers = previous }
            Haptics.error()
            app.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    /// Runs Mixture-of-Agents (`/moa <prompt>`) on the Mac and appends the synthesized result into this chat.
    func runMoa(_ prompt: String, draft original: String) {
        guard let app, !runningMoa else { return }
        let cleanPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanPrompt.isEmpty else {
            app.showToast("square.stack.3d.up", "Type a prompt after /moa.")
            return
        }
        guard let owner = app.remote.spaceOwner else { return }
        let page = attachedPage
        let mentions = attachedMentions
        let session = remoteSession?.id
        runningMoa = true
        Haptics.tap()
        Task {
            defer { runningMoa = false }
            var pushedLocalPrompt = false
            do {
                if app.remote.isDemo {
                    if currentDraft == original { draft = "" }
                    if attachedPage == page { attachedPage = nil }
                    if attachedMentions == mentions { attachedMentions = [] }
                    let fullPrompt = "/moa \(cleanPrompt)"
                    transcript.appendLocalPrompt(fullPrompt)
                    pushedLocalPrompt = true
                    transcript.setRunning(true)
                    renderRemote()
                    try? await Task.sleep(for: .milliseconds(700))
                    let reply = """
                    **Mixture of Agents synthesis** *(Claude Opus 4.5 · GPT-5.4 · Gemini)*

                    All three models agree on prioritizing sequence-gap recovery first, followed by live stdout streaming and per-chat MCP server toggles. No relay redeploy is required.
                    """
                    var history = transcript.messages
                    history.append(RemoteMessage(role: "assistant", parts: [.text(reply)], timestamp: .now, stopReason: "stop", telemetry: RemoteDemo.demoTelemetry))
                    transcript.load(history, running: false)
                    renderRemote()
                    Haptics.success()
                    return
                }
                let prepared = try await prepareChatCommand(cleanPrompt, on: owner)
                if currentDraft == original { draft = "" }
                if attachedPage == page { attachedPage = nil }
                if attachedMentions == mentions { attachedMentions = [] }
                transcript.appendLocalPrompt("/moa \(cleanPrompt)")
                pushedLocalPrompt = true
                transcript.setRunning(true)
                renderRemote()
                let result = try await app.remote.client.runMoa(in: prepared.session, prompt: prepared.prompt, host: owner.host)
                guard isViewingRemoteChat(prepared.session, host: owner.host) else { return }
                let attributionLine = result.attribution.isEmpty ? "" : "\n\n*Synthesized from \(result.attribution.joined(separator: " · "))*"
                let answer = (result.answer.isEmpty ? "Mixture-of-Agents finished." : result.answer) + attributionLine
                var history = transcript.messages
                history.append(RemoteMessage(role: "assistant", parts: [.text(answer)], timestamp: .now, stopReason: "stop"))
                transcript.load(history, running: false)
                renderRemote()
                Haptics.success()
                await loadRemote()
            } catch is CancellationError {
                guard remoteSession?.id == session || session == nil else { return }
                if pushedLocalPrompt { _ = transcript.withdrawLocalPrompt() }
                if currentDraft.isEmpty { draft = original }
                if attachedPage == nil, let page { attachedPage = page }
                if attachedMentions.isEmpty, !mentions.isEmpty { attachedMentions = mentions }
                transcript.setRunning(false)
                renderRemote()
            } catch {
                guard remoteSession?.id == session || session == nil else { return }
                if pushedLocalPrompt { _ = transcript.withdrawLocalPrompt() }
                if currentDraft.isEmpty { draft = original }
                if attachedPage == nil, let page { attachedPage = page }
                if attachedMentions.isEmpty, !mentions.isEmpty { attachedMentions = mentions }
                transcript.setRunning(false)
                renderRemote()
                Haptics.error()
                app.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    /// Other threads currently waiting in Needs You (excluding the open chat).
    var nextNeedsYouSessions: [RemoteSession] {
        guard let remote = app?.remote else { return [] }
        let current = remoteSession?.id
        return remote.needsYou.filter { $0.id != current }
    }

    func jumpToNextNeedsYou() async {
        guard let app, let next = nextNeedsYouSessions.first else {
            justAnsweredNeedsYou = false
            return
        }
        justAnsweredNeedsYou = false
        Haptics.open()
        await openRemote(next)
        app.showChat(chatID: next.id)
    }

    func setVerifyOnStop(_ enabled: Bool) async {
        guard let previous = verifyOnStop else {
            _ = await saveVerifyOnStop(RemoteVerifyOnStopConfig(enabled: enabled))
            return
        }
        var updated = previous
        updated.enabled = enabled
        _ = await saveVerifyOnStop(updated)
    }

    @discardableResult
    func saveVerifyOnStop(_ config: RemoteVerifyOnStopConfig, clearOverride: Bool = false) async -> Bool {
        guard let app, let session = remoteSession?.id, let host = remoteHostID,
              isViewingRemoteChat(session, host: host), !changingVerifyOnStop else { return false }
        changingVerifyOnStop = true
        defer { changingVerifyOnStop = false }
        let previous = verifyOnStop
        let sanitized = RemoteVerifyOnStopConfig(
            enabled: config.enabled,
            source: clearOverride ? "project" : "chat",
            commands: RemoteVerifyOnStopConfig.sanitizedCommands(config.commands),
            detectedCommands: config.detectedCommands,
            autoDetect: config.autoDetect,
            timeoutMs: RemoteVerifyOnStopConfig.clampedTimeout(config.timeoutMs),
            runOnReadOnly: config.runOnReadOnly,
            hasChatOverride: !clearOverride
        )
        verifyOnStop = sanitized
        if app.remote.isDemo {
            if clearOverride {
                verifyOnStop = RemoteVerifyOnStopConfig(
                    enabled: true,
                    source: "project",
                    commands: [],
                    detectedCommands: previous?.detectedCommands ?? RemoteDemo.verifyOnStop.detectedCommands,
                    autoDetect: true,
                    timeoutMs: RemoteVerifyOnStopConfig.defaultTimeoutMs,
                    runOnReadOnly: false,
                    hasChatOverride: false
                )
            }
            Haptics.tick()
            return true
        }
        do {
            let saved = try await app.remote.client.setVerifyOnStop(
                sessionID: session,
                enabled: sanitized.enabled,
                commands: sanitized.commands,
                autoDetect: sanitized.autoDetect,
                timeoutMs: sanitized.timeoutMs,
                runOnReadOnly: sanitized.runOnReadOnly,
                clearOverride: clearOverride,
                host: host
            )
            if isViewingRemoteChat(session, host: host) {
                verifyOnStop = saved
                Haptics.tick()
            }
            return true
        } catch {
            if isViewingRemoteChat(session, host: host) { verifyOnStop = previous }
            Haptics.error()
            app.showToast("exclamationmark.triangle", error.localizedDescription)
            return false
        }
    }

    /// Loads `sessions.contextUsage` for the open Mac chat. Falls back cleanly to nil on older Macs.
    func refreshContextUsage() async {
        guard let app, let session = remoteSession?.id, let host = remoteHostID,
              isViewingRemoteChat(session, host: host) else { return }
        if app.remote.isDemo {
            #if DEBUG
            if UserDefaults.standard.bool(forKey: "AuxLegacyContextDemo") {
                contextUsage = nil
                return
            }
            #endif
            let demoUsage = RemoteDemo.contextUsage(for: session, selection: remoteComposerSelection())
            contextUsage = demoUsage
            if messageControls.isEmpty, let controls = demoUsage.messageControls, !controls.isEmpty {
                messageControls = controls
            }
            return
        }
        guard app.remote.isReady, !loadingContextUsage else { return }
        loadingContextUsage = true
        defer { if isViewingRemoteChat(session, host: host) { loadingContextUsage = false } }
        let fetched = try? await app.remote.client.contextUsage(of: session, host: host)
        guard !Task.isCancelled, isViewingRemoteChat(session, host: host) else { return }
        contextUsage = fetched
        if let controls = fetched?.messageControls {
            messageControls = controls
        }
    }

    /// Subscribes or unsubscribes live stdout/stderr streaming for a running command/CLI tool call.
    func setToolOutputSubscribed(_ toolCallID: String, subscribed: Bool) {
        if subscribed {
            guard subscribedOutputToolIDs.insert(toolCallID).inserted else { return }
        } else {
            guard subscribedOutputToolIDs.remove(toolCallID) != nil else { return }
        }
        guard let app, target == .mac, usesRemote else { return }
        if app.remote.isDemo {
            if subscribed, remoteSession?.id == "s3", toolCallID == "e3" {
                let sample = RemoteDemo.liveCommandOutput(for: toolCallID, sessionID: "s3")
                if transcript.apply(.commandOutput(sample)) == .changed { renderRemote() }
            }
            return
        }
        guard socketReady, let socket, !socket.isClosed else { return }
        Task {
            if subscribed { await socket.subscribeOutput(toolCallID) }
            else { await socket.unsubscribeOutput(toolCallID) }
        }
    }

    func compileCurrentChatToPlaybook(name: String, description: String? = nil) async throws -> RemoteCompiledPlaybook {
        guard let app, let session = remoteSession?.id, let host = remoteHostID else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Open a Mac chat to compile it into a Fast Action.")
        }
        if app.remote.isDemo {
            try await Task.sleep(for: .milliseconds(500))
            let compiled = RemoteCompiledPlaybook(
                id: "pb-\(UUID().uuidString.prefix(8).lowercased())",
                name: name.trimmingCharacters(in: .whitespacesAndNewlines),
                description: description?.nilIfEmpty,
                kind: playbookCompilePreview?.draftKind ?? .workflow,
                target: app.remote.project(remoteSession?.projectID)?.name ?? "Mac",
                params: playbookCompilePreview?.draftParams ?? [],
                steps: (0..<max(1, playbookCompilePreview?.stepCount ?? 3)).map {
                    .init(index: $0, domain: "workflow", intent: "Replay verified step \($0 + 1)")
                }
            )
            await app.remote.refreshCompiledPlaybooks()
            return compiled
        }
        let compiled = try await app.remote.client.compilePlaybookFromChat(session, name: name, description: description, host: host)
        await app.remote.refreshCompiledPlaybooks()
        return compiled
    }

    private func refreshCodeMetadata(for sessionID: String, host: String) async {
        guard let app, isViewingRemoteChat(sessionID, host: host) else { return }
        if app.remote.isDemo {
            #if DEBUG
            let showVerify = UserDefaults.standard.bool(forKey: "AuxVerifyDemo")
            let showStack = UserDefaults.standard.bool(forKey: "AuxStackedDiffDemo")
            if remoteSession?.projectID != nil && (showStack || showVerify || sessionID == "s1" || sessionID == "s4") {
                codeSubject = RemoteDemo.codeSubject
                codeStack = RemoteDemo.codeStack
            }
            verifyOnStop = RemoteDemo.verifyOnStop
            let demoUsage = RemoteDemo.contextUsage(for: sessionID, selection: remoteComposerSelection())
            contextUsage = demoUsage
            if messageControls.isEmpty {
                if UserDefaults.standard.bool(forKey: "AuxPinExcludeDemo") {
                    let pinKey = messages.indices.contains(0) ? messageControlKey(for: messages[0]) : nil
                    let exKey = messages.indices.contains(1) ? messageControlKey(for: messages[1]) : nil
                    messageControls = RemoteMessageControls(pinned: pinKey.map { [$0] } ?? [], excluded: exKey.map { [$0] } ?? [])
                } else if let controls = demoUsage.messageControls {
                    messageControls = controls
                }
            }
            if chatMcpServers == nil { chatMcpServers = RemoteDemo.chatMcpServers }
            if canvasArtifacts.isEmpty { canvasArtifacts = RemoteDemo.canvasArtifacts(for: sessionID) }
            if customTools == nil { customTools = RemoteDemo.customTools }
            agentCommands = RemoteDemo.agentCommands
            mcpPrompts = RemoteDemo.mcpPrompts
            mcpResources = RemoteDemo.mcpResources
            if !isRunning {
                playbookCompilePreview = RemotePlaybookCompilePreview(
                    eligible: true,
                    stepCount: 4,
                    domains: ["shell", "browser"],
                    draftName: chatTitle.isEmpty ? "Run workflow" : chatTitle,
                    draftDescription: "Compiled from verified Mac run.",
                    draftKind: .workflow,
                    draftParams: [.init(name: "branch", label: "Branch", type: .string, defaultValue: "main")],
                    draftSteps: []
                )
            }
            #endif
            return
        }
        let hasProject = remoteSession?.projectID != nil
        let settled = !isRunning && remoteSession?.status.isSettled == true
        async let fetchedSubject: RemoteCodeSubject? = hasProject ? (try? await app.remote.client.codeSubject(of: sessionID, host: host)) : nil
        async let fetchedVerify: RemoteVerifyOnStopConfig? = try? await app.remote.client.verifyOnStop(sessionID: sessionID, host: host)
        async let fetchedPreview: RemotePlaybookCompilePreview? = settled ? (try? await app.remote.client.previewPlaybookFromChat(sessionID, host: host)) : nil
        async let fetchedMcp: RemoteChatMcpServers? = try? await app.remote.client.mcpChatServers(of: sessionID, host: host)
        async let fetchedCanvas: [RemoteCanvasArtifactSummary] = (try? await app.remote.client.canvasList(in: sessionID, host: host)) ?? []
        async let fetchedCustomTools: RemoteCustomToolsResult? = try? await app.remote.client.customTools(sessionID: sessionID, host: host)
        async let fetchedUsage: RemoteContextUsage? = try? await app.remote.client.contextUsage(of: sessionID, host: host)
        let (sub, verify, preview, mcp, canvas, custom, usage) = await (fetchedSubject, fetchedVerify, fetchedPreview, fetchedMcp, fetchedCanvas, fetchedCustomTools, fetchedUsage)
        guard !Task.isCancelled, isViewingRemoteChat(sessionID, host: host) else { return }
        codeSubject = sub
        verifyOnStop = verify
        playbookCompilePreview = preview
        chatMcpServers = mcp
        canvasArtifacts = canvas
        customTools = custom
        if let usage {
            contextUsage = usage
            if let controls = usage.messageControls { messageControls = controls }
        }
        Task { await refreshComposerCatalog() }
    }

    // MARK: Canvas Artifacts, Context Pin/Exclude, Workspace Custom Tools

    func refreshCanvasArtifacts() async {
        guard let app, let session = remoteSession?.id, let host = remoteHostID,
              isViewingRemoteChat(session, host: host) else { return }
        if app.remote.isDemo {
            if canvasArtifacts.isEmpty { canvasArtifacts = RemoteDemo.canvasArtifacts(for: session) }
            return
        }
        guard app.remote.isReady else { return }
        let fetched = (try? await app.remote.client.canvasList(in: session, host: host)) ?? []
        guard !Task.isCancelled, isViewingRemoteChat(session, host: host) else { return }
        canvasArtifacts = fetched
    }

    func handleCanvasUpdated(_ event: RemoteCanvasUpdatedEvent, host: String) {
        guard isViewingRemoteChat(event.sessionID, host: host) else { return }
        lastCanvasUpdate = event
        if let index = canvasArtifacts.firstIndex(where: { $0.id == event.artifactID }) {
            canvasArtifacts[index].title = event.title
            canvasArtifacts[index].kind = event.kind
            canvasArtifacts[index].currentVersion = event.version
            canvasArtifacts[index].versionCount = max(canvasArtifacts[index].versionCount, event.version)
            canvasArtifacts[index].updatedAt = event.updatedAt ?? .now
        } else {
            canvasArtifacts.insert(
                RemoteCanvasArtifactSummary(
                    id: event.artifactID,
                    title: event.title,
                    kind: event.kind,
                    currentVersion: event.version,
                    versionCount: event.version,
                    updatedAt: event.updatedAt ?? .now
                ),
                at: 0
            )
        }
        Task { await refreshCanvasArtifacts() }
    }

    func loadCanvasArtifact(_ artifactID: String, version: Int? = nil) async throws -> RemoteCanvasArtifact? {
        guard let app, let session = remoteSession?.id, let host = remoteHostID else { return nil }
        if app.remote.isDemo {
            return RemoteDemo.canvasArtifact(sessionID: session, artifactID: artifactID, version: version)
        }
        return try await app.remote.client.canvasGet(in: session, artifactID: artifactID, version: version, host: host)
    }

    func loadCanvasVersions(_ artifactID: String) async throws -> RemoteCanvasVersionsResult? {
        guard let app, let session = remoteSession?.id, let host = remoteHostID else { return nil }
        if app.remote.isDemo {
            return RemoteDemo.canvasVersions(artifactID: artifactID)
        }
        return try await app.remote.client.canvasVersions(in: session, artifactID: artifactID, host: host)
    }

    func loadCanvasDiff(_ artifactID: String, from fromVersion: Int, to toVersion: Int? = nil) async throws -> RemoteCanvasDiff? {
        guard let app, let session = remoteSession?.id, let host = remoteHostID else { return nil }
        if app.remote.isDemo {
            return RemoteCanvasDiff(
                artifactID: artifactID,
                fromVersion: fromVersion,
                toVersion: toVersion ?? 2,
                diff: RemoteDemo.canvasUnifiedDiff,
                linesAdded: 10,
                linesDeleted: 2
            )
        }
        return try await app.remote.client.canvasDiff(in: session, artifactID: artifactID, fromVersion: fromVersion, toVersion: toVersion, host: host)
    }

    func revertCanvasArtifact(_ artifactID: String, to version: Int) async throws -> RemoteCanvasArtifact {
        guard let app, let session = remoteSession?.id, let host = remoteHostID else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to revert this canvas.")
        }
        if app.remote.isDemo {
            let target = RemoteDemo.canvasArtifact(sessionID: session, artifactID: artifactID, version: version)
                ?? RemoteCanvasArtifact(id: artifactID, sessionID: session, title: artifactID, kind: .html, currentVersion: version + 1, version: version + 1, versionCount: version + 1, content: RemoteDemo.canvasHTMLV1, summary: "Reverted to v\(version)", author: .user, updatedAt: .now)
            var next = target
            let newVer = max(target.currentVersion, target.versionCount) + 1
            next.currentVersion = newVer
            next.version = newVer
            next.versionCount = newVer
            next.summary = "Reverted to v\(version)"
            next.author = .user
            next.updatedAt = .now
            if let idx = canvasArtifacts.firstIndex(where: { $0.id == artifactID }) {
                canvasArtifacts[idx].currentVersion = newVer
                canvasArtifacts[idx].versionCount = newVer
                canvasArtifacts[idx].updatedAt = .now
            }
            Haptics.success()
            app.showToast("arrow.uturn.backward", "Reverted to v\(version)")
            return next
        }
        let reverted = try await app.remote.client.canvasRevert(in: session, artifactID: artifactID, version: version, host: host)
        if isViewingRemoteChat(session, host: host) {
            if let idx = canvasArtifacts.firstIndex(where: { $0.id == artifactID }) {
                canvasArtifacts[idx] = reverted.summaryRecord
            }
            Haptics.success()
            app.showToast("arrow.uturn.backward", "Reverted to v\(version)")
        }
        return reverted
    }

    func messageControlKey(for message: DisplayMessage) -> String? {
        if let key = RemoteMessageControls.key(messageID: message.remoteMessageID, timestampMs: message.remoteTimestampMs) {
            return key
        }
        if app?.remote.isDemo == true, let session = remoteSession?.id,
           let idx = messages.firstIndex(where: { $0.id == message.id }) {
            return "demo-\(session)-m\(idx)"
        }
        return nil
    }

    /// Resolves the exact key to mutate on the Mac: when clearing (or flipping an existing Mac-stored key),
    /// returns the matching stored key (`ts:<ms>`, `<ms>`, `<role>:<ms>`, or `messageID`) so Mac removes it
    /// cleanly; otherwise returns the canonical `ts:<ms>` key.
    func resolvedMessageControlKey(for message: DisplayMessage, pinned: Bool?, excluded: Bool?) -> String? {
        let role = message.role == .user ? "user" : "assistant"
        if pinned == false,
           let existing = messageControls.matchedPinnedKey(messageID: message.remoteMessageID, timestampMs: message.remoteTimestampMs, role: role) {
            return existing
        }
        if excluded == false,
           let existing = messageControls.matchedExcludedKey(messageID: message.remoteMessageID, timestampMs: message.remoteTimestampMs, role: role) {
            return existing
        }
        if pinned == true,
           let existing = messageControls.matchedExcludedKey(messageID: message.remoteMessageID, timestampMs: message.remoteTimestampMs, role: role),
           existing != message.remoteMessageID || message.remoteTimestampMs == nil {
            return existing
        }
        if excluded == true,
           let existing = messageControls.matchedPinnedKey(messageID: message.remoteMessageID, timestampMs: message.remoteTimestampMs, role: role),
           existing != message.remoteMessageID || message.remoteTimestampMs == nil {
            return existing
        }
        return messageControlKey(for: message)
    }

    func isMessagePinned(_ message: DisplayMessage) -> Bool {
        let role = message.role == .user ? "user" : "assistant"
        if messageControls.isPinned(messageID: message.remoteMessageID, timestampMs: message.remoteTimestampMs, role: role) {
            return true
        }
        if let key = messageControlKey(for: message) {
            return messageControls.pinned.contains(key)
        }
        return false
    }

    func isMessageExcluded(_ message: DisplayMessage) -> Bool {
        let role = message.role == .user ? "user" : "assistant"
        if messageControls.isExcluded(messageID: message.remoteMessageID, timestampMs: message.remoteTimestampMs, role: role) {
            return true
        }
        if let key = messageControlKey(for: message) {
            return messageControls.excluded.contains(key)
        }
        return false
    }

    func applyMessageControls(_ controls: RemoteMessageControls) {
        messageControls = controls
    }

    func toggleMessagePin(_ message: DisplayMessage) async {
        let next = !isMessagePinned(message)
        await setMessageControl(message, pinned: next, excluded: nil)
    }

    func toggleMessageExclude(_ message: DisplayMessage) async {
        let next = !isMessageExcluded(message)
        await setMessageControl(message, pinned: nil, excluded: next)
    }

    private func setMessageControl(_ message: DisplayMessage, pinned: Bool?, excluded: Bool?) async {
        guard let app, let session = remoteSession?.id, let host = remoteHostID,
              isViewingRemoteChat(session, host: host),
              let key = resolvedMessageControlKey(for: message, pinned: pinned, excluded: excluded),
              !changingMessageControl.contains(key) else { return }
        let previous = messageControls
        messageControls = messageControls.applying(key: key, pinned: pinned, excluded: excluded)
        Haptics.tick()
        if app.remote.isDemo {
            if let pinned {
                app.showToast(pinned ? "pin.fill" : "pin.slash", pinned ? "Pinned to context" : "Unpinned")
            } else if let excluded {
                app.showToast(excluded ? "eye.slash" : "eye", excluded ? "Excluded from context" : "Included in context")
            }
            return
        }
        changingMessageControl.insert(key)
        defer { changingMessageControl.remove(key) }
        do {
            let result = try await app.remote.client.setMessageControl(
                in: session,
                messageKey: key,
                timestamp: message.remoteTimestampMs,
                pinned: pinned,
                excluded: excluded,
                host: host
            )
            guard isViewingRemoteChat(session, host: host) else { return }
            messageControls = result.controls
            if let pinned {
                app.showToast(pinned ? "pin.fill" : "pin.slash", pinned ? "Pinned to context" : "Unpinned")
            } else if let excluded {
                app.showToast(excluded ? "eye.slash" : "eye", excluded ? "Excluded from context" : "Included in context")
            }
        } catch {
            if isViewingRemoteChat(session, host: host) { messageControls = previous }
            Haptics.error()
            app.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    func refreshCustomTools() async {
        guard let app, let session = remoteSession?.id, let host = remoteHostID,
              isViewingRemoteChat(session, host: host) else { return }
        if app.remote.isDemo {
            if customTools == nil { customTools = RemoteDemo.customTools }
            return
        }
        guard app.remote.isReady else { return }
        let fetched = try? await app.remote.client.customTools(sessionID: session, host: host)
        guard !Task.isCancelled, isViewingRemoteChat(session, host: host) else { return }
        customTools = fetched
    }

    func setCustomToolsTrust(_ trusted: Bool) async {
        guard let app, let session = remoteSession?.id, let host = remoteHostID,
              isViewingRemoteChat(session, host: host), !changingCustomToolsTrust,
              var current = customTools else { return }
        let previous = current
        current.trustStatus = trusted ? .trusted : .untrusted
        current.tools = current.tools.map { tool in
            var copy = tool
            copy.trusted = tool.source == .global ? true : trusted
            return copy
        }
        customTools = current
        Haptics.tick()
        if app.remote.isDemo {
            app.showToast(trusted ? "checkmark.shield" : "shield.slash", trusted ? "Workspace tools trusted" : "Workspace tools untrusted")
            return
        }
        changingCustomToolsTrust = true
        defer { changingCustomToolsTrust = false }
        do {
            _ = try await app.remote.client.setCustomToolsTrust(sessionID: session, cwd: current.cwd, trusted: trusted, host: host)
            guard isViewingRemoteChat(session, host: host) else { return }
            await refreshCustomTools()
            app.showToast(trusted ? "checkmark.shield" : "shield.slash", trusted ? "Workspace tools trusted" : "Workspace tools untrusted")
        } catch {
            if isViewingRemoteChat(session, host: host) { customTools = previous }
            Haptics.error()
            app.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    func remoteComposerProject(forNewChat: Bool = false) -> RemoteProject? {
        guard let remote = app?.remote else { return nil }
        if !forNewChat, let session = remoteSession { return remote.project(session.projectID) }
        return remote.project(remote.newChat.projectID)
    }

    func remoteComposerSelection(forNewChat: Bool = false) -> RemoteModelSelection? {
        guard let remote = app?.remote else { return nil }
        if !forNewChat, let session = remoteSession {
            if let model = session.model { return model }
            if let policy = remote.project(session.projectID)?.modelPolicy, policy.hasRules { return policy.preferred }
            return remote.newChat.model
        }
        return remote.newChatRequest.resolvedModel
    }

    struct ModelHistoryTransfer: Equatable {
        let account: String
        let host: String
        let session: String
        let from: String
        let to: String
    }

    func modelHistoryTransfer(to provider: String) -> ModelHistoryTransfer? {
        guard let app, let account = app.remote.account, let host = app.remote.host?.id, let session = remoteSession,
              isViewingRemoteChat(session.id, host: host), let prior = session.model?.provider,
              RemoteProviders.requiresHistoryTransfer(from: prior, to: provider) else { return nil }
        return .init(account: account, host: host, session: session.id, from: prior, to: provider)
    }

    var canSwitchCodexLogin: Bool { !isRunning && remoteSession?.status.isSettled == true }

    /// Picks the model, keeping the effort and Fast mode already chosen unless new ones are given.
    func setRemoteModel(_ model: RemoteModel, effort: String? = nil, fast: Bool? = nil,
                        confirmedTransfer: ModelHistoryTransfer? = nil) {
        guard remoteComposerProject()?.modelPolicy?.allows(model.provider) != false else { return }
        let current = remoteComposerSelection()
        let carriesFast = current?.fastMode == true && (model.matches(current) || model.fastModeState.canEnable)
        let selection = model.selection(thinkingLevel: effort ?? current?.thinkingLevel, fast: fast ?? carriesFast)
        guard let session = remoteSession else {
            guard confirmedTransfer == nil else { return }
            Haptics.tick()
            app?.remote.chooseNewChatModel(selection)
            return
        }
        guard let app, let host = app.remote.host?.id, isViewingRemoteChat(session.id, host: host) else { return }
        if session.model == nil && RemoteProviders.isNamedCodex(model.provider) {
            app.showToast("exclamationmark.triangle", "Reconnect to see the provider this chat uses before switching.")
            return
        }
        let transfer = modelHistoryTransfer(to: model.provider)
        if let transfer {
            guard canSwitchCodexLogin, transfer == confirmedTransfer else { return }
        } else if confirmedTransfer != nil {
            return
        }
        Haptics.tick()
        let nextTier: String?? = if let fast, !model.availableServiceTiers.isEmpty {
            .some(fast ? "priority" : nil)
        } else {
            nil
        }
        updateRemote(session) {
            $0.model = selection
            if let nextTier { $0.serviceTier = nextTier }
        } call: { client, host in
            if let transfer, await client.account != transfer.account { throw CancellationError() }
            try await client.update(session.id, host: host, model: selection, historyTransferFrom: transfer?.from, serviceTier: nextTier)
        }
    }

    /// Sets OpenAI service tier (`auto`, `default`, `priority`, `flex`, or nil for default) for the open Mac chat.
    func setRemoteServiceTier(_ tier: String?) {
        let normalized = tier == "auto" ? nil : tier
        let isFast = normalized == "priority"
        guard let session = remoteSession else {
            if var choice = app?.remote.newChat.model {
                choice.fastMode = isFast
                app?.remote.chooseNewChatModel(choice)
            }
            Haptics.tick()
            return
        }
        Haptics.tick()
        var updatedModel = session.model
        if updatedModel != nil { updatedModel?.fastMode = isFast }
        updateRemote(session) {
            $0.serviceTier = normalized
            if let updatedModel { $0.model = updatedModel }
        } call: { client, host in
            try await client.update(session.id, host: host, model: updatedModel, serviceTier: .some(normalized))
        }
    }

    func setRemoteAccess(_ mode: RemotePermissionMode) {
        Haptics.tick()
        guard let session = remoteSession else {
            app?.remote.newChat.access = mode
            return
        }
        updateRemote(session) { $0.permissionMode = mode } call: { client, host in
            try await client.update(session.id, host: host, permissionMode: mode)
        }
    }

    var canChangeRemotePlan: Bool {
        guard target == .mac, let remote = app?.remote, let host = remote.host?.id else { return false }
        let supported = remote.features.contains(.planMode)
        guard let session = remoteSession else { return supported || remote.newChat.planMode }
        return supported && session.knowsToolState && isViewingRemoteChat(session.id, host: host) && remote.isReady
    }

    /// Whether the open chat's access and plan mode are known: a chat opened from its list row learns its plan mode
    /// from its record, so until then the composer doesn't show one it would have to take back.
    var knowsRemoteAccess: Bool { remoteSession?.knowsToolState ?? true }

    /// Why the open chat's access can't be learned yet: its Mac can't be reached, or the chat's link is reconnecting.
    var remoteAccessUnavailableReason: String? {
        app?.remote.unreachableReason ?? (remoteLinkState == .reconnecting ? "Reconnecting…" : nil)
    }

    var remotePlanMode: Bool {
        remoteSession?.planMode ?? (app?.remote.newChat.planMode ?? false)
    }

    var canBuildRemotePlan: Bool {
        guard canChangeRemotePlan, let session = remoteSession, !isRunning, !attachments.isSending,
              !sendingProviderCommand, pendingSuspension == nil, pendingOutbox.isEmpty else { return false }
        return session.planIsReady(after: remotePlanReply)
    }

    private var remotePlanReply: RemoteMessage? {
        // Tool results can arrive after the final answer as projected images or trailing system rows. They belong to the
        // finished turn and must not hide Build; a newer prompt or steer still does.
        let roles: Set<String> = ["user", "assistant", "steering"]
        return transcript.messages.last { roles.contains($0.role) }
            ?? remoteHistory.turns.last.flatMap { remoteHistory.messages(of: $0).last { roles.contains($0.role) } }
    }

    func setRemotePlanMode(_ on: Bool) {
        guard canChangeRemotePlan, !changingRemotePlan, !on || app?.remote.features.contains(.planMode) == true else { return }
        Haptics.tick()
        guard remoteSession != nil else {
            app?.remote.newChat.planMode = on
            return
        }
        changeRemotePlan(to: on)
    }

    @discardableResult
    func buildRemotePlan() -> Task<Void, Never>? {
        guard canBuildRemotePlan, !changingRemotePlan, let app else { return nil }
        guard app.remote.isDemo || app.remote.features.contains(.atomicPlanApproval) else {
            app.showToast("arrow.down.circle", "Update Aux on your Mac to build this plan from here.")
            return nil
        }
        guard let replyAt = remotePlanReply?.timestamp else { return nil }
        Haptics.tick()
        return changeRemotePlan(to: false, approvedReply: replyAt)
    }

    @discardableResult
    private func changeRemotePlan(to on: Bool, approvedReply: Date? = nil) -> Task<Void, Never>? {
        guard let app, let session = remoteSession, let host = remoteHostID,
              app.remote.host?.id == host, let account = app.remote.account else { return nil }
        changingRemotePlan = true
        return Task {
            defer { changingRemotePlan = false }
            @MainActor func isCurrent() -> Bool {
                app.remote.account == account && app.remote.host?.id == host && isViewingRemoteChat(session.id, host: host)
            }
            do {
                if !app.remote.isDemo {
                    guard await app.remote.client.account == account, isCurrent() else { return }
                }
                let confirmed: Bool
                if app.remote.isDemo {
                    confirmed = on
                } else if let approvedReply {
                    confirmed = try await app.remote.client.approvePlan(of: session.id, host: host, replyAt: approvedReply,
                                                                       prompt: "Go ahead with the plan.", id: UUID())
                } else {
                    confirmed = try await app.remote.client.setPlanMode(on, of: session.id, host: host)
                }
                guard isCurrent(), var current = remoteSession else { return }
                current.planMode = confirmed
                remoteSession = current
                app.remote.upsert(current)
                if approvedReply != nil, app.remote.isDemo, current.status == .idle, !isRunning, pendingOutbox.isEmpty, pendingSuspension == nil {
                    sendRemote("Go ahead with the plan.", planApproval: true)
                } else if approvedReply != nil {
                    await loadRemote()
                }
            } catch {
                guard isCurrent() else { return }
                app.showToast("exclamationmark.triangle", error.localizedDescription)
                await loadRemote()
            }
        }
    }

    private struct QuestionSubmission {
        let scope: RemoteQuestionDrafts.Scope
        let answers: [(id: String, header: String, text: String, indices: [Int]?, files: [RemoteQuestionDrafts.Evidence])]
        let composerDraft: String?
    }

    func questionScope(for suspension: RemoteSuspension) -> RemoteQuestionDrafts.Scope? {
        guard suspension.kind == .question, let remote = app?.remote, let account = remote.account,
              let host = remote.host?.id, let session = remoteSession, isViewingRemoteChat(session.id, host: host) else { return nil }
        let independent = activeProviderQuestions.contains { $0.id == suspension.id && $0.suspension.toolCallID == suspension.toolCallID }
        let blocking = pendingSuspension?.id == suspension.id && pendingSuspension?.toolCallID == suspension.toolCallID
        guard blocking || independent else { return nil }
        return .init(account: account, host: host, chat: session.id, suspension: suspension.id, toolCall: suspension.toolCallID)
    }

    func answeringQuestion(_ suspension: RemoteSuspension) -> Bool {
        answeringSuspension == suspension.id || questionScope(for: suspension).map(providerQuestionActions.contains) == true
    }

    func providerQuestionMatchesModel(_ question: RemoteProviderQuestion) -> Bool {
        question.provider == nil || question.provider == remoteSession?.model?.provider
    }

    func submitQuestions(_ suspension: RemoteSuspension, composerAnswer: String? = nil) {
        guard let scope = questionScope(for: suspension), !answeringQuestion(suspension),
              !questionDrafts.isImporting(scope), !suspension.questions.isEmpty else { return }
        let independent = activeProviderQuestions.first { $0.id == suspension.id }
        if let independent {
            guard independent.status == .pending, providerQuestionMatchesModel(independent), composerAnswer == nil else { return }
        }
        if let composerAnswer, suspension.questions.count == 1, let question = suspension.questions.first {
            questionDrafts.updateAnswer(question, in: scope) { $0.typed = composerAnswer }
        }
        let draft = questionDrafts.draft(scope)
        let answers = suspension.questions.map { question in
            let answer = draft.answer(question.id)
            return (id: question.id, header: question.header, text: answer.response(for: question),
                    indices: answer.selectedIndices(for: question), files: answer.files)
        }
        guard answers.allSatisfy({ !$0.text.isEmpty || (independent != nil && !$0.files.isEmpty) }) else {
            questionDrafts.note("Answer every question before submitting.", scope: scope)
            return
        }
        let submission = QuestionSubmission(scope: scope, answers: answers, composerDraft: composerAnswer == nil ? nil : self.draft)
        questionDrafts.note(nil, scope: scope)
        if let independent {
            Task { await finishProviderQuestion(independent, submission: submission) }
        } else {
            respond(to: suspension, with: .answers(answers.map { ($0.header, $0.text) }), question: submission)
        }
    }

    func resumeProviderQuestion(_ question: RemoteProviderQuestion) async {
        guard question.status == .sending, providerQuestionMatchesModel(question) else { return }
        await finishProviderQuestion(question)
    }

    func dismissProviderQuestion(_ question: RemoteProviderQuestion) async {
        guard question.status == .pending else { return }
        await finishProviderQuestion(question, dismissing: true)
    }

    private func finishProviderQuestion(_ question: RemoteProviderQuestion, submission: QuestionSubmission? = nil, dismissing: Bool = false) async {
        guard let app, let scope = questionScope(for: question.suspension), activeProviderQuestions.contains(question),
              providerQuestionActions.insert(scope).inserted else { return }
        questionDrafts.note(nil, scope: scope)
        Haptics.tap()
        defer { providerQuestionActions.remove(scope) }
        do {
            if !app.remote.isDemo {
                try await confirmQuestionScope(scope, suspension: question.suspension)
                if dismissing {
                    try await app.remote.client.reject(question.suspension, in: scope.chat, host: scope.host,
                                                       reason: "Dismissed by the user.")
                } else {
                    let response = if let submission { try await questionResponse(submission, suspension: question.suspension) }
                                   else { RemoteSuspensionResponse.resumeProviderQuestion }
                    try await app.remote.client.resolve(question.suspension, in: scope.chat, host: scope.host, with: response)
                }
            }
            questionDrafts.clear(scope)
            guard questionScope(for: question.suspension) == scope else { return }
            providerQuestionRevision += 1
            remoteSession?.providerQuestions.removeAll { $0.id == question.id }
            if let latest = remoteSession { app.remote.upsert(latest) }
            Haptics.success()
        } catch is CancellationError {
        } catch {
            guard questionScope(for: question.suspension) == scope else { return }
            // The Mac may already have saved this answer before the connection dropped.
            questionDrafts.note(error.localizedDescription, scope: scope)
            Haptics.error()
            if !app.remote.isDemo {
                await refreshProviderQuestions(scope)
            }
        }
    }

    private func refreshProviderQuestions(_ scope: RemoteQuestionDrafts.Scope) async {
        let revision = providerQuestionRevision
        guard let app, let latest = try? await app.remote.client.session(scope.chat, host: scope.host),
              app.remote.account == scope.account, app.remote.host?.id == scope.host,
              isViewingRemoteChat(scope.chat, host: scope.host), revision == providerQuestionRevision else { return }
        let snapshot = reconcileProviderQuestions(latest, account: scope.account, host: scope.host, revision: revision)
        providerQuestionRevision += 1
        remoteSession?.providerQuestions = snapshot.providerQuestions
        if let session = remoteSession { app.remote.upsert(session) }
    }

    private func reconcileProviderQuestions(_ latest: RemoteSession, account: String, host: String, revision: Int) -> RemoteSession {
        // A read that started before an answer was acknowledged cannot reopen its card.
        guard revision == providerQuestionRevision else {
            var snapshot = latest
            snapshot.providerQuestions = remoteSession?.providerQuestions ?? []
            return snapshot
        }
        for question in latest.providerQuestions where !question.status.isOpen {
            questionDrafts.clear(.init(account: account, host: host, chat: latest.id, suspension: question.id, toolCall: question.id))
        }
        return latest
    }

    private func questionResponse(_ question: QuestionSubmission, suspension: RemoteSuspension) async throws -> RemoteSuspensionResponse {
        guard let remote = app?.remote else { throw CancellationError() }
        let scope = question.scope
        let withFiles = question.answers.contains { !$0.files.isEmpty }
        guard !withFiles || remote.features.contains(.questionEvidence) else {
            throw RemoteError(code: "QUESTION_EVIDENCE_UNAVAILABLE", message: "Update Aux on your Mac to send this question’s evidence.")
        }
        var answers: [RemoteSuspensionResponse.QuestionAnswer] = []
        for answer in question.answers {
            var files: [RemoteAttachment] = []
            for evidence in answer.files {
                try await confirmQuestionScope(scope, suspension: suspension)
                let attachment: RemoteAttachment
                if let uploaded = evidence.uploaded {
                    attachment = uploaded
                } else {
                    attachment = try await remote.client.upload(questionDrafts.file(evidence), name: evidence.name,
                                                                mimeType: evidence.mimeType, to: scope.chat, host: scope.host,
                                                                receiptID: evidence.id,
                                                                question: .init(toolCallID: scope.toolCall, suspensionID: scope.suspension))
                    questionDrafts.updateAnswer(answer.id, in: scope) { draft in
                        if let index = draft.files.firstIndex(where: { $0.id == evidence.id }) {
                            draft.files[index].uploaded = attachment
                        }
                    }
                }
                files.append(attachment)
            }
            answers.append(.init(header: answer.header, answer: answer.text, attachments: files, selectedIndices: answer.indices))
        }
        try await confirmQuestionScope(scope, suspension: suspension)
        return .answersWithEvidence(answers)
    }

    private func confirmQuestionScope(_ scope: RemoteQuestionDrafts.Scope, suspension: RemoteSuspension) async throws {
        try Task.checkCancellation()
        guard await app?.remote.client.account == scope.account, questionScope(for: suspension) == scope else {
            throw CancellationError()
        }
    }

    /// Answers the Mac chat's open card. The run picks up on the Mac once it's in.
    func respond(to suspension: RemoteSuspension, with response: RemoteSuspensionResponse) {
        respond(to: suspension, with: response, question: nil)
    }

    private func respond(to suspension: RemoteSuspension, with response: RemoteSuspensionResponse, question: QuestionSubmission?) {
        guard let app, let action = suspensionAction(for: suspension),
              suspensionActions.insert(action).inserted else { return }
        switch response {
        case .permission(false, _), .confirmation(false, _), .reply, .secretCancel: Haptics.close()
        case .choice(let choice) where !choice.allows: Haptics.close()
        default: if question != nil { Haptics.tap() } else { Haptics.success() }
        }
        Task {
            defer { suspensionActions.remove(action) }
            do {
                if !app.remote.isDemo {
                    let outgoing = if let question { try await questionResponse(question, suspension: suspension) } else { response }
                    try await app.remote.client.resolve(suspension, in: action.session, host: action.host, with: outgoing)
                }
                if let question {
                    questionDrafts.clear(question.scope)
                    if app.remote.account == question.scope.account,
                       isViewingRemoteChat(question.scope.chat, host: question.scope.host),
                       let sent = question.composerDraft, draft == sent { draft = "" }
                    Haptics.success()
                }
                Notifier.shared.cancelCardAlerts(forMacChat: action.session)
                guard suspensionAction(for: suspension) == action else { return }
                remoteSession?.suspension?.isOpen = false
                remoteSession?.status = .running
                if let latest = remoteSession { app.remote.upsert(latest) }
                justAnsweredNeedsYou = !nextNeedsYouSessions.isEmpty
                transcript.setRunning(true)
                renderRemote()
                if remoteTasks.isEmpty { attachRemote() }
                if app.remote.isDemo { demoRemoteReply(after: response, suspension: suspension) }
            } catch let error as RemoteError where error.code == "NOT_FOUND" || error.code == "CONFLICT" {
                guard suspensionAction(for: suspension) == action else { return }
                await loadRemote()
                if let question, questionScope(for: suspension) == question.scope {
                    questionDrafts.note(error.localizedDescription, scope: question.scope)
                } else {
                    app.showToast("checkmark.circle", "Already answered on your Mac")
                }
            } catch is CancellationError {
            } catch {
                guard suspensionAction(for: suspension) == action else { return }
                Haptics.error()
                if let question { questionDrafts.note(error.localizedDescription, scope: question.scope) }
                app.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    /// A notification's Allow Once or Decline, for the approval this chat is waiting on.
    func answerApproval(_ id: String?, decision: RemoteApprovalDecision) {
        guard let suspension = pendingSuspension, suspension.id == id,
              let answer = suspension.quickAnswer(decision, chatMode: remoteSession?.permissionMode) else { return }
        respond(to: suspension, with: answer)
    }

    /// The question card's Cancel: stops the run and drops the questions, as the desktop does.
    func cancelQuestions(_ suspension: RemoteSuspension) {
        guard let app, suspension.kind == .question, let action = suspensionAction(for: suspension),
              suspensionActions.insert(action).inserted else { return }
        let scope = questionScope(for: suspension)
        Haptics.close()
        Task {
            defer { suspensionActions.remove(action) }
            do {
                if !app.remote.isDemo { try await app.remote.client.interrupt(action.session, host: action.host) }
                if let scope { questionDrafts.clear(scope) }
                Notifier.shared.cancelCardAlerts(forMacChat: action.session)
                guard suspensionAction(for: suspension) == action else { return }
                remoteSession?.suspension = nil
                remoteSession?.status = .interrupted
                if let latest = remoteSession { app.remote.upsert(latest) }
                transcript.setRunning(false)
                renderRemote()
            } catch {
                guard suspensionAction(for: suspension) == action else { return }
                app.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    private func suspensionAction(for suspension: RemoteSuspension) -> SuspensionAction? {
        guard pendingSuspension?.id == suspension.id, let host = app?.remote.host?.id, let session = remoteSession else { return nil }
        return SuspensionAction(host: host, session: session.id, suspension: suspension.id)
    }

    func setProviderOption(_ optionID: String, value: String, generation: String) async {
        guard let app, let key = providerDraftKey, var runtime = activeProviderRuntime, runtime.generation == generation,
              let index = runtime.options.firstIndex(where: { $0.id == optionID }),
              runtime.options[index].value != value, runtime.options[index].choices.contains(where: { $0.value == value }),
              !changingProviderOption else { return }
        providerOptionChange = key
        let revision = cliStatusRevision
        defer { if providerOptionChange == key { providerOptionChange = nil } }
        do {
            if app.remote.isDemo {
                runtime.options[index].value = value
            } else {
                guard await app.remote.client.account == key.account, providerDraftKey == key,
                      activeProviderRuntime?.generation == generation else { return }
                runtime = try await app.remote.client.setProviderOption(in: key.chat, host: key.host, generation: generation,
                                                                       optionID: optionID, value: value)
            }
            guard providerDraftKey == key, runtime.matches(remoteSession?.model), activeProviderRuntime?.generation == generation,
                  cliStatusRevision == revision else { return }
            cliStatusRevision += 1
            remoteCLIStatus?.runtime = runtime
        } catch {
            if providerDraftKey == key { app.showToast("exclamationmark.triangle", error.localizedDescription) }
        }
    }

    private func providerSendIsCurrent(_ key: ProviderDraftKey, invocations: [RemoteProviderInvocation]) -> Bool {
        guard providerDraftKey == key, !isRunning, remoteSession?.status.isSettled == true, pendingSuspension == nil,
              let runtime = activeProviderRuntime else { return false }
        return invocations.allSatisfy(runtime.admit)
    }

    private func sendProviderCommands(_ text: String, invocations: [RemoteProviderInvocation]) {
        guard let app else { return }
        guard invocations.count <= 16 else {
            app.showToast("exclamationmark.triangle", "Send up to 16 provider commands at a time.")
            return
        }
        guard let key = providerDraftKey, providerSendIsCurrent(key, invocations: invocations) else {
            let message = isRunning || pendingSuspension != nil
                ? "Wait for this turn to finish before sending a provider command."
                : "This provider session changed. Choose the command again."
            app.showToast("exclamationmark.triangle", message)
            return
        }
        let prompt = remotePrompt(text)
        let files = attachments.items.map(\.id)
        let original = draft
        let page = attachedPage
        let prior = providerDrafts[key]?.admission
        let admission = if let prior, prior.text == prompt, prior.files == files { prior }
            else { ProviderDraft.Admission(id: UUID().uuidString, created: .now, text: prompt, files: files) }
        providerDrafts[key]?.admission = admission
        keepProviderDrafts()

        let delivery = UUID()
        providerDeliveryID = delivery
        Haptics.tap()
        attachments.delivery = Task { [weak self] in
            guard let self else { return }
            defer {
                if self.providerDeliveryID == delivery {
                    self.providerDeliveryID = nil
                    self.attachments.delivery = nil
                }
            }
            do {
                if !app.remote.isDemo {
                    try await self.confirmProviderSend(key, invocations: invocations)
                    let uploaded = try await self.attachments.upload(to: key.chat, host: key.host, with: app.remote.client)
                    let beforeSend: @Sendable () async throws -> Void = { [weak self] in
                        guard let self else { throw CancellationError() }
                        try await self.confirmProviderSend(key, invocations: invocations)
                    }
                    if self.socketReady, let socket = self.socket, self.isViewingRemoteChat(key.chat, host: key.host) {
                        try await socket.admitLivePrompt(prompt, attachments: uploaded, id: admission.id, at: admission.created,
                                                         providerInvocations: invocations, beforeSend: beforeSend)
                    } else {
                        let stream = try await app.remote.client.chatSocket(host: key.host, session: key.chat)
                        try await stream.admitPrompt(prompt, attachments: uploaded, id: admission.id, at: admission.created,
                                                     providerInvocations: invocations, beforeSend: beforeSend)
                    }
                }
                guard self.providerDraftKey == key else { return }
                self.stagedRewind = nil
                if self.providerDrafts[key]?.admission?.id == admission.id {
                    if self.draft == original { self.draft = "" }
                    else { self.setProviderDraft(self.selectedProviderCommands.filter { !invocations.contains($0) }) }
                }
                if self.attachedPage == page { self.attachedPage = nil }
                if self.attachments.items.map(\.id) == files {
                    self.attachments.delivery = nil
                    self.attachments.clear()
                }
                Haptics.success()
                if !app.remote.isDemo, !self.socketReady { await self.loadRemote() }
            } catch is CancellationError {
            } catch {
                if self.providerDraftKey == key { app.showToast("exclamationmark.triangle", error.localizedDescription) }
            }
        }
    }

    private func confirmProviderSend(_ key: ProviderDraftKey, invocations: [RemoteProviderInvocation]) async throws {
        try Task.checkCancellation()
        guard await app?.remote.client.account == key.account, providerSendIsCurrent(key, invocations: invocations) else {
            throw RemoteError(code: "PROVIDER_SESSION_CHANGED", message: "This provider session changed. Choose the command again.")
        }
    }

    static func remotePrompt(_ text: String, page: PageContext?, mentions: [ComposerMention] = [], priorMessages: [DisplayMessage]) -> String {
        var parts = [text]
        let prior = priorMessages.filter { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !$0.isStreaming && $0.error == nil }
        if !prior.isEmpty {
            let transcript = prior.map { message -> String in
                var entry = "\(message.role == .user ? "User" : "Aux"): \(message.text)"
                if !message.citations.isEmpty {
                    let sources = message.citations.map { "[\($0.id)] \($0.title) (\($0.url.absoluteString))" }.joined(separator: "\n")
                    entry += "\nSources:\n\(sources)"
                }
                return entry
            }.joined(separator: "\n\n")
            parts.append("Conversation so far on the phone:\n\n\(transcript)")
        }
        // The Mac's model fits what it's sent to its own window, so a page goes as whole as the Mac takes.
        if let page {
            parts.append(AuxPrompts.pageContext(page, pageCharacters: ModelBudget.macMessage, selectionCharacters: ModelBudget.macMessage))
        }
        for mention in mentions {
            parts.append(mention.formattedContextBlock)
        }
        return parts.joined(separator: "\n\n")
    }

    /// The person's own words from a Mac prompt, stripping any phone-side handoff transcript, `<page>`, or `<context>` blocks.
    nonisolated static func userDisplayText(of wireText: String) -> String {
        for marker in [
            "\n\nConversation so far on the phone:\n\n",
            "\n\nThe user is looking at the attached page.",
            "\n\nThe user has this page open.",
            "\n\n<page ",
            "\n\n<context ",
        ] {
            if let range = wireText.range(of: marker) {
                return String(wireText[..<range.lowerBound])
            }
        }
        return wireText
    }

    private func remotePrompt(_ text: String) -> String {
        Self.remotePrompt(text, page: attachedPage, mentions: attachedMentions,
                          priorMessages: remoteSession == nil && transcript.messages.isEmpty ? messages : [])
    }

    private func sendRemote(_ text: String, planApproval: Bool = false, clearDraft: Bool = true, followUp: ChatFollowUp = .steer) {
        guard let app else { return }
        if let remoteHostID, app.remote.host?.id != remoteHostID {
            app.showToast("exclamationmark.triangle", "This chat belongs to another Mac.")
            return
        }
        if !planApproval, remoteSession == nil, transcript.messages.isEmpty, !messages.isEmpty {
            seededRemoteHistory = messages.filter { !$0.isStreaming && $0.error == nil }
        }
        let sentPage = planApproval ? nil : attachedPage
        let prompt = planApproval ? text : remotePrompt(text)
        if let suspension = pendingSuspension {
            switch suspension.kind {
            case .question:
                let questions = suspension.questions
                if questions.count == 1 { return submitQuestions(suspension, composerAnswer: text) }
            case .approval where suspension.approval?.allowsReply == true:
                if clearDraft { draft = "" }
                return respond(to: suspension, with: .reply(text))
            case .confirmation:
                if clearDraft { draft = "" }
                return respond(to: suspension, with: .confirmation(confirm: false, instruction: text))
            default:
                break
            }
        }
        let remote = app.remote
        if !remote.isDemo, let account = remote.account, let host = remote.host {
            let useOutbox = outboxWaitingForMac || !pendingOutbox.isEmpty
                || (remote.features.contains(.durableChatCommand) && !isRunning && pendingSuspension == nil)
            if useOutbox {
                do {
                    let choice = remoteSession == nil ? (pendingOutbox.first?.newChat ?? remote.newChatRequest) : nil
                    let item = try remote.outbox.enqueue(text: prompt, attachments: planApproval ? [] : attachments.items, account: account,
                                                         host: host, session: remoteSession?.id ?? outboxSession,
                                                         chatTitle: remoteSession?.displayTitle, newChat: choice)
                    if remoteSession == nil {
                        outboxSession = item.session
                        remote.newChat.worktreeBranch = nil
                        remote.newChat.worktreeBase = nil
                    }
                    stagedRewind = nil
                    pendingSend = UUID()
                    remoteHostID = host.id
                    transcript.appendLocalPrompt(prompt, attachments: planApproval ? [] : attachments.items.map(\.preview), at: item.date)
                    renderRemote()
                    if !planApproval {
                        if clearDraft { draft = "" }
                        attachedPage = nil
                        attachedMentions = []
                        attachments.clear()
                    }
                    Haptics.tap()
                    if chatTitle.isEmpty { chatTitle = AuxPrompts.chatTitle(for: text) }
                } catch {
                    app.showToast("exclamationmark.triangle", "Couldn’t queue the message. \(error.localizedDescription)")
                }
                return
            }
        }
        if !planApproval {
            lastSentAttachedPage = sentPage
            if clearDraft { draft = "" }
            attachedPage = nil
            attachedMentions = []
        }
        stagedRewind = nil
        Haptics.tap()
        pendingSend = UUID()
        transcript.appendLocalPrompt(prompt, attachments: planApproval ? [] : attachments.items.map(\.preview))
        if chatTitle.isEmpty { chatTitle = AuxPrompts.chatTitle(for: text) }
        if remoteSession == nil {
            startRemote(prompt)
        } else if isRunning || pendingSuspension != nil {
            // A paused run takes it once it's answered; a working one folds it in now.
            command(pendingSuspension == nil && followUp == .steer ? .steer(prompt) : .queue(prompt))
        } else {
            transcript.setRunning(true)
            command(.prompt(prompt), includesComposerFiles: !planApproval)
        }
        renderRemote()
        Task { await Notifier.shared.requestIfNeeded() }
        if app.remote.isDemo {
            // The sample Mac has nowhere to put files: what's attached shows as sent.
            attachments.clear()
            demoRemoteReply(after: nil)
        }
    }

    func liveOutboxChat(_ item: OutboxPrompt) -> RemoteOutbox.LiveChat? {
        guard let remote = app?.remote, remote.account == item.account, remote.host?.id == item.host,
              remote.features.contains(.durableChatCommand), isViewingRemoteChat(item.session, host: item.host),
              let remoteSession, socketReady, let socket, !socket.isClosed else { return nil }
        // A local `.suspended` status without an open suspension card may be stale: let the outbox check the Mac directly.
        if remoteSession.status == .suspended, pendingSuspension == nil, !isRunning, !transcript.isRunning {
            return nil
        }
        let busy = isRunning || transcript.isRunning || remoteSession.status == .suspended || pendingSuspension != nil
        return .init(session: remoteSession, socket: socket, isBusy: busy)
    }

    /// Sends messages still waiting in the Mac chat's queue when the chat is settled (e.g. paused after Stop).
    func resumeMacQueue() {
        guard let app, app.remote.isReady, !app.remote.isDemo,
              target == .mac, usesRemote, !isRunning, pendingSuspension == nil, remoteSession != nil else { return }
        Haptics.tap()
        transcript.setRunning(true)
        command(.resume, includesComposerFiles: false)
        renderRemote()
    }

    /// Wakes a chat socket sleeping in reconnect backoff when Aux returns to the foreground.
    func wakeRemoteIfReconnecting() {
        guard target == .mac, usesRemote, remoteSession != nil, remoteLinkState == .reconnecting,
              app?.remote.isReady == true else { return }
        attachRemote()
    }

    func outboxAdmitted(_ item: OutboxPrompt, session: RemoteSession) async {
        guard target == .mac, item.host == app?.remote.host?.id,
              item.session == remoteSession?.id || item.session == outboxSession else { return }
        if socketReady, socket?.isClosed == false { return }
        if remoteSession == nil {
            remoteSession = session
            chatID = session.id
            rekeyDraft()
            outboxSession = nil
            if let title = session.title { chatTitle = title }
            if item.firstSend == .oneRequest, session.status == .running {
                // A new chat has no earlier turns. The socket replays its current turn, or reloads
                // the saved result if it finished before we attached.
                transcript.appendLocalPrompt(item.text, at: item.date)
                transcript.setRunning(true)
                renderRemote()
                attachRemote()
                return
            }
        }
        await loadRemote()
        if isViewingRemoteChat(item.session, host: item.host), remoteTasks.isEmpty || remoteLinkState == .reconnecting {
            attachRemote()
        }
    }

    var mcpAppScope: McpAppScope? {
        guard target == .mac, !isSubagentChat, let remote = app?.remote, remote.isReady,
              remote.features.contains(.mcpApps), let account = remote.account,
              let host = remoteHostID, remote.host?.id == host, let session = remoteSession?.id else { return nil }
        return .init(account: account, host: host, session: session)
    }

    func addMcpAppText(_ text: String, scope: McpAppScope) throws {
        guard mcpAppScope == scope else { throw CancellationError() }
        draft += draft.isEmpty || draft.hasSuffix("\n") ? text : "\n" + text
    }

    private func previewKey(_ preview: RemoteDevelopmentPreview) -> RemotePreviewPreferences.Key? {
        guard let account = app?.remote.account, let host = remoteHostID,
              let project = remoteSession?.projectID else { return nil }
        return .init(account: account, host: host, project: project, service: preview.id)
    }

    var canFollowDevelopmentPreview: Bool { remoteSession?.projectID != nil && remoteHostID != nil }
    var followingDevelopmentPreview: Bool {
        followsPairedDevelopmentPreviews || developmentPreviews.contains(where: followsDevelopmentPreview)
    }

    private var pairedPreviewKey: RemotePreviewPreferences.Key? {
        guard let account = app?.remote.account, let host = remoteHostID, let project = remoteSession?.projectID else { return nil }
        return .init(account: account, host: host, project: project, service: "paired")
    }

    var followsPairedDevelopmentPreviews: Bool {
        pairedPreviewKey.map(previewPreferences.follows) ?? false
    }

    func setFollowPairedDevelopmentPreviews(_ follow: Bool) {
        guard let key = pairedPreviewKey else { return }
        previewPreferences.setFollow(follow, key: key, ready: pairedDevelopmentPreviews.compactMap(\.readyAt).max())
    }

    var previewAlertsEnabled: Bool {
        pairedPreviewKey.flatMap(previewPreferences.alert) != nil
    }

    var previewAlertsBusy: Bool {
        pairedPreviewKey.map(changingPreviewAlerts.contains) ?? false
    }

    func clearPreviewAlerts(account: String, host: String? = nil) {
        previewPreferences.clearAlerts(account: account, host: host)
    }

    func setPreviewAlerts(_ enabled: Bool) async {
        guard let app, let key = pairedPreviewKey, let session = remoteSession?.id,
              app.remote.features.contains(.previewReadyAlerts), !changingPreviewAlerts.contains(key) else { return }
        let previous = previewPreferences.alert(key)
        guard enabled != (previous != nil) else { return }
        changingPreviewAlerts.insert(key)
        defer { changingPreviewAlerts.remove(key) }
        do {
            if enabled {
                guard await Notifier.shared.requestIfNeeded() else {
                    app.showToast("bell.slash", "Allow Aux notifications in Settings to be notified when a preview is ready.")
                    return
                }
                guard pairedPreviewKey == key, remoteSession?.id == session else { return }
                await app.remote.enableAlerts(ask: false)
                let id = UUID()
                try await app.remote.client.startPreviewAlerts(id, account: key.account, host: key.host, chat: session)
                guard app.remote.account == key.account, !app.remote.needsPairing else { return }
                previewPreferences.setAlert(id, for: key)
            } else if let previous {
                try await app.remote.client.stopPreviewAlerts(previous, account: key.account, host: key.host)
                previewPreferences.setAlert(nil, for: key)
            }
        } catch {
            if app.remote.account == key.account { app.showToast("bell.slash", error.localizedDescription) }
        }
    }

    private func visiblePreviewRegistration(_ id: UUID) -> RemotePreviewPreferences.Key? {
        guard let app, app.chatIsInFront, let key = pairedPreviewKey,
              app.remote.host?.id == key.host, previewPreferences.alert(key) == id else { return nil }
        return key
    }

    func isShowingPreviewNotice(_ notice: RemotePreviewNotice) async -> Bool {
        guard let app, let key = visiblePreviewRegistration(notice.registration),
              let target = await app.remote.client.connectedTarget(of: notice, account: key.account, host: key.host),
              visiblePreviewRegistration(notice.registration) == key,
              target.project == key.project, target.session == remoteSession?.id else { return false }
        guard let shown = activePairedPreview else { return true }
        return shown.account == key.account && shown.host == key.host && shown.session == target.session &&
            shown.preview.id == target.preview.id && shown.preview.readyAt == target.preview.readyAt &&
            shown.preview.readyURL == target.preview.readyURL
    }

    func openPreviewNotice(_ notice: RemotePreviewNotice) async {
        guard let app else { return }
        await app.remote.start()
        guard let account = app.remote.account, let key = previewPreferences.keyForAlert(notice.registration, account: account) else { return }
        do {
            guard let saved = try await app.remote.client.target(of: notice, account: account, host: key.host),
                  saved.project == key.project else {
                if app.remote.account == account { app.showToast("link", "This preview is no longer available on your Mac.") }
                return
            }
            guard previewPreferences.alert(key) == notice.registration, app.remote.account == account else { return }
            if let ready = saved.preview.readyAt { _ = previewPreferences.take(ready, key: key) }
            await app.remote.openChat(saved.session, host: key.host, requiredAccount: account)
            guard previewPreferences.alert(key) == notice.registration, app.remote.account == account,
                  remoteSession?.projectID == key.project, isViewingRemoteChat(saved.session, host: key.host),
                  let url = saved.preview.readyURL else { return }
            showPairedDevelopmentPreview(url, preview: saved.preview)
        } catch {
            if app.remote.account == account { app.showToast("link", error.localizedDescription) }
        }
    }

    func followsDevelopmentPreview(_ preview: RemoteDevelopmentPreview) -> Bool {
        previewKey(preview).map(previewPreferences.follows) ?? false
    }

    func setFollowDevelopmentPreview(_ follow: Bool, _ preview: RemoteDevelopmentPreview) {
        guard let key = previewKey(preview) else { return }
        previewPreferences.setFollow(follow, key: key, ready: preview.readyAt)
    }

    private struct DevelopmentPreviews {
        var serve: [RemoteDevelopmentPreview] = []
        var paired: [RemotePairedDevelopmentPreview] = []
        var servers: [RemoteDevServer] = []
    }

    /// Reads the active chat's running dev servers, and the services this paired Mac advertises for it.
    private func loadDevelopmentPreviews(checkCapabilities: Bool = false) async throws -> DevelopmentPreviews {
        guard let remote = app?.remote, let host = remoteHostID, let session = remoteSession?.id, let account = remote.account,
              host == remote.host?.id else { return .init() }
        if !remote.isReady {
            if remote.needsPairing { throw RemoteError.pairingRequired }
            throw RemoteError(code: "HOST_OFFLINE", message: "The Mac isn’t reachable.")
        }
        var features = remote.features
        // The sample Mac (Try a Sample Mac, App Review's way in) answers from its own data in every build.
        if remote.isDemo {
            var demo = DevelopmentPreviews(servers: remote.demoDevServers[session] ?? [])
            #if DEBUG
            demo.serve = features.contains(.tailscalePreviews) ? [RemoteDevelopmentPreview.demo].compactMap { $0 } : []
            demo.paired = features.contains(.pairedPreviews) ? [RemotePairedDevelopmentPreview.demo(session: session)].compactMap { $0 } : []
            #endif
            return demo
        }
        let privatelyPaired = try await remote.client.pairedPrivateHost(host) != nil
        if checkCapabilities {
            guard privatelyPaired else { throw RemoteError.pairingRequired }
            if features.isDisjoint(with: [.tailscalePreviews, .pairedPreviews]) { features = try await remote.client.features(host: host) }
        }
        let serve = privatelyPaired && features.contains(.tailscalePreviews)
        let paired = privatelyPaired && features.contains(.pairedPreviews)
        // A Mac that offers neither has no code.status on its allowlist, and the relay ends the channel for a call it lacks.
        guard serve || paired || features.contains(.codeReview) else { return .init() }
        try Task.checkCancellation()
        guard remoteHostID == host, remoteSession?.id == session, remote.host?.id == host, remote.account == account else { throw CancellationError() }
        let status = try await remote.client.codeStatus(of: session, host: host, previewOnly: true)
        try Task.checkCancellation()
        guard remoteHostID == host, remoteSession?.id == session, remote.host?.id == host, remote.account == account else { throw CancellationError() }
        return .init(serve: serve ? status.mobilePreviews : [],
                     paired: paired ? status.pairedPreviews.filter { $0.belongs(to: session) } : [],
                     servers: status.devServers)
    }

    /// Reads the chat's dev servers and previews again. → whether the Mac answered; when it didn't, the last answer
    /// stays, so a server still running keeps its line and Stop through a dropped call. A chat or Mac change clears it.
    @discardableResult
    func refreshDevelopmentPreviews() async -> Bool {
        let previews: DevelopmentPreviews
        do {
            previews = try await loadDevelopmentPreviews()
            try Task.checkCancellation()
        } catch {
            return false
        }
        developmentPreviews = previews.serve
        pairedDevelopmentPreviews = previews.paired
        devServers = previews.servers
        #if DEBUG
        if app?.remote.isDemo == true, UserDefaults.standard.bool(forKey: "AuxOpenPairedPreviewDemo"),
           let preview = previews.paired.first, activePairedPreview == nil {
            showPairedDevelopmentPreview(preview.readyURL ?? preview.localURL, preview: preview)
            return true
        }
        #endif
        let mostRecent = previews.paired.max { ($0.readyAt ?? .distantPast) < ($1.readyAt ?? .distantPast) }
        if let key = pairedPreviewKey, let preview = mostRecent, let ready = preview.readyAt,
           previewPreferences.take(ready, key: key) {
            showPairedDevelopmentPreview(preview.readyURL ?? preview.localURL, preview: preview)
            return true
        }
        for preview in previews.serve {
            guard let key = previewKey(preview), let ready = preview.readyAt,
                  let destination = preview.mobileDestination(for: preview.readyURL ?? preview.localURL),
                  previewPreferences.take(ready, key: key) else { continue }
            showDevelopmentPreview(destination, preview: preview)
            break
        }
        return true
    }

    /// Whether a Mac address opens here: through a paired or Tailscale preview of the Mac's.
    var opensMacPreviews: Bool {
        guard let features = app?.remote.features else { return false }
        return !features.isDisjoint(with: [.pairedPreviews, .tailscalePreviews])
    }

    /// Stops a dev server the chat's agent started, as the desktop's "Running: … · Stop" does.
    func stopDevServer(_ server: RemoteDevServer) async {
        guard let app, let session = remoteSession?.id, let host = remoteHostID, app.remote.host?.id == host else { return }
        stoppingDevServers.insert(server.id)
        defer { stoppingDevServers.remove(server.id) }
        do {
            if app.remote.isDemo { app.remote.demoDevServers[session]?.removeAll { $0.id == server.id } }
            else { try await app.remote.client.stopDevServer(server, of: session, host: host) }
            devServers.removeAll { $0.id == server.id }
        } catch {
            app.showToast("exclamationmark.triangle", error.localizedDescription)
        }
        await refreshDevelopmentPreviews()
    }

    func openMacLocalLink(_ url: URL) async {
        guard let url = RemoteDevelopmentPreview.macPreviewURL(url), let app else { return }
        guard let session = remoteSession?.id, let host = remoteHostID, app.remote.host?.id == host else {
            app.showToast("link", "Open the Mac chat to view this preview.")
            return
        }
        do {
            let available = try await loadDevelopmentPreviews(checkCapabilities: true)
            guard isViewingRemoteChat(session, host: host) else { return }
            let paired = available.paired.filter { $0.matches(url) }
            if paired.count == 1, let preview = paired.first {
                showPairedDevelopmentPreview(url, preview: preview)
                return
            }
            let matches = available.serve.filter { $0.mobileDestination(for: url) != nil }
            guard matches.count == 1, let preview = matches.first, let destination = preview.mobileDestination(for: url) else {
                let port = url.port ?? (url.scheme?.lowercased() == "https" ? 443 : 80)
                app.showToast("link", "This chat has no available Mac preview on port \(port).")
                return
            }
            showDevelopmentPreview(destination, preview: preview)
        } catch is CancellationError {
        } catch {
            if isViewingRemoteChat(session, host: host) { app.showToast("exclamationmark.triangle", error.localizedDescription) }
        }
    }

    func openPairedDevelopmentPreview(_ preview: RemotePairedDevelopmentPreview) async {
        guard let app else { return }
        do {
            guard let latest = try await loadDevelopmentPreviews().paired.first(where: { $0.id == preview.id }) else {
                app.showToast("link", "This project server is no longer running on your Mac.")
                return
            }
            showPairedDevelopmentPreview(latest.readyURL ?? latest.localURL, preview: latest)
        } catch is CancellationError {
        } catch {
            app.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    private func showPairedDevelopmentPreview(_ source: URL, preview: RemotePairedDevelopmentPreview) {
        guard let app, let account = app.remote.account, let host = remoteHostID, let session = remoteSession?.id,
              app.remote.host?.id == host, preview.belongs(to: session) else { return }
        let previous = activePairedPreview
        let origin = previous?.preview.id == preview.id ? previous?.origin ?? UUID() : UUID()
        guard let destination = preview.destination(for: source, origin: origin) else { return }
        activePairedPreview = .init(id: previous?.id ?? UUID(), origin: origin, account: account, host: host, session: session,
                                    preview: preview, destination: destination)
    }

    func openDevelopmentPreview(_ preview: RemoteDevelopmentPreview) async {
        guard let app else { return }
        do {
            guard let latest = try await loadDevelopmentPreviews().serve.first(where: { $0.id == preview.id }),
                  let destination = latest.mobileDestination(for: latest.readyURL ?? latest.localURL) else {
                app.showToast("link", "This preview is no longer shared from your Mac.")
                return
            }
            showDevelopmentPreview(destination, preview: latest)
        } catch is CancellationError {
        } catch {
            app.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    private func showDevelopmentPreview(_ destination: URL, preview: RemoteDevelopmentPreview) {
        guard let app else { return }
        #if DEBUG
        if app.remote.isDemo { return }
        #endif
        app.sheet = nil
        if let key = previewKey(preview) {
            if let id = previewTabs[key], let current = app.tab(id)?.url,
               current.scheme == destination.scheme, current.host() == destination.host(), current.port == destination.port {
                app.navigate(tabID: id, to: destination)
                app.show(id)
            } else {
                previewTabs[key] = app.open(destination)
            }
        } else {
            app.open(destination)
        }
    }

    private func startRemote(_ prompt: String) {
        guard let app, let host = app.remote.host, host.state == .online else {
            return unsent(app?.remote.host.map { "\($0.name) isn’t reachable right now. Open Aux on it, and check Remote Control is on in Settings › Developers." }
                ?? "Sign in on your Mac first, from Settings › Your Mac.")
        }
        if app.remote.isDemo {
            let worktreeName = app.remote.newChat.wantsWorktree
                ? RemoteStore.NewChat.worktreeBranchName(requested: app.remote.newChat.worktreeBranch, prompt: prompt)
                : nil
            var session = RemoteSession(id: "demo-\(UUID().uuidString.prefix(6))", title: chatTitle, status: .running, projectID: app.remote.newChat.projectID,
                                        model: app.remote.newChatRequest.resolvedModel, permissionMode: app.remote.newChat.access)
            session.createdAt = .now
            session.planMode = app.remote.newChat.planMode
            app.remote.newChat.worktreeBranch = nil
            app.remote.newChat.worktreeBase = nil
            remoteHostID = host.id
            remoteSession = session
            chatID = session.id
            rekeyDraft()
            transcript.setRunning(true)
            app.remote.upsert(session)
            if let worktreeName {
                app.showToast("arrow.triangle.branch", "Worktree \(worktreeName)")
            }
            return
        }
        let choice = app.remote.newChatRequest
        guard attachments.items.isEmpty, !choice.wantsWorktree else { return deliver(.prompt(prompt)) }
        remoteHostID = host.id
        let requestID = UUID().uuidString
        let id = RemoteControl.sessionID(for: requestID)
        startingRemote = true
        task = Task {
            @MainActor func adopt(_ session: RemoteSession) {
                startingRemote = false
                guard !Task.isCancelled, target == .mac, remoteSession == nil else { return }
                remoteSession = session
                chatID = session.id
                rekeyDraft()
                if let title = session.title { chatTitle = title }
                app.remote.upsert(session)
                transcript.setRunning(true)
                renderRemote()
                attachRemote()
            }
            do {
                adopt(try await app.remote.client.createAndPrompt(host: host.id, requestID: requestID, text: prompt, projectID: choice.projectID, model: choice.model, permissionMode: choice.access, planMode: choice.planMode))
            } catch is CancellationError {
                startingRemote = false
            } catch let error as RemoteError where error.mayHaveRun {
                // The answer was lost, not necessarily the chat: if the Mac has it, carry on in it.
                if let session = try? await app.remote.client.session(id, host: host.id) { return adopt(session) }
                startingRemote = false
                failRemote("\(error.localizedDescription) If it started, you’ll find it in your Mac’s chats.")
                Task { await app.remote.refresh() }
            } catch {
                startingRemote = false
                unsent(error.localizedDescription)
            }
        }
    }

    private func stopRemote() {
        guard !isStopping, let app, let session = remoteSession else { return }
        Haptics.close()
        if app.remote.isDemo {
            app.remote.cancelDemoTurn(session.id)
            var stopped = session
            stopped.status = .aborted
            stopped.updatedAt = .now
            app.remote.recordDemoTurn(stopped, messages: transcript.messages)
            transcript.setRunning(false)
            remoteSession = stopped
            return renderRemote()
        }
        guard let host = remoteHostID, let account = app.remote.account else { return }
        let request = UUID()
        let socket = socketReady ? socket : nil
        let runID = transcript.cursor?.runID
        let startedAt = session.latestRunAt
        stopRequest = request
        func isCurrent() -> Bool {
            stopRequest == request && app.remote.account == account && app.remote.host?.id == host
                && isViewingRemoteChat(session.id, host: host)
                && (runID == nil || transcript.cursor?.runID == runID)
                && (startedAt == nil || remoteSession?.latestRunAt == startedAt)
        }
        Task {
            defer { if stopRequest == request { stopRequest = nil } }
            guard isCurrent() else { return }
            if let socket, !socket.isClosed, (try? await socket.send(.interrupt)) != nil {
                // A late fallback must never stop the next turn after this one settles.
                try? await Task.sleep(for: .seconds(4))
            }
            guard isCurrent() else { return }
            do {
                try await app.remote.client.abort(session.id, host: host)
                guard isCurrent() else { return }
                transcript.setRunning(false)
                if remoteSession?.status == .running { remoteSession?.status = .aborted }
                renderRemote()
                app.remote.outbox.chatSettled(session.id, host: host, account: account)
                await loadRemote()
            } catch {
                if isCurrent() { app.showToast("exclamationmark.triangle", error.localizedDescription) }
            }
        }
    }

    /// Sends a socket command once the socket is up, connecting it if it isn't.
    private func command(_ command: RemoteChatCommand, includesComposerFiles: Bool = true) {
        guard let app, !app.remote.isDemo, let account = app.remote.account,
              let host = remoteHostID, let session = remoteSession?.id else { return }
        if includesComposerFiles, !attachments.items.isEmpty { return deliver(command) }
        func isCurrent() -> Bool {
            app.remote.account == account && app.remote.host?.id == host && isViewingRemoteChat(session, host: host)
        }
        func reportFailure(_ message: String) {
            guard isCurrent() else { return }
            if includesComposerFiles { unsent(message) }
            else {
                _ = transcript.withdrawLocalPrompt()
                failRemote(message)
            }
        }
        Task {
            guard await waitForSocket(), isCurrent(), let socket else {
                return reportFailure(unreachableMessage)
            }
            do { try await socket.send(command) } catch {
                reportFailure("Your message didn’t reach your Mac. Try again.")
            }
        }
    }

    /// A goal and a prompt with files both need an empty chat before their first turn.
    private func createEmptyChat(_ remote: RemoteStore, host: String, choice: RemoteStore.NewChat,
                                 prompt: String, starting: Bool) async throws {
        let account = remote.account
        func checkTarget() throws {
            try Task.checkCancellation()
            guard target == .mac, remoteSession == nil, remote.host?.id == host, remote.account == account,
                  remoteHostID == host else { throw CancellationError() }
        }
        try checkTarget()
        var session = try await remote.client.create(host: host, projectID: choice.projectID, model: choice.model, permissionMode: choice.access)
        try checkTarget()
        if choice.planMode {
            session.planMode = try await remote.client.setPlanMode(true, of: session.id, host: host)
            try checkTarget()
        }
        if choice.wantsWorktree {
            let branch = RemoteStore.NewChat.worktreeBranchName(requested: choice.worktreeBranch, prompt: prompt, fallbackID: session.id)
            _ = try await remote.client.gitBranch(session.id, name: branch, base: choice.worktreeBase, host: host)
            try checkTarget()
            remote.newChat.worktreeBranch = nil
            remote.newChat.worktreeBase = nil
        }
        remoteSession = session
        chatID = session.id
        rekeyDraft()
        if let title = session.title { chatTitle = title }
        remote.upsert(session)
        if starting { transcript.setRunning(true) }
        renderRemote()
        attachRemote()
    }

    /// A command needs a chat folder for its files before it can start. Keep the draft intact until the
    /// command succeeds. The caller owns cancellation through chat changes and the upload's Stop button.
    func prepareChatCommand(_ prompt: String, on owner: MacSpaceOwner) async throws
        -> (session: String, prompt: String, attachments: [RemoteAttachment]) {
        try Task.checkCancellation()
        guard let remote = app?.remote, remote.spaceOwner == owner, target == .mac else { throw CancellationError() }
        guard remoteHostID == nil || remoteHostID == owner.host else {
            throw RemoteError(code: "HOST_CHANGED", message: "This chat belongs to another Mac.")
        }
        let context = remotePrompt(prompt)
        let files = attachments.items.map(\.id)
        if remoteSession == nil {
            guard !startingRemote, outboxSession == nil else {
                throw RemoteError(code: "CONFLICT", message: "This chat is still opening on your Mac.")
            }
            remoteHostID = owner.host
            var choice = remote.newChatRequest
            choice.planMode = false
            try await createEmptyChat(remote, host: owner.host, choice: choice, prompt: prompt, starting: false)
        }
        guard let id = remoteSession?.id, isViewingRemoteChat(id, host: owner.host),
              files == attachments.items.map(\.id) else { throw CancellationError() }
        let uploaded = try await attachments.upload(to: id, host: owner.host, with: remote.client)
        try Task.checkCancellation()
        guard remote.spaceOwner == owner, isViewingRemoteChat(id, host: owner.host) else { throw CancellationError() }
        return (id, context, uploaded)
    }

    /// The coordinator is a regular chat. Use the selected project, model, checkout and attachments.
    func startSwarm(_ task: String, draft original: String) {
        guard let app, !startingSwarm, !changingGoal, !app.swarm.starting, attachments.isReady else { return }
        let owner = app.remote.spaceOwner
        let page = attachedPage
        let files = attachments.items.map(\.id)
        let session = remoteSession?.id
        swarmTask = Task {
            defer {
                if !Task.isCancelled {
                    swarmTask = nil
                    if !files.isEmpty { attachments.delivery = nil }
                }
            }
            do {
                try Task.checkCancellation()
                guard app.remote.spaceOwner == owner, remoteSession?.id == session else { return }
                if app.remote.isDemo {
                    let result = try await app.swarm.start(prompt: task, sessionID: session)
                    guard !Task.isCancelled, app.remote.isDemo else { return }
                    if currentDraft == original { draft = "" }
                    if result.sessionID != session { await app.openSwarmChat(result.sessionID) }
                    return
                }
                guard let owner else { return }
                let input = try await prepareChatCommand(task, on: owner)
                if !files.isEmpty { attachments.delivery = nil }
                _ = try await app.swarm.start(prompt: task, sessionID: input.session,
                                              context: input.prompt == task ? nil : input.prompt, attachments: input.attachments)
                guard !Task.isCancelled, app.remote.spaceOwner == owner,
                      isViewingRemoteChat(input.session, host: owner.host) else { return }
                if currentDraft == original { draft = "" }
                if attachedPage == page { attachedPage = nil }
                if !files.isEmpty, files == attachments.items.map(\.id) { attachments.clear() }
                await loadRemote()
            } catch is CancellationError {
            } catch {
                guard !Task.isCancelled, app.remote.spaceOwner == owner else { return }
                Haptics.error()
                app.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
        if !files.isEmpty { attachments.delivery = swarmTask }
    }

    /// Slash commands and the goal strip both act on the Mac's goal. Only a typed command consumes a draft.
    func controlGoal(_ command: RemoteGoalCommand, fromDraft original: String? = nil) {
        guard !changingGoal, target == .mac, let app, app.remote.features.contains(.chatGoals),
              let owner = app.remote.spaceOwner else { return }
        guard remoteHostID == nil || remoteHostID == owner.host else {
            return app.showToast("exclamationmark.triangle", "This chat belongs to another Mac.")
        }
        let hint = "No goal is set. Type /goal and what done means."
        if command == .show {
            app.showToast("target", remoteSession?.goal?.objective ?? hint)
            if currentDraft == original { draft = "" }
            return
        }
        guard remoteSession != nil || command.objective != nil else { return app.showToast("target", hint) }
        let page = attachedPage
        let files: [String] = command.objective == nil ? [] : attachments.items.map(\.id)
        let initialID = remoteSession?.id
        Haptics.tick()
        goalTask = Task {
            defer {
                if !Task.isCancelled {
                    goalTask = nil
                    if !files.isEmpty { attachments.delivery = nil }
                }
            }
            do {
                try Task.checkCancellation()
                guard app.remote.spaceOwner == owner, target == .mac, remoteSession?.id == initialID else { return }
                let record: RemoteSession
                if let objective = command.objective {
                    let input = try await prepareChatCommand(objective, on: owner)
                    if !files.isEmpty { attachments.delivery = nil }
                    record = try await app.remote.client.goal(command, in: input.session, host: owner.host,
                                                              context: input.prompt == objective ? nil : input.prompt,
                                                              attachments: input.attachments)
                } else if let initialID {
                    record = try await app.remote.client.goal(command, in: initialID, host: owner.host)
                } else { return }
                let id = record.id
                guard !Task.isCancelled, app.remote.spaceOwner == owner, isViewingRemoteChat(id, host: owner.host) else { return }
                if currentDraft == original { draft = "" }
                if command.objective != nil, attachedPage == page { attachedPage = nil }
                if !files.isEmpty, files == attachments.items.map(\.id) { attachments.clear() }
                // A subsequent check can arrive over the feed before the original mutation returns.
                if let updated = remoteSession?.updatedAt, let stamp = record.updatedAt, updated > stamp { return }
                remoteRecordArrived(record, host: owner.host)
                app.remote.upsert(record, host: owner.host)
                if record.status == .running {
                    remoteSession?.status = .running
                    remoteSession?.updatedAt = record.updatedAt
                    renderRemote()
                }
            } catch is CancellationError {
            } catch {
                guard !Task.isCancelled, app.remote.spaceOwner == owner else { return }
                Haptics.error()
                app.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
        if !files.isEmpty { attachments.delivery = goalTask }
    }

    /// Sends a message with files. They go into the chat's folder on the Mac first, so a new chat is made empty to hold
    /// them, and the message then goes into it naming them, as it would into any chat.
    private func deliver(_ command: RemoteChatCommand) {
        let unreachable = unreachableMessage
        guard let app, let host = app.remote.host?.id else { return unsent(unreachable) }
        remoteHostID = host
        let choice = app.remote.newChatRequest
        // An empty chat has no plan mode of its own to start in (`sessions.createAndPrompt` sets it with the first
        // message), so it's switched on once the chat exists, on a Mac that can.
        if remoteSession == nil, choice.planMode, !app.remote.features.contains(.planMode) {
            return unsent("This Mac’s Aux can’t start a chat in Plan mode with attachments yet. Turn Plan mode off, or attach them to your next message.")
        }
        attachments.delivery = Task {
            defer { attachments.delivery = nil }
            do {
                if remoteSession == nil {
                    startingRemote = true
                    defer { startingRemote = false }
                    let text: String = switch command {
                    case .prompt(let t, _), .steer(let t, _), .queue(let t, _): t
                    default: ""
                    }
                    try await createEmptyChat(app.remote, host: host, choice: choice, prompt: text, starting: true)
                }
                guard let session = remoteSession?.id else { return }
                let files = try await attachments.upload(to: session, host: host, with: app.remote.client)
                guard await waitForSocket(), let socket else { return unsent(unreachableMessage) }
                try Task.checkCancellation()
                try await socket.send(command.attaching(files))
                attachments.clear()
            } catch is CancellationError {
                // Stop, or leaving the chat, took the message back.
            } catch {
                unsent(error.localizedDescription)
            }
        }
    }

    /// Stop, while a message's files are still on their way: nothing has reached the Mac's agent, so the message comes
    /// back to the composer with what's attached.
    private func takeBackSend() {
        Haptics.close()
        if startingSwarm, attachments.delivery == swarmTask {
            swarmTask?.cancel()
            swarmTask = nil
            attachments.delivery = nil
            return
        }
        let uploadingGoal = changingGoal && attachments.delivery == goalTask
        attachments.delivery?.cancel()
        attachments.delivery = nil
        if uploadingGoal {
            goalTask = nil
            return
        }
        startingRemote = false
        if draft.isEmpty, let text = transcript.withdrawLocalPrompt() {
            draft = Self.userDisplayText(of: text)
            if attachedPage == nil, let page = lastSentAttachedPage { attachedPage = page }
            lastSentAttachedPage = nil
        }
        transcript.setRunning(remoteSession?.status == .running)
        renderRemote()
        if !isRunning { settle(success: false) }
    }

    /// Why a message can't go to the open Mac chat.
    private var unreachableMessage: String {
        goneRemoteChat != nil && goneRemoteChat == remoteSession?.id ? Self.chatGone
            : "Couldn’t reach this chat on your Mac. Check that Aux is open there, then try again."
    }

    private func waitForSocket(timeout: Duration = .seconds(12)) async -> Bool {
        if socketReady, socket?.isClosed == false { return true }
        // The Mac said it has no such chat: no socket is coming.
        if goneRemoteChat != nil, goneRemoteChat == remoteSession?.id { return false }
        if remoteTasks.isEmpty { attachRemote() }
        let id = UUID()
        return await withCheckedContinuation { continuation in
            readyWaiters[id] = continuation
            Task {
                try? await Task.sleep(for: timeout)
                readyWaiters.removeValue(forKey: id)?.resume(returning: false)
            }
        }
    }

    /// Whether the Mac + relay support open procedures (`sessions.messageRows`, `chats.fork`,
    /// `chats.rewind`, `chats.undoRewind`, `chats.rewindState`, `sessions.delete`, `routines.create/update/delete`).
    /// Legacy relays terminate the whole sealed channel on procedures outside the legacy allowlist.
    static func supportsOpenProcedures(features: Set<RemoteFeature>, host: String?) -> Bool {
        if features.contains(.devServerStop) { return true }
        if let host, RemoteControl.isLocalHost(host), features.contains(.projectClone) { return true }
        return false
    }

    var supportsRemoteChatMutations: Bool {
        guard target == .mac, usesRemote, let remote = app?.remote, !remote.isDemo else { return false }
        return Self.supportsOpenProcedures(features: remote.features, host: remoteHostID ?? remote.host?.id)
    }

    /// Forks the chat into a new one: from `message` (a displayed message's ID), or from the newest saved one.
    func forkRemoteChat(from message: DisplayMessage.ID? = nil) async {
        guard !mutatingRemoteChat, let app, let session = remoteSession,
              let host = remoteHostID ?? app.remote.host?.id,
              isViewingRemoteChat(session.id, host: host), !app.remote.isDemo else { return }
        guard Self.supportsOpenProcedures(features: app.remote.features, host: host) else {
            app.showToast("arrow.down.circle", "Update Aux on your Mac to fork chats from here.")
            return
        }
        mutatingRemoteChat = true
        defer { mutatingRemoteChat = false }
        do {
            func targetMessageID() -> String? {
                if let message { return messages.first { $0.id == message }?.remoteMessageID }
                return messages.last(where: { $0.remoteMessageID != nil })?.remoteMessageID
            }
            var messageID = targetMessageID()
            if messageID == nil {
                try await hydrateRemoteMessageIDs(for: session.id, host: host)
                messageID = targetMessageID()
            }
            guard let messageID else {
                throw RemoteError(code: "NOT_FOUND", message: "Couldn’t find a saved message to fork from yet.")
            }
            let forked = try await app.remote.client.forkChat(session.id, fromMessageID: messageID, host: host)
            await app.remote.refresh()
            guard isViewingRemoteChat(session.id, host: host) else { return }
            await openRemote(forked.session)
            if let forkDraft = forked.draft, !forkDraft.isEmpty, remoteSession?.id == forked.session.id {
                draft = Self.userDisplayText(of: forkDraft)
            }
            Haptics.success()
        } catch is CancellationError {
        } catch {
            Haptics.error()
            let message = (error as? RemoteError)?.isUnsupported == true
                ? "Update Aux on your Mac to fork chats from here." : error.localizedDescription
            app.showToast("exclamationmark.triangle", message)
        }
    }

    /// Whether this chat can go back to an earlier message from here: a Mac that serves rewinds, or the sample Mac.
    var canRewindRemote: Bool {
        supportsRemoteChatMutations || (target == .mac && usesRemote && app?.remote.isDemo == true && !isSubagentChat)
    }

    /// Rewinds the chat to before `message` (a displayed user message's ID), or to before its last turn, with that
    /// message back in the composer. In a repository the files go back too, as on the Mac: both or neither. Staged:
    /// Undo puts the turns and files back until the next send.
    func rewindRemote(to message: DisplayMessage.ID? = nil) async {
        guard !mutatingRemoteChat, !isRunning, let app, let session = remoteSession,
              let host = remoteHostID ?? app.remote.host?.id,
              isViewingRemoteChat(session.id, host: host) else { return }
        if app.remote.isDemo { return rewindSampleChat(session, to: message) }
        guard Self.supportsOpenProcedures(features: app.remote.features, host: host) else {
            app.showToast("arrow.down.circle", "Update Aux on your Mac to rewind chats from here.")
            return
        }
        mutatingRemoteChat = true
        defer { mutatingRemoteChat = false }
        let client = app.remote.client
        do {
            func targetMessageID() -> String? {
                if let message { return messages.first { $0.id == message }?.remoteMessageID }
                return messages.dropLast().last(where: { $0.role == .user && $0.remoteMessageID != nil })?.remoteMessageID
                    ?? messages.last(where: { $0.role == .user && $0.remoteMessageID != nil })?.remoteMessageID
            }
            var messageID = targetMessageID()
            if messageID == nil {
                try await hydrateRemoteMessageIDs(for: session.id, host: host)
                messageID = targetMessageID()
            }
            guard let messageID else {
                throw RemoteError(code: "NOT_FOUND", message: "Couldn’t find a previous turn to rewind to.")
            }
            let withFiles = try await worksInRepository(session.id, host: host)
            if withFiles {
                let plan = try await client.codeRewindPlan(session.id, toMessageID: messageID, host: host)
                guard plan.available else {
                    throw RemoteError(code: "REWIND_UNAVAILABLE", message: plan.reason ?? "This message has no checkpoint to rewind to.")
                }
            }
            let result = try await client.rewind(session.id, toMessageID: messageID, host: host)
            if withFiles {
                do {
                    try await client.codeRewind(session.id, toMessageID: messageID, host: host)
                } catch {
                    // The files stayed, so the chat goes back to match them.
                    _ = try? await client.undoRewind(session.id, host: host)
                    if isViewingRemoteChat(session.id, host: host) { await loadRemote() }
                    throw error
                }
            }
            guard isViewingRemoteChat(session.id, host: host) else { return }
            await loadRemote()
            guard isViewingRemoteChat(session.id, host: host) else { return }
            if let boundary = result.rewind { stagedRewind = boundary }
            offerRewindUndo(rewound: result.draft.map(Self.userDisplayText(of:)) ?? "")
        } catch is CancellationError {
        } catch {
            Haptics.error()
            let message = (error as? RemoteError)?.isUnsupported == true
                ? "Update Aux on your Mac to rewind chats from here." : error.localizedDescription
            app.showToast("exclamationmark.triangle", message)
        }
    }

    /// The rewound message takes the composer's place; the toast's Undo gives back the turns, and what was typed unless
    /// the rewound message was changed since.
    private func offerRewindUndo(rewound: String, undo: (@MainActor () async -> Void)? = nil) {
        let typed = draft
        if !rewound.isEmpty { draft = rewound }
        Haptics.success()
        app?.showToast("arrow.uturn.backward", "Rewound", undo: { [weak self] in
            Task {
                if let undo { await undo() } else { await self?.undoRemoteRewind() }
                if let self, !rewound.isEmpty, self.draft == rewound { self.draft = typed }
            }
        })
    }

    /// Whether the chat works in a repository, so a rewind takes its files back too.
    private func worksInRepository(_ session: String, host: String) async throws -> Bool {
        try await app?.remote.client.codeStatus(of: session, host: host).isRepository ?? false
    }

    /// The sample Mac's rewind: its chat loses the turns from `message` on until Undo, with that message in the composer.
    private func rewindSampleChat(_ session: RemoteSession, to message: DisplayMessage.ID?) {
        guard let app else { return }
        let all = app.remote.demoTranscripts[session.id] ?? RemoteDemo.messages(for: session.id)
        let users = messages.filter { $0.role == .user }
        let target = message.flatMap { id in users.firstIndex { $0.id == id } } ?? (messages.last?.role == .user ? users.count - 2 : users.count - 1)
        let userIndices = all.indices.filter { all[$0].role == "user" }
        guard userIndices.indices.contains(target) else { return }
        let cut = userIndices[target]
        let record = app.remote.demoRecords[session.id] ?? session
        app.remote.recordDemoTurn(record, messages: Array(all[..<cut]))
        Task {
            await loadRemote()
            offerRewindUndo(rewound: Self.userDisplayText(of: all[cut].text)) { [weak self] in
                app.remote.recordDemoTurn(record, messages: all)
                await self?.loadRemote()
            }
        }
    }

    /// Replaces a sent message (a displayed user message's ID) and runs the chat again from it; what came after it is
    /// gone, as the Mac's own Edit does.
    func editRemoteMessage(_ message: DisplayMessage.ID, to text: String) async {
        let content = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !content.isEmpty, !mutatingRemoteChat, let app, let session = remoteSession,
              let host = remoteHostID ?? app.remote.host?.id,
              isViewingRemoteChat(session.id, host: host), !app.remote.isDemo else { return }
        mutatingRemoteChat = true
        defer { mutatingRemoteChat = false }
        do {
            var messageID = messages.first { $0.id == message }?.remoteMessageID
            if messageID == nil {
                try await hydrateRemoteMessageIDs(for: session.id, host: host)
                messageID = messages.first { $0.id == message }?.remoteMessageID
            }
            guard let messageID else {
                throw RemoteError(code: "NOT_FOUND", message: "That message isn’t one this chat can edit yet.")
            }
            let edited = try await app.remote.client.editUserMessage(messageID, content: content, in: session.id, host: host)
            guard isViewingRemoteChat(session.id, host: host) else { return }
            if let edited { remoteSession = edited }
            stagedRewind = nil
            await loadRemote()
            guard isViewingRemoteChat(session.id, host: host) else { return }
            transcript.setRunning(true)
            renderRemote()
            if remoteTasks.isEmpty { attachRemote() }
            Haptics.success()
        } catch is CancellationError {
        } catch {
            Haptics.error()
            let reason = (error as? RemoteError)?.isUnsupported == true
                ? "Update Aux on your Mac to edit messages from here." : error.localizedDescription
            app.showToast("exclamationmark.triangle", reason)
        }
    }

    /// Puts back what the staged rewind took: in a repository the files first, then the turns, as on the Mac.
    func undoRemoteRewind() async {
        guard !mutatingRemoteChat, let app, let session = remoteSession,
              let host = remoteHostID ?? app.remote.host?.id,
              isViewingRemoteChat(session.id, host: host), !app.remote.isDemo else { return }
        guard Self.supportsOpenProcedures(features: app.remote.features, host: host) else { return }
        mutatingRemoteChat = true
        defer { mutatingRemoteChat = false }
        do {
            if try await worksInRepository(session.id, host: host) {
                try await app.remote.client.codeUndoRewind(session.id, host: host)
            }
            let remaining = try await app.remote.client.undoRewind(session.id, host: host)
            guard isViewingRemoteChat(session.id, host: host) else { return }
            stagedRewind = remaining
            await loadRemote()
            Haptics.success()
        } catch is CancellationError {
        } catch {
            Haptics.error()
            app.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    func deleteRemoteChat() async {
        guard !mutatingRemoteChat, let app, let session = remoteSession,
              let host = remoteHostID ?? app.remote.host?.id,
              isViewingRemoteChat(session.id, host: host), !app.remote.isDemo else { return }
        guard Self.supportsOpenProcedures(features: app.remote.features, host: host) else {
            app.showToast("arrow.down.circle", "Update Aux on your Mac to delete chats from here.")
            return
        }
        guard let account = app.remote.account else { return }
        mutatingRemoteChat = true
        defer { mutatingRemoteChat = false }
        do {
            try await app.remote.client.deleteSession(session.id, host: host)
            await app.remote.cache.forget(chat: session.id, account: account, host: host)
            guard app.remote.account == account else { return }
            app.remote.handleRemoteDeletion(session.id, host: host)
            await app.remote.refresh()
            if app.remote.account == account, isViewingRemoteChat(session.id, host: host) {
                newChat(target: .mac)
            }
            Haptics.success()
        } catch is CancellationError {
        } catch {
            Haptics.error()
            let message = (error as? RemoteError)?.isUnsupported == true
                ? "Update Aux on your Mac to delete chats from here." : error.localizedDescription
            app.showToast("exclamationmark.triangle", message)
        }
    }

    private func hydrateRemoteMessageIDs(for sessionID: String, host: String) async throws {
        guard let app else { return }
        let rows = try await app.remote.client.messageRows(of: sessionID, host: host)
        guard isViewingRemoteChat(sessionID, host: host), app.remote.host?.id == host else { return }
        if !rows.isEmpty {
            remoteHistory.applyMessageRows(rows)
            transcript.applyMessageRows(rows)
            renderRemote()
        }
    }

    /// The chat's newest turns first. Settled tool activity is fetched only when asked for.
    private func loadRemote() async {
        guard let app, let id = remoteSession?.id else { return }
        if app.remote.isDemo {
            // The sample Mac's row is its chat as it stands; the record adds what only a record holds, when the Mac answers.
            if app.remote.isReady, let record = app.remote.demoRecords[id] { remoteSession = remoteSession?.keepingRecordFields(of: record) }
            transcript.load(app.remote.demoTranscripts[id] ?? RemoteDemo.messages(for: id), running: remoteSession?.status == .running)
            #if DEBUG
            if id == "s3", UserDefaults.standard.bool(forKey: "AuxLiveOutputDemo") {
                _ = transcript.apply(.commandOutput(RemoteDemo.liveCommandOutput(for: "e3", sessionID: id)))
            }
            #endif
            renderRemote()
            if let host = remoteHostID { await refreshCodeMetadata(for: id, host: host) }
            return
        }
        guard let host = app.remote.host?.id, let account = app.remote.account else { return }
        let request = UUID()
        let questionRevision = providerQuestionRevision
        let cursor = transcript.cursor
        currentHistoryRequest = request
        defer { if currentHistoryRequest == request { currentHistoryRequest = nil } }
        let canQueryRows = Self.supportsOpenProcedures(features: app.remote.features, host: host)
        do {
            async let snapshot = app.remote.client.session(id, host: host)
            async let fetchedRewind: RemoteRewindBoundary? = canQueryRows ? (try? await app.remote.client.rewindState(id, host: host)) : nil
            let page = try await recentTurns(id, host: host, app: app)
            let history = if let page {
                if page.turns.last?.settled == false {
                    try await app.remote.client.activeMessages(of: id, host: host)
                } else {
                    [RemoteMessage]()
                }
            } else {
                try await app.remote.client.messages(of: id, host: host)
            }
            let summary = try await snapshot
            let rewind = await fetchedRewind
            guard !Task.isCancelled, currentHistoryRequest == request, app.remote.account == account,
                  isViewingRemoteChat(id, host: host), app.remote.host?.id == host else { return }
            var latest = reconcileProviderQuestions(summary, account: account, host: host, revision: questionRevision)
            // Newer live frames stay authoritative for the run, even if it ended or its socket dropped during the fetch.
            if transcript.cursor != cursor, let shown = remoteSession {
                latest.status = shown.status
                latest.suspension = shown.suspension
            }
            remoteSession = latest
            chatTitle = latest.displayTitle
            app.remote.upsert(latest)
            var opening = MacChatOpening(record: latest, page: page, history: history, rows: [], rewind: rewind)
            applyOpening(opening, record: latest, cursor: cursor)
            renderRemote()
            if openingRemoteChat == id { openingRemoteChat = nil }
            // Old Macs omit inline rows. Draw the page first, then hydrate just these turns.
            if canQueryRows, page?.messageRows == nil {
                let ids = page?.turns.map(\.id)
                let rows = try? await app.remote.client.messageRows(of: id, turnIDs: ids, host: host)
                guard !Task.isCancelled, currentHistoryRequest == request, app.remote.account == account,
                      isViewingRemoteChat(id, host: host), app.remote.host?.id == host,
                      remoteHistory.revision == page?.revision else { return }
                if let rows, !rows.isEmpty {
                    opening.rows = rows
                    remoteHistory.applyMessageRows(rows)
                    if transcript.cursor == cursor { transcript.applyMessageRows(page?.activeRows(in: rows) ?? rows) }
                    renderRemote()
                }
            }
            // A settled chat is kept to draw at once next time; a running one's live turn would be stale by then.
            if goneRemoteChat != id, transcript.cursor == cursor, latest.status.isSettled, page?.turns.last?.settled != false {
                await app.remote.cache.saveOpening(opening, account: account, host: host)
            }
            Task { await refreshSubagents(in: id, host: host) }
            Task { await refreshCodeMetadata(for: id, host: host) }
        } catch is CancellationError {
        } catch {
            guard currentHistoryRequest == request, app.remote.account == account,
                  isViewingRemoteChat(id, host: host), app.remote.host?.id == host else { return }
            if (error as? RemoteError)?.code == "NOT_FOUND" {
                app.remote.handleRemoteDeletion(id, host: host)
            } else {
                transcript.fail(error.localizedDescription)
            }
            renderRemote()
        }
    }

    /// Draws a chat's opening read, from the Mac or as this device kept it. Live frames that came in since `cursor` are
    /// newer than its transcript: then only its settled turns are taken, and only while the turn they'd overlap is live.
    private func applyOpening(_ opening: MacChatOpening, record: RemoteSession, cursor: RemoteTranscript.Cursor?) {
        let live = transcript.cursor != cursor
        if !live {
            if let page = opening.page { remoteHistory.refresh(page) } else { remoteHistory = RemoteHistoryWindow() }
            transcript.load(opening.history, running: record.status == .running, seen: opening.page?.turns.flatMap(\.summary) ?? [],
                            startedAt: opening.page?.activeTurnStartedAt)
        } else if let page = opening.page, page.turns.last?.settled == false {
            remoteHistory.refresh(page)
        }
        let rows = opening.page?.messageRows ?? opening.rows
        if !rows.isEmpty {
            remoteHistory.applyMessageRows(rows)
            if !live { transcript.applyMessageRows(opening.page?.activeRows(in: rows) ?? rows) }
        }
        stagedRewind = opening.rewind
    }

    private func recentTurns(_ id: String, host: String, app: AppModel) async throws -> RemoteHistoryPage? {
        guard !readsLegacyHistory, app.remote.features.contains(.chatResync) else { return nil }
        do {
            let page = try await app.remote.client.historyPage(of: id, host: host)
            return page.turns.isEmpty ? nil : page
        } catch let error as RemoteError where error.isUnsupported || error.code == "LEGACY_HISTORY" {
            if remoteSession?.id == id, app.remote.host?.id == host { readsLegacyHistory = true }
            return nil
        }
    }

    func loadEarlierRemoteHistory() async -> Bool {
        guard !loadingEarlierHistory, let app, let id = remoteSession?.id, let host = app.remote.host?.id,
              let cursor = remoteHistory.olderCursor else { return false }
        loadingEarlierHistory = true
        defer {
            if remoteSession?.id == id, app.remote.host?.id == host { loadingEarlierHistory = false }
        }
        do {
            let page = try await app.remote.client.historyPage(of: id, host: host, olderThan: cursor)
            guard !Task.isCancelled, remoteSession?.id == id, app.remote.host?.id == host else { return false }
            if remoteHistory.prepend(page, requested: cursor) {
                if let rows = page.messageRows {
                    remoteHistory.applyMessageRows(rows)
                } else if Self.supportsOpenProcedures(features: app.remote.features, host: host),
                   let rows = try? await app.remote.client.messageRows(of: id, turnIDs: page.turns.map(\.id), host: host),
                   page.revision == remoteHistory.revision,
                   !rows.isEmpty, remoteSession?.id == id, app.remote.host?.id == host {
                    remoteHistory.applyMessageRows(rows)
                }
                renderRemote()
                Task { await refreshSubagents(in: id, host: host) }
                return true
            } else if remoteHistory.revision != page.revision {
                await loadRemote()
            }
        } catch is CancellationError {
        } catch {
            guard remoteSession?.id == id, app.remote.host?.id == host else { return false }
            if (error as? RemoteError)?.code == "LEGACY_HISTORY" {
                do {
                    let all = try await app.remote.client.messages(of: id, host: host)
                    guard !Task.isCancelled, remoteSession?.id == id, app.remote.host?.id == host else { return false }
                    readsLegacyHistory = true
                    remoteHistory = RemoteHistoryWindow()
                    transcript.load(all, running: isRunning)
                    renderRemote()
                    return false
                } catch {
                    // Keep the existing page in place if the older history still cannot be read.
                }
            }
            app.showToast("exclamationmark.triangle", "Couldn’t open earlier messages. \(error.localizedDescription)")
        }
        return false
    }

    func loadingActivity(_ turnID: String) -> Bool { loadingActivities.contains(turnID) }

    func loadActivity(_ turnID: String) async {
        guard !loadingActivities.contains(turnID), let app, let id = remoteSession?.id,
              let host = app.remote.host?.id, let revision = remoteHistory.revision,
              let turn = remoteHistory.turns.first(where: { $0.id == turnID }) else { return }
        loadingActivities.insert(turnID)
        defer {
            if remoteSession?.id == id, app.remote.host?.id == host { loadingActivities.remove(turnID) }
        }
        do {
            let detail = try await app.remote.client.turnMessages(turn, in: id, host: host, revision: revision)
            guard !Task.isCancelled, remoteSession?.id == id, app.remote.host?.id == host else { return }
            if remoteHistory.expand(turn, revision: revision, messages: detail) {
                if Self.supportsOpenProcedures(features: app.remote.features, host: host),
                   detail.contains(where: { $0.id == nil }),
                   let rows = try? await app.remote.client.messageRows(of: id, turnIDs: [turn.id], host: host),
                   !rows.isEmpty, remoteSession?.id == id, app.remote.host?.id == host {
                    remoteHistory.applyMessageRows(rows)
                }
                renderRemote()
                Task { await refreshSubagents(in: id, host: host) }
            }
        } catch is CancellationError {
        } catch {
            guard remoteSession?.id == id, app.remote.host?.id == host else { return }
            app.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    private func attachRemote() {
        guard let id = remoteSession?.id, goneRemoteChat != id else { return }
        detachRemote()
        if app?.remote.isDemo == true {
            if app?.remote.feedState == .reconnecting { remoteLinkState = .reconnecting }
            // The sample Mac's coding chat shows what a CLI reports while it works.
            if remoteSession?.status == .running, let provider = remoteSession?.model?.provider, RemoteProviders.isAgentCLI(provider) {
                remoteCLIStatus = RemoteCLIStatus(provider: provider,
                                                  limits: [.init(id: "5h", label: "5-hour", usedPercent: 38), .init(id: "week", label: "Weekly", usedPercent: 12)],
                                                  context: .init(used: 84_000, size: 200_000))
            }
            #if DEBUG
            if id == "s4", app?.remote.features.contains(.acpThreadControls) == true {
                remoteCLIStatus = .init(provider: RemoteDemo.providerRuntime?.provider, runtime: RemoteDemo.providerRuntime)
            }
            if UserDefaults.standard.bool(forKey: "AuxDemoReplay") { remoteTasks = [Task { await replayDemo() }] }
            #endif
            return
        }
        remoteLinkState = .connecting
        remoteTasks = [Task { await followSocket(id) }, Task { await watchRemote(id) }]
    }

    #if DEBUG
    /// Plays `RemoteDemo.replay()` into this chat as if the Mac were sending it.
    private func replayDemo() async {
        let delay = UserDefaults.standard.double(forKey: "AuxDemoReplayDelay")
        if delay > 0 { try? await Task.sleep(for: .seconds(delay)) }
        guard !Task.isCancelled else { return }
        for (seq, item) in RemoteDemo.replay().enumerated() {
            try? await Task.sleep(for: .milliseconds(item.delay))
            guard !Task.isCancelled else { return }
            if transcript.apply(.event(runID: "replay", seq: seq + 1, event: item.event)) != .unchanged {
                if item.event["type"]?.string == "agent_end" { remoteSession?.status = .idle }
                renderRemote()
            }
        }
    }
    #endif

    private func detachRemote() {
        stopRequest = nil
        pendingRender?.cancel()
        pendingRender = nil
        remoteTasks.forEach { $0.cancel() }
        remoteTasks = []
        socket?.close()
        socket = nil
        socketReady = false
        lastSocketFrameAt = nil
        remoteCLIStatus?.runtime = nil
        remoteLinkState = .idle
        for waiter in readyWaiters.values { waiter.resume(returning: false) }
        readyWaiters = [:]
    }

    private func leaveRemote() {
        swarmTask?.cancel()
        swarmTask = nil
        goalTask?.cancel()
        goalTask = nil
        pendingSend = nil
        goneRemoteChat = nil
        if let session = remoteSession, let host = remoteHostID { app?.remote.retainActivityChild(session, on: host) }
        outboxSession = nil
        providerDeliveryID = nil
        remoteHostID = nil
        developmentPreviews = []
        pairedDevelopmentPreviews = []
        devServers = []
        codeSubject = nil
        codeStack = nil
        verifyOnStop = nil
        changingVerifyOnStop = false
        contextUsage = nil
        loadingContextUsage = false
        chatMcpServers = nil
        changingMcpServers = false
        runningMoa = false
        agentCommands = []
        mcpPrompts = []
        mcpResources = []
        attachedMentions = []
        loadingMentionKind = nil
        subscribedOutputToolIDs = []
        canvasArtifacts = []
        lastCanvasUpdate = nil
        messageControls = .empty
        changingMessageControl = []
        customTools = nil
        changingCustomToolsTrust = false
        playbookCompilePreview = nil
        justAnsweredNeedsYou = false
        activePairedPreview = nil
        // A message still on its way with its files isn't sent behind the person's back: its words wait as this chat's draft.
        if attachments.isSending, draft.isEmpty, let text = transcript.withdrawLocalPrompt() {
            draft = Self.userDisplayText(of: text)
            if attachedPage == nil, let page = lastSentAttachedPage { attachedPage = page }
        }
        seededRemoteHistory = []
        lastSentAttachedPage = nil
        attachments.clear()
        detachRemote()
        remoteCLIStatus = nil
        subagentPreviews = [:]
        childrenByCallID = [:]
        subagentRefresh = nil
        remoteSession = nil
        transcript = RemoteTranscript()
        remoteWorkingSince = nil
        stagedRewind = nil
        mutatingRemoteChat = false
        remoteHistory = RemoteHistoryWindow()
        readsLegacyHistory = false
        loadingActivities = []
        loadingEarlierHistory = false
        currentHistoryRequest = nil
        openingRemoteChat = nil
        announcedSuspension = nil
        startingRemote = false
    }

    /// When to reopen a chat's socket. Only a socket that stayed up a while proves the link and starts the waits over:
    /// frames alone don't, since a chat the Mac can't open answers an `error` before it closes.
    struct ChatReconnect {
        static let delays: [Duration] = [1, 2, 5, 10, 30].map { .seconds($0) }
        static let proven: Duration = .seconds(30)
        private var attempt = 0
        /// Refusals in a row for the minute's stream opens.
        private var refusals = 0

        /// `error` is why it closed: one the relay refused for the minute's opens waits 10 s, longer each time in a row.
        mutating func delay(after uptime: Duration, error: (any Error)? = nil) -> Duration {
            if uptime >= Self.proven { attempt = 0 }
            defer { attempt = min(attempt + 1, Self.delays.count - 1) }
            let refused = (error as? RemoteError)?.retryDelay(attempt: refusals)
            refusals = refused == nil ? 0 : refusals + 1
            return max(Self.delays[attempt], refused ?? .zero)
        }
    }

    /// Follows the chat socket for as long as the chat is open, reconnecting where it left off.
    private func followSocket(_ id: String) async {
        var reconnect = ChatReconnect()
        let clock = ContinuousClock()
        var gapResyncStamps: [ContinuousClock.Instant] = []
        while !Task.isCancelled, remoteSession?.id == id {
            guard let app, let account = app.remote.account, let host = app.remote.host,
                  isViewingRemoteChat(id, host: host.id), host.state == .online, !app.remote.needsPairing else {
                remoteLinkState = .reconnecting
                try? await Task.sleep(for: .seconds(3))
                continue
            }
            var opened: ContinuousClock.Instant?
            var failure: (any Error)?
            var immediateGapReconnect = false
            do {
                let cursor = transcript.cursor
                let socket = try await app.remote.client.chatSocket(host: host.id, session: id, runID: cursor?.runID, afterSeq: cursor?.seq)
                guard !Task.isCancelled, app.remote.account == account, app.remote.host?.id == host.id,
                      isViewingRemoteChat(id, host: host.id) else {
                    socket.close()
                    return
                }
                self.socket = socket
                opened = clock.now
                for try await frame in socket.frames {
                    guard !Task.isCancelled, self.socket === socket, app.remote.account == account, app.remote.host?.id == host.id,
                          isViewingRemoteChat(id, host: host.id) else { return }
                    lastSocketFrameAt = clock.now
                    // The Mac has no such chat: it was deleted there. Reopening would only hear the same again.
                    if frame.isChatGone {
                        app.remote.handleRemoteDeletion(id, host: host.id)
                        Task { await app.remote.refresh(chatsOnly: true) }
                        return
                    }
                    if case .ready(let running) = frame {
                        socketReady = true
                        remoteLinkState = .live
                        if app.remote.features.contains(.acpThreadControls) {
                            let revision = cliStatusRevision
                            Task { await readCLIStatus(for: id, account: account, host: host.id, socket: socket, revision: revision) }
                        }
                        if running, !subscribedOutputToolIDs.isEmpty {
                            let activeIDs = subscribedOutputToolIDs
                            Task {
                                for toolID in activeIDs { await socket.subscribeOutput(toolID) }
                            }
                        }
                        let hadWaiters = !readyWaiters.isEmpty
                        let waiters = readyWaiters.values
                        readyWaiters = [:]
                        for waiter in waiters { waiter.resume(returning: true) }
                        if hadWaiters {
                            // A command (.prompt / .resume) was parked waiting for this socket: let it transmit before settling.
                            renderRemoteSoon()
                            app.remote.outbox.chatRecovered(id, host: host.id, account: account, settled: false)
                        } else {
                            let wasLive = transcript.isRunning || remoteSession?.status == .running
                            // It finished while the socket was down: fully clear stale running state and reload history.
                            if !running, !startingRemote, !attachments.isSending {
                                transcript.setRunning(false)
                                if remoteSession?.status == .running { remoteSession?.status = .idle }
                                renderRemote()
                                if wasLive, openingRemoteChat != id { await runEnded() }
                            } else {
                                _ = transcript.apply(frame)
                                renderRemoteSoon()
                            }
                            let settled = !running && remoteSession?.status != .suspended && pendingSuspension == nil
                            app.remote.outbox.chatRecovered(id, host: host.id, account: account, settled: settled)
                        }
                        continue
                    }
                    if frame == .resync {
                        await loadRemote()
                        continue
                    }
                    if case .cliStatus(let status) = frame {
                        cliStatusRevision += 1
                        remoteCLIStatus = status.isEmpty ? nil : status
                        if !status.limits.isEmpty { app.remote.syncQuotaToWidget(cliStatus: status, hostID: host.id) }
                        continue
                    }
                    switch transcript.apply(frame) {
                    case .unchanged: break
                    case .changed: renderRemoteSoon()
                    case .ended:
                        if remoteSession?.status == .running {
                            remoteSession?.status = transcript.error != nil ? .errored : .idle
                            renderRemote()
                        }
                        await runEnded()
                    case .resyncNeeded:
                        // A forward sequence gap was detected: reload stored state and reconnect from the last
                        // contiguous cursor so the Mac replays the dropped frames or sends a clean snapshot.
                        await loadRemote()
                        socket.close()
                        let now = clock.now
                        gapResyncStamps = gapResyncStamps.filter { $0.duration(to: now) < .seconds(5) }
                        if gapResyncStamps.count < 2 {
                            gapResyncStamps.append(now)
                            immediateGapReconnect = true
                        }
                        break
                    }
                    if immediateGapReconnect || socket.isClosed { break }
                }
            } catch {
                // The transport can cancel its reader even while the chat is still open.
                failure = error
            }
            // A detached task no longer owns the current chat's socket.
            guard !Task.isCancelled else { return }
            socketReady = false
            self.socket = nil
            remoteCLIStatus?.runtime = nil
            remoteLinkState = .reconnecting
            if !immediateGapReconnect {
                try? await Task.sleep(for: reconnect.delay(after: opened.map { $0.duration(to: clock.now) } ?? .zero, error: failure))
            }
        }
    }

    private func readCLIStatus(for id: String, account: String, host: String, socket: RemoteChatSocket, revision: Int) async {
        guard let app else { return }
        do {
            let status = try await app.remote.client.cliStatus(in: id, host: host)
            guard self.socket === socket, cliStatusRevision == revision, app.remote.account == account,
                  app.remote.host?.id == host, isViewingRemoteChat(id, host: host) else { return }
            remoteCLIStatus = status?.isEmpty == false ? status : nil
            if let status, !status.limits.isEmpty { app.remote.syncQuotaToWidget(cliStatus: status, hostID: host) }
        } catch {
            // The live stream remains the source of status while the snapshot is unavailable.
        }
    }

    /// The socket says what the agent does; the chat's status says when it stops to wait for you,
    /// so that's checked every few seconds while it runs. Even when the feed is live, a quiet safety check
    /// reconciles any missed `agent_end` or feed event so a finished chat never stays stuck in Working.
    private func watchRemote(_ id: String) async {
        let clock = ContinuousClock()
        var lastLiveCheck: ContinuousClock.Instant?
        while !Task.isCancelled {
            let childIsActive = subagentPreviews.values.contains { !$0.status.isSettled }
            let active = isRunning || pendingSuspension != nil || remoteSession?.status == .suspended
                || !pendingOutbox.isEmpty || !activeProviderQuestions.isEmpty || childIsActive
            try? await Task.sleep(for: .seconds(active ? 3 : 5))
            guard active else {
                lastLiveCheck = nil
                continue
            }
            if app?.remote.feedState == .live {
                let now = clock.now
                let socketQuiet = lastSocketFrameAt.map { $0.duration(to: now) >= .seconds(8) } ?? true
                let checkDue = lastLiveCheck.map { $0.duration(to: now) >= .seconds(10) } ?? true
                guard socketQuiet, checkDue, !startingRemote else { continue }
                lastLiveCheck = now
            }
            let questionRevision = providerQuestionRevision
            guard !Task.isCancelled, remoteSession?.id == id, let app, !app.remote.needsPairing,
                  let account = app.remote.account, let host = app.remote.host?.id,
                  let summary = try? await app.remote.client.session(id, host: host) else { continue }
            guard !Task.isCancelled, isViewingRemoteChat(id, host: host),
                  app.remote.host?.id == host, app.remote.account == account else { continue }
            let before = remoteSession
            // A delayed poll can arrive after the socket has started a newer turn.
            if let before, summary.status.isSettled, transcript.isRunning || isRunning {
                guard !startingRemote, RemoteTranscript.shouldSettleRunning(
                    previousStatus: before.status, previousUpdatedAt: before.updatedAt,
                    recordUpdatedAt: summary.updatedAt, workingSince: transcript.workingSince
                ) else { continue }
            }
            let latest = reconcileProviderQuestions(summary, account: account, host: host, revision: questionRevision)
            remoteSession = latest
            app.remote.upsert(latest)
            if latest.title != nil { chatTitle = latest.displayTitle }
            if latest.status.isSettled {
                if transcript.isRunning || isRunning {
                    transcript.setRunning(false)
                    renderRemote()
                    app.remote.outbox.chatSettled(id, host: host, account: account)
                    await runEnded()
                } else {
                    if latest.status != before?.status || latest.suspension != before?.suspension {
                        renderRemote()
                    }
                    app.remote.outbox.chatSettled(id, host: host, account: account)
                }
            } else if latest.status != before?.status || latest.suspension != before?.suspension {
                if latest.needsYou, before?.needsYou != true { announceSuspension(latest) }
                renderRemote()
            }
            await refreshSubagents(in: id, host: host)
        }
    }

    /// The sub-agents this chat's replies started, brought up to date from their own chats while any of them runs.
    private func refreshSubagents(in parent: String, host: String) async {
        guard let remote = app?.remote, !remote.isDemo, let account = remote.account, remote.host?.id == host,
              isViewingRemoteChat(parent, host: host), subagentRefresh == nil else { return }
        let tracked = remoteSession?.subagents ?? []
        let active = Set(tracked.filter(\.isRunning).map(\.id))
        let shown = messages.flatMap(\.steps).compactMap { $0.subagent?.sessionID }
        let needed = Set(shown + tracked.map(\.id)).filter { id in
            active.contains(id) || subagentPreviews[id]?.status.isSettled != true
        }
        guard !needed.isEmpty else { return }
        let request = UUID()
        subagentRefresh = request
        defer { if subagentRefresh == request { subagentRefresh = nil } }
        let ids = active.intersection(needed).sorted() + needed.subtracting(active).sorted()
        guard let previews = try? await remote.client.previews(of: Array(ids.prefix(200)), host: host), !Task.isCancelled,
              subagentRefresh == request, remote.host?.id == host, remote.account == account,
              isViewingRemoteChat(parent, host: host) else { return }
        var changed = false
        for child in previews where child.parentID == parent {
            if let call = child.triggerToolCallID { childrenByCallID[call] = child }
            remote.retainActivityChild(child, on: host)
            if subagentPreviews[child.id] != child {
                subagentPreviews[child.id] = child
                changed = true
            }
        }
        if changed { renderRemote() }
    }

    /// Opens one of this chat's sub-agents as a chat of its own.
    func openSubagent(_ id: String) async {
        guard let app, let host = app.remote.host?.id else { return }
        let from = remoteSession
        let session: RemoteSession
        if let known = app.remote.session(id) ?? subagentPreviews[id] {
            session = known
        } else {
            do { session = try await app.remote.client.session(id, host: host) } catch {
                app.showToast("exclamationmark.triangle", error.localizedDescription)
                return
            }
        }
        if let from, from.id != session.id { parentTrail.append(from) }
        await openRemote(session, keepingTrail: true)
    }

    /// The chat a sub-agent's chat goes back to: the one it was opened from, else the chat that started it.
    var parentChat: RemoteSession? {
        if let last = parentTrail.last { return last }
        return remoteSession?.parentID.flatMap { app?.remote.session($0) }
    }

    /// What the Mac chat's agent drives now, for its live view: the last browser or Mac step of the reply, nil when it
    /// has used neither (the Mac then picks).
    var liveViewKind: RemoteLiveView.Kind? {
        for message in messages.reversed() where message.role == .assistant {
            for step in message.steps.reversed() {
                let tool = (step.tool ?? step.name).lowercased()
                // Web search and fetch read pages without a browser; the REPL and browser_* tools drive one.
                // `mac_script` runs via the daemon launcher without opening a Mac actuation live view.
                if tool.hasPrefix("browser") || tool == "repl" { return .browser }
                if tool != "mac_script", tool.hasPrefix("mac_") || tool.hasPrefix("computer") { return .mac }
            }
        }
        return nil
    }

    /// Whether the open chat is a sub-agent's, with a main chat to go back to.
    var isSubagentChat: Bool { !parentTrail.isEmpty || remoteSession?.parentID != nil }

    /// Back up one level, to the chat this sub-agent belongs to, where its row shows how it went.
    func backToParent() async {
        guard let app, let current = remoteSession else { return }
        var trail = parentTrail
        var parent = trail.popLast()
        if parent == nil, let id = current.parentID {
            parent = app.remote.session(id)
            if parent == nil, let host = app.remote.host?.id { parent = try? await app.remote.client.session(id, host: host) }
        }
        guard let parent, remoteSession?.id == current.id else {
            if remoteSession?.id == current.id { app.showToast("exclamationmark.triangle", "Couldn't open the main chat.") }
            return
        }
        Haptics.close()
        parentTrail = trail
        await openRemote(parent, keepingTrail: true)
    }

    /// A run finished: say how it went, then take the Mac's settled copy of it.
    private func runEnded() async {
        stopRequest = nil
        // The feed brings the chat's record as it changes; without it the Mac is asked, so what's said next is right.
        if app?.remote.feedState != .live { await refreshRemoteRecord() }
        defer { Task { await catchUpAfterRun() } }
        guard let session = remoteSession else { return }
        if session.status.isSettled {
            if transcript.isRunning || isRunning {
                transcript.setRunning(false)
                renderRemote()
            }
            if let host = remoteHostID {
                app?.remote.outbox.chatSettled(session.id, host: host, account: app?.remote.account)
            }
        }
        if session.needsYou {
            announceSuspension(session)
        } else if session.failed || transcript.error != nil {
            Haptics.error()
            notifyIfAway(id: "done", title: "Couldn’t finish “\(chatTitle)”", body: transcript.error ?? "Something went wrong on your Mac.", category: .taskDone, alsoFromMac: true)
            settle(success: false)
        } else if !isRunning {
            Haptics.success()
            notifyIfAway(id: "done", title: chatTitle.isEmpty ? "Done" : chatTitle, body: Self.preview(of: messages.last?.text ?? ""), category: .taskDone, alsoFromMac: true)
            settle(success: true)
        }
    }

    /// The open chat's record, asked of the Mac.
    private func refreshRemoteRecord() async {
        guard let app, let id = remoteSession?.id, let host = remoteHostID, let account = app.remote.account else { return }
        let revision = providerQuestionRevision
        guard let summary = try? await app.remote.client.session(id, host: host),
              isViewingRemoteChat(id, host: host), app.remote.account == account else { return }
        let latest = reconcileProviderQuestions(summary, account: account, host: host, revision: revision)
        remoteSession = latest
        chatTitle = latest.displayTitle
        app.remote.upsert(latest)
    }

    /// After a run, the Mac's settled copy of its newest turns takes the place of what streamed in: their row IDs, the
    /// reply as the Mac kept it, and activity to open later. A rewind, a Clear or a gap since the chat was read reads it
    /// whole instead.
    private func catchUpAfterRun() async {
        guard let app, !app.remote.isDemo, let id = remoteSession?.id, let host = remoteHostID,
              let account = app.remote.account, isViewingRemoteChat(id, host: host) else { return }
        guard !readsLegacyHistory, app.remote.features.contains(.chatResync) else { return await loadRemote() }
        let request = UUID()
        currentHistoryRequest = request
        defer { if currentHistoryRequest == request { currentHistoryRequest = nil } }
        let cursor = transcript.cursor
        let canQueryRows = Self.supportsOpenProcedures(features: app.remote.features, host: host)
        async let fetchedRewind: RemoteRewindBoundary? = canQueryRows ? (try? await app.remote.client.rewindState(id, host: host)) : nil
        // The streamed copy stays when the Mac can't be read just now.
        guard let page = try? await app.remote.client.historyPage(of: id, host: host, limit: 2) else { return }
        guard !Task.isCancelled, currentHistoryRequest == request, isViewingRemoteChat(id, host: host),
              app.remote.account == account, app.remote.host?.id == host, goneRemoteChat != id else { return }
        guard remoteHistory.continues(with: page), page.turns.last?.settled == true else { return await loadRemote() }
        var rows = page.messageRows ?? []
        if page.messageRows == nil, canQueryRows {
            rows = (try? await app.remote.client.messageRows(of: id, turnIDs: page.turns.map(\.id), host: host)) ?? []
        }
        let rewind = await fetchedRewind
        guard !Task.isCancelled, currentHistoryRequest == request, goneRemoteChat != id, isViewingRemoteChat(id, host: host),
              app.remote.host?.id == host, app.remote.account == account, transcript.cursor == cursor, !transcript.isRunning else { return }
        remoteHistory.refresh(page)
        transcript.load([], running: false, seen: page.turns.flatMap(\.summary))
        if !rows.isEmpty {
            remoteHistory.applyMessageRows(rows)
            transcript.applyMessageRows(rows)
        }
        stagedRewind = rewind
        renderRemote()
        if let record = remoteSession, record.status.isSettled, let settled = remoteHistory.settledOpening(rows: rows) {
            let opening = MacChatOpening(record: record, page: settled, history: [], rows: [], rewind: rewind)
            await app.remote.cache.saveOpening(opening, account: account, host: host)
        }
        Task { await refreshSubagents(in: id, host: host) }
        Task { await refreshCodeMetadata(for: id, host: host) }
    }

    private func announceSuspension(_ session: RemoteSession) {
        guard let suspension = session.suspension, announcedSuspension != suspension.id else { return }
        announcedSuspension = suspension.id
        Haptics.warning()
        background?.waiting("Waiting for you")
        let name = remoteAgentName
        let title = chatTitle.isEmpty ? session.displayTitle : chatTitle
        switch suspension.kind {
        case .approval:
            // A card with no Allow to give (a routine asking more access than its chat) gets an alert with no Allow either.
            notifyIfAway(id: "approval", title: title, body: "\(name) needs your approval: \(RemoteApprovalText.title(suspension))",
                         category: .remoteApproval(suspension, chatMode: session.permissionMode), info: ["suspension": suspension.id], alsoFromMac: true)
        case .question:
            notifyIfAway(id: "question", title: title, body: "\(name) has a question: \(suspension.questions.first?.question ?? "")",
                         category: .questionReply, info: Notifier.questionInfo(suspension), alsoFromMac: true)
        case .secretRequest:
            let label = suspension.secretRequest?.label ?? "a secret"
            notifyIfAway(id: "question", title: title, body: "\(name) needs a secret (\(label)) sent privately.", category: .question, alsoFromMac: true)
        default:
            notifyIfAway(id: "question", title: title, body: "\(name) needs your approval: \(RemoteApprovalText.title(suspension))", category: .question, alsoFromMac: true)
        }
    }

    /// Redraws the chat from the transcript and the chat's status.
    /// Draws what the socket brought once per screen frame at most, however fast the Mac's words arrive: each draw
    /// rebuilds the chat from its messages.
    private func renderRemoteSoon() {
        guard pendingRender == nil else { return }
        pendingRender = Task {
            try? await Task.sleep(for: .milliseconds(33))
            guard !Task.isCancelled else { return }
            renderRemote()
        }
    }

    static func displayMessage(from item: RemoteChatItem, id: String? = nil) -> DisplayMessage {
        var row = DisplayMessage(remote: item)
        if let id { row.id = id }
        row.remoteMessageID = item.messageID
        row.remoteTimestampMs = item.date.map { Int(($0.timeIntervalSince1970 * 1000).rounded()) }
        return row
    }

    private func projectRemoteHistory() {
        shownRemoteHistory = remoteHistory.turns.filter(\.settled).flatMap { turn in
            var rows = remoteHistory.items(of: turn).enumerated().map { index, message in
                Self.displayMessage(from: message, id: "turn-\(turn.id)-\(index)")
            }
            if turn.hasBody, !remoteHistory.expanded(turn.id), let last = rows.indices.last { rows[last].historyTurnID = turn.id }
            return rows
        }
    }

    private func renderRemote() {
        pendingRender?.cancel()
        pendingRender = nil
        let live = transcript.isRunning || startingRemote || remoteSession?.status == .running
        remoteWorkingSince = transcript.workingSince
        isRunning = live
        var shown = shownRemoteHistory.isEmpty ? seededRemoteHistory : shownRemoteHistory
        shown.append(contentsOf: transcript.items(live: live, childrenByCallID: childrenByCallID).map { Self.displayMessage(from: $0) })
        if let suspension = pendingSuspension {
            if shown.last?.role != .assistant { shown.append(DisplayMessage(id: "r-suspension", role: .assistant, text: "")) }
            let last = shown.count - 1
            shown[last].isStreaming = false
            shown[last].suspension = suspension
            shown[last].hideStep(suspension.toolCallID)
        }
        activity = transcript.notice ?? ""
        messages = shown
        if !live, pendingSuspension == nil { finishBackground() }
    }

    private func updateRemote(_ session: RemoteSession, _ edit: (inout RemoteSession) -> Void,
                              call: @escaping (RemoteControl, String) async throws -> Void) {
        guard let app else { return }
        var changed = session
        edit(&changed)
        remoteSession = changed
        app.remote.upsert(changed)
        guard !app.remote.isDemo, let host = app.remote.host?.id else { return }
        Task {
            do { try await call(app.remote.client, host) } catch {
                guard remoteSession?.id == session.id else { return }
                remoteSession = session
                app.remote.upsert(session)
                app.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    /// Removes a cancelled outbox prompt's optimistic bubble if this chat is still showing it.
    func outboxPromptRemoved(_ item: OutboxPrompt) {
        guard target == .mac, item.host == remoteHostID,
              item.session == remoteSession?.id || item.session == outboxSession else { return }
        if transcript.withdrawLocalPrompt(text: item.text, at: item.date) {
            renderRemote()
        }
    }

    /// A message that never reached the Mac goes back to the composer, ready to send again.
    private func unsent(_ message: String) {
        if draft.isEmpty, let text = transcript.withdrawLocalPrompt() {
            draft = Self.userDisplayText(of: text)
            if attachedPage == nil, let page = lastSentAttachedPage { attachedPage = page }
            lastSentAttachedPage = nil
        }
        failRemote(message)
    }

    private func failRemote(_ message: String) {
        Haptics.error()
        transcript.setRunning(false)
        transcript.fail(message)
        renderRemote()
        settle(success: false)
    }

    private func finishBackground() {
        guard background != nil else { return }
        settle(success: true)
    }

    /// The Sample Mac plays back the choice or approval that the person actually made.
    private func demoRemoteReply(after response: RemoteSuspensionResponse?, suspension: RemoteSuspension? = nil) {
        guard let remote = app?.remote, let session = remoteSession, let host = remoteHostID else { return }
        let id = session.id
        var history = transcript.messages
        let now = Date.now
        let runsTest = id == "s1" && suspension?.request["scope"]?["tool"]?.text == "Bash"
            && response?.json["verdict"]?.text == "allow"

        let reply: String
        let status: RemoteSessionStatus
        switch response {
        case .answers(let answers):
            let questions = suspension?.questions ?? []
            let receipt = answers.enumerated().map { index, item in
                let secret = questions.indices.contains(index) && questions[index].secret
                return "\(item.header): \(secret ? "••••••" : item.answer)"
            }.joined(separator: "\n")
            history.append(.user(receipt, at: now))
            reply = "Thanks. I’ll use your selection for the sync service."
            status = .idle
        case .reply(let instruction):
            history.append(.user(instruction, at: now))
            reply = "Got it. I’ll leave that action alone and follow your instructions."
            status = .idle
        case .choice(let choice) where !choice.allows:
            status = choice.id == "cancel" ? .interrupted : .idle
            reply = status == .interrupted ? "Stopped here." : "I skipped that action."
        case .permission(false, _), .confirmation(false, _):
            reply = "I left that action unchanged."
            status = .idle
        case .secretCancel:
            reply = "Skipped the secret request and left the step unchanged."
            status = .idle
        case .secretValue, .secretOnePassword:
            reply = "Secret delivered privately to your Mac. The preview deploy completed."
            status = .idle
        default:
            if runsTest {
                reply = "The sample tests passed. The sign-in test now waits on the injected clock."
            } else if response != nil {
                reply = "I recorded your approval in this sample chat."
            } else {
                reply = "This is a sample chat. Connect your Mac to get a reply from your selected agent."
            }
            status = .idle
        }

        @MainActor func finish() {
            guard let latest = remote.session(id) else { return }
            var finished = latest.keepingRecordFields(of: remote.demoRecords[id] ?? session)
            finished.status = status
            finished.suspension = nil
            finished.updatedAt = .now
            finished.previewText = reply
            if runsTest, let suspension {
                history.append(RemoteMessage(role: "toolResult", parts: [.text("** TEST SUCCEEDED **")],
                                             timestamp: .now, toolCallID: suspension.toolCallID))
            }
            history.append(RemoteMessage(role: "assistant", parts: [.text(reply)], timestamp: .now, stopReason: "stop"))
            remote.recordDemoTurn(finished, messages: history)
            guard isViewingRemoteChat(id, host: host) else { return }
            remoteSession = finished
            transcript.load(history, running: false)
            renderRemote()
        }

        if runsTest {
            remote.recordDemoTurn(session, messages: history)
            remote.finishDemoTurn(id, after: .seconds(4.2), perform: finish)
        } else {
            remote.cancelDemoTurn(id)
            finish()
        }
    }

    // MARK: Helpers

    private func appendDelta(_ delta: String) {
        updateLast { $0.text += delta }
    }

    private func updateLast(_ change: (inout DisplayMessage) -> Void) {
        guard let index = messages.lastIndex(where: { $0.role == .assistant }) else { return }
        change(&messages[index])
    }

    private func finishStreaming() {
        isRunning = false
        localWorkingSince = nil
        releaseDriveOwnership()
        updateLast { $0.isStreaming = false }
        settle(success: true)
        if let next = queuedPrompt {
            queuedPrompt = nil
            if pageReadState == .reading {
                draft = draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? next : "\(next)\n\(draft)"
            } else {
                send(next)
            }
        }
    }

    private func fail(_ message: String) {
        Haptics.error()
        updateLast { msg in
            msg.isStreaming = false
            msg.error = message
        }
        isRunning = false
        localWorkingSince = nil
        releaseDriveOwnership()
        unqueuePrompt()
        saveLocal()
        notifyIfAway(id: "done", title: "Couldn't finish \(chatTitle.isEmpty ? "that" : "“\(chatTitle)”")", body: message, category: .taskDone)
        settle(success: false)
    }

    private func settle(success: Bool) {
        background?.finish(success: success)
        background = nil
        let waiters = doneWaiters
        doneWaiters = []
        for waiter in waiters { waiter.resume() }
    }

    private func keepGoingInBackground() {
        guard background == nil, isRunning else { return }
        let title = Self.backgroundTaskTitle(chatTitle: chatTitle, showTitles: app?.settings.liveActivityChatTitles == true)
        let run = BackgroundRun.begin(title: title, subtitle: "Starting", total: 40)
        run.onExpire = { [weak self] in
            guard let self, self.isRunning else { return }
            let showTitles = self.app?.settings.liveActivityChatTitles == true
            let pausedTitle = showTitles && !self.chatTitle.isEmpty ? "Paused “\(self.chatTitle)”" : "Paused"
            self.notifyIfAway(id: "done", title: pausedTitle, body: "iOS needed to stop the task. Open Aux to pick it back up.", category: .taskDone)
        }
        background = run
    }

    static func backgroundTaskTitle(chatTitle: String, showTitles: Bool) -> String {
        guard showTitles else { return "Aux" }
        let trimmed = chatTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "Working on it" : trimmed
    }

    /// Lets the user know through a notification when Aux isn't on screen.
    /// `alsoFromMac`: the Mac alerts this phone itself for it, so this one stays quiet when those arrive.
    private func notifyIfAway(id: String, title: String, body: String, category: Notifier.Category, info: [String: String] = [:], alsoFromMac: Bool = false) {
        guard Notifier.isAway, !(alsoFromMac && app?.remote.alertsFromMac == true) else { return }
        Notifier.shared.post(id: "agent.\(chatID ?? "chat").\(id)", title: title, body: body, category: category, info: info, timeSensitive: category != .taskDone)
    }

    /// A plain-text line or two from a Markdown answer.
    static func preview(of markdown: String, limit: Int = 180) -> String {
        RemotePlainText.preview(markdown, limit: limit)
    }
}
