import AuxCore
import AuxRemote
import SwiftUI
import UIKit

/// Synced desktop terminal appearance (Settings › Developers › Terminal) with local iOS overrides.
struct RemoteTerminalAppearance: Codable, Sendable, Equatable {
    enum CursorStyle: String, Codable, Sendable, CaseIterable, Identifiable {
        case bar, block, underline
        var id: String { rawValue }
        var title: String {
            switch self {
            case .bar: "Bar"
            case .block: "Block"
            case .underline: "Underline"
            }
        }
    }

    var font: String = "aux"
    var fontSize: Double = 13
    var lineHeight: Double = 1.2
    var cursor: CursorStyle = .bar
    var cursorBlink: Bool = true

    static let `default` = RemoteTerminalAppearance()

    init(font: String = "aux", fontSize: Double = 13, lineHeight: Double = 1.2, cursor: CursorStyle = .bar, cursorBlink: Bool = true) {
        self.font = font
        self.fontSize = min(max(fontSize, 10), 22)
        self.lineHeight = min(max(lineHeight, 1.0), 1.8)
        self.cursor = cursor
        self.cursorBlink = cursorBlink
    }

    init?(json: JSONValue) {
        guard let font = json["font"]?.text else { return nil }
        let fontSize = json["fontSize"]?.double ?? 13
        let lineHeight = json["lineHeight"]?.double ?? 1.2
        let cursor = json["cursor"]?.text.flatMap(CursorStyle.init(rawValue:)) ?? .bar
        let cursorBlink = json["cursorBlink"]?.bool ?? true
        self.init(font: font, fontSize: fontSize, lineHeight: lineHeight, cursor: cursor, cursorBlink: cursorBlink)
    }

    func fonts(for size: CGFloat) -> (regular: UIFont, bold: UIFont) {
        switch font {
        case "menlo":
            return (UIFont(name: "Menlo-Regular", size: size) ?? .monospacedSystemFont(ofSize: size, weight: .regular),
                    UIFont(name: "Menlo-Bold", size: size) ?? .monospacedSystemFont(ofSize: size, weight: .semibold))
        case "courier":
            return (UIFont(name: "CourierNewPSMT", size: size) ?? .monospacedSystemFont(ofSize: size, weight: .regular),
                    UIFont(name: "CourierNewPS-BoldMT", size: size) ?? .monospacedSystemFont(ofSize: size, weight: .semibold))
        case "sf-mono":
            return (.monospacedSystemFont(ofSize: size, weight: .regular),
                    .monospacedSystemFont(ofSize: size, weight: .semibold))
        default:
            return (UIFont(name: "GeistMono-Regular", size: size) ?? .monospacedSystemFont(ofSize: size, weight: .regular),
                    UIFont(name: "GeistMono-Medium", size: size) ?? .monospacedSystemFont(ofSize: size, weight: .semibold))
        }
    }
}

/// A Mac chat's terminal, live: connects over the paired sealed Remote Control channel to Aux Mac's terminal slots
/// (`code.terminalSlots` / `terminalOpen` / `terminalRead` / `terminalWrite` / `terminalResize`, plus a multiplexed
/// sealed stream when the Mac advertises `terminal-stream-v1`), rendering natively via `TerminalEmulator`.
@MainActor @Observable
final class RemoteTerminalSession {
    enum Phase: Equatable {
        case connecting
        case live
        case reconnecting
        case ended(exitCode: Int?)
        case failed(String)
    }

    private(set) var phase = Phase.connecting
    /// The program in front, as the shell marked it.
    private(set) var command: String?
    /// Available terminal slots on this Mac chat (`nil` slot = primary shell 1).
    private(set) var slots: [RemoteTerminalSlot] = [.primary]
    private(set) var activeSlot: String?
    /// Incremented whenever the native VT100 screen buffer changes so the viewport redraws cleanly.
    private(set) var renderRevision: UInt64 = 0
    /// Currently selected text from the native terminal viewport, if any.
    var selectedText: String?
    /// True when the user scrolled up into scrollback instead of following live output.
    var isScrolledUp = false
    /// The next key typed is sent with Control held.
    var controlArmed = false
    /// The next key typed is sent with Option/Meta (ESC prefix) held.
    var altArmed = false
    /// Desktop-synced terminal look (font, size, line height, cursor style, blink).
    var appearance: RemoteTerminalAppearance = .default

    var isEnded: Bool { if case .ended = phase { true } else { false } }

    /// Native VT100/ANSI screen buffer rendered directly by `RemoteTerminalView`.
    var emulator: TerminalEmulator { buffer.emulator }
    /// Incremented to ask the native viewport to snap back to the bottom of scrollback.
    private(set) var scrollToBottomRequest: UInt64 = 0
    /// Incremented to ask the native viewport to clear its visual selection.
    private(set) var clearSelectionRequest: UInt64 = 0

    typealias StreamOpener = @Sendable (String, Int, Int, String?, Bool, String) async throws -> any RemoteSocketTransport

    @ObservationIgnored private let client: RemoteControl
    @ObservationIgnored private let host: String
    @ObservationIgnored private let session: String
    @ObservationIgnored private let demo: Bool
    @ObservationIgnored private let supportsStream: Bool
    @ObservationIgnored private let streamOpener: StreamOpener?
    @ObservationIgnored private var size: (cols: Int, rows: Int)?
    @ObservationIgnored private var reader: Task<Void, Never>?
    @ObservationIgnored private var activeStream: (id: UUID, transport: any RemoteSocketTransport)?
    private struct PendingInputChunk: Equatable { let seq: Int; let data: String }

    @ObservationIgnored private var writer: Task<Void, Never>?
    @ObservationIgnored private var resizer: Task<Void, Never>?
    @ObservationIgnored private var demoInteractiveHistory = ""
    @ObservationIgnored private var slotGeneration: UInt64 = 0
    @ObservationIgnored private var slotRead: UInt64 = 0
    @ObservationIgnored private var pendingSlots: [String: RemoteTerminalSlot] = [:]
    @ObservationIgnored private var uncreatedSlots: Set<String> = []
    /// A slot's input and screen belong to its shell, even when another tab has focus.
    private final class SlotBuffer {
        let emulator = TerminalEmulator(cols: 80, rows: 24)
        var typed = ""
        var writerID = UUID().uuidString.lowercased()
        var nextInputSeq = 1
        var ackedInputSeq = 0
        var terminalGeneration: String?
        var supportsInputAck = false
        var pendingInput: ArraySlice<PendingInputChunk> = []
        var lastStreamSeq = 0
    }

    @ObservationIgnored private var buffer = SlotBuffer()
    @ObservationIgnored private var inactiveBuffers: [String?: SlotBuffer] = [:]
    @ObservationIgnored private var hasLocalAppearanceOverride = false

    init(client: RemoteControl, host: String, session: String, demo: Bool,
         supportsStream: Bool = false, streamOpener: StreamOpener? = nil) {
        self.client = client
        self.host = host
        self.session = session
        self.demo = demo
        self.supportsStream = supportsStream
        self.streamOpener = streamOpener
    }

    /// The native viewport measured its grid dimensions: open or attach the shell at that size.
    func ready(cols: Int, rows: Int) {
        size = (cols, rows)
        emulator.resize(cols: cols, rows: rows)
        bumpRender()
        guard reader == nil else { return }
        start()
    }

    func start(createSlot: Bool = false) {
        slotGeneration &+= 1
        let generation = slotGeneration
        reader?.cancel()
        activeStream?.transport.close()
        activeStream = nil
        pauseWriting()
        phase = .connecting
        selectedText = nil
        let create = createSlot || activeSlot.map(uncreatedSlots.contains) == true
        reader = Task { [weak self] in await self?.run(createSlot: create, generation: generation) }
    }

    func stop() {
        slotGeneration &+= 1
        reader?.cancel()
        reader = nil
        activeStream?.transport.close()
        activeStream = nil
        pauseWriting()
        resizer?.cancel()
        resizer = nil
    }

    static func mergedSlots(fetched: [RemoteTerminalSlot], pending: [String: RemoteTerminalSlot]) -> [RemoteTerminalSlot] {
        var merged = fetched.isEmpty ? [.primary] : fetched
        let existingIDs = Set(merged.compactMap(\.slot))
        let unresolved = pending.values
            .filter { slot in slot.slot.map { !existingIDs.contains($0) } ?? false }
            .sorted { lhs, rhs in
                lhs.number == rhs.number ? (lhs.slot ?? "") < (rhs.slot ?? "") : lhs.number < rhs.number
            }
        merged.append(contentsOf: unresolved)
        return merged
    }

    func refreshSlots(generation: UInt64? = nil) async {
        let expectedGeneration = generation ?? slotGeneration
        guard expectedGeneration == slotGeneration else { return }
        slotRead &+= 1
        let request = slotRead
        if demo {
            if slots.count < 2 {
                slots = [
                    RemoteTerminalSlot(slot: nil, number: 1, cwd: "/Users/demo/Code/field-notes", running: true, command: "swift test"),
                    RemoteTerminalSlot(slot: "demo-slot-2", number: 2, cwd: "/Users/demo/Code/field-notes", running: true, command: "zsh"),
                ]
            }
            return
        }
        guard let fetched = try? await client.terminalSlots(session, host: host), !fetched.isEmpty else { return }
        guard !Task.isCancelled, expectedGeneration == slotGeneration, request == slotRead else { return }
        for slot in fetched {
            if let id = slot.slot {
                pendingSlots[id] = nil
                uncreatedSlots.remove(id)
            }
        }
        slots = Self.mergedSlots(fetched: fetched, pending: pendingSlots)
    }

    func selectSlot(_ slotID: String?) {
        guard activeSlot != slotID else { return }
        pauseWriting()
        inactiveBuffers[activeSlot] = buffer
        buffer = inactiveBuffers.removeValue(forKey: slotID) ?? SlotBuffer()
        activeSlot = slotID
        command = nil
        controlArmed = false
        isScrolledUp = false
        if let size { emulator.resize(cols: size.cols, rows: size.rows) }
        bumpRender()
        start()
    }

    func openNewSlot() {
        let newSlotID = UUID().uuidString.lowercased()
        let nextNumber = (slots.map(\.number).max() ?? 1) + 1
        let pending = RemoteTerminalSlot(slot: newSlotID, number: nextNumber, cwd: emulator.workingDirectory, running: true, command: nil)
        pendingSlots[newSlotID] = pending
        uncreatedSlots.insert(newSlotID)
        slots = Self.mergedSlots(fetched: slots, pending: pendingSlots)
        selectSlot(newSlotID)
    }

    func requestScrollToBottom() {
        isScrolledUp = false
        scrollToBottomRequest &+= 1
    }

    func clearSelection() {
        selectedText = nil
        clearSelectionRequest &+= 1
    }

    /// Reconstructs logical plain-text lines from scrollback and the active terminal screen.
    static func logicalLines(from rows: [TerminalRow]) -> [String] {
        var lines: [String] = []
        var current = ""
        for row in rows {
            current += row.plainText
            if !row.wrapped {
                lines.append(current)
                current = ""
            }
        }
        if !current.isEmpty { lines.append(current) }
        while lines.last?.trimmingCharacters(in: .whitespaces).isEmpty == true {
            lines.removeLast()
        }
        return lines
    }

    /// Recent terminal output lines (scrollback + active viewport), ready to send to chat.
    func recentOutputText(maxLines: Int = 80) -> String {
        let lines = Self.logicalLines(from: emulator.scrollback + emulator.screen)
        guard !lines.isEmpty else { return "" }
        return lines.suffix(max(1, maxLines)).joined(separator: "\n")
    }

    /// Extracts the most relevant recent terminal error block if present, falling back to recent tail output.
    static func extractErrorSnippet(from lines: [String], maxLines: Int = 60) -> String {
        guard !lines.isEmpty else { return "" }
        let errorMarkers = [
            "error:", "fatal:", "failed", "exception", "panic:", "traceback", "exit code",
            "assertion failed", "xctest", "** test failed **", "** build failed **", "syntaxerror", "typeerror",
        ]
        if let lastErrorIndex = lines.lastIndex(where: { line in
            let lower = line.lowercased()
            return errorMarkers.contains(where: { lower.contains($0) })
        }) {
            let start = max(0, lastErrorIndex - 12)
            let end = min(lines.count, max(lastErrorIndex + 25, start + maxLines))
            return lines[start..<end].suffix(max(1, maxLines)).joined(separator: "\n")
        }
        return lines.suffix(max(1, min(maxLines, 40))).joined(separator: "\n")
    }

    func recentErrorSnippet(maxLines: Int = 60) -> String {
        Self.extractErrorSnippet(from: Self.logicalLines(from: emulator.scrollback + emulator.screen), maxLines: maxLines)
    }

    /// Formats either the user's current terminal selection or recent terminal output/errors for chat.
    func formattedSnippetForChat(preferSelection: Bool = true, errorsOnly: Bool = false) -> (text: String, heading: String)? {
        if preferSelection, let selected = selectedText?.trimmingCharacters(in: .whitespacesAndNewlines), !selected.isEmpty {
            return (selected, "Terminal selection")
        }
        let body = errorsOnly ? recentErrorSnippet() : recentOutputText()
        let trimmed = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let heading = errorsOnly ? "Terminal error output" : "Terminal output"
        return (trimmed, command.map { "\(heading) (\($0))" } ?? heading)
    }

    /// Updates terminal appearance from local iOS controls and preserves it across stream reconnects.
    func setLocalAppearance(_ update: (inout RemoteTerminalAppearance) -> Void) {
        hasLocalAppearanceOverride = true
        update(&appearance)
    }

    /// Sends key input (or quick-key sequence), applying sticky `controlArmed`, `altArmed`, and DECCKM cursor mode.
    func type(_ data: String) {
        var data = data
        if controlArmed, let control = Self.control(data) {
            data = control
            controlArmed = false
        }
        if altArmed, !data.isEmpty {
            data = "\u{1B}" + data
            altArmed = false
        }
        enqueue(data)
    }

    /// Pastes clipboard text, wrapping in bracketed-paste markers when the running shell enabled `?2004h`.
    func paste(_ text: String) {
        let normalized = text
            .replacingOccurrences(of: "\r\n", with: "\r")
            .replacingOccurrences(of: "\n", with: "\r")
        guard !normalized.isEmpty else { return }
        if emulator.bracketedPasteMode {
            enqueue("\u{1B}[200~\(normalized)\u{1B}[201~")
        } else {
            enqueue(normalized)
        }
    }

    private func enqueue(_ data: String) {
        guard !isEnded, !data.isEmpty else { return }
        if demo {
            handleDemoInput(data)
            return
        }
        buffer.typed += data
        // Wait for an active `start()` / `terminalOpen` to go live before flushing, so early keystrokes aren't rejected as not running.
        startFlushIfNeeded()
    }

    /// Translates arrow keys according to the terminal's current DECCKM mode (`?1h` application vs normal).
    func arrowSequence(_ direction: Character) -> String {
        emulator.applicationCursorKeys ? "\u{1B}O\(direction)" : "\u{1B}[\(direction)"
    }

    func resize(cols: Int, rows: Int) {
        let clamped = (max(2, cols), max(1, rows))
        let changed = size?.cols != clamped.0 || size?.rows != clamped.1
        size = clamped
        emulator.resize(cols: clamped.0, rows: clamped.1)
        if changed { bumpRender() }
        resizer?.cancel()
        guard !demo, phase == .live, changed else { return }
        let slot = activeSlot
        let stream = activeStream?.transport
        resizer = Task { [client, host, session] in
            try? await Task.sleep(for: .milliseconds(150))
            guard !Task.isCancelled else { return }
            if let stream {
                let payload = "{\"op\":\"resize\",\"cols\":\(clamped.0),\"rows\":\(clamped.1)}"
                try? await stream.send(payload)
            } else {
                try? await client.terminalResize(session, cols: clamped.0, rows: clamped.1, slot: slot, host: host)
            }
        }
    }

    /// Ends the active shell slot on the Mac, as the desktop's trash button does.
    func end() async {
        slotGeneration &+= 1
        reader?.cancel()
        reader = nil
        activeStream?.transport.close()
        activeStream = nil
        clearPendingInput()
        resizer?.cancel()
        resizer = nil
        let slot = activeSlot
        let generation = slotGeneration
        if !demo { try? await client.terminalClose(session, slot: slot, host: host) }
        if let slot, activeSlot != slot || generation == slotGeneration {
            pendingSlots[slot] = nil
            uncreatedSlots.remove(slot)
            slots.removeAll { $0.slot == slot }
            if slots.isEmpty { slots = [.primary] }
            inactiveBuffers[slot] = nil
        }
        guard generation == slotGeneration else { return }
        phase = .ended(exitCode: nil)
        command = nil
        if slot != nil {
            activeSlot = slots.first?.slot
            buffer = inactiveBuffers.removeValue(forKey: activeSlot) ?? SlotBuffer()
            bumpRender()
        }
    }

    /// True for errors where retrying `terminalWrite` can never succeed (exited/missing shell, auth/pairing refusal).
    static func isPermanentWriteError(_ error: any Error) -> Bool {
        if error is CancellationError || RemoteControl.needsPairing(error) { return true }
        guard let remote = error as? RemoteError else { return false }
        if remote.isSignedOut || remote.isPairingRequired { return true }
        guard let code = remote.code else { return false }
        return ["NOT_FOUND", "FORBIDDEN", "PAIRING_REQUIRED", "SIGNED_OUT", "BAD_REQUEST",
                "PRECONDITION_FAILED", "HOST_DISABLED", "HOST_FORBIDDEN", "SERVICE_UNTRUSTED"].contains(code)
    }

    /// True when a transient write error may have occurred after the Mac already wrote the keystrokes,
    /// so an older Mac without `ackSeq` deduplication must not receive a blind replay of the chunk.
    static func isAmbiguousDeliveryError(_ error: any Error) -> Bool {
        if let remote = error as? RemoteError {
            // Only an explicit refusal before forwarding proves the PTY never saw this write.
            // The sidecar can also disconnect after applying it, without a relay status code.
            return remote.status != 429 &&
                !["HOST_OFFLINE", "RATE_LIMITED", "RELAY_UNAVAILABLE", "LOCAL_UNREACHABLE"].contains(remote.code ?? "")
        }
        if let urlError = error as? URLError {
            switch urlError.code {
            case .notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed,
                 .dataNotAllowed, .internationalRoamingOff:
                return false
            default:
                return true
            }
        }
        return true
    }

    /// A key with Control held: letters and @[\]^_ become their control codes.
    static func control(_ data: String) -> String? {
        guard data.count == 1, let scalar = data.uppercased().unicodeScalars.first, (64...95).contains(scalar.value) else { return nil }
        return String(UnicodeScalar(UInt8(scalar.value - 64)))
    }

    // MARK: Transport

    private func pauseWriting() {
        writer?.cancel()
        writer = nil
        resizer?.cancel()
        buffer.lastStreamSeq = 0
        // A legacy host cannot confirm whether a cancelled in-flight write reached the PTY.
        if !buffer.supportsInputAck { buffer.pendingInput = [] }
    }

    private func clearPendingInput() {
        writer?.cancel()
        writer = nil
        resetInputWriter()
        buffer.terminalGeneration = nil
        buffer.supportsInputAck = false
    }

    private func resetInputWriter() {
        buffer.typed = ""
        buffer.pendingInput = []
        buffer.nextInputSeq = 1
        buffer.ackedInputSeq = 0
        buffer.lastStreamSeq = 0
        buffer.writerID = UUID().uuidString.lowercased()
    }

    /// Only a read or ready frame can establish a new generation. A delayed write reply
    /// for a previous shell must not reset the input queue of its replacement.
    private func attachInput(terminal: String?, ackSeq: Int?) {
        let replaced = buffer.terminalGeneration.map { $0 != terminal } ?? false
        // Never replay an uncertain write across a change in acknowledgement support.
        // Start the upgraded writer at the Mac’s cursor, independent of local legacy sends.
        if replaced || buffer.supportsInputAck != (ackSeq != nil) {
            writer?.cancel()
            writer = nil
            buffer.pendingInput = []
            if replaced { buffer.typed = "" }
            buffer.ackedInputSeq = 0
            buffer.lastStreamSeq = 0
            buffer.nextInputSeq = 1
        }
        buffer.terminalGeneration = terminal
        buffer.supportsInputAck = ackSeq != nil
        if let ackSeq { acknowledge(ackSeq) }
    }

    private func acknowledge(_ seq: Int) {
        guard seq > buffer.ackedInputSeq else { return }
        buffer.ackedInputSeq = seq
        buffer.nextInputSeq = max(buffer.nextInputSeq, seq + 1)
        while let chunk = buffer.pendingInput.first, chunk.seq <= seq { buffer.pendingInput.removeFirst() }
        if buffer.pendingInput.isEmpty { buffer.pendingInput = [] }
    }

    private func startFlushIfNeeded() {
        guard writer == nil, !buffer.pendingInput.isEmpty || !buffer.typed.isEmpty, !isEnded,
              phase == .live || reader == nil else { return }
        writer = Task { [weak self] in await self?.flush() }
    }

    private func nextChunkToSend() -> PendingInputChunk? {
        // RPC resumes at the oldest unacknowledged write, even when stream.send succeeded.
        if let first = buffer.pendingInput.first {
            if activeStream == nil { return first }
            let pending = max(0, buffer.lastStreamSeq - first.seq + 1)
            if pending < buffer.pendingInput.count { return buffer.pendingInput[buffer.pendingInput.startIndex + pending] }
        }
        guard !buffer.typed.isEmpty else { return nil }
        // The Mac's RPC accepts 65,536 UTF-16 units. Split large pastes at scalar boundaries.
        var end = buffer.typed.utf16.index(buffer.typed.startIndex, offsetBy: 65_536, limitedBy: buffer.typed.endIndex) ?? buffer.typed.endIndex
        if end.samePosition(in: buffer.typed.unicodeScalars) == nil { end = buffer.typed.utf16.index(before: end) }
        let chunk = PendingInputChunk(seq: buffer.nextInputSeq, data: String(buffer.typed.unicodeScalars[..<end]))
        buffer.typed.unicodeScalars.removeSubrange(..<end)
        buffer.nextInputSeq += 1
        buffer.pendingInput.append(chunk)
        return chunk
    }

    private func flush() async {
        defer { if !Task.isCancelled { writer = nil } }
        let slot = activeSlot
        while !isEnded, !Task.isCancelled, let chunk = nextChunkToSend() {
            let stream = activeStream?.transport
            let sequenced = buffer.supportsInputAck
            let terminal = sequenced ? buffer.terminalGeneration.flatMap(Int.init) : nil
            do {
                if let stream {
                    var frame: [String: JSONValue] = ["op": "input", "data": .string(chunk.data)]
                    if sequenced {
                        frame["writerId"] = .string(buffer.writerID)
                        frame["seq"] = .number(Double(chunk.seq))
                    }
                    if let terminal { frame["terminal"] = .number(Double(terminal)) }
                    let encoded = try JSONEncoder().encode(frame)
                    try await stream.send(String(decoding: encoded, as: UTF8.self))
                    guard !Task.isCancelled else { return }
                    buffer.lastStreamSeq = chunk.seq
                    if !sequenced { acknowledge(chunk.seq) }
                } else {
                    let result = try await client.terminalWrite(
                        session, data: chunk.data, slot: slot, writerID: sequenced ? buffer.writerID : nil,
                        seq: sequenced ? chunk.seq : nil, terminal: terminal, host: host
                    )
                    guard !Task.isCancelled else { return }
                    if let token = result.terminal, let current = buffer.terminalGeneration, token != current { return }
                    if let ack = result.ackSeq, ack < chunk.seq {
                        try await Task.sleep(for: .milliseconds(600))
                        continue
                    }
                    acknowledge(result.ackSeq ?? chunk.seq)
                }
            } catch {
                guard !Task.isCancelled else { return }
                guard !isEnded, !Self.isPermanentWriteError(error) else {
                    // The Mac did not acknowledge this sequence. A freshly typed command
                    // must start at one even if this same PTY becomes reachable again.
                    resetInputWriter()
                    return
                }
                // An older host cannot deduplicate a write whose response was lost.
                if !sequenced, Self.isAmbiguousDeliveryError(error) { acknowledge(chunk.seq) }
                if let stream {
                    stream.close()
                    return
                }
                try? await Task.sleep(for: .milliseconds(600))
            }
        }
    }

    private func run(createSlot: Bool, generation: UInt64) async {
        guard !Task.isCancelled, generation == slotGeneration else { return }
        if demo {
            await refreshSlots(generation: generation)
            runDemo()
            return
        }
        let slot = activeSlot
        if !createSlot {
            await refreshSlots(generation: generation)
            guard !Task.isCancelled, generation == slotGeneration else { return }
        }
        var since = 0
        var terminal: Int?
        var first = true
        var failures = 0

        // When the Mac explicitly advertises `terminal-stream-v1`, upgrade to the multiplexed sealed stream first
        // and fall back cleanly to long-polled RPC if the stream ends or is unavailable.
        var shouldCreateSlot = createSlot
        if supportsStream {
            let outcome = await runStreamLoop(slot: slot, createSlot: shouldCreateSlot, generation: generation)
            if outcome.finished { return }
            if outcome.openedSlot { shouldCreateSlot = false }
        }

        while !Task.isCancelled, generation == slotGeneration {
            do {
                if first {
                    let dims = size ?? (80, 24)
                    let createdNow = shouldCreateSlot
                    terminal = try await client.terminalOpen(session, cols: dims.cols, rows: dims.rows, slot: slot, create: shouldCreateSlot, host: host)
                    guard !Task.isCancelled, generation == slotGeneration else { return }
                    shouldCreateSlot = false
                    if createdNow, let slot {
                        uncreatedSlots.remove(slot)
                        Task { [weak self] in await self?.refreshSlots(generation: generation) }
                    }
                }
                let writerID = buffer.writerID
                let read = try await client.terminalRead(session, since: since, terminal: terminal,
                                                         wait: first ? nil : .seconds(10), replay: first, slot: slot,
                                                         writerID: writerID, host: host)
                try Task.checkCancellation()
                guard generation == slotGeneration else { return }
                failures = 0
                let isReplay = first || read.reset || read.terminal != terminal
                if isReplay { emulator.reset() }
                first = false
                terminal = read.terminal ?? terminal
                // The read may have been waiting while a refused write retired its writer.
                let cursor = read.ackSeq.map { writerID == buffer.writerID ? $0 : 0 }
                attachInput(terminal: read.terminalToken, ackSeq: cursor)
                if !read.data.isEmpty {
                    // Never answer DSR/DA1 queries from historical replay chunks.
                    emulator.feed(read.data, respond: isReplay ? nil : { [weak self] reply in self?.type(reply) })
                    bumpRender()
                }
                since = read.offset
                command = read.command
                guard read.open, read.running else {
                    clearPendingInput()
                    phase = .ended(exitCode: read.exitCode)
                    command = nil
                    return
                }
                if phase != .live {
                    phase = .live
                    if let size { resize(cols: size.cols, rows: size.rows) }
                }
                startFlushIfNeeded()
            } catch is CancellationError {
                return
            } catch {
                guard generation == slotGeneration else { return }
                failures += 1
                phase = failures > 1 ? .reconnecting : phase
                if failures >= 6, first {
                    pauseWriting()
                    phase = .failed(error.localizedDescription)
                    return
                }
                try? await Task.sleep(for: .seconds(min(Double(failures), 5)))
            }
        }
    }

    /// Runs the bidirectional sealed stream when advertised (`terminal-stream-v1`).
    /// Aligns with `/code/terminal/:sessionId` JSON frames (`ready`/`output`/`marks`/`exit` ↔ `input`/`resize`).
    /// Reports whether the session finished cleanly (`finished`) and whether the stream already opened/created the slot (`openedSlot`).
    private func runStreamLoop(slot: String?, createSlot: Bool, generation: UInt64) async -> (finished: Bool, openedSlot: Bool) {
        let dims = size ?? (80, 24)
        let transport: (any RemoteSocketTransport)?
        if let streamOpener {
            transport = try? await streamOpener(session, dims.cols, dims.rows, slot, createSlot, host)
        } else {
            transport = try? await client.terminalStream(session, cols: dims.cols, rows: dims.rows,
                                                         slot: slot, create: createSlot, writerID: buffer.writerID, host: host)
        }
        guard let transport, !Task.isCancelled, generation == slotGeneration else {
            transport?.close()
            return (false, false)
        }
        let streamID = UUID()
        activeStream = (streamID, transport)
        defer {
            if activeStream?.id == streamID {
                activeStream = nil
                pauseWriting()
                if !isEnded { phase = .connecting }
            }
            transport.close()
        }
        let decoder = JSONDecoder()
        var awaitingFirstChunk = true
        var openedSlot = false
        func markSlotOpened() {
            guard !openedSlot else { return }
            openedSlot = true
            if createSlot, let slot {
                uncreatedSlots.remove(slot)
                Task { [weak self] in await self?.refreshSlots(generation: generation) }
            }
        }
        while !Task.isCancelled, generation == slotGeneration {
            do {
                let text = try await transport.receive()
                guard generation == slotGeneration else { return (true, openedSlot) }
                guard let json = try? decoder.decode(JSONValue.self, from: Data(text.utf8)) else { continue }
                switch json["op"]?.string {
                case "ready":
                    markSlotOpened()
                    let terminalToken = json["terminal"]?.string ?? json["terminal"]?.int.map(String.init)
                    attachInput(terminal: terminalToken, ackSeq: json["ackSeq"]?.int)
                    command = json["command"]?["label"]?.string
                    if !hasLocalAppearanceOverride,
                       let synced = json["appearance"].flatMap(RemoteTerminalAppearance.init(json:)) {
                        appearance = synced
                    }
                    if json["running"]?.bool == false {
                        clearPendingInput()
                        phase = .ended(exitCode: json["exitCode"]?.int)
                        command = nil
                        return (true, true)
                    }
                    phase = .live
                    startFlushIfNeeded()
                case "ack":
                    let terminalToken = json["terminal"]?.string ?? json["terminal"]?.int.map(String.init)
                    if terminalToken == buffer.terminalGeneration, let ack = json["ackSeq"]?.int { acknowledge(ack) }
                case "error":
                    // Reconcile the writer's last applied sequence before sending more keys.
                    return (false, openedSlot)
                case "reset":
                    markSlotOpened()
                    emulator.reset()
                    bumpRender()
                case "output", "data":
                    markSlotOpened()
                    let reset = json["reset"]?.bool ?? false
                    let replay = (json["replay"]?.bool ?? false) || reset || awaitingFirstChunk
                    if reset || awaitingFirstChunk { emulator.reset() }
                    awaitingFirstChunk = false
                    if let chunk = json["data"]?.string, !chunk.isEmpty {
                        emulator.feed(chunk, respond: replay ? nil : { [weak self] reply in self?.type(reply) })
                        bumpRender()
                    }
                    if let label = json["command"]?["label"]?.string { command = label }
                case "marks":
                    markSlotOpened()
                    command = json["command"]?["label"]?.string
                case "exit":
                    markSlotOpened()
                    clearPendingInput()
                    phase = .ended(exitCode: json["exitCode"]?.int)
                    command = nil
                    return (true, true)
                default:
                    break
                }
            } catch is CancellationError {
                return (true, openedSlot)
            } catch {
                // Fall back to long-polled RPC without dropping the user's screen or duplicating a created slot.
                return (false, openedSlot)
            }
        }
        return (true, openedSlot)
    }

    private func runDemo() {
        emulator.reset()
        let content: String
        if activeSlot == "demo-slot-2" {
            command = "zsh"
            content = "\u{1B}]7;file://Mac-Studio.local/Users/demo/Code/field-notes\u{07}"
                + "\u{1B}[2mLast login: Tue Dec 8 16:40:12 on ttys005\u{1B}[0m\r\n"
                + "\u{1B}[1;32m~/Code/field-notes\u{1B}[0m \u{1B}[36mmain\u{1B}[0m ❯ git log -n 3 --oneline\r\n"
                + "\u{1B}[33m6b27e30\u{1B}[0m Record TestFlight upload of 1.0.18 (58)\r\n"
                + "\u{1B}[33mac507b9\u{1B}[0m Prepare 1.0.18 (58) release notes\r\n"
                + "\u{1B}[33me322367\u{1B}[0m Address outbox sign-in wake and guards\r\n\r\n"
                + "\u{1B}[1;32m~/Code/field-notes\u{1B}[0m \u{1B}[36mmain\u{1B}[0m ❯ "
        } else {
            command = "swift test"
            content = "\u{1B}]7;file://Mac-Studio.local/Users/demo/Code/field-notes\u{07}"
                + "\u{1B}[2mLast login: Tue Dec 8 16:42:08 on ttys004\u{1B}[0m\r\n"
                + "\u{1B}[1;32m~/Code/field-notes\u{1B}[0m \u{1B}[36mmain\u{1B}[0m ❯ git status -s\r\n"
                + " \u{1B}[33mM\u{1B}[0m Packages/NotesKit/Sources/AuxRemote/RemoteSealedChannel.swift\r\n"
                + " \u{1B}[32mA\u{1B}[0m Packages/NotesKit/Sources/AuxCore/TerminalEmulator.swift\r\n"
                + " \u{1B}[32mA\u{1B}[0m App/Aux/Remote/NativeDiffView.swift\r\n\r\n"
                + "\u{1B}[1;32m~/Code/field-notes\u{1B}[0m \u{1B}[36mmain\u{1B}[0m ❯ swift test --package-path Packages/NotesKit\r\n"
                + "\u{1B}[2mBuilding for debugging... (1.6s)\u{1B}[0m\r\n"
                + "\u{1B}[32m✔\u{1B}[0m Suite \u{1B}[1m\"Foreground resume socket racing\"\u{1B}[0m passed \u{1B}[2m(0.04s)\u{1B}[0m\r\n"
                + "\u{1B}[32m✔\u{1B}[0m Suite \u{1B}[1m\"Visible-range diff syntax highlighter\"\u{1B}[0m passed \u{1B}[2m(0.01s)\u{1B}[0m\r\n"
                + "\u{1B}[32m✔\u{1B}[0m Suite \u{1B}[1m\"Native VT100 terminal emulator\"\u{1B}[0m passed \u{1B}[2m(0.02s)\u{1B}[0m\r\n"
                + "\u{1B}[1;32m✔ Test run with 174 tests passed.\u{1B}[0m\r\n\r\n"
                + "\u{1B}[1;32m~/Code/field-notes\u{1B}[0m \u{1B}[36mmain\u{1B}[0m ❯ "
        }
        emulator.feed(content, respond: nil)
        phase = .live
        bumpRender()
    }

    private func handleDemoInput(_ data: String) {
        if data == "\r" {
            let prompt = "\r\n\u{1B}[1;32m~/Code/field-notes\u{1B}[0m \u{1B}[36mmain\u{1B}[0m ❯ "
            emulator.feed(prompt, respond: nil)
            demoInteractiveHistory = ""
        } else if data == "\u{7F}" {
            if !demoInteractiveHistory.isEmpty {
                demoInteractiveHistory.removeLast()
                emulator.feed("\u{08} \u{08}", respond: nil)
            }
        } else if data == "\u{03}" {
            demoInteractiveHistory = ""
            emulator.feed("^C\r\n\u{1B}[1;32m~/Code/field-notes\u{1B}[0m \u{1B}[36mmain\u{1B}[0m ❯ ", respond: nil)
        } else {
            demoInteractiveHistory += data
            emulator.feed(data, respond: nil)
        }
        bumpRender()
    }

    private func bumpRender() {
        renderRevision &+= 1
    }
}

/// Calibrated Light & Dark terminal palette matching Aux's desktop terminal theme plus xterm-256 and TrueColor.
struct TerminalVisualTheme: Equatable {
    let isDark: Bool
    let foreground: UIColor
    let background: UIColor
    let cursor: UIColor
    let selection: UIColor
    let ansi: [UIColor]

    init(palette: AuxPalette) {
        let dark = palette.isDark
        let traits = UITraitCollection(userInterfaceStyle: dark ? .dark : .light)
        func resolve(_ color: Color) -> UIColor { UIColor(color).resolvedColor(with: traits) }

        self.isDark = dark
        self.foreground = resolve(palette.ink)
        self.background = resolve(palette.card)
        self.cursor = resolve(palette.accentColor)
        self.selection = resolve(palette.accentColor).withAlphaComponent(dark ? 0.30 : 0.20)

        let hexes = dark
            ? ["#3f3f46", "#f87171", "#4ade80", "#facc15", "#60a5fa", "#c084fc", "#22d3ee", "#d4d4d8",
               "#71717a", "#fca5a5", "#86efac", "#fde047", "#93c5fd", "#d8b4fe", "#67e8f9", "#fafafa"]
            : ["#18181b", "#dc2626", "#15803d", "#a16207", "#1d4ed8", "#9333ea", "#0e7490", "#52525b",
               "#52525b", "#ef4444", "#16a34a", "#ca8a04", "#2563eb", "#a855f7", "#0891b2", "#18181b"]
        self.ansi = hexes.map(Self.hexColor)
    }

    static let lightDimAlpha: CGFloat = 0.68
    static let darkDimAlpha: CGFloat = 0.62

    var dimAlpha: CGFloat { isDark ? Self.darkDimAlpha : Self.lightDimAlpha }

    func resolve(_ color: TerminalColor, defaultColor: UIColor) -> UIColor {
        switch color {
        case .default: return defaultColor
        case .ansi(let index): return ansi[Int(index) & 15]
        case .palette256(let index):
            if index < 16 { return ansi[Int(index)] }
            if index >= 232 {
                let shade = CGFloat(8 + Int(index - 232) * 10) / 255
                return UIColor(red: shade, green: shade, blue: shade, alpha: 1)
            }
            let cube = Int(index - 16)
            let levels: [CGFloat] = [0, 95, 135, 175, 215, 255]
            let r = levels[(cube / 36) % 6] / 255
            let g = levels[(cube / 6) % 6] / 255
            let b = levels[cube % 6] / 255
            return UIColor(red: r, green: g, blue: b, alpha: 1)
        case .rgb(let r, let g, let b):
            return UIColor(red: CGFloat(r) / 255, green: CGFloat(g) / 255, blue: CGFloat(b) / 255, alpha: 1)
        }
    }

    private static func hexColor(_ hex: String) -> UIColor {
        let value = UInt64(hex.dropFirst(), radix: 16) ?? 0
        return UIColor(
            red: CGFloat((value >> 16) & 0xFF) / 255,
            green: CGFloat((value >> 8) & 0xFF) / 255,
            blue: CGFloat(value & 0xFF) / 255,
            alpha: 1
        )
    }
}

/// Native 120 Hz CoreGraphics/UIKit VT100 terminal viewport with scrollback momentum scrolling,
/// native long-press & double-tap text selection, and zero WebView overhead.
struct RemoteTerminalView: UIViewRepresentable {
    let terminal: RemoteTerminalSession
    @Binding var focused: Bool
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeCoordinator() -> Coordinator { Coordinator(terminal: terminal, focused: $focused) }

    func makeUIView(context: Context) -> NativeTerminalContainerView {
        let view = NativeTerminalContainerView(emulator: terminal.emulator)
        let coordinator = context.coordinator
        coordinator.container = view
        view.onReadyOrResize = { [weak terminal] cols, rows, isInitial in
            guard let terminal else { return }
            if isInitial {
                terminal.ready(cols: cols, rows: rows)
            } else {
                terminal.resize(cols: cols, rows: rows)
            }
        }
        view.onInput = { [weak terminal] text in terminal?.type(text) }
        view.onPaste = { [weak terminal] text in terminal?.paste(text) }
        view.onFocus = { [weak coordinator] on in coordinator?.didFocus(on) }
        view.onSelectionChange = { [weak terminal] selected in
            if terminal?.selectedText != selected { terminal?.selectedText = selected }
        }
        view.onScrolledUpChange = { [weak terminal] scrolledUp in
            if terminal?.isScrolledUp != scrolledUp { terminal?.isScrolledUp = scrolledUp }
        }
        apply(to: view, coordinator: coordinator)
        return view
    }

    func updateUIView(_ view: NativeTerminalContainerView, context: Context) {
        let coordinator = context.coordinator
        coordinator.focused = $focused
        apply(to: view, coordinator: coordinator)
    }

    private func apply(to view: NativeTerminalContainerView, coordinator: Coordinator) {
        let theme = TerminalVisualTheme(palette: palette)
        let appearance = terminal.appearance
        let traits = UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(typeSize))
        let scaledSize = UIFontMetrics(forTextStyle: .body).scaledValue(for: CGFloat(appearance.fontSize), compatibleWith: traits)
        let clampedSize = min(max(scaledSize, 10), 22)
        let fonts = appearance.fonts(for: clampedSize)

        view.configure(
            theme: theme,
            appearance: appearance,
            regularFont: fonts.regular,
            boldFont: fonts.bold,
            reduceMotion: reduceMotion,
            focused: focused,
            revision: terminal.renderRevision
        )
        if coordinator.lastScrollRequest != terminal.scrollToBottomRequest {
            coordinator.lastScrollRequest = terminal.scrollToBottomRequest
            view.scrollToBottom(animated: !reduceMotion)
        }
        if coordinator.lastClearSelection != terminal.clearSelectionRequest {
            coordinator.lastClearSelection = terminal.clearSelectionRequest
            view.clearSelection()
        }
        view.syncFirstResponder(focused: focused)
    }

    @MainActor
    final class Coordinator {
        let terminal: RemoteTerminalSession
        var focused: Binding<Bool>
        weak var container: NativeTerminalContainerView?
        var lastScrollRequest: UInt64 = 0
        var lastClearSelection: UInt64 = 0

        init(terminal: RemoteTerminalSession, focused: Binding<Bool>) {
            self.terminal = terminal
            self.focused = focused
        }

        func didFocus(_ on: Bool) {
            if focused.wrappedValue != on { focused.wrappedValue = on }
        }
    }
}

/// Hosts the native scrollback `UIScrollView`, visible-row `TerminalCanvasView`, selection gestures, and `TerminalKeyField`.
final class NativeTerminalContainerView: UIView, UIScrollViewDelegate {
    private let emulator: TerminalEmulator
    let scrollView = UIScrollView()
    let canvas: TerminalCanvasView
    private let keyField = TerminalKeyField()

    var onReadyOrResize: ((_ cols: Int, _ rows: Int, _ isInitial: Bool) -> Void)?
    var onInput: ((String) -> Void)?
    var onPaste: ((String) -> Void)?
    var onFocus: ((Bool) -> Void)?
    var onSelectionChange: ((String?) -> Void)?
    var onScrolledUpChange: ((Bool) -> Void)?

    private var theme = TerminalVisualTheme(palette: .aux)
    private var appearance = RemoteTerminalAppearance.default
    private var regularFont: UIFont = .monospacedSystemFont(ofSize: 13, weight: .regular)
    private var boldFont: UIFont = .monospacedSystemFont(ofSize: 12.5, weight: .semibold)
    private var cellWidth: CGFloat = 7.5
    private var cellHeight: CGFloat = 17
    private var lastReportedGrid: (cols: Int, rows: Int)?
    private var lastRevision: UInt64 = .max
    private var pinnedToBottom = true
    private var isAdjustingLayout = false
    private var selectionStart: TerminalGridPosition?
    private var selectionEnd: TerminalGridPosition?
    private var cursorTask: Task<Void, Never>?
    private var cursorBlinkOn = true
    private var terminalFocused = false
    private var reduceMotion = false

    init(emulator: TerminalEmulator) {
        self.emulator = emulator
        self.canvas = TerminalCanvasView(emulator: emulator)
        super.init(frame: .zero)
        backgroundColor = .clear
        clipsToBounds = true
        semanticContentAttribute = .forceLeftToRight

        canvas.backgroundColor = .clear
        canvas.isUserInteractionEnabled = false
        canvas.semanticContentAttribute = .forceLeftToRight
        canvas.layer.contentsGravity = .topLeft
        addSubview(canvas)

        scrollView.backgroundColor = .clear
        scrollView.semanticContentAttribute = .forceLeftToRight
        scrollView.showsVerticalScrollIndicator = true
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.alwaysBounceVertical = true
        scrollView.keyboardDismissMode = .none
        scrollView.contentInsetAdjustmentBehavior = .never
        scrollView.delegate = self
        addSubview(scrollView)

        keyField.frame = CGRect(x: 0, y: 0, width: 1, height: 1)
        keyField.alpha = 0.01
        keyField.isUserInteractionEnabled = false
        keyField.onInput = { [weak self] text in self?.onInput?(text) }
        keyField.onPaste = { [weak self] text in self?.onPaste?(text) }
        keyField.onFocus = { [weak self] on in
            self?.terminalFocused = on
            self?.updateBlinkTimer()
            self?.onFocus?(on)
        }
        keyField.applicationCursorKeysProvider = { [weak emulator] in emulator?.applicationCursorKeys ?? false }
        addSubview(keyField)

        let tap = UITapGestureRecognizer(target: self, action: #selector(handleTap(_:)))
        let doubleTap = UITapGestureRecognizer(target: self, action: #selector(handleDoubleTap(_:)))
        doubleTap.numberOfTapsRequired = 2
        tap.require(toFail: doubleTap)
        let longPress = UILongPressGestureRecognizer(target: self, action: #selector(handleLongPress(_:)))
        longPress.minimumPressDuration = 0.35

        scrollView.addGestureRecognizer(tap)
        scrollView.addGestureRecognizer(doubleTap)
        scrollView.addGestureRecognizer(longPress)

        isAccessibilityElement = true
        accessibilityLabel = "Mac terminal"
        accessibilityHint = "Tap to type, long press and drag to select text"
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    deinit {
        cursorTask?.cancel()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil {
            cursorTask?.cancel()
            cursorTask = nil
        } else {
            updateBlinkTimer()
        }
    }

    func configure(theme: TerminalVisualTheme, appearance: RemoteTerminalAppearance,
                   regularFont: UIFont, boldFont: UIFont,
                   reduceMotion: Bool, focused: Bool, revision: UInt64) {
        let fontChanged = self.regularFont.pointSize != regularFont.pointSize
            || self.regularFont.fontName != regularFont.fontName
            || self.appearance.lineHeight != appearance.lineHeight
        let paletteChanged = self.theme != theme
        let motionChanged = self.reduceMotion != reduceMotion || self.appearance.cursorBlink != appearance.cursorBlink
        let focusChanged = self.terminalFocused != focused

        self.theme = theme
        self.appearance = appearance
        self.regularFont = regularFont
        self.boldFont = boldFont
        self.reduceMotion = reduceMotion
        self.terminalFocused = focused

        if fontChanged || cellWidth <= 1 {
            let sample = ("M" as NSString).size(withAttributes: [.font: regularFont])
            cellWidth = max(5, sample.width)
            cellHeight = max(12, ceil(regularFont.lineHeight * CGFloat(appearance.lineHeight)))
        }

        scrollView.indicatorStyle = theme.isDark ? .white : .black
        canvas.updateStyle(theme: theme, regularFont: regularFont, boldFont: boldFont,
                           cellWidth: cellWidth, cellHeight: cellHeight,
                           cursorStyle: appearance.cursor,
                           terminalFocused: terminalFocused, cursorBlinkOn: cursorBlinkOn)

        if fontChanged {
            recomputeGridSize()
        }
        if revision != lastRevision || paletteChanged || fontChanged {
            lastRevision = revision
            updateContentSizeAndScroll()
            canvas.setNeedsDisplay()
            accessibilityValue = emulator.visiblePlainText()
        }
        if motionChanged || focusChanged {
            updateBlinkTimer()
        }
    }

    func syncFirstResponder(focused: Bool) {
        guard window != nil, keyField.isFirstResponder != focused else { return }
        _ = focused ? keyField.becomeFirstResponder() : keyField.resignFirstResponder()
    }

    func scrollToBottom(animated: Bool) {
        pinnedToBottom = true
        onScrolledUpChange?(false)
        let maxY = max(0, scrollView.contentSize.height - scrollView.bounds.height)
        scrollView.setContentOffset(CGPoint(x: 0, y: maxY), animated: animated)
    }

    func clearSelection() {
        selectionStart = nil
        selectionEnd = nil
        canvas.selection = nil
        canvas.setNeedsDisplay()
        onSelectionChange?(nil)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        isAdjustingLayout = true
        defer { isAdjustingLayout = false }
        // Disable implicit Core Animation bounds interpolation so rotation and keyboard resizing
        // never stretch the previous terminal bitmap across mismatched aspect ratios.
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if canvas.frame != bounds { canvas.frame = bounds }
        if scrollView.frame != bounds { scrollView.frame = bounds }
        CATransaction.commit()
        recomputeGridSize()
        updateContentSizeAndScroll()
        syncCanvasViewport()
    }

    private func recomputeGridSize() {
        guard bounds.width > 20, bounds.height > 20, cellWidth > 1, cellHeight > 1 else { return }
        let cols = max(20, Int(floor(bounds.width / cellWidth)))
        let rows = max(2, Int(floor(bounds.height / cellHeight)))
        let initial = lastReportedGrid == nil
        guard initial || lastReportedGrid?.cols != cols || lastReportedGrid?.rows != rows else { return }
        lastReportedGrid = (cols, rows)
        onReadyOrResize?(cols, rows, initial)
    }

    private func updateContentSizeAndScroll() {
        let visibleGridHeight = CGFloat(emulator.rows) * cellHeight
        let bottomSlack = max(0, bounds.height - visibleGridHeight)
        let totalHeight = max(bounds.height, CGFloat(emulator.totalRows) * cellHeight + bottomSlack)
        let size = CGSize(width: max(bounds.width, CGFloat(emulator.cols) * cellWidth), height: totalHeight)
        // Keep `canvas` strictly viewport-sized so deep scrollback (5,000+ rows) never exceeds Metal's
        // 16,384px texture limit or allocates a multi-hundred-megabyte backing store.
        if canvas.frame != bounds {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            canvas.frame = bounds
            CATransaction.commit()
        }
        let wasAdjusting = isAdjustingLayout
        isAdjustingLayout = true
        defer { isAdjustingLayout = wasAdjusting }
        if scrollView.contentSize != size {
            scrollView.contentSize = size
        }
        if pinnedToBottom {
            // Align cleanly to the active screen while always keeping the live cursor row inside the viewport.
            let activeTop = CGFloat(emulator.isAlternateScreen ? 0 : emulator.scrollback.count) * cellHeight
            let cursorBottom = CGFloat(emulator.absoluteCursorRow + 1) * cellHeight
            let cursorVisibleMinOffset = max(0, cursorBottom - bounds.height)
            let maxOffset = max(0, totalHeight - bounds.height)
            let targetOffset = min(max(activeTop, cursorVisibleMinOffset), maxOffset)
            if abs(scrollView.contentOffset.y - targetOffset) > 0.5 {
                scrollView.setContentOffset(CGPoint(x: 0, y: targetOffset), animated: false)
            }
        }
        syncCanvasViewport()
    }

    private func syncCanvasViewport() {
        canvas.scrollOffsetX = scrollView.contentOffset.x
        canvas.scrollOffsetY = scrollView.contentOffset.y
        canvas.updateCursorLayer()
        canvas.setNeedsDisplay()
    }

    private func updateBlinkTimer() {
        cursorTask?.cancel()
        cursorTask = nil
        cursorBlinkOn = true
        canvas.updateCursor(focused: terminalFocused, blinkOn: true)
        guard window != nil, terminalFocused, appearance.cursorBlink, !reduceMotion else { return }
        cursorTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(580))
                guard !Task.isCancelled, let self else { return }
                self.cursorBlinkOn.toggle()
                self.canvas.setCursorBlink(self.cursorBlinkOn)
            }
        }
    }

    // MARK: UIScrollViewDelegate

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        if !isAdjustingLayout, scrollView.isTracking || scrollView.isDragging || scrollView.isDecelerating {
            let maxY = max(0, scrollView.contentSize.height - scrollView.bounds.height)
            let atBottom = maxY <= 1 || (maxY - scrollView.contentOffset.y) <= cellHeight * 1.5
            if pinnedToBottom != atBottom {
                pinnedToBottom = atBottom
                onScrolledUpChange?(!atBottom)
            }
        }
        syncCanvasViewport()
    }

    // MARK: Touch & Selection Gestures

    @objc private func handleTap(_ gesture: UITapGestureRecognizer) {
        if selectionStart != nil {
            clearSelection()
        }
        _ = keyField.becomeFirstResponder()
    }

    @objc private func handleDoubleTap(_ gesture: UITapGestureRecognizer) {
        let pos = gridPosition(for: gesture.location(in: scrollView))
        let row = emulator.row(at: pos.row)
        guard !row.cells.isEmpty else { return }
        let clampedCol = min(max(0, pos.col), row.cells.count - 1)
        func isWordChar(_ col: Int) -> Bool {
            let text = row.cells[col].text
            return !text.isEmpty && text != " " && text != "\t"
        }
        guard isWordChar(clampedCol) else { return }
        var startCol = clampedCol
        var endCol = clampedCol
        while startCol > 0 && isWordChar(startCol - 1) { startCol -= 1 }
        while endCol + 1 < row.cells.count && isWordChar(endCol + 1) { endCol += 1 }
        Haptics.tick()
        updateSelection(start: TerminalGridPosition(row: pos.row, col: startCol),
                        end: TerminalGridPosition(row: pos.row, col: endCol))
    }

    @objc private func handleLongPress(_ gesture: UILongPressGestureRecognizer) {
        let pos = gridPosition(for: gesture.location(in: scrollView))
        switch gesture.state {
        case .began:
            Haptics.tick()
            updateSelection(start: pos, end: pos)
        case .changed:
            if let start = selectionStart {
                updateSelection(start: start, end: pos)
            }
        default:
            break
        }
    }

    private func updateSelection(start: TerminalGridPosition, end: TerminalGridPosition) {
        selectionStart = start
        selectionEnd = end
        let ordered = (min(start, end), max(start, end))
        canvas.selection = ordered
        canvas.setNeedsDisplay()
        let text = emulator.selectedText(from: ordered.0, to: ordered.1)
        onSelectionChange?(text.isEmpty ? nil : text)
    }

    private func gridPosition(for point: CGPoint) -> TerminalGridPosition {
        let row = min(max(0, Int(floor(point.y / cellHeight))), max(0, emulator.totalRows - 1))
        let col = min(max(0, Int(floor(point.x / cellWidth))), max(0, emulator.cols - 1))
        return TerminalGridPosition(row: row, col: col)
    }
}

/// Draws strictly the visible terminal rows intersecting the viewport via CoreGraphics for smooth 120 Hz rendering
/// with a bounded viewport-sized backing store regardless of scrollback depth.
final class TerminalCanvasView: UIView {
    private let emulator: TerminalEmulator
    private let cursorLayer = CALayer()
    private var theme = TerminalVisualTheme(palette: .aux)
    private var regularFont: UIFont = .monospacedSystemFont(ofSize: 12.5, weight: .regular)
    private var boldFont: UIFont = .monospacedSystemFont(ofSize: 12.5, weight: .semibold)
    private var cellWidth: CGFloat = 7.5
    private var cellHeight: CGFloat = 17
    private var cursorStyle: RemoteTerminalAppearance.CursorStyle = .bar
    private var terminalFocused = false
    private var cursorBlinkOn = true
    var scrollOffsetX: CGFloat = 0
    var scrollOffsetY: CGFloat = 0
    var selection: (TerminalGridPosition, TerminalGridPosition)?

    init(emulator: TerminalEmulator) {
        self.emulator = emulator
        super.init(frame: .zero)
        contentMode = .redraw
        isOpaque = false
        layer.contentsGravity = .topLeft
        layer.needsDisplayOnBoundsChange = true
        cursorLayer.isHidden = true
        layer.addSublayer(cursorLayer)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        updateCursorLayer()
    }

    func updateStyle(theme: TerminalVisualTheme, regularFont: UIFont, boldFont: UIFont,
                     cellWidth: CGFloat, cellHeight: CGFloat,
                     cursorStyle: RemoteTerminalAppearance.CursorStyle,
                     terminalFocused: Bool, cursorBlinkOn: Bool) {
        self.theme = theme
        self.regularFont = regularFont
        self.boldFont = boldFont
        self.cellWidth = cellWidth
        self.cellHeight = cellHeight
        self.cursorStyle = cursorStyle
        self.terminalFocused = terminalFocused
        self.cursorBlinkOn = cursorBlinkOn
        updateCursorLayer()
    }

    func updateCursor(focused: Bool, blinkOn: Bool) {
        terminalFocused = focused
        cursorBlinkOn = blinkOn
        updateCursorLayer()
    }

    func setCursorBlink(_ on: Bool) {
        cursorBlinkOn = on
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        cursorLayer.opacity = (terminalFocused && !cursorBlinkOn) ? 0 : 1
        CATransaction.commit()
    }

    func updateCursorLayer() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }

        guard emulator.cursorVisible, cellWidth > 0, cellHeight > 0, emulator.totalRows > 0 else {
            cursorLayer.isHidden = true
            return
        }
        let cursorRow = emulator.absoluteCursorRow
        let x = CGFloat(emulator.cursorCol) * cellWidth - scrollOffsetX
        let y = CGFloat(cursorRow) * cellHeight - scrollOffsetY
        if y + cellHeight < 0 || y > bounds.height || x + cellWidth < 0 || x > bounds.width {
            cursorLayer.isHidden = true
            return
        }

        cursorLayer.isHidden = false
        if terminalFocused {
            cursorLayer.borderWidth = 0
            cursorLayer.borderColor = nil
            switch cursorStyle {
            case .bar:
                cursorLayer.frame = CGRect(x: x, y: y + 1, width: 2, height: max(2, cellHeight - 2))
                cursorLayer.backgroundColor = theme.cursor.cgColor
                cursorLayer.cornerRadius = 1
            case .block:
                cursorLayer.frame = CGRect(x: x, y: y + 1, width: max(4, cellWidth), height: max(2, cellHeight - 2))
                cursorLayer.backgroundColor = theme.cursor.withAlphaComponent(0.72).cgColor
                cursorLayer.cornerRadius = 1.5
            case .underline:
                cursorLayer.frame = CGRect(x: x, y: y + cellHeight - 3, width: max(4, cellWidth), height: 2)
                cursorLayer.backgroundColor = theme.cursor.cgColor
                cursorLayer.cornerRadius = 1
            }
            cursorLayer.opacity = cursorBlinkOn ? 1 : 0
        } else {
            cursorLayer.frame = CGRect(x: x + 0.5, y: y + 1.5, width: max(4, cellWidth - 1), height: max(2, cellHeight - 3))
            cursorLayer.backgroundColor = UIColor.clear.cgColor
            cursorLayer.borderColor = theme.cursor.withAlphaComponent(0.65).cgColor
            cursorLayer.borderWidth = 1
            cursorLayer.cornerRadius = 1.5
            cursorLayer.opacity = 1
        }
    }

    override func draw(_ rect: CGRect) {
        guard let context = UIGraphicsGetCurrentContext(), cellHeight > 0, cellWidth > 0 else { return }
        let total = emulator.totalRows
        guard total > 0 else { return }

        let firstRow = max(0, Int(floor((rect.minY + scrollOffsetY) / cellHeight)))
        let lastRow = min(total - 1, Int(ceil((rect.maxY + scrollOffsetY) / cellHeight)))
        guard firstRow <= lastRow else { return }

        for rowIndex in firstRow...lastRow {
            let row = emulator.row(at: rowIndex)
            let y = CGFloat(rowIndex) * cellHeight - scrollOffsetY
            drawRow(row, rowIndex: rowIndex, y: y, offsetX: scrollOffsetX, in: context)
        }
    }

    private func drawRow(_ row: TerminalRow, rowIndex: Int, y: CGFloat, offsetX: CGFloat, in context: CGContext) {
        let cells = row.cells
        let colCount = cells.count
        let selStart = selection?.0
        let selEnd = selection?.1

        // 1. Background & selection fills
        for col in 0..<colCount {
            let cell = cells[col]
            let isSelected = isCellSelected(row: rowIndex, col: col, start: selStart, end: selEnd)
            let inverse = cell.style.contains(.inverse)
            let bgColor: UIColor?
            if isSelected {
                bgColor = theme.selection
            } else if inverse {
                bgColor = theme.resolve(cell.fg, defaultColor: theme.foreground)
            } else if cell.bg != .default {
                bgColor = theme.resolve(cell.bg, defaultColor: theme.background)
            } else {
                bgColor = nil
            }
            if let bgColor {
                context.setFillColor(bgColor.cgColor)
                context.fill(CGRect(x: CGFloat(col) * cellWidth - offsetX, y: y, width: cellWidth + 0.5, height: cellHeight))
            }
        }

        // 2. Coalesce consecutive cells with matching style/color into runs for fast native glyph drawing.
        var col = 0
        while col < colCount {
            let cell = cells[col]
            if cell.width == 0 || cell.style.contains(.hidden) || cell.text == " " || cell.text.isEmpty {
                col += 1
                continue
            }
            let runStart = col
            var runText = cell.text
            let runFG = cell.fg
            let runBG = cell.bg
            let runStyle = cell.style
            let runWidth = cell.width
            col += Int(cell.width)

            if runWidth == 1 {
                while col < colCount {
                    let next = cells[col]
                    guard next.width == 1, !next.style.contains(.hidden),
                          next.fg == runFG, next.bg == runBG, next.style == runStyle else { break }
                    runText.append(next.text.isEmpty ? " " : next.text)
                    col += 1
                }
                while runText.last == " " { runText.removeLast() }
            }

            let inverse = runStyle.contains(.inverse)
            var fg = inverse
                ? theme.resolve(runBG, defaultColor: theme.background)
                : theme.resolve(runFG, defaultColor: theme.foreground)
            if runStyle.contains(.dim) { fg = fg.withAlphaComponent(theme.dimAlpha) }

            let font = runStyle.contains(.bold) ? boldFont : regularFont
            var attributes: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: fg,
            ]
            if runStyle.contains(.underline) { attributes[.underlineStyle] = NSUnderlineStyle.single.rawValue }
            if runStyle.contains(.strikethrough) { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            if runStyle.contains(.italic) { attributes[.obliqueness] = 0.16 }

            let drawOrigin = CGPoint(x: CGFloat(runStart) * cellWidth - offsetX, y: y + (cellHeight - font.lineHeight) * 0.5)
            (runText as NSString).draw(at: drawOrigin, withAttributes: attributes)
        }
    }

    private func isCellSelected(row: Int, col: Int, start: TerminalGridPosition?, end: TerminalGridPosition?) -> Bool {
        guard let start, let end else { return false }
        let pos = TerminalGridPosition(row: row, col: col)
        return pos >= start && pos <= end
    }
}

/// What the keyboard types into: plain keys as they are, Return as a carriage return, Delete as DEL, and from a
/// hardware keyboard the arrows, Escape and Control combinations as their terminal sequences. No autocorrect,
/// capitals or smart punctuation, which a shell would take literally.
final class TerminalKeyField: UIView, UIKeyInput {
    var onInput: ((String) -> Void)?
    var onPaste: ((String) -> Void)?
    var onFocus: ((Bool) -> Void)?
    var applicationCursorKeysProvider: (() -> Bool)?

    var autocorrectionType = UITextAutocorrectionType.no
    var autocapitalizationType = UITextAutocapitalizationType.none
    var spellCheckingType = UITextSpellCheckingType.no
    var smartQuotesType = UITextSmartQuotesType.no
    var smartDashesType = UITextSmartDashesType.no
    var smartInsertDeleteType = UITextSmartInsertDeleteType.no
    var inlinePredictionType = UITextInlinePredictionType.no

    override var canBecomeFirstResponder: Bool { true }
    var hasText: Bool { true }

    func insertText(_ text: String) {
        let normalized = text
            .replacingOccurrences(of: "\r\n", with: "\r")
            .replacingOccurrences(of: "\n", with: "\r")
        onInput?(normalized)
    }

    func deleteBackward() { onInput?("\u{7F}") }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(UIResponderStandardEditActions.paste(_:)) {
            return UIPasteboard.general.hasStrings
        }
        return super.canPerformAction(action, withSender: sender)
    }

    override func paste(_ sender: Any?) {
        guard let text = UIPasteboard.general.string, !text.isEmpty else { return }
        if let onPaste {
            onPaste(text)
        } else {
            insertText(text)
        }
    }

    override func becomeFirstResponder() -> Bool {
        let became = super.becomeFirstResponder()
        if became { onFocus?(true) }
        return became
    }

    override func resignFirstResponder() -> Bool {
        let resigned = super.resignFirstResponder()
        if resigned { onFocus?(false) }
        return resigned
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        var unhandled = Set<UIPress>()
        let appCursor = applicationCursorKeysProvider?() ?? false
        for press in presses {
            if let key = press.key,
               let sequence = Self.sequence(for: key.keyCode, modifiers: key.modifierFlags,
                                            charactersIgnoringModifiers: key.charactersIgnoringModifiers,
                                            applicationCursorKeys: appCursor) {
                onInput?(sequence)
            } else {
                unhandled.insert(press)
            }
        }
        if !unhandled.isEmpty { super.pressesBegan(unhandled, with: event) }
    }

    static func sequence(for keyCode: UIKeyboardHIDUsage, modifiers: UIKeyModifierFlags,
                         charactersIgnoringModifiers: String, applicationCursorKeys: Bool = false) -> String? {
        let prefix = applicationCursorKeys ? "\u{1B}O" : "\u{1B}["
        switch keyCode {
        case .keyboardUpArrow: return "\(prefix)A"
        case .keyboardDownArrow: return "\(prefix)B"
        case .keyboardRightArrow: return "\(prefix)C"
        case .keyboardLeftArrow: return "\(prefix)D"
        case .keyboardEscape: return "\u{1B}"
        case .keyboardTab: return modifiers.contains(.shift) ? "\u{1B}[Z" : "\t"
        case .keyboardHome: return "\u{1B}[H"
        case .keyboardEnd: return "\u{1B}[F"
        case .keyboardPageUp: return "\u{1B}[5~"
        case .keyboardPageDown: return "\u{1B}[6~"
        case .keyboardDeleteForward: return "\u{1B}[3~"
        default: break
        }
        guard modifiers.contains(.control) else { return nil }
        return RemoteTerminalSession.control(charactersIgnoringModifiers)
    }
}
