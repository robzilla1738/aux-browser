import AuxAI
import AuxCore
import AuxLink
import SwiftUI
import WebKit

/// Streams a summary of one page, from the Mac's agent when it's connected or the phone's model.
@MainActor
@Observable
final class SummaryRun {
    enum Phase: Equatable { case reading, writing, done, failed(String) }
    var phase: Phase = .reading
    var text = ""
    var page: PageContext?
    /// Set when the Mac's agent is writing the summary.
    var macName: String?

    private var task: Task<Void, Never>?

    func start(session: TabSession, app: AppModel) {
        guard task == nil else { return }
        task = Task {
            guard let page = await session.pageContext(), !page.text.isEmpty else {
                phase = .failed("This page doesn't have text Aux can read.")
                return
            }
            self.page = page
            await app.settleMacLink()
            if app.agent.summarizesOnMac {
                await summarizeOnMac(page, app: app)
            } else {
                await summarizeOnPhone(page, app: app)
            }
        }
    }

    func cancel() { task?.cancel() }

    private func summarizeOnPhone(_ page: PageContext, app: AppModel) async {
        guard let model = app.agent.effectiveModel else {
            phase = .failed("Add an AI key or turn on Apple Intelligence in Settings › AI to summarize pages.")
            return
        }
        phase = .writing
        let instructions = AuxPrompts.system(device: Device.kind)
        let prompt = AuxPrompts.summarize(page: page)
        let context = AuxPrompts.pageContext(page, model: model)
        let onDevice = model.provider == .onDevice
        let system = onDevice ? instructions + "\n\n" + context : instructions
        let message = AIMessage(role: .user, text: onDevice ? prompt : prompt + "\n\n" + context)
        do {
            for try await delta in app.ai.stream(system: system, messages: [message], model: model) {
                try Task.checkCancellation()
                append(delta)
            }
            try Task.checkCancellation()
            finish()
        } catch is CancellationError {
        } catch {
            guard !Task.isCancelled else { return }
            fail(error)
        }
    }

    private func summarizeOnMac(_ page: PageContext, app: AppModel) async {
        macName = app.link.pairedMac?.name
        phase = .writing
        var turn: (chatID: String, turnID: String)?
        do {
            for try await event in app.link.sendToAgent(text: AuxPrompts.summarize(page: page), chatID: nil, context: page) {
                try Task.checkCancellation()
                switch event {
                case .started(let chatID, let turnID): turn = (chatID, turnID)
                case .textDelta(let delta): append(delta)
                case .failed(let message): throw LinkRunError(message: message)
                default: break
                }
            }
            try Task.checkCancellation()
            finish()
        } catch is CancellationError {
            if let turn { Task { try? await app.link.cancelTurn(chatID: turn.chatID, turnID: turn.turnID) } }
        } catch {
            guard !Task.isCancelled else { return }
            // The Mac dropped before writing anything: finish on the phone if it can.
            if text.isEmpty, app.agent.effectiveModel != nil {
                macName = nil
                await summarizeOnPhone(page, app: app)
            } else {
                fail(error)
            }
        }
    }

    private func append(_ delta: String) {
        text += delta
    }

    private func finish() {
        phase = .done
        Haptics.success()
    }

    private func fail(_ error: Error) {
        phase = .failed(error.localizedDescription)
        Haptics.error()
    }
}

struct LinkRunError: LocalizedError {
    var message: String
    var errorDescription: String? { message }
}

struct BrowseCheckpoint: Codable {
    var sources: [BrowseRun.Source]
    var answer: String
    var citations: [Citation]
    var macName: String?
    var isComplete: Bool
    var failure: String?
}

/// "Browse for me": search, read the best pages, then write one answer with sources.
/// Runs through the Mac's browser and agent when it's connected, otherwise on the phone.
@MainActor
@Observable
final class BrowseRun {
    enum Phase: Equatable {
        case searching
        case reading
        case writing
        case done
        case paused
        case failed(String)
    }

    struct Source: Codable, Identifiable, Equatable {
        var id: Int
        var title: String
        var url: URL
        var text = ""
        var state: State = .waiting
        /// Read through the Mac because the phone couldn't load it.
        var viaMac = false
        enum State: String, Codable { case waiting, reading, read, skipped }
    }

    let query: String
    var phase: Phase = .searching
    var sources: [Source] = []
    var answer = ""
    var citations: [Citation] = []
    /// The Mac doing the browsing, when it is.
    var macName: String?

    private var task: Task<Void, Never>?
    private var macRunID: String?
    private weak var app: AppModel?
    private var background: BackgroundRun?
    var onCheckpoint: ((BrowseCheckpoint) -> Void)?
    var tabID: UUID?

    /// Extra direction for the write-up, beyond answering the query.
    var guidance: String?

    init(query: String, guidance: String? = nil, checkpoint: BrowseCheckpoint? = nil) {
        self.query = query
        self.guidance = guidance
        if let checkpoint {
            sources = checkpoint.sources
            answer = checkpoint.answer
            citations = checkpoint.citations
            macName = checkpoint.macName
            phase = checkpoint.isComplete ? .done : checkpoint.failure.map(Phase.failed) ?? .paused
        }
    }

    var readCount: Int { sources.filter { $0.state == .read }.count }
    var isWorking: Bool { phase == .searching || phase == .reading || phase == .writing }

    static func backgroundTaskTitle(query: String, showTitles: Bool) -> String {
        guard showTitles else { return "Researching" }
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "Researching" : String(trimmed.prefix(80))
    }

    static func gapSummaryBudget(for planner: AIModelChoice, sourceCount: Int) -> Int {
        let totalBudget = max(6_000, ModelBudget.context(for: planner) / 8)
        return min(4_000, max(600, totalBudget / max(1, sourceCount)))
    }

    static func unseenFollowUpCandidates(from lists: [[SearchResult]], knownKeys: Set<String>, limit: Int) -> [SearchResult] {
        let filtered = lists.map { list in
            list.filter { !knownKeys.contains(HeadlessReader.key($0.url)) }
        }
        return Research.ranked(filtered, limit: limit)
    }

    func start(app: AppModel) {
        guard task == nil, phase == .searching else { return }
        self.app = app
        if UIApplication.shared.applicationState == .active {
            let bgTitle = Self.backgroundTaskTitle(query: query, showTitles: app.settings.liveActivityChatTitles)
            background = BackgroundRun.begin(title: bgTitle, subtitle: "Searching the web", total: 10)
            background?.onExpire = { [weak self] in self?.pause() }
        }
        saveCheckpoint()
        task = Task {
            defer {
                background?.finish(success: phase == .done)
                background = nil
                if !Task.isCancelled, phase != .paused {
                    if isWorking { phase = .failed("Research ended before an answer arrived. Try again.") }
                    saveCheckpoint()
                    notifyIfAway()
                }
            }
            if tabID != nil { await Notifier.shared.requestIfNeeded() }
            await app.settleMacLink()
            guard !Task.isCancelled else { return }
            if app.agent.browsesOnMac {
                await runOnMac(app: app)
            } else {
                await runOnPhone(app: app)
            }
        }
    }

    func retry(app: AppModel) async {
        guard !isWorking else { return }
        phase = .searching
        await task?.value
        task = nil
        sources = []
        answer = ""
        citations = []
        macName = nil
        phase = .searching
        start(app: app)
    }

    private func saveCheckpoint() {
        let failure: String?
        if case .failed(let message) = phase { failure = message } else { failure = nil }
        onCheckpoint?(BrowseCheckpoint(sources: sources, answer: answer, citations: citations, macName: macName, isComplete: phase == .done, failure: failure))
    }

    private func pause() {
        guard isWorking else { return }
        phase = .paused
        task?.cancel()
        saveCheckpoint()
        notifyIfAway()
    }

    private func notifyIfAway() {
        guard Notifier.isAway, let tabID else { return }
        let body: String
        switch phase {
        case .done: body = AgentStore.preview(of: answer)
        case .paused: body = "iOS paused this research. Open Aux to retry. Your progress is saved."
        case .failed(let message): body = message
        default: return
        }
        Notifier.shared.post(id: "browse.\(tabID)", title: phase == .done ? "Research ready" : "Research needs attention", body: body, category: .taskDone, info: ["tab": tabID.uuidString])
    }

    /// Returns once the run has an answer or has failed.
    func untilDone() async {
        await task?.value
    }

    func cancel() {
        task?.cancel()
        background?.finish(success: false)
        background = nil
        if let macRunID, let app {
            Task { try? await app.link.cancelBrowse(runID: macRunID) }
        }
        macRunID = nil
    }

    // MARK: On the Mac

    private func runOnMac(app: AppModel) async {
        macName = app.link.pairedMac?.name ?? "your Mac"
        do {
            for try await event in app.link.browse(query: query, spaceID: app.activeSpace.id) {
                try Task.checkCancellation()
                switch event {
                case .started(let runID):
                    macRunID = runID
                case .searching:
                    phase = .searching
                    background?.waiting("Searching the web")
                case .source(let source):
                    withAnimation(Motion.snappy) {
                        let state = Source.State(source.state)
                        if let index = sources.firstIndex(where: { $0.id == source.id }) {
                            sources[index].title = source.title
                            sources[index].url = source.url
                            sources[index].state = state
                        } else {
                            sources.append(Source(id: source.id, title: source.title, url: source.url, state: state))
                            sources.sort { $0.id < $1.id }
                        }
                        if phase == .searching { phase = .reading }
                    }
                    if source.state == .read || source.state == .skipped { Haptics.tick() }
                    background?.step("Reading \(readCount) sources")
                    saveCheckpoint()
                case .writing:
                    withAnimation(Motion.snappy) { phase = .writing }
                    background?.waiting("Writing your answer")
                case .delta(let delta):
                    if phase != .writing { withAnimation(Motion.snappy) { phase = .writing } }
                    answer += delta
                    saveCheckpoint()
                case .done:
                    macRunID = nil
                    let read = sources.filter { $0.state == .read }
                    citations = AuxPrompts.citations(in: answer, sources: read.map { AuxPrompts.Source(index: $0.id, title: $0.title, url: $0.url, text: "") })
                    withAnimation(Motion.snappy) { phase = answer.isEmpty ? .failed("\(macName ?? "Your Mac") didn't find an answer. Try different words.") : .done }
                    answer.isEmpty ? Haptics.error() : Haptics.success()
                case .failed(let message):
                    macRunID = nil
                    phase = .failed(message)
                    Haptics.error()
                }
            }
        } catch is CancellationError {
        } catch {
            guard !Task.isCancelled, phase != .paused else { return }
            macRunID = nil
            // Lost the Mac before it wrote anything: start over on the phone if it can.
            if answer.isEmpty, app.agent.effectiveModel != nil {
                macName = nil
                sources = []
                phase = .searching
                await runOnPhone(app: app)
            } else {
                phase = .failed(error.localizedDescription)
                Haptics.error()
            }
        }
    }

    // MARK: On the phone

    private func runOnPhone(app: AppModel) async {
        guard let model = app.agent.effectiveModel else {
            phase = .failed(app.isPaired
                ? "Browse for me runs on your Mac, and it's offline. Open Aux on your Mac, or add an AI key in Settings › AI."
                : "Browse for me needs an AI key or Apple Intelligence. Add one in Settings › AI.")
            return
        }
        ReaderPool.shared.warm()
        let deep = app.settings.researchDepth == .deep
        let basePlanner = app.agent.stepModel ?? model
        let planner = AIModelChoice(provider: basePlanner.provider, modelID: basePlanner.modelID, thinking: .off)
        // The sources' share of the answering model's window: a third for Quick, half for Deep. Pages read follow it,
        // about one per 10,000 characters of room, at least 4 (Quick) or 6 (Deep) and at most 16.
        // Never less than 709 gave the sources (36,000 for Deep, 24,000 for Quick).
        let sourceCharacters = max(deep ? 36_000 : 24_000, ModelBudget.context(for: model) / (deep ? 2 : 3))
        let reads = min(16, max(deep ? 6 : 4, sourceCharacters / 10_000))
        let siteSettings: (String) -> SiteSettings = { [weak app] host in app?.siteSettings(for: host) ?? SiteSettings() }
        let reader = HeadlessReader(siteSettings: siteSettings)
        let engine = app.settings.searchEngine

        // Search the question as asked at once, and plan other angles on it alongside.
        let planning = Task { await Research.queries(for: query, count: deep ? 3 : 2, model: planner, ai: app.ai) }
        var lists = [await reader.searchResults(for: query, engine: engine)]
        HeadlessReader.prefetch(lists[0].prefix(3).map(\.url), siteSettings: siteSettings)
        guard !Task.isCancelled, phase != .paused else {
            planning.cancel()
            return
        }
        let extra = await Research.value(of: planning, within: .seconds(5)) ?? []
        lists += await search(extra, reader: reader, engine: engine)
        guard !Task.isCancelled, phase != .paused else { return }
        var candidates = Research.ranked(lists, limit: reads + (deep ? 4 : 2))
        if candidates.isEmpty {
            candidates = await reader.searchResults(for: query, engine: .duckDuckGo)
        }
        guard !Task.isCancelled, phase != .paused else { return }
        guard !candidates.isEmpty else {
            phase = .failed("Couldn't get search results. Check your connection and try again.")
            Haptics.error()
            return
        }
        sources = candidates.enumerated().map { Source(id: $0.offset + 1, title: $0.element.title, url: $0.element.url) }
        withAnimation(Motion.snappy) { phase = .reading }
        Haptics.tick()
        background?.step("Reading sources")
        saveCheckpoint()

        await read(until: reads, reader: reader, app: app, siteSettings: siteSettings)
        guard !Task.isCancelled, phase != .paused else { return }

        if deep, readCount > 0 {
            background?.step("Checking for gaps")
            let readSources = sources.filter { $0.state == .read }
            let summaryBudget = Self.gapSummaryBudget(for: planner, sourceCount: readSources.count)
            let summaries = readSources.map { (id: $0.id, title: $0.title, text: PageExcerpt.focus($0.text, on: query, budget: summaryBudget)) }
            let followUpCount = min(6, max(2, ModelBudget.context(for: model) / 150_000))
            let followUps = await Research.followUps(for: query, sources: summaries, count: followUpCount, model: planner, ai: app.ai)
            if !followUps.isEmpty, !Task.isCancelled, phase != .paused {
                let knownKeys = Set(sources.map { HeadlessReader.key($0.url) })
                let extra = max(2, reads / 3)
                let followUpLists = await search(followUps, reader: reader, engine: engine)
                let found = Self.unseenFollowUpCandidates(from: followUpLists, knownKeys: knownKeys, limit: extra + 2)
                let next = (sources.map(\.id).max() ?? 0) + 1
                withAnimation(Motion.snappy) {
                    sources += found.prefix(extra + 1).enumerated().map { Source(id: next + $0.offset, title: $0.element.title, url: $0.element.url) }
                }
                await read(until: readCount + extra, reader: reader, app: app, siteSettings: siteSettings)
                guard !Task.isCancelled, phase != .paused else { return }
            }
        }
        for index in sources.indices where sources[index].state == .reading || sources[index].state == .waiting {
            sources[index].state = .skipped
        }

        let usable = sources.filter { $0.state == .read }
        guard !usable.isEmpty else {
            phase = .failed("None of the results could be read. Try different words.")
            return
        }
        let share = sourceCharacters / usable.count
        // Each source gets at least 709's share: the total over the sources, up to 8,000 characters.
        let floor = min((deep ? 36_000 : 24_000) / usable.count, 8_000)
        let promptSources = usable.map { AuxPrompts.Source(index: $0.id, title: $0.title, url: $0.url,
                                                           text: PageExcerpt.focus($0.text, on: query, budget: max(floor, ModelBudget.characters(share, of: $0.text)))) }
        withAnimation(Motion.snappy) { phase = .writing }
        background?.waiting("Writing your answer")
        do {
            let system = [AuxPrompts.system(device: Device.kind),
                          app.settings.chatCustomization.agentInstructions(skills: app.settings.skills)]
                .filter { !$0.isEmpty }.joined(separator: "\n\n")
            var prompt = AuxPrompts.browseForMe(query: query, sources: promptSources, characterLimit: sourceCharacters)
            if let guidance { prompt += "\n\n" + guidance }
            var attempt = 0
            var raw = ""
            while true {
                do {
                    raw = ""
                    answer = ""
                    var lastVisibleUpdate = Date.distantPast
                    for try await delta in app.ai.stream(system: system, messages: [AIMessage(role: .user, text: prompt)], model: model) {
                        try Task.checkCancellation()
                        guard phase != .paused else { throw CancellationError() }
                        raw += delta
                        // The pacer already smooths what the reader sees; reparsing and persisting the whole
                        // answer for every network token makes a long answer cost quadratic time for no visible gain.
                        if Date.now.timeIntervalSince(lastVisibleUpdate) >= 0.1 {
                            answer = QuoteCheck.visibleText(raw)
                            saveCheckpoint()
                            lastVisibleUpdate = .now
                        }
                    }
                    try Task.checkCancellation()
                    guard phase != .paused else { throw CancellationError() }
                    answer = QuoteCheck.visibleText(raw)
                    saveCheckpoint()
                    break
                } catch where attempt < AIService.retryDelays.count && AIService.isTransient(error) && !Task.isCancelled && phase != .paused {
                    background?.waiting("Reconnecting")
                    try await Task.sleep(for: AIService.retryDelays[attempt])
                    attempt += 1
                }
            }
            try Task.checkCancellation()
            guard phase != .paused else { return }
            let checked = Research.verified(raw, sources: usable.map { AuxPrompts.Source(index: $0.id, title: $0.title, url: $0.url, text: $0.text) })
            answer = checked.answer
            citations = checked.citations
            withAnimation(Motion.snappy) { phase = answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? .failed("No answer arrived. Try again.") : .done }
            phase == .done ? Haptics.success() : Haptics.error()
        } catch is CancellationError {
        } catch {
            guard !Task.isCancelled, phase != .paused else { return }
            phase = .failed(error.localizedDescription)
            Haptics.error()
        }
    }

    private func search(_ queries: [String], reader: HeadlessReader, engine: SearchEngine) async -> [[SearchResult]] {
        let tasks = queries.map { query in Task { await reader.searchResults(for: query, engine: engine) } }
        var lists: [[SearchResult]] = []
        await withTaskCancellationHandler {
            for task in tasks { lists.append(await task.value) }
        } onCancel: {
            for task in tasks { task.cancel() }
        }
        return lists
    }

    /// Reads waiting sources three at a time until `target` have been read or none are left.
    private func read(until target: Int, reader: HeadlessReader, app: AppModel, siteSettings: @escaping (String) -> SiteSettings) async {
        let canAskMac = app.link.canReadPagesOnMac
        HeadlessReader.prefetch(sources.filter { $0.state == .waiting }.prefix(3).map(\.url), siteSettings: siteSettings)
        while readCount < target, !Task.isCancelled, phase != .paused {
            let batch = Array(sources.indices.filter { sources[$0].state == .waiting }.prefix(3))
            guard !batch.isEmpty else { break }
            for index in batch { sources[index].state = .reading }
            // The batch after this one starts loading now, so it's ready when it's needed.
            HeadlessReader.prefetch(sources.filter { $0.state == .waiting }.prefix(3).map(\.url), siteSettings: siteSettings)
            // Unstructured main-actor tasks instead of a TaskGroup: the Swift 6.4 region checker crashes on
            // @MainActor child tasks here.
            let reads = batch.map { index in
                Task { @MainActor in
                    let url = sources[index].url
                    var text = await reader.text(of: url)
                    var viaMac = false
                    if (text?.count ?? 0) <= 280, canAskMac, let page = try? await app.link.readPage(url: url) {
                        text = page.text
                        viaMac = true
                    }
                    guard !Task.isCancelled else { return }
                    withAnimation(Motion.snappy) {
                        if let text, text.count > 280 {
                            sources[index].text = text
                            sources[index].state = .read
                            sources[index].viaMac = viaMac
                        } else {
                            sources[index].state = .skipped
                        }
                    }
                    Haptics.tick()
                    background?.step("Read \(readCount) sources")
                    saveCheckpoint()
                }
            }
            await withTaskCancellationHandler {
                for read in reads { await read.value }
            } onCancel: {
                for read in reads { read.cancel() }
            }
        }
    }
}

extension BrowseRun.Source.State {
    init(_ state: LinkBrowseSource.State) {
        switch state {
        case .waiting: self = .waiting
        case .reading: self = .reading
        case .read: self = .read
        case .skipped: self = .skipped
        }
    }
}
