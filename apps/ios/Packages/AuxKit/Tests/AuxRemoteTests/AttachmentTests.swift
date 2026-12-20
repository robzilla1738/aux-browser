import Foundation
import Synchronization
import Testing
@testable import AuxRemote

/// The Mac's side of a chat's files channel, answering an upload as apps/daemon/src/remote/files-channel.ts does:
/// `ready` on opening, an `ack` for the `put` and for each `chunk`, `done` with the stored attachment for the `end`,
/// and for anything it refuses an `error` that drops the part. Closing the stream drops an upload under way too.
final class FakeFilesChannel: RemoteSocketTransport {
    private struct Upload {
        var id: String
        var name: String
        var mimeType: String
        var size: Int
        var data = Data()
    }

    private struct State {
        var inbox: [String]
        var sent: [JSONValue] = []
        var upload: Upload?
        var stored: [String: Data] = [:]
        var dropped = 0
        var chunks = 0
        var closed = false
    }

    private let state: Mutex<State>
    /// The chunk at which the Mac's write fails, and what it says.
    private let failure: (chunk: Int, message: String)?
    /// The chunk from which the Mac stops answering.
    private let stallsAt: Int?

    init(opening: String = #"{"op":"ready"}"#, failure: (chunk: Int, message: String)? = nil, stallsAt: Int? = nil) {
        state = Mutex(State(inbox: [opening]))
        self.failure = failure
        self.stallsAt = stallsAt
    }

    var sent: [JSONValue] { state.withLock { $0.sent } }
    var stored: [String: Data] { state.withLock { $0.stored } }
    /// How many parts were thrown away unfinished.
    var dropped: Int { state.withLock { $0.dropped } }
    var isClosed: Bool { state.withLock { $0.closed } }

    func receive() async throws -> String {
        while true {
            let next: String? = try state.withLock {
                if $0.closed { throw URLError(.networkConnectionLost) }
                return $0.inbox.isEmpty ? nil : $0.inbox.removeFirst()
            }
            if let next { return next }
            try await Task.sleep(for: .milliseconds(2))
        }
    }

    func send(_ text: String) async throws {
        let frame = json(text)
        try state.withLock { state in
            if state.closed { throw URLError(.networkConnectionLost) }
            state.sent.append(frame)
            let id = frame["id"]?.string ?? ""
            func answer(_ reply: JSONValue) { state.inbox.append(String(decoding: try! JSONEncoder().encode(reply), as: UTF8.self)) }
            func refuse(_ message: String) {
                if state.upload != nil { state.dropped += 1 }
                state.upload = nil
                answer(["op": "error", "id": .string(id), "message": .string(message)])
            }
            switch frame["op"]?.string {
            case "put":
                guard let name = frame["name"]?.string, let mimeType = frame["mimeType"]?.string, let size = frame["size"]?.int else { return refuse("Invalid file frame") }
                if state.upload != nil { return refuse("An upload is already in progress") }
                if size > 104_857_600 { return refuse("File exceeds Remote Control attachment cap") }
                let safe = String(name.map { $0.isASCII && ($0.isLetter || $0.isNumber || "._() -".contains($0)) ? $0 : "_" })
                state.upload = Upload(id: id, name: safe, mimeType: mimeType, size: size)
                answer(["op": "ack", "id": .string(id), "received": 0])
            case "chunk":
                guard var upload = state.upload, upload.id == id else { return refuse("No matching upload") }
                state.chunks += 1
                if let stallsAt, state.chunks >= stallsAt { return }
                if let failure, state.chunks == failure.chunk { return refuse(failure.message) }
                let bytes = Data(base64Encoded: frame["data"]?.string ?? "") ?? Data()
                if upload.data.count + bytes.count > upload.size { return refuse("Attachment upload exceeded declared size") }
                upload.data.append(bytes)
                state.upload = upload
                answer(["op": "ack", "id": .string(id), "received": .number(Double(upload.data.count))])
            case "end":
                guard let upload = state.upload, upload.id == id else { return refuse("No matching upload") }
                if upload.data.count < upload.size { return refuse("Attachment upload ended short of declared size") }
                state.upload = nil
                state.stored[upload.name] = upload.data
                answer(["op": "done", "id": .string(id), "attachment": [
                    "id": .string(id), "type": "file", "name": .string(upload.name), "mimeType": .string(upload.mimeType), "path": .string("./attachments/\(upload.name)"),
                ]])
            default:
                refuse("Invalid file frame")
            }
        }
    }

    func close() {
        state.withLock {
            if $0.upload != nil { $0.dropped += 1 }
            $0.upload = nil
            $0.closed = true
        }
    }
}

/// A file of `count` bytes that differ along its length, so a piece out of place would show.
private func temporaryFile(_ count: Int, name: String = "upload.bin") throws -> (url: URL, bytes: Data) {
    let bytes = Data((0..<count).map { UInt8(truncatingIfNeeded: $0 &* 31 &+ $0 / 251) })
    let url = FileManager.default.temporaryDirectory.appending(path: "\(UUID().uuidString)-\(name)")
    try bytes.write(to: url)
    return (url, bytes)
}

struct AttachmentTests {
    @Test func aFileGoesUpInTheMacsPiecesAndComesBackAsItWasStored() async throws {
        let (file, bytes) = try temporaryFile(100_000)
        defer { try? FileManager.default.removeItem(at: file) }
        let mac = FakeFilesChannel()
        let progress = Mutex<[Int]>([])
        let attachment = try await RemoteControl.sendFile(file, size: bytes.count, name: "my:photo.jpg", mimeType: "image/jpeg", id: "u1", over: mac) { received in
            progress.withLock { $0.append(received) }
        }
        #expect(attachment == RemoteAttachment(id: "u1", name: "my_photo.jpg", mimeType: "image/jpeg", path: "./attachments/my_photo.jpg"))
        let expected: [JSONValue] = [
            ["op": "put", "id": "u1", "name": "my:photo.jpg", "mimeType": "image/jpeg", "size": 100_000],
            ["op": "chunk", "id": "u1", "data": .string(bytes[0..<49_152].base64EncodedString())],
            ["op": "chunk", "id": "u1", "data": .string(bytes[49_152..<98_304].base64EncodedString())],
            ["op": "chunk", "id": "u1", "data": .string(bytes[98_304...].base64EncodedString())],
            ["op": "end", "id": "u1"],
        ]
        #expect(mac.sent == expected)
        #expect(progress.withLock { $0 } == [49_152, 98_304, 100_000])
        #expect(mac.stored == ["my_photo.jpg": bytes])
    }

    @Test func anEmptyFileIsPutAndEnded() async throws {
        let (file, _) = try temporaryFile(0)
        defer { try? FileManager.default.removeItem(at: file) }
        let mac = FakeFilesChannel()
        let attachment = try await RemoteControl.sendFile(file, size: 0, name: "empty.txt", mimeType: "text/plain", id: "u1", over: mac)
        #expect(attachment.path == "./attachments/empty.txt")
        #expect(mac.sent.map { $0["op"] } == ["put", "end"])
    }

    @Test func aFileOverTheCapIsRefusedBeforeAnythingIsSent() async throws {
        let file = FileManager.default.temporaryDirectory.appending(path: "\(UUID().uuidString)-big.bin")
        #expect(FileManager.default.createFile(atPath: file.path(), contents: nil))
        defer { try? FileManager.default.removeItem(at: file) }
        let handle = try FileHandle(forWritingTo: file)
        try handle.truncate(atOffset: UInt64(RemoteControl.fileCap) + 1)
        try handle.close()
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(status: 500, body: nil) }
        await #expect(throws: RemoteError(code: "FILE", message: "That file is over 100 MB, the most your Mac takes from here.")) {
            try await fake.client.upload(file, name: "big.bin", mimeType: "application/octet-stream", to: "s1", host: "h1")
        }
        #expect(fake.requests.isEmpty)
    }

    @Test func theMacsErrorPartWayThroughEndsTheUpload() async throws {
        // Larger than the in-flight pipeline window so fail-fast visibly stops before the end of the file.
        let totalChunks = RemoteControl.fileUploadWindow + 8
        let (file, bytes) = try temporaryFile(RemoteControl.fileChunk * totalChunks)
        defer { try? FileManager.default.removeItem(at: file) }
        let mac = FakeFilesChannel(failure: (chunk: 2, message: "ENOSPC: no space left on device, write"))
        await #expect(throws: RemoteError(code: "FILE", message: "Your Mac couldn't save that file: ENOSPC: no space left on device, write")) {
            try await RemoteControl.sendFile(file, size: bytes.count, name: "notes.pdf", mimeType: "application/pdf", id: "u1", over: mac)
        }
        // Pipelining stops on the refusal: the file never finishes, no `end` goes out, and the Mac drops the part.
        let ops = mac.sent.compactMap { $0["op"]?.string }
        #expect(ops.first == "put")
        #expect(!ops.contains("end"))
        #expect(ops.filter { $0 == "chunk" }.count < totalChunks)
        #expect(mac.dropped == 1)
        #expect(mac.stored.isEmpty)
    }

    @Test func uploadsPipelineMultipleChunksWithinTheBoundedWindow() async throws {
        let totalChunks = 24
        let window = 6
        let (file, bytes) = try temporaryFile(RemoteControl.fileChunk * totalChunks - 13)
        defer { try? FileManager.default.removeItem(at: file) }
        let channel = PipelinedFilesChannel()
        let progress = Mutex<[Int]>([])
        let attachment = try await RemoteControl.sendFile(
            file, size: bytes.count, name: "archive.bin", mimeType: "application/octet-stream",
            id: "u-pipe", window: window, over: channel
        ) { received in
            progress.withLock { $0.append(received) }
        }
        #expect(attachment == RemoteAttachment(id: "u-pipe", name: "archive.bin", mimeType: "application/octet-stream", path: "./attachments/archive.bin"))
        #expect(channel.peakInFlight > 1)
        #expect(channel.peakInFlight <= window)
        let reported = progress.withLock { $0 }
        #expect(reported.count == totalChunks)
        #expect(reported.last == bytes.count)
        #expect(zip(reported, reported.dropFirst()).allSatisfy { $0 < $1 })
        #expect(channel.stored == ["archive.bin": bytes])
    }

    @Test(arguments: [
        ("An upload is already in progress", "Your Mac is still taking another file for this chat. Try again in a moment."),
        ("File exceeds Remote Control attachment cap", "That file is over 100 MB, the most your Mac takes from here."),
        ("Attachment upload ended short of declared size", "The file didn't arrive whole. Try again."),
    ])
    func theMacsRefusalsReadAsSomethingToDo(refusal: String, words: String) async throws {
        let (file, bytes) = try temporaryFile(10)
        defer { try? FileManager.default.removeItem(at: file) }
        let mac = FakeFilesChannel(failure: (chunk: 1, message: refusal))
        await #expect(throws: RemoteError(code: "FILE", message: words)) {
            try await RemoteControl.sendFile(file, size: bytes.count, name: "a.txt", mimeType: "text/plain", over: mac)
        }
    }

    @Test func aChatTheMacNoLongerHasSaysSo() async throws {
        let (file, bytes) = try temporaryFile(10)
        defer { try? FileManager.default.removeItem(at: file) }
        let mac = FakeFilesChannel(opening: #"{"op":"error","message":"Session not found: s1"}"#)
        await #expect(throws: RemoteError(code: "NOT_FOUND", message: "That chat isn't on your Mac anymore.")) {
            try await RemoteControl.sendFile(file, size: bytes.count, name: "a.txt", mimeType: "text/plain", over: mac)
        }
        #expect(mac.sent.isEmpty)
    }

    @Test func cancellingClosesTheStreamSoTheMacDropsThePart() async throws {
        let (file, bytes) = try temporaryFile(120_000)
        defer { try? FileManager.default.removeItem(at: file) }
        let mac = FakeFilesChannel(stallsAt: 2)
        let upload = Task { try await RemoteControl.sendFile(file, size: bytes.count, name: "clip.mov", mimeType: "video/quicktime", id: "u1", over: mac) }
        while mac.sent.count < 3 { try await Task.sleep(for: .milliseconds(2)) }
        upload.cancel()
        await #expect(throws: CancellationError.self) { try await upload.value }
        #expect(mac.isClosed)
        #expect(mac.dropped == 1)
        #expect(mac.stored.isEmpty)
    }

    /// The desktop composer's pair (apps/agent-extension/src/chat/composer/send.ts `entriesToSend`), with the attachment
    /// as its upload answered it.
    @Test func aMessageWithAttachmentsGoesAsTheDesktopsPair() throws {
        let menu = RemoteAttachment(id: "a1", name: "menu.pdf", mimeType: "application/pdf", path: "./attachments/menu.pdf")
        let at = Date(timeIntervalSince1970: 1_767_225_600)
        let envelope = RemoteChatCommand.prompt("What's vegetarian on this menu?", attachments: [menu]).envelope(id: "c1", at: at)
        #expect(envelope == json("""
        {"op":"command","protocolVersion":1,"commandId":"c1","command":{"type":"prompt","message":[
          {"role":"user-message-metadata","attachments":[{"id":"a1","type":"file","name":"menu.pdf","mimeType":"application/pdf","path":"./attachments/menu.pdf"}],"timestamp":1767225599999},
          {"role":"user","content":[{"type":"text","text":"What's vegetarian on this menu?"}],"timestamp":1767225600000}]}}
        """))
        for command in [RemoteChatCommand.steer("Use this one"), .queue("Use this one")] {
            let message = command.attaching([menu]).envelope(id: "c2", at: at)["command"]?["message"]
            #expect(message?[0]?["role"] == "user-message-metadata")
            #expect(message?[0]?["attachments"] == [menu.json])
            #expect(message?[1]?["content"] == [["type": "text", "text": "Use this one"]])
        }
        // Without attachments a message is the one object it always was.
        #expect(RemoteChatCommand.prompt("Hello").envelope(id: "c3", at: at)["command"]?["message"]
            == ["role": "user", "content": [["type": "text", "text": "Hello"]], "timestamp": 1_767_225_600_000])
        #expect(RemoteChatCommand.interrupt.attaching([menu]) == .interrupt)
    }

    @Test func anEmptyChatIsStartedWithTheNewChatsChoices() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in .init(body: ["result": ["id": request.body["id"] ?? nil, "status": "idle"]]) }
        let session = try await fake.client.create(host: "h1", projectID: "p1", model: RemoteModelSelection(provider: "claude-code", modelId: "opus", thinkingLevel: "high"),
                                                   permissionMode: .readOnly)
        #expect(fake.requests.last?.path.hasSuffix("/trpc/sessions.create") == true)
        #expect(fake.requests.last?.body == [
            "id": .string(session.id), "incognito": false, "ephemeral": false, "projectId": "p1", "permissionMode": "read-only",
            "model": ["provider": "claude-code", "modelId": "opus", "thinkingLevel": "high", "fastMode": false],
            "runtimeConfig": ["strictModelSelection": true],
        ])
        #expect(session.id.wholeMatch(of: /r_[A-Za-z0-9_-]{19}/) != nil)
    }

    @Test func anEmptyChatWhoseAnswerWasLostIsFoundNotMadeTwice() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            request.path.hasSuffix("/sessions.create")
                ? .init(status: 504, body: ["code": "HOST_RPC_TIMEOUT", "error": "Timed out"])
                : .init(body: ["result": ["id": request.body["sessionId"] ?? nil, "status": "idle"]])
        }
        let session = try await fake.client.create(host: "h1")
        #expect(fake.requests.map { $0.path.split(separator: "/").last } == ["sessions.create", "sessions.get"])
        #expect(fake.requests[0].body["id"] == .string(session.id))
    }

    @Test func aSentMessageShowsItsFilesBeforeAndAfterTheMacEchoesIt() {
        let photo = RemoteAttachment(id: "a1", name: "IMG_0042.jpg", mimeType: "image/jpeg", path: "")
        var transcript = RemoteTranscript()
        transcript.appendLocalPrompt("", attachments: [photo])
        #expect(transcript.items().map(\.attachments) == [[photo]])

        // The chat socket stores the files on the user message itself (routes/agent-chat.ts `oneMessage`).
        transcript.apply(.event(runID: "r1", seq: 1, event: json("""
        {"type":"message_end","message":{"role":"user","content":[{"type":"text","text":""}],"timestamp":2000,
          "attachments":[{"id":"a1","type":"file","name":"IMG_0042.jpg","mimeType":"image/jpeg","path":"./attachments/IMG_0042.jpg"}]}}
        """)))
        let items = transcript.items()
        #expect(items.count == 1)
        #expect(items[0].attachments == [RemoteAttachment(id: "a1", name: "IMG_0042.jpg", mimeType: "image/jpeg", path: "./attachments/IMG_0042.jpg")])
    }

    @Test func aMessageFromTheDesktopsComposerTakesTheFilesOfTheEntryBeforeIt() throws {
        let history = try [
            #"{"role":"user-message-metadata","timestamp":999,"attachments":[{"id":"t1","type":"tab","name":"Aux","url":"https://getaux.co"},{"id":"a1","type":"file","name":"notes.md","mimeType":"text/markdown","path":"./attachments/notes.md"}]}"#,
            #"{"role":"user","content":"Summarize these","timestamp":1000}"#,
            #"{"role":"assistant","content":[{"type":"text","text":"Here you go."}],"timestamp":2000}"#,
            #"{"role":"user","content":"Thanks","timestamp":3000}"#,
        ].map { try #require(RemoteMessage(json: json($0))) }
        var transcript = RemoteTranscript()
        transcript.load(history, running: false)
        let users = transcript.items().filter { $0.role == .user }
        #expect(users.map(\.text) == ["Summarize these", "Thanks"])
        #expect(users.map { $0.attachments.map(\.name) } == [["notes.md"], []])
    }

    @Test func questionMetadataTravelsOnTheChunkedFileReceipt() async throws {
        let file = try temporaryFile(RemoteControl.fileChunk * 2 + 7)
        defer { try? FileManager.default.removeItem(at: file.url) }
        let channel = FakeFilesChannel()
        let id = UUID().uuidString
        let digest = String(repeating: "a", count: 64)
        let scope = RemoteControl.QuestionEvidenceScope(toolCallID: "tool", suspensionID: "pending")
        let receipt = try await RemoteControl.sendFile(file.url, size: file.bytes.count, name: "evidence.log",
                                                       mimeType: "text/plain", id: id, sha256: digest,
                                                       question: scope, over: channel)
        let put = try #require(channel.sent.first)
        #expect(put["id"]?.string == id)
        #expect(put["sha256"]?.string == digest)
        #expect(put["question"]?["toolCallId"]?.string == "tool")
        #expect(put["question"]?["suspensionId"]?.string == "pending")
        #expect(channel.sent.filter { $0["op"]?.string == "chunk" }.count == 3)
        #expect(channel.stored["evidence.log"] == file.bytes)

        let response = RemoteSuspensionResponse.answersWithEvidence([
            .init(header: "Evidence", answer: "custom: Review this log", attachments: [receipt]),
            .init(header: "Other", answer: "Continue"),
        ])
        let answers = try #require(response.json["answers"]?.array)
        #expect(answers[0]["attachments"]?.array?.first?["type"]?.string == "file")
        #expect(answers[0]["attachments"]?.array?.first?["path"]?.string == "./attachments/evidence.log")
        #expect(answers[1]["attachments"] == nil)
    }

}

/// Files transport that delays chunk ACKs in FIFO wire order so pipelined chunks visibly overlap while measuring peak in-flight depth.
private final class PipelinedFilesChannel: RemoteSocketTransport {
    private struct State {
        var inbox: [(readyAt: ContinuousClock.Instant, frame: String, isChunkAck: Bool)] = [(.now, #"{"op":"ready"}"#, false)]
        var upload: (id: String, name: String, mimeType: String, size: Int, data: Data)?
        var stored: [String: Data] = [:]
        var inFlight = 0
        var peakInFlight = 0
        var closed = false
    }

    private let state = Mutex(State())
    var stored: [String: Data] { state.withLock { $0.stored } }
    var peakInFlight: Int { state.withLock { $0.peakInFlight } }

    func receive() async throws -> String {
        while true {
            let next: String? = try state.withLock {
                if $0.closed { throw URLError(.networkConnectionLost) }
                guard let head = $0.inbox.first, ContinuousClock.now >= head.readyAt else { return nil }
                $0.inbox.removeFirst()
                if head.isChunkAck { $0.inFlight = max(0, $0.inFlight - 1) }
                return head.frame
            }
            if let next { return next }
            try await Task.sleep(for: .milliseconds(2))
        }
    }

    func send(_ text: String) async throws {
        let frame = json(text)
        try state.withLock { state in
            if state.closed { throw URLError(.networkConnectionLost) }
            let id = frame["id"]?.string ?? ""
            func push(_ reply: JSONValue, delay: Duration = .zero, isChunkAck: Bool = false) {
                let encoded = String(decoding: try! JSONEncoder().encode(reply), as: UTF8.self)
                state.inbox.append((ContinuousClock.now + delay, encoded, isChunkAck))
            }
            switch frame["op"]?.string {
            case "put":
                guard let name = frame["name"]?.string, let mimeType = frame["mimeType"]?.string,
                      let size = frame["size"]?.int else { throw URLError(.badServerResponse) }
                state.upload = (id, name, mimeType, size, Data())
                push(["op": "ack", "id": .string(id), "received": 0])
            case "chunk":
                guard var upload = state.upload, upload.id == id else { throw URLError(.badServerResponse) }
                let bytes = Data(base64Encoded: frame["data"]?.string ?? "") ?? Data()
                upload.data.append(bytes)
                let received = upload.data.count
                state.upload = upload
                state.inFlight += 1
                state.peakInFlight = max(state.peakInFlight, state.inFlight)
                push(["op": "ack", "id": .string(id), "received": .number(Double(received))], delay: .milliseconds(8), isChunkAck: true)
            case "end":
                guard let upload = state.upload, upload.id == id, upload.data.count == upload.size else {
                    throw URLError(.badServerResponse)
                }
                state.upload = nil
                state.stored[upload.name] = upload.data
                push(["op": "done", "id": .string(id), "attachment": [
                    "id": .string(id), "type": "file", "name": .string(upload.name),
                    "mimeType": .string(upload.mimeType), "path": .string("./attachments/\(upload.name)"),
                ]])
            default:
                throw URLError(.badServerResponse)
            }
        }
    }

    func close() { state.withLock { $0.closed = true } }
}
