import AuxAI
import AuxCore
import AuxLink
import AuxRemote
import BackgroundTasks
import SwiftUI

/// Runs the phone's routines and manages the Mac's over Aux Link.
///
/// iOS doesn't let apps run at an exact time, so the phone gets as close as it can: a background
/// refresh shortly before a briefing is due prepares it and schedules the result for the minute it's
/// due, page watches check whenever iOS gives Aux time, and anything missed runs as soon as Aux opens.
/// A notification at the due time covers the rest. Tasks that drive a site need Aux on screen, so
/// they notify and start with a tap, or from a Shortcuts automation.
@MainActor
@Observable
final class RoutineRunner {
    static let refreshID = "\(AuxIdentity.namespace).ios.routines"
    /// How long before a briefing is due the phone starts preparing it.
    static let briefingLead: TimeInterval = 30 * 60

    private(set) var running: Set<UUID> = []
    /// The Mac's routines, as last listed.
    private(set) var macRoutines: [LinkRoutine] = []
    private(set) var isLoadingMac = false
    private(set) var macError: String?

    @ObservationIgnored private weak var app: AppModel?

    func attach(to app: AppModel) { self.app = app }

    var routines: [Routine] { app?.routineList ?? [] }

    var unreadCount: Int {
        routines.filter { routine in
            guard let run = routine.lastRun, !run.isRead else { return false }
            return run.outcome == .done || run.outcome == .changed || run.outcome == .waiting
        }.count
    }

    // MARK: Running

    /// Runs a routine because the user asked, with Aux on screen.
    func runNow(_ id: UUID) {
        Task { await run(id, slot: .now, quietly: false) }
    }

    /// Runs a routine and records the result. `quietly` is for scheduled runs: tasks wait for the
    /// user instead of taking over the screen, and results notify instead of opening.
    @discardableResult
    func run(_ id: UUID, slot: Date, quietly: Bool) async -> RoutineRun? {
        guard let app, let routine = app.routine(id), !running.contains(id) else { return nil }
        running.insert(id)
        defer { running.remove(id) }
        let result: RoutineRun
        switch routine.kind {
        case .briefing:
            result = await brief(routine, slot: slot, app: app)
        case .watch:
            result = await watch(routine, slot: slot, app: app)
        case .task:
            // Scheduled catch-up / background runs never hijack the active screen or wipe an open chat.
            if quietly {
                result = RoutineRun(slot: slot, outcome: .waiting, headline: "Ready when you are")
            } else {
                result = await doTask(routine, slot: slot, app: app)
            }
        }
        app.recordRun(result, for: id)
        if routine.kind == .watch, let baseline = pendingBaselines.removeValue(forKey: id) {
            app.updateRoutine(id) { $0.watchBaseline = baseline }
        }
        announce(result, for: routine, quietly: quietly)
        reschedule()
        return result
    }

    private func announce(_ run: RoutineRun, for routine: Routine, quietly: Bool) {
        let info = ["routine": routine.id.uuidString]
        let id = "routine.result.\(routine.id).\(Int(run.slot.timeIntervalSince1970))"
        switch run.outcome {
        case .done where routine.kind == .briefing:
            guard quietly || Notifier.isAway else { return }
            Notifier.shared.post(id: id, title: routine.name, body: AgentStore.preview(of: run.text, limit: 220), category: .routine, info: info, at: run.slot)
        case .done:
            guard Notifier.isAway else { return }
            Notifier.shared.post(id: id, title: routine.name, body: run.headline, category: .routine, info: info)
        case .changed:
            Notifier.shared.post(id: id, title: routine.name, body: run.headline, category: .routine, info: info, timeSensitive: true)
        case .waiting where quietly:
            Notifier.shared.post(id: id, title: routine.name, body: "It's time. Tap to start, and Aux will do it while you watch.", category: .routineTask, info: info)
        case .failed:
            guard quietly || Notifier.isAway else { return }
            Notifier.shared.post(id: id, title: "Couldn't run \(routine.name)", body: run.headline, category: .routine, info: info)
        default:
            break
        }
    }

    private func brief(_ routine: Routine, slot: Date, app: AppModel) async -> RoutineRun {
        let browse = BrowseRun(query: routine.brief, guidance: Self.briefingGuidance)
        browse.start(app: app)
        await browse.untilDone()
        switch browse.phase {
        case .done:
            return RoutineRun(slot: slot, outcome: .done, headline: AgentStore.preview(of: browse.answer, limit: 90), text: browse.answer, sources: browse.citations)
        case .failed(let message):
            return RoutineRun(slot: slot, outcome: .failed, headline: message)
        default:
            return RoutineRun(slot: slot, outcome: .failed, headline: "The briefing stopped before it finished.")
        }
    }

    private static let briefingGuidance = "This is a scheduled briefing the user reads at a glance. Lead with the most important item. Cover only what the sources support, and leave out anything they don't cover without mentioning it."

    @ObservationIgnored private var pendingBaselines: [UUID: String] = [:]

    private func watch(_ routine: Routine, slot: Date, app: AppModel) async -> RoutineRun {
        guard let url = routine.url else {
            return RoutineRun(slot: slot, outcome: .failed, headline: "Add a page to watch.")
        }
        guard let text = await PageWatcher.text(of: url), !text.isEmpty else {
            return RoutineRun(slot: slot, outcome: .failed, headline: "Couldn't load \(OmniboxInput.displayHost(url)).")
        }
        pendingBaselines[routine.id] = text
        let source = [Citation(id: 1, title: OmniboxInput.displayHost(url), url: url)]
        guard let before = routine.watchBaseline else {
            let status = await PageWatcher.status(of: text, focus: routine.brief, app: app)
            return RoutineRun(slot: slot, outcome: .done, headline: status ?? "Watching \(OmniboxInput.displayHost(url))", sources: source)
        }
        guard before != text else {
            return RoutineRun(slot: slot, outcome: .unchanged, headline: "No change", sources: source)
        }
        guard let verdict = await PageWatcher.compare(before: before, after: text, focus: routine.brief, app: app) else {
            // Nothing judged it, so the page as it was stays the one to compare against next time.
            pendingBaselines[routine.id] = nil
            return RoutineRun(slot: slot, outcome: .failed, headline: "Couldn’t tell what changed on \(OmniboxInput.displayHost(url)).", sources: source)
        }
        return RoutineRun(slot: slot, outcome: verdict.changed ? .changed : .unchanged, headline: verdict.headline, text: verdict.detail, sources: source)
    }

    private func doTask(_ routine: Routine, slot: Date, app: AppModel) async -> RoutineRun {
        let agent = app.agent
        app.endSearch()
        agent.newChat(target: .phone)
        agent.send(routine.prompt)
        let runChatID = agent.chatID
        app.showChat(chatID: runChatID, prompt: nil)
        await agent.untilDone()
        let reply: DisplayMessage? = if agent.chatID == runChatID {
            agent.messages.last { $0.role == .assistant }
        } else if let runChatID, let saved = app.localChats.first(where: { $0.id == runChatID }),
                  let last = saved.messages.last(where: { $0.role == .assistant }) {
            DisplayMessage(id: last.id, role: last.role, text: last.text, citations: last.citations)
        } else {
            nil
        }
        if let error = reply?.error {
            return RoutineRun(slot: slot, outcome: .failed, headline: error, chatID: runChatID)
        }
        let text = reply?.text ?? ""
        return RoutineRun(slot: slot, outcome: text.isEmpty ? .failed : .done, headline: text.isEmpty ? "Stopped before it finished." : AgentStore.preview(of: text, limit: 90), text: text, sources: reply?.citations ?? [], chatID: runChatID)
    }

    // MARK: Scheduling

    /// Runs what came due while Aux was closed. Tasks wait for a tap.
    func catchUp() async {
        let now = Date.now
        for routine in routines where routine.isDue(at: now) && !running.contains(routine.id) {
            await run(routine.id, slot: routine.latestSlot(before: now) ?? routine.nextDue, quietly: true)
        }
        reschedule()
    }

    /// What iOS gives a background refresh: prepare briefings due soon and check page watches.
    func backgroundRefresh() async {
        let now = Date.now
        for routine in routines where routine.isEnabled && !running.contains(routine.id) {
            switch routine.kind {
            case .watch where routine.isDue(at: now):
                await run(routine.id, slot: routine.latestSlot(before: now) ?? now, quietly: true)
            case .briefing where routine.nextDue <= now.addingTimeInterval(Self.briefingLead):
                let slot = routine.nextDue <= now ? (routine.latestSlot(before: now) ?? now) : routine.nextDue
                await run(routine.id, slot: slot, quietly: true)
            default:
                break
            }
        }
        reschedule()
    }

    /// Asks iOS for the next background refresh and lines up a notification for each due time.
    func reschedule() {
        let enabled = routines.filter(\.isEnabled)
        let wake = enabled.compactMap { routine -> Date? in
            switch routine.kind {
            case .briefing: routine.nextDue.addingTimeInterval(-Self.briefingLead)
            case .watch: routine.nextDue
            case .task: nil
            }
        }.min()
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.refreshID)
        if let wake {
            let request = BGAppRefreshTaskRequest(identifier: Self.refreshID)
            request.earliestBeginDate = max(wake, .now.addingTimeInterval(60))
            try? BGTaskScheduler.shared.submit(request)
        }
        Task {
            await Notifier.shared.cancelPending(prefix: "routine.due.")
            for routine in enabled where routine.kind != .watch {
                let due = routine.nextDue
                guard due > .now else { continue }
                Notifier.shared.post(
                    id: "routine.due.\(routine.id).\(Int(due.timeIntervalSince1970))",
                    title: routine.name,
                    body: routine.kind == .briefing ? "Your briefing is ready to fetch. Tap to read it." : "It's time. Tap to start, and Aux will do it while you watch.",
                    category: routine.kind == .task ? .routineTask : .routine,
                    info: ["routine": routine.id.uuidString],
                    at: due
                )
            }
        }
    }

    // MARK: On the Mac

    var hasAnyMacConnection: Bool { app?.remote.reachesMacs == true || app?.isPaired == true }

    var remoteMacRoutinesEditable: Bool {
        guard let remote = app?.remote, remote.isReady, !remote.isDemo, let host = remote.host?.id else { return false }
        return AgentStore.supportsOpenProcedures(features: remote.features, host: host)
    }

    var macAvailable: Bool { remoteMacRoutinesEditable || (app?.link.canRunRoutinesOnMac == true) }

    var macName: String {
        if app?.remote.reachesMacs == true { return app?.remote.host?.name ?? "your Mac" }
        return app?.link.pairedMac?.name ?? "your Mac"
    }

    func refreshMac() async {
        guard let app else { return }
        isLoadingMac = true
        defer { isLoadingMac = false }
        if app.remote.reachesMacs {
            await app.remote.refreshExtras()
        }
        if app.link.canRunRoutinesOnMac {
            do {
                macRoutines = try await app.link.routines()
                macError = nil
            } catch {
                macError = error.localizedDescription
            }
        }
    }

    func loadRemoteRoutine(_ id: String) async throws -> RemoteRoutine? {
        guard let app, let host = app.remote.host?.id else { return nil }
        guard !app.remote.isDemo else { return app.remote.macRoutines.first { $0.id == id } }
        guard AgentStore.supportsOpenProcedures(features: app.remote.features, host: host) else {
            return app.remote.macRoutines.first { $0.id == id }
        }
        return try await app.remote.client.macRoutine(id, host: host)
    }

    func saveRemoteRoutine(_ routine: Routine, existing: RemoteRoutine?, rrule: String? = nil, active: Bool) async throws {
        guard let app, let host = app.remote.host?.id else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Your Mac is offline.")
        }
        guard AgentStore.supportsOpenProcedures(features: app.remote.features, host: host) else {
            throw RemoteError(code: "FORBIDDEN", message: "Update Aux on your Mac to manage routines from here.")
        }
        let rule = rrule ?? routine.schedule.rrule
        if let existing {
            _ = try await app.remote.client.updateMacRoutine(
                host: host,
                routineID: existing.id,
                revision: existing.revision,
                name: routine.name,
                prompt: routine.prompt,
                rrule: rule,
                status: active ? "active" : "paused"
            )
        } else {
            _ = try await app.remote.client.createMacRoutine(
                host: host,
                name: routine.name,
                prompt: routine.prompt,
                rrule: rule,
                status: active ? "active" : "paused",
                environment: "device"
            )
        }
        await app.remote.refreshExtras()
    }

    func setRemoteActive(_ routine: RemoteRoutine, _ active: Bool) async {
        guard let app, let host = app.remote.host?.id else { return }
        guard AgentStore.supportsOpenProcedures(features: app.remote.features, host: host) else {
            app.showToast("arrow.down.circle", "Update Aux on your Mac to pause or resume routines.")
            return
        }
        do {
            _ = try await app.remote.client.setMacRoutineStatus(host: host, routineID: routine.id, revision: routine.revision, active: active)
            await app.remote.refreshExtras()
            Haptics.tick()
        } catch {
            Haptics.error()
            app.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    func deleteRemoteRoutine(_ routine: RemoteRoutine) async {
        guard let app, let host = app.remote.host?.id else { return }
        guard AgentStore.supportsOpenProcedures(features: app.remote.features, host: host) else {
            app.showToast("arrow.down.circle", "Update Aux on your Mac to delete routines from here.")
            return
        }
        do {
            try await app.remote.client.deleteMacRoutine(host: host, routineID: routine.id, revision: routine.revision)
            await app.remote.refreshExtras()
            Haptics.close()
        } catch {
            Haptics.error()
            app.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    /// Creates or updates a routine on the Mac over legacy Aux Link.
    func saveOnMac(_ routine: Routine, macID: String?, rrule: String? = nil, active: Bool) async throws {
        guard let app else { return }
        let rule = rrule ?? routine.schedule.rrule
        let saved: LinkRoutine
        if let macID {
            saved = try await app.link.updateRoutine(id: macID, name: routine.name, prompt: routine.prompt, rrule: rule, status: active ? "active" : "paused", details: routine.details)
        } else {
            saved = try await app.link.createRoutine(name: routine.name, prompt: routine.prompt, rrule: rule, details: routine.details)
        }
        if let index = macRoutines.firstIndex(where: { $0.id == saved.id }) {
            macRoutines[index] = saved
        } else {
            macRoutines.insert(saved, at: 0)
        }
    }

    func setMacActive(_ id: String, _ active: Bool) async {
        guard let app else { return }
        do {
            let saved = try await app.link.updateRoutine(id: id, status: active ? "active" : "paused")
            if let index = macRoutines.firstIndex(where: { $0.id == id }) { macRoutines[index] = saved }
        } catch {
            app.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    func deleteOnMac(_ id: String) async {
        guard let app else { return }
        do {
            try await app.link.deleteRoutine(id: id)
            macRoutines.removeAll { $0.id == id }
        } catch {
            app.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    /// Runs a Mac routine now and opens the chat it writes to.
    func runOnMac(_ id: String) async {
        guard let app else { return }
        do {
            let chatID = try await app.link.runRoutine(id: id)
            Haptics.success()
            await refreshMac()
            for _ in 0..<20 {
                if let chat = app.macSnapshot?.chats.first(where: { $0.id == chatID }) {
                    await app.agent.openMac(chat)
                    app.showChat(chatID: chatID, prompt: nil)
                    return
                }
                try? await Task.sleep(for: .milliseconds(150))
            }
            app.showToast("macbook", "Running on \(app.link.pairedMac?.name ?? "your Mac")")
        } catch {
            Haptics.error()
            app.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }
}

extension Routine {
    /// The most recent due time at or before `now` that hasn't run yet, computed in O(1) without an iteration cutoff.
    func latestSlot(before now: Date, calendar: Calendar = .current) -> Date? {
        let first = nextDue
        guard first <= now else { return nil }
        // Every supported schedule fires at least once every 24h (hourly) or 7d (daily/weekdays/weekly), so jumping
        // to a bounded lookback window before `now` lands on a guaranteed firing slot before stepping to `now`.
        let lookback: TimeInterval = schedule.frequency == .hourly ? 2 * 86_400 : 8 * 86_400
        var slot: Date
        if now.timeIntervalSince(first) > lookback {
            let jumped = schedule.next(after: now.addingTimeInterval(-lookback), calendar: calendar)
            slot = jumped <= now ? jumped : first
        } else {
            slot = first
        }
        while true {
            let next = schedule.next(after: slot, calendar: calendar)
            guard next > slot, next <= now else { break }
            slot = next
        }
        return slot
    }
}

/// Reads a watched page and judges what changed.
@MainActor
enum PageWatcher {
    /// What a watch keeps of a page between looks: as much as a Mac chat takes in one message. A comparison trims
    /// both reads to the parts about what's watched, sized to the model (`excerpt`).
    static let limit = 400_000

    /// The page's readable text: rendered when Aux is on screen, fetched directly in the background.
    static func text(of url: URL) async -> String? {
        if UIApplication.shared.applicationState == .active, let text = await HeadlessReader().text(of: url), text.count > 40 {
            return normalized(text)
        }
        return await fetched(url).map(normalized)
    }

    static func normalized(_ text: String) -> String {
        let collapsed = text.replacingOccurrences(of: #"[ \t]+"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"\n\s*\n+"#, with: "\n", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return String(collapsed.prefix(limit))
    }

    static let userAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1"

    static func fetched(_ url: URL) async -> String? {
        await HeadlessReader.fetchedBackground(url)?.page.text
    }

    private static let namedEntities: [String: String] = [
        "nbsp": " ", "amp": "&", "lt": "<", "gt": ">", "quot": "\"", "apos": "'",
        "mdash": "—", "ndash": "–", "hellip": "…", "lsquo": "‘", "rsquo": "’",
        "ldquo": "“", "rdquo": "”", "copy": "©", "reg": "®", "trade": "™",
        "bull": "•", "middot": "·", "euro": "€", "pound": "£", "yen": "¥",
        "cent": "¢", "times": "×", "divide": "÷",
    ]

    static func decodeEntities(_ text: String) -> String {
        guard text.contains("&") else { return text }
        var out = ""
        var cursor = text.startIndex
        for match in text.matches(of: /&(#x[0-9A-Fa-f]+|#[0-9]+|[A-Za-z]+);/) {
            out += text[cursor..<match.range.lowerBound]
            let token = String(match.output.1)
            if token.hasPrefix("#x") || token.hasPrefix("#X"),
               let code = UInt32(token.dropFirst(2), radix: 16), let scalar = UnicodeScalar(code) {
                out.append(Character(scalar))
            } else if token.hasPrefix("#"),
                      let code = UInt32(token.dropFirst(), radix: 10), let scalar = UnicodeScalar(code) {
                out.append(Character(scalar))
            } else if let named = namedEntities[token.lowercased()] {
                out += named
            } else {
                out += text[match.range]
            }
            cursor = match.range.upperBound
        }
        out += text[cursor...]
        return out
    }

    struct Verdict: Decodable {
        var changed: Bool
        var headline: String
        var detail: String?
    }

    /// One line on where things stand, for a watch's first look.
    static func status(of text: String, focus: String, app: AppModel) async -> String? {
        let prompt = """
        Someone is watching this page for: \(focus.isEmpty ? "anything important" : focus).
        In one short line (under 12 words), say where that stands right now, with the number if there is one. Reply with the line only.

        <page>
        \(excerpt(text, focus: focus, app: app))
        </page>
        """
        return await ask(prompt, app: app).map { $0.trimmingCharacters(in: .whitespacesAndNewlines.union(.init(charactersIn: "\""))) }
    }

    /// What changed between two reads of the page, or nil when the model gave no verdict (no key, offline, an answer that isn't one).
    static func compare(before: String, after: String, focus: String, app: AppModel) async -> (changed: Bool, headline: String, detail: String)? {
        let prompt = """
        You watch a web page for someone. They care about: \(focus.isEmpty ? "any meaningful change" : focus).
        Compare the two versions. Ignore ads, dates, counters and other noise. "changed" is true only when what they care about changed.
        Reply with JSON only: {"changed": true or false, "headline": "under 12 words, with the new price or status", "detail": "one or two sentences"}

        <before>
        \(excerpt(before, focus: focus, app: app))
        </before>
        <after>
        \(excerpt(after, focus: focus, app: app))
        </after>
        """
        guard let reply = await ask(prompt, app: app),
              let start = reply.firstIndex(of: "{"), let end = reply.lastIndex(of: "}"),
              let verdict = try? JSONDecoder().decode(Verdict.self, from: Data(reply[start...end].utf8))
        else { return nil }
        return (verdict.changed, verdict.headline, verdict.detail ?? "")
    }

    /// The parts of a read about what's watched, each read getting half a page's share of the model's window.
    static func excerpt(_ text: String, focus: String, app: AppModel) -> String {
        let budget = app.agent.effectiveModel.map { ModelBudget.page(for: $0) / 2 } ?? 8_000
        return PageExcerpt.focus(text, on: focus, budget: max(5_000, ModelBudget.characters(budget, of: text)))
    }

    private static func ask(_ prompt: String, app: AppModel) async -> String? {
        guard let model = app.agent.effectiveModel else { return nil }
        let fastModel = AIModelChoice(provider: model.provider, modelID: model.modelID, thinking: .off)
        var reply = ""
        do {
            for try await delta in app.ai.stream(system: "You are a precise assistant that watches web pages.", messages: [AIMessage(role: .user, text: prompt)], model: fastModel) {
                try Task.checkCancellation()
                reply += delta
            }
            try Task.checkCancellation()
        } catch {
            return nil
        }
        return reply.isEmpty ? nil : reply
    }
}
