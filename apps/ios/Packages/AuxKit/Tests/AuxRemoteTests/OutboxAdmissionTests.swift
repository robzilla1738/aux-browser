import Foundation
import Testing
@testable import AuxRemote

struct OutboxAdmissionTests {
    @Test func admissionSharesTheLiveReaderAndDoesNotConsumeReplyEvents() async throws {
        let transport = FakeSocket([#"{"op":"ready"}"#], afterFirstSend: [
            #"{"op":"event","runId":"run","seq":1,"event":{"type":"agent_start"}}"#,
            #"{"op":"ack","commandId":"different"}"#,
            #"{"op":"ack","commandId":"followup"}"#,
            #"{"op":"event","runId":"run","seq":2,"event":{"type":"agent_end"}}"#,
        ])
        let socket = RemoteChatSocket(transport: transport)
        let reader = Task {
            var frames: [RemoteChatFrame] = []
            for try await frame in socket.frames {
                frames.append(frame)
                if frames.count == 4 { break }
            }
            return frames
        }
        try await socket.admitLivePrompt("Continue", attachments: [], id: "followup", at: .now, worktreeCommandID: "worktree-setup:followup") {}
        let frames = try await reader.value
        #expect(frames == [
            .ready(running: false),
            .event(runID: "run", seq: 1, event: ["type": "agent_start"]),
            .ack(commandID: "different", duplicate: false),
            .event(runID: "run", seq: 2, event: ["type": "agent_end"]),
        ])
        #expect(transport.sent.count == 1)
        #expect(transport.sent.first?["commandId"] == "followup")
        #expect(transport.sent.first?["worktreeCommandId"] == "worktree-setup:followup")
    }

    @Test func checkoutProofPreservesLegacyReceiptPayload() async throws {
        let at = Date.now
        let transport = FakeSocket([#"{"op":"ready"}"#], afterFirstSend: [#"{"op":"ack","commandId":"first","duplicate":true}"#])
        try await RemoteChatSocket(transport: transport).admitPrompt("First", attachments: [], id: "first", at: at,
                                                                   worktreeCommandID: "worktree-setup:first") {}
        let legacy = RemoteChatCommand.prompt("First").envelope(id: "first", at: at)
        #expect(legacy["worktreeCommandId"] == nil)
        #expect(transport.sent.first?["worktreeCommandId"] == "worktree-setup:first")
        #expect(transport.sent.first?["command"] == legacy["command"])
    }

    @Test func retriesWithTheSamePromptPayloadUntilTheMatchingReceipt() async throws {
        let at = Date(timeIntervalSince1970: 1_766_052_705.432)
        let file = RemoteAttachment(id: "file-one", name: "notes.md", mimeType: "text/markdown", path: "./attachments/notes.md")
        let beforeSend = Counter()
        let interrupted = FakeSocket([#"{"op":"ready"}"#])
        await #expect(throws: URLError.self) {
            try await RemoteChatSocket(transport: interrupted).admitPrompt("Check this", attachments: [file], id: "queued", at: at) {
                _ = beforeSend.next("send")
            }
        }

        let reconnected = FakeSocket([
            #"{"op":"ready"}"#,
            #"{"op":"ack","commandId":"another"}"#,
            #"{"op":"event","runId":"turn","seq":1,"event":{"type":"agent_start"}}"#,
            #"{"op":"ack","commandId":"queued","duplicate":true}"#,
        ])
        try await RemoteChatSocket(transport: reconnected).admitPrompt("Check this", attachments: [file], id: "queued", at: at) {
            _ = beforeSend.next("send")
        }
        #expect(interrupted.sent.count == 1)
        #expect(reconnected.sent == interrupted.sent)
        #expect(reconnected.sent.first?["commandId"] == "queued")
        #expect(reconnected.sent.first?["command"]?["type"] == "prompt")
        #expect(beforeSend.next("send") == 3)
    }

    @Test func rejectsTheMatchingRefusalAndKeepsItsMessage() async {
        let transport = FakeSocket([
            #"{"op":"ready"}"#,
            #"{"op":"error","commandId":"another","message":"Ignore"}"#,
            #"{"op":"error","commandId":"queued","message":"This chat is archived"}"#,
        ])
        await #expect(throws: RemoteError(code: "PROMPT_REFUSED", message: "This chat is archived")) {
            try await RemoteChatSocket(transport: transport).admitPrompt("Try again", attachments: [], id: "queued", at: .now) {}
        }
    }

    /// Opening an `errored` chat, the Mac says its last run stopped (an `error` without a command id) right after `ready`,
    /// then takes the prompt. That notice is about the chat, not a refusal of this prompt.
    @Test func theStoppedRunNoticeIsNotARefusalOfThePrompt() async throws {
        let transport = FakeSocket([#"{"op":"ready","running":false}"#], afterFirstSend: [
            #"{"op":"error","protocolVersion":1,"message":"This task stopped before completing."}"#,
            #"{"op":"ack","commandId":"queued"}"#,
        ])
        try await RemoteChatSocket(transport: transport).admitPrompt("Try again", attachments: [], id: "queued", at: .now) {}
        #expect(transport.sent.first?["commandId"] == "queued")
    }

    /// Before `ready` nothing was sent: an error there is the Mac not opening the chat at all.
    @Test func aChatTheMacCantOpenFailsBeforeAnythingIsSent() async {
        let transport = FakeSocket([#"{"op":"error","protocolVersion":1,"message":"Session not found: s1"}"#])
        await #expect(throws: RemoteError(code: "PROMPT_REFUSED", message: "Session not found: s1")) {
            try await RemoteChatSocket(transport: transport).admitPrompt("Try again", attachments: [], id: "queued", at: .now) {}
        }
        #expect(transport.sent.isEmpty)
        #expect(RemoteChatFrame(text: #"{"op":"error","message":"Session not found: s1"}"#)?.isChatGone == true)
        #expect(RemoteChatFrame(text: #"{"op":"error","commandId":"c","message":"Session not found: s1"}"#)?.isChatGone == false)
    }

    @Test func doesNotSendIfSavingTheAttemptFailed() async {
        let transport = FakeSocket([#"{"op":"ready"}"#])
        await #expect(throws: CocoaError.self) {
            try await RemoteChatSocket(transport: transport).admitPrompt("Try again", attachments: [], id: "queued", at: .now) {
                throw CocoaError(.fileWriteOutOfSpace)
            }
        }
        #expect(transport.sent.isEmpty)
    }
}

extension OutboxAdmissionTests {
    @Test func missingUploadReceiptCanBeRecoveredWithoutResendingFileBytes() async throws {
        let file = FileManager.default.temporaryDirectory.appending(path: "\(UUID().uuidString).md")
        defer { try? FileManager.default.removeItem(at: file) }
        try Data("notes".utf8).write(to: file)
        let id = "ba3ddaa1-97ef-4779-a565-20918fddffd0"
        let digest = "abde7169523bceb3bfaaa92610bed164fedd6e0583fa8c67bb7c5378b1a23e12"
        let transport = FakeSocket([
            #"{"op":"ready"}"#,
            #"{"op":"done","id":"ba3ddaa1-97ef-4779-a565-20918fddffd0","attachment":{"id":"ba3ddaa1-97ef-4779-a565-20918fddffd0","name":"notes.md","path":"./attachments/stored.md"}}"#,
        ])
        let stored = try await RemoteControl.sendFile(file, size: 5, name: "notes.md", mimeType: "text/markdown",
                                                     id: id, sha256: digest, over: transport) { _ in
            Issue.record("No file bytes should be sent after the Mac returns a receipt")
        }
        #expect(stored.id == id)
        #expect(stored.path == "./attachments/stored.md")
        #expect(transport.sent.count == 1)
        #expect(transport.sent.first?["sha256"]?.string == digest)
    }
}
