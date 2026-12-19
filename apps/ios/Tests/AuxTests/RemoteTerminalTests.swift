import AuxCore
import AuxRemote
import Foundation
import Synchronization
import Testing
import UIKit
@testable import Aux

struct RemoteTerminalTests {
    /// The key row's Control and a hardware keyboard's Control send what a terminal expects.
    @MainActor
    @Test func terminalControlKeysBecomeTheirControlCodes() {
        #expect(RemoteTerminalSession.control("c") == "\u{03}")
        #expect(RemoteTerminalSession.control("D") == "\u{04}")
        #expect(RemoteTerminalSession.control("[") == "\u{1B}")
        #expect(RemoteTerminalSession.control("1") == nil)
        #expect(RemoteTerminalSession.control("ab") == nil)
    }

    @MainActor
    @Test func hardwareKeyboardSequencesMapNavigationTabAndControl() {
        #expect(TerminalKeyField.sequence(for: .keyboardUpArrow, modifiers: [], charactersIgnoringModifiers: "") == "\u{1B}[A")
        #expect(TerminalKeyField.sequence(for: .keyboardDownArrow, modifiers: [], charactersIgnoringModifiers: "") == "\u{1B}[B")
        #expect(TerminalKeyField.sequence(for: .keyboardRightArrow, modifiers: [], charactersIgnoringModifiers: "") == "\u{1B}[C")
        #expect(TerminalKeyField.sequence(for: .keyboardLeftArrow, modifiers: [], charactersIgnoringModifiers: "") == "\u{1B}[D")
        #expect(TerminalKeyField.sequence(for: .keyboardEscape, modifiers: [], charactersIgnoringModifiers: "") == "\u{1B}")
        #expect(TerminalKeyField.sequence(for: .keyboardTab, modifiers: [], charactersIgnoringModifiers: "\t") == "\t")
        #expect(TerminalKeyField.sequence(for: .keyboardTab, modifiers: .shift, charactersIgnoringModifiers: "\t") == "\u{1B}[Z")
        #expect(TerminalKeyField.sequence(for: .keyboardHome, modifiers: [], charactersIgnoringModifiers: "") == "\u{1B}[H")
        #expect(TerminalKeyField.sequence(for: .keyboardEnd, modifiers: [], charactersIgnoringModifiers: "") == "\u{1B}[F")
        #expect(TerminalKeyField.sequence(for: .keyboardPageUp, modifiers: [], charactersIgnoringModifiers: "") == "\u{1B}[5~")
        #expect(TerminalKeyField.sequence(for: .keyboardPageDown, modifiers: [], charactersIgnoringModifiers: "") == "\u{1B}[6~")
        #expect(TerminalKeyField.sequence(for: .keyboardDeleteForward, modifiers: [], charactersIgnoringModifiers: "") == "\u{1B}[3~")
        #expect(TerminalKeyField.sequence(for: .keyboardC, modifiers: .control, charactersIgnoringModifiers: "c") == "\u{03}")
        #expect(TerminalKeyField.sequence(for: .keyboardV, modifiers: .command, charactersIgnoringModifiers: "v") == nil)
    }

    @MainActor
    @Test func terminalKeyFieldNormalizesNewlinesAndPastesClipboardText() {
        let field = TerminalKeyField()
        var received: [String] = []
        field.onInput = { received.append($0) }
        field.insertText("echo hi\r\nls\n")
        #expect(received == ["echo hi\rls\r"])

        let previous = UIPasteboard.general.string
        defer { UIPasteboard.general.string = previous }
        UIPasteboard.general.string = "git status\n"
        #expect(field.canPerformAction(#selector(UIResponderStandardEditActions.paste(_:)), withSender: nil))
        field.paste(nil)
        #expect(received.last == "git status\r")
    }

    @MainActor
    @Test func permanentWriteErrorsStopRetryingWhileTransientErrorsRetry() {
        #expect(RemoteTerminalSession.isPermanentWriteError(RemoteError(code: "NOT_FOUND", message: "Missing")))
        #expect(RemoteTerminalSession.isPermanentWriteError(RemoteError(code: "PRECONDITION_FAILED", message: "The terminal isn’t running.")))
        #expect(RemoteTerminalSession.isPermanentWriteError(RemoteError(code: "FORBIDDEN", message: "Denied")))
        #expect(RemoteTerminalSession.isPermanentWriteError(RemoteError.pairingRequired))
        #expect(RemoteTerminalSession.isPermanentWriteError(RemoteError.signedOut))
        #expect(RemoteTerminalSession.isPermanentWriteError(RemoteSealError.revoked))
        #expect(RemoteTerminalSession.isPermanentWriteError(CancellationError()))

        #expect(!RemoteTerminalSession.isPermanentWriteError(RemoteError.network))
        #expect(!RemoteTerminalSession.isPermanentWriteError(RemoteError(code: "HOST_OFFLINE", message: "Offline")))
        #expect(!RemoteTerminalSession.isPermanentWriteError(RemoteError(code: "HOST_DISCONNECTED", message: "Disconnected")))
        #expect(!RemoteTerminalSession.isPermanentWriteError(RemoteError.streamsRateLimited))
    }

    @MainActor
    @Test func terminalFlushStopsImmediatelyOnPermanentErrorAndClearsOnEnd() async throws {
        let account = UUID().uuidString.lowercased()
        let host = "\(account)-mac"
        let writeCount = Mutex(0)
        let server = try FixtureServer { path, _ in
            if path == "/remote/hosts/\(host)/trpc/code.terminalWrite" {
                writeCount.withLock { $0 += 1 }
                return .init(status: 412, type: "application/json",
                             body: Data(#"{"error":{"code":"PRECONDITION_FAILED","message":"The terminal isn’t running."}}"#.utf8))
            }
            return .init(type: "application/json", body: Data(#"{"result":{"ok":true}}"#.utf8))
        }
        try await server.start()
        defer { server.stop() }
        let user = RemoteUser(id: account, email: "term@example.test")
        let creds = RemoteCredentials(user: user, accessToken: "fixture", refreshToken: "fixture", expiresAt: .distantFuture)
        let client = RemoteControl(endpoints: .init(api: server.base, relay: server.base), store: MemoryRemoteCredentialStore(creds),
                                   pairStore: RemotePairStore(service: "org.example.aux.term-test.\(account)"))
        let terminal = RemoteTerminalSession(client: client, host: host, session: "chat-1", demo: false)
        terminal.type("ls\r")
        try await Task.sleep(for: .milliseconds(900))
        // Must have attempted once and stopped instead of spinning every 600 ms.
        #expect(writeCount.withLock { $0 } == 1)

        await terminal.end()
        #expect(terminal.isEnded)
        terminal.type("after-end\r")
        try await Task.sleep(for: .milliseconds(100))
        #expect(writeCount.withLock { $0 } == 1)
    }

    @MainActor
    @Test func aRefusedPacketDoesNotLeaveASequenceGapInTheSameShell() async throws {
        let writes = Mutex<[JSONValue]>([])
        let server = try FixtureServer.readingBody { path, body in
            if path.hasSuffix("/code.terminalRead") {
                return .init(type: "application/json", body: Data(#"{"result":{"open":true,"running":true,"terminal":7,"offset":0,"ackSeq":0}}"#.utf8),
                             delay: .milliseconds(30))
            }
            if path.hasSuffix("/code.terminalWrite"), let packet = try? JSONDecoder().decode(JSONValue.self, from: body) {
                let count = writes.withLock { list in list.append(packet); return list.count }
                if count == 1 {
                    return .init(status: 412, type: "application/json",
                                 body: Data(#"{"error":{"code":"PRECONDITION_FAILED","message":"Refused"}}"#.utf8))
                }
                return .init(type: "application/json", body: Data(#"{"result":{"ok":true,"ackSeq":1,"terminal":7}}"#.utf8))
            }
            return .init(type: "application/json", body: Data(#"{"result":{"terminal":7}}"#.utf8))
        }
        try await server.start()
        defer { server.stop() }
        let account = UUID().uuidString.lowercased()
        let credentials = RemoteCredentials(user: RemoteUser(id: account, email: "term@example.test"), accessToken: "fixture",
                                            refreshToken: "fixture", expiresAt: .distantFuture)
        let client = RemoteControl(endpoints: .init(api: server.base, relay: server.base), store: MemoryRemoteCredentialStore(credentials),
                                   pairStore: RemotePairStore(service: "org.example.aux.refused.\(account)"))
        let terminal = RemoteTerminalSession(client: client, host: "\(account)-mac", session: "shell", demo: false)
        defer { terminal.stop() }
        terminal.ready(cols: 80, rows: 24)
        try await settle(within: .seconds(3)) { terminal.phase == .live }
        terminal.type("refused\r")
        try await settle(within: .seconds(2)) { writes.withLock { !$0.isEmpty } }
        try await Task.sleep(for: .milliseconds(200))
        terminal.type("accepted\r")
        try await settle(within: .seconds(2)) { writes.withLock { $0.count >= 2 } }
        let packets = writes.withLock { $0 }
        try #require(packets.count == 2)
        #expect(packets.map { $0["seq"]?.int } == [1, 1])
        #expect(packets.map { $0["terminal"]?.int } == [7, 7])
        #expect(packets.map { $0["data"]?.string } == ["refused\r", "accepted\r"])
        #expect(packets[0]["writerId"] != packets[1]["writerId"])
    }

    @MainActor
    @Test func nativeTerminalSupportsApplicationCursorKeysBracketedPasteAndSlots() async throws {
        #expect(TerminalKeyField.sequence(for: .keyboardUpArrow, modifiers: [], charactersIgnoringModifiers: "", applicationCursorKeys: true) == "\u{1B}OA")
        #expect(TerminalKeyField.sequence(for: .keyboardDownArrow, modifiers: [], charactersIgnoringModifiers: "", applicationCursorKeys: true) == "\u{1B}OB")

        let client = RemoteControl(store: MemoryRemoteCredentialStore())
        let session = RemoteTerminalSession(client: client, host: "mac-demo", session: "s1", demo: true)
        session.ready(cols: 60, rows: 16)
        try await settle(within: .seconds(2)) { session.phase == .live }
        #expect(session.phase == .live)
        #expect(session.slots.count == 2)
        #expect(session.emulator.visiblePlainText().contains("Test run"))

        // Bracketed paste mode wraps pasted payloads safely.
        session.emulator.feed("\u{1B}[?2004h")
        #expect(session.emulator.bracketedPasteMode)
        #expect(session.arrowSequence("A") == "\u{1B}[A")
        session.emulator.feed("\u{1B}[?1h")
        #expect(session.arrowSequence("A") == "\u{1B}OA")
        session.stop()
    }

    @MainActor
    @Test func terminalCanvasRemainsViewportSizedAtFiveThousandScrollbackLines() {
        let emulator = TerminalEmulator(cols: 80, rows: 24)
        var bulk = ""
        bulk.reserveCapacity(120_000)
        for index in 1...5_100 {
            bulk += "line \(index): \u{1B}[32mPASS\u{1B}[0m suite-\(index % 20)\r\n"
        }
        emulator.feed(bulk)
        #expect(emulator.scrollback.count >= 4_900)

        let container = NativeTerminalContainerView(emulator: emulator)
        container.frame = CGRect(x: 0, y: 0, width: 390, height: 600)
        let regular = UIFont.monospacedSystemFont(ofSize: 12.5, weight: .regular)
        let bold = UIFont.monospacedSystemFont(ofSize: 12.5, weight: .semibold)
        container.configure(theme: TerminalVisualTheme(palette: .aux), appearance: .default, regularFont: regular, boldFont: bold,
                            reduceMotion: true, focused: true, revision: 1)
        container.layoutIfNeeded()

        // Viewport-sized backing store prevents Metal's 16,384px texture limit / OOM crash on deep scrollback.
        #expect(container.canvas.bounds.height <= container.bounds.height)
        #expect(container.canvas.bounds.width <= container.bounds.width)
        #expect(container.scrollView.contentSize.height > 80_000)
        #expect(container.semanticContentAttribute == UISemanticContentAttribute.forceLeftToRight)
        #expect(container.canvas.semanticContentAttribute == UISemanticContentAttribute.forceLeftToRight)

        // Render both bottom viewport and a scrolled-up scrollback offset cleanly.
        let renderer = UIGraphicsImageRenderer(size: container.canvas.bounds.size)
        _ = renderer.image { container.canvas.layer.render(in: $0.cgContext) }
        container.scrollView.setContentOffset(CGPoint(x: 0, y: 1200), animated: false)
        container.scrollViewDidScroll(container.scrollView)
        #expect(abs(container.canvas.scrollOffsetY - 1200) < 0.5)
        _ = renderer.image { container.canvas.layer.render(in: $0.cgContext) }
    }

    @MainActor
    @Test func endingSecondarySlotResetsActiveSlotAndStreamFallbackDoesNotDuplicateSlot() async throws {
        let account = UUID().uuidString.lowercased()
        let host = "\(account)-mac"
        let openCreateFlags = Mutex<[Bool]>([])
        let readCount = Mutex(0)

        final class StubTerminalProtocol: URLProtocol, @unchecked Sendable {
            nonisolated(unsafe) static var handler: (@Sendable (URLRequest) -> (Int, Data))?
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let (status, data) = Self.handler?(request) ?? (200, Data(#"{"result":{"ok":true}}"#.utf8))
                let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil,
                                               headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: data)
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }

        StubTerminalProtocol.handler = { request in
            let path = request.url?.path ?? ""
            var body = request.httpBody ?? Data()
            if body.isEmpty, let stream = request.httpBodyStream {
                stream.open()
                var buf = [UInt8](repeating: 0, count: 4096)
                while stream.hasBytesAvailable {
                    let read = stream.read(&buf, maxLength: buf.count)
                    if read > 0 { body.append(buf, count: read) } else { break }
                }
                stream.close()
            }
            if path == "/remote/hosts/\(host)/trpc/code.terminalOpen" {
                let json = try? JSONDecoder().decode(JSONValue.self, from: body)
                openCreateFlags.withLock { $0.append(json?["create"]?.bool ?? false) }
                return (200, Data(#"{"result":{"terminal":7}}"#.utf8))
            }
            if path == "/remote/hosts/\(host)/trpc/code.terminalRead" {
                let count = readCount.withLock { $0 += 1; return $0 }
                let running = count == 1
                let bodyText = #"{"result":{"open":true,"running":\#(running),"terminal":7,"data":"ok\r\n","offset":4,"reset":false,"exitCode":0}}"#
                return (200, Data(bodyText.utf8))
            }
            return (200, Data(#"{"result":{"ok":true}}"#.utf8))
        }
        defer { StubTerminalProtocol.handler = nil }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubTerminalProtocol.self]
        let stubSession = URLSession(configuration: config)
        let base = URL(string: "http://127.0.0.1:9")!
        let user = RemoteUser(id: account, email: "term2@example.test")
        let creds = RemoteCredentials(user: user, accessToken: "fixture", refreshToken: "fixture", expiresAt: .distantFuture)
        let client = RemoteControl(endpoints: .init(api: base, relay: base), store: MemoryRemoteCredentialStore(creds),
                                   pairStore: RemotePairStore(service: "org.example.aux.term-slot-test.\(account)"),
                                   session: stubSession)

        // Fake stream: sends `ready` with command label, then `ready` with nil command, then drops so RPC fallback runs.
        final class ScriptedTerminalStream: RemoteSocketTransport, @unchecked Sendable {
            private let frames = Mutex<[String]>([
                #"{"op":"ready","running":true,"command":{"label":"swift test"}}"#,
                #"{"op":"ready","running":true}"#,
            ])
            let input = Mutex<JSONValue?>(nil)
            func send(_ text: String) async throws {
                let frame = try JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))
                if frame["op"] == "input" { input.withLock { $0 = frame } }
            }
            func receive() async throws -> String {
                let next = frames.withLock { list -> String? in
                    list.isEmpty ? nil : list.removeFirst()
                }
                if let next { return next }
                while input.withLock({ $0 == nil }) { try await Task.sleep(for: .milliseconds(5)) }
                throw URLError(.networkConnectionLost)
            }
            func close() {}
        }

        let stream = ScriptedTerminalStream()
        let session = RemoteTerminalSession(
            client: client, host: host, session: "chat-2", demo: false, supportsStream: true,
            streamOpener: { _, _, _, _, _, _ in stream }
        )
        session.openNewSlot()
        let createdSlot = try #require(session.activeSlot)
        session.type("pwd")
        try await settle(within: .seconds(3)) { session.isEnded }
        #expect(stream.input.withLock { $0 } == ["op": "input", "data": "pwd"])

        // Stream already created the slot on `ready`; long-poll fallback must NOT send `create: true` again,
        // and the second `ready` without `command` must have cleared the previous command label.
        #expect(openCreateFlags.withLock { $0 } == [false])
        #expect(session.command == nil)

        // Ending a secondary slot removes it and resets activeSlot to primary (`slots.first?.slot`, nil).
        #expect(session.activeSlot == createdSlot)
        await session.end()
        #expect(session.activeSlot == nil)
        #expect(session.slots.count == 1)
    }

    @MainActor
    @Test func newTerminalSlotSurvivesStaleSlotsRefreshAndReconcilesAfterOpen() async throws {
        let primary = RemoteTerminalSlot(slot: nil, number: 1, cwd: "/tmp", running: true, command: "zsh")
        let pending = RemoteTerminalSlot(slot: "slot-new", number: 2, cwd: "/tmp", running: true, command: nil)
        let merged = RemoteTerminalSession.mergedSlots(fetched: [primary], pending: ["slot-new": pending])
        #expect(merged.map(\.slot) == [nil, "slot-new"])

        let serverConfirmed = RemoteTerminalSlot(slot: "slot-new", number: 2, cwd: "/tmp", running: true, command: "vim")
        let reconciled = RemoteTerminalSession.mergedSlots(fetched: [primary, serverConfirmed], pending: ["slot-new": pending])
        #expect(reconciled.count == 2)
        #expect(reconciled.last?.command == "vim")

        let account = UUID().uuidString.lowercased()
        let host = "\(account)-mac"
        let createdOnServer = Mutex<[String]>([])
        let writes = Mutex<[String: String]>([:])
        let server = try FixtureServer.readingBody { path, data in
            let request = try? JSONDecoder().decode(JSONValue.self, from: data)
            if path.hasSuffix("/code.terminalSlots") {
                var slots: [JSONValue] = [["number": 1, "running": true]]
                for (index, slot) in createdOnServer.withLock({ $0 }).enumerated() {
                    slots.append(["slot": .string(slot), "number": .number(Double(index + 2)), "running": true])
                }
                let response: JSONValue = ["result": ["terminals": .array(slots)]]
                return .init(type: "application/json", body: try! JSONEncoder().encode(response))
            }
            if path.hasSuffix("/code.terminalOpen") {
                if let id = request?["slot"]?.string, request?["create"]?.bool == true {
                    createdOnServer.withLock { $0.append(id) }
                }
                return .init(type: "application/json", body: Data(#"{"result":{"terminal":9}}"#.utf8))
            }
            if path.hasSuffix("/code.terminalRead") {
                return .init(type: "application/json",
                             body: Data(#"{"result":{"open":true,"running":true,"terminal":9,"data":"ready","ackSeq":0,"offset":5}}"#.utf8),
                             delay: .milliseconds(20))
            }
            if path.hasSuffix("/code.terminalWrite") {
                let slot = request?["slot"]?.string ?? "primary"
                writes.withLock { $0[slot, default: ""] += request?["data"]?.string ?? "" }
                return .init(type: "application/json", body: Data(#"{"result":{"terminal":9,"ackSeq":1}}"#.utf8))
            }
            return .init(type: "application/json", body: Data(#"{"result":{"ok":true}}"#.utf8))
        }
        try await server.start()
        defer { server.stop() }
        let user = RemoteUser(id: account, email: "slot@example.test")
        let creds = RemoteCredentials(user: user, accessToken: "fixture", refreshToken: "fixture", expiresAt: .distantFuture)
        let client = RemoteControl(endpoints: .init(api: server.base, relay: server.base), store: MemoryRemoteCredentialStore(creds),
                                   pairStore: RemotePairStore(service: "org.example.aux.term-i6-test.\(account)"))
        let session = RemoteTerminalSession(client: client, host: host, session: "chat-i6", demo: false)
        session.openNewSlot()
        let newSlot = try #require(session.activeSlot)
        // Refreshing before the server has registered the new slot must NOT drop it from `slots`.
        await session.refreshSlots()
        #expect(session.slots.contains { $0.slot == newSlot })
        #expect(session.activeSlot == newSlot)
        try await settle(within: .seconds(3)) { session.phase == .live }
        #expect(session.slots.contains { $0.slot == newSlot })
        let secondScreen = session.emulator
        session.type("two")
        session.openNewSlot()
        let third = try #require(session.activeSlot)
        session.type("three")
        session.selectSlot(newSlot)
        #expect(session.emulator === secondScreen)
        try await settle(within: .seconds(3)) { writes.withLock { $0[newSlot] } == "two" }
        session.selectSlot(third)
        try await settle(within: .seconds(3)) { writes.withLock { $0[third] } == "three" }
        #expect(session.slots.map(\.slot) == [nil, newSlot, third])
        #expect(createdOnServer.withLock { $0 } == [newSlot, third])
        #expect(writes.withLock { $0 } == [newSlot: "two", third: "three"])
        session.stop()
    }

    @MainActor
    @Test func streamDisconnectReplaysOnlyUnacknowledgedWritesInOrder() async throws {
        final class Stream: RemoteSocketTransport {
            let sent = Mutex<[JSONValue]>([])
            private let ready = Mutex(false)

            func receive() async throws -> String {
                if ready.withLock({ let first = !$0; $0 = true; return first }) {
                    return #"{"op":"ready","terminal":7,"ackSeq":0,"running":true}"#
                }
                while sent.withLock({ $0.count }) < 67 { try await Task.sleep(for: .milliseconds(5)) }
                throw URLError(.networkConnectionLost)
            }

            func send(_ text: String) async throws {
                let frame = try JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))
                if frame["op"] == "input" { sent.withLock { $0.append(frame) } }
            }
            func close() {}
        }

        let stream = Stream()
        let replayed = Mutex<[Int]>([])
        let server = try FixtureServer.readingBody { path, data in
            if path.hasSuffix("/code.terminalRead") {
                return .init(type: "application/json",
                             body: Data(#"{"result":{"open":true,"running":true,"terminal":7,"ackSeq":1,"offset":0}}"#.utf8),
                             delay: .milliseconds(30))
            }
            if path.hasSuffix("/code.terminalWrite") {
                let frame = try? JSONDecoder().decode(JSONValue.self, from: data)
                let seq = frame?["seq"]?.int ?? 0
                #expect(frame?["terminal"] == 7)
                #expect(frame?["writerId"] == stream.sent.withLock { $0.first?["writerId"] })
                replayed.withLock { $0.append(seq) }
                return .init(type: "application/json", body: Data(#"{"result":{"ackSeq":\#(seq),"terminal":7}}"#.utf8))
            }
            return .init(type: "application/json", body: Data(#"{"result":{"terminal":7}}"#.utf8))
        }
        try await server.start()
        defer { server.stop() }
        let account = UUID().uuidString
        let creds = RemoteCredentials(user: RemoteUser(id: account, email: "stream@example.test"),
                                      accessToken: "fixture", refreshToken: "fixture", expiresAt: .distantFuture)
        let client = RemoteControl(endpoints: .init(api: server.base, relay: server.base), store: MemoryRemoteCredentialStore(creds),
                                   pairStore: RemotePairStore(service: "org.example.aux.stream.\(account)"))
        let session = RemoteTerminalSession(client: client, host: "\(account)-mac", session: "s", demo: false,
                                            supportsStream: true, streamOpener: { _, _, _, _, _, _ in stream })
        defer { session.stop() }
        session.ready(cols: 80, rows: 24)
        for index in 1...67 {
            session.type("key-\(index)")
            try await settle(within: .seconds(1)) { stream.sent.withLock { $0.count } == index }
            try #require(stream.sent.withLock { $0.count } == index)
        }
        try await settle(within: .seconds(5)) { replayed.withLock { $0.count } == 66 }
        #expect(replayed.withLock { $0 } == Array(2...67))
    }

    @MainActor
    @Test func reconnectChecksTheShellAndWriterBeforeReplayingAfterSuspension() async throws {
        let generation = Mutex(7)
        let writes = Mutex<[JSONValue]>([])
        let server = try FixtureServer.readingBody { path, data in
            let terminal = generation.withLock { $0 }
            if path.hasSuffix("/code.terminalWrite") {
                if let request = try? JSONDecoder().decode(JSONValue.self, from: data) {
                    writes.withLock { $0.append(request) }
                }
                return .init(status: 504, type: "application/json",
                             body: Data(#"{"error":{"code":"HOST_RPC_TIMEOUT","message":"Timed out"}}"#.utf8))
            }
            if path.hasSuffix("/code.terminalRead") {
                let ack = terminal == 7 && writes.withLock({ !$0.isEmpty }) ? 1 : 0
                return .init(type: "application/json",
                             body: Data(#"{"result":{"open":true,"running":true,"terminal":\#(terminal),"ackSeq":\#(ack),"offset":0}}"#.utf8),
                             delay: .milliseconds(40))
            }
            return .init(type: "application/json", body: Data(#"{"result":{"terminal":\#(terminal)}}"#.utf8))
        }
        try await server.start()
        defer { server.stop() }
        let account = UUID().uuidString
        let creds = RemoteCredentials(user: RemoteUser(id: account, email: "test@example.test"),
                                      accessToken: "fixture", refreshToken: "fixture", expiresAt: .distantFuture)
        let client = RemoteControl(endpoints: .init(api: server.base, relay: server.base), store: MemoryRemoteCredentialStore(creds),
                                   pairStore: RemotePairStore(service: "org.example.aux.resume.\(account)"))
        let session = RemoteTerminalSession(client: client, host: "\(account)-mac", session: "s", demo: false)
        defer { session.stop() }
        session.ready(cols: 80, rows: 24)
        session.type("first")
        try await settle(within: .seconds(3)) { writes.withLock { $0.count } == 1 }
        session.stop()
        session.start()
        session.type("second")
        try await settle(within: .seconds(3)) { writes.withLock { $0.count } == 2 }
        session.stop()
        generation.withLock { $0 = 8 }
        session.start()
        try await settle(within: .seconds(3)) { session.phase == .live }
        session.type("new shell")
        try await settle(within: .seconds(3)) { writes.withLock { $0.count } == 3 }
        let sent = writes.withLock { $0 }
        #expect(sent.compactMap { $0["data"]?.string } == ["first", "second", "new shell"])
        #expect(sent.compactMap { $0["terminal"]?.int } == [7, 7, 8])
        #expect(sent.compactMap { $0["seq"]?.int } == [1, 2, 1])
    }

    @MainActor
    @Test func terminalInputRetryReusesSeqOnAckMacAndDropsAmbiguousTimeoutOnOlderMac() async throws {
        #expect(RemoteTerminalSession.isAmbiguousDeliveryError(RemoteError(code: "HOST_RPC_TIMEOUT", message: "Timeout")))
        #expect(RemoteTerminalSession.isAmbiguousDeliveryError(RemoteError(code: "HOST_DISCONNECTED", message: "Lost")))
        #expect(RemoteTerminalSession.isAmbiguousDeliveryError(RemoteError.network))
        #expect(RemoteTerminalSession.isAmbiguousDeliveryError(RemoteError(code: "INTERNAL_SERVER_ERROR", message: "PTY sidecar closed")))
        #expect(!RemoteTerminalSession.isAmbiguousDeliveryError(RemoteError(code: "HOST_OFFLINE", message: "Offline")))
        #expect(!RemoteTerminalSession.isAmbiguousDeliveryError(RemoteError.streamsRateLimited))

        // 1. Newer Mac supporting ackSeq: lost response retries with identical writerId + seq,
        // keeping newer typing in a separate higher seq without duplication.
        let ackWrites = Mutex<[(writerID: String?, seq: Int?, data: String)]>([])
        let account1 = UUID().uuidString.lowercased()
        let host1 = "\(account1)-mac"
        let server1 = try FixtureServer.readingBody { path, body in
            if path == "/remote/hosts/\(host1)/trpc/code.terminalOpen" {
                return .init(type: "application/json", body: Data(#"{"result":{"terminal":1}}"#.utf8))
            }
            if path == "/remote/hosts/\(host1)/trpc/code.terminalRead" {
                return .init(type: "application/json",
                             body: Data(#"{"result":{"open":true,"running":true,"terminal":1,"data":"$ ","offset":2,"reset":false,"ackSeq":0}}"#.utf8), delay: .milliseconds(30))
            }
            if path == "/remote/hosts/\(host1)/trpc/code.terminalWrite" {
                let json = try? JSONDecoder().decode(JSONValue.self, from: body)
                #expect(json?["terminal"]?.int == 1)
                let writer = json?["writerId"]?.string
                let seq = json?["seq"]?.int
                let data = json?["data"]?.string ?? ""
                let count = ackWrites.withLock { list -> Int in
                    list.append((writer, seq, data))
                    return list.count
                }
                if count == 1 {
                    // Simulate lost response after server received seq 1.
                    return .init(status: 504, type: "application/json",
                                 body: Data(#"{"error":{"code":"HOST_RPC_TIMEOUT","message":"Timed out"}}"#.utf8))
                }
                let ack = seq ?? count
                let dup = count == 2 ? "true" : "false"
                return .init(type: "application/json",
                             body: Data(#"{"result":{"ok":true,"ackSeq":\#(ack),"terminal":"1","duplicate":\#(dup)}}"#.utf8))
            }
            return .init(type: "application/json", body: Data(#"{"result":{"ok":true}}"#.utf8))
        }
        try await server1.start()
        defer { server1.stop() }

        let creds1 = RemoteCredentials(user: RemoteUser(id: account1, email: "ack@example.test"),
                                       accessToken: "fixture", refreshToken: "fixture", expiresAt: .distantFuture)
        let client1 = RemoteControl(endpoints: .init(api: server1.base, relay: server1.base),
                                    store: MemoryRemoteCredentialStore(creds1),
                                    pairStore: RemotePairStore(service: "org.example.aux.term-i1-ack.\(account1)"))
        let session1 = RemoteTerminalSession(client: client1, host: host1, session: "chat-i1-ack", demo: false)
        session1.ready(cols: 80, rows: 24)
        try await settle(within: .seconds(3)) { session1.phase == .live }

        session1.type("ls\r")
        try await settle(within: .seconds(2)) { ackWrites.withLock { $0.count >= 1 } }
        // Type a second command while seq 1 is retrying after the lost response.
        session1.type("pwd\r")
        try await settle(within: .seconds(4)) { ackWrites.withLock { $0.count >= 3 } }
        let recorded = ackWrites.withLock { $0 }
        try #require(recorded.count >= 3)
        #expect(recorded[0].data == "ls\r" && recorded[0].seq == 1)
        #expect(recorded[1].data == "ls\r" && recorded[1].seq == 1 && recorded[1].writerID == recorded[0].writerID)
        #expect(recorded[2].data == "pwd\r" && recorded[2].seq == 2 && recorded[2].writerID == recorded[0].writerID)
        session1.stop()

        // 2. Older Mac omitting ackSeq: ambiguous lost response must NOT replay the timed-out chunk,
        // and must NOT block subsequent typing.
        let legacyWrites = Mutex<[String]>([])
        let account2 = UUID().uuidString.lowercased()
        let host2 = "\(account2)-mac"
        let server2 = try FixtureServer.readingBody { path, body in
            if path == "/remote/hosts/\(host2)/trpc/code.terminalOpen" {
                return .init(type: "application/json", body: Data(#"{"result":{"terminal":1}}"#.utf8))
            }
            if path == "/remote/hosts/\(host2)/trpc/code.terminalRead" {
                return .init(type: "application/json",
                             body: Data(#"{"result":{"open":true,"running":true,"terminal":1,"data":"$ ","offset":2,"reset":false}}"#.utf8), delay: .milliseconds(30))
            }
            if path == "/remote/hosts/\(host2)/trpc/code.terminalWrite" {
                let json = try? JSONDecoder().decode(JSONValue.self, from: body)
                #expect(json?["seq"] == nil && json?["writerId"] == nil && json?["terminal"] == nil)
                let data = json?["data"]?.string ?? ""
                let count = legacyWrites.withLock { list -> Int in
                    list.append(data)
                    return list.count
                }
                if count == 1 {
                    return .init(status: 504, type: "application/json",
                                 body: Data(#"{"error":{"code":"HOST_RPC_TIMEOUT","message":"Timed out"}}"#.utf8))
                }
                return .init(type: "application/json", body: Data(#"{"result":{"ok":true}}"#.utf8))
            }
            return .init(type: "application/json", body: Data(#"{"result":{"ok":true}}"#.utf8))
        }
        try await server2.start()
        defer { server2.stop() }

        let creds2 = RemoteCredentials(user: RemoteUser(id: account2, email: "legacy@example.test"),
                                       accessToken: "fixture", refreshToken: "fixture", expiresAt: .distantFuture)
        let client2 = RemoteControl(endpoints: .init(api: server2.base, relay: server2.base),
                                    store: MemoryRemoteCredentialStore(creds2),
                                    pairStore: RemotePairStore(service: "org.example.aux.term-i1-legacy.\(account2)"))
        let session2 = RemoteTerminalSession(client: client2, host: host2, session: "chat-i1-legacy", demo: false)
        session2.ready(cols: 80, rows: 24)
        try await settle(within: .seconds(3)) { session2.phase == .live }

        session2.type("echo first\r")
        try await settle(within: .seconds(2)) { legacyWrites.withLock { $0.count == 1 } }
        session2.type("echo ok\r")
        try await settle(within: .seconds(2)) { legacyWrites.withLock { $0.count == 2 } }
        #expect(legacyWrites.withLock { $0 } == ["echo first\r", "echo ok\r"])
        session2.stop()
    }
}
