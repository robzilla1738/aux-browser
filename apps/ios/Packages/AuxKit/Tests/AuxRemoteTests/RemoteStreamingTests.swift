import Foundation
import Synchronization
import Testing
@testable import AuxRemote

@Suite("Streaming, sequence-gap recovery, context usage, swarm storage, and Verify-on-Stop")
struct RemoteStreamingTests {
    private func event(_ seq: Int, _ body: String, run: String = "r1") -> RemoteChatFrame {
        .event(runID: run, seq: seq, event: json(body))
    }

    @Test func commandOutputFrameParsesAndStreamsAppendAndReplace() throws {
        let replaceFrame = try #require(RemoteChatFrame(text: """
            {"op":"commandOutput","protocolVersion":1,"sessionId":"s1","toolCallId":"bash-1","mode":"replace","data":"line 1\\n","totalBytes":7,"truncated":false}
            """))
        guard case .commandOutput(let first) = replaceFrame else {
            Issue.record("Expected commandOutput frame")
            return
        }
        #expect(first.sessionID == "s1")
        #expect(first.toolCallID == "bash-1")
        #expect(first.mode == .replace)
        #expect(first.data == "line 1\n")
        #expect(first.totalBytes == 7)
        #expect(!first.truncated)

        var transcript = RemoteTranscript()
        transcript.apply(event(1, #"{"type":"agent_start"}"#))
        transcript.apply(event(2, #"{"type":"message_end","message":{"role":"assistant","content":[{"type":"toolCall","id":"bash-1","name":"bash","arguments":{"command":"swift test"}}],"timestamp":1000}}"#))
        transcript.apply(event(3, #"{"type":"tool_execution_start","toolCallId":"bash-1","toolName":"bash"}"#))
        #expect(transcript.apply(replaceFrame) == .changed)

        let appendFrame = try #require(RemoteChatFrame(text: """
            {"op":"commandOutput","protocolVersion":1,"sessionId":"s1","toolCallId":"bash-1","mode":"append","data":"line 2\\n","totalBytes":14,"truncated":false}
            """))
        #expect(transcript.apply(appendFrame) == .changed)

        let step = try #require(transcript.items().last?.steps.first)
        #expect(step.id == "bash-1")
        #expect(step.state == .running)
        #expect(step.output == "line 1\nline 2\n")
        #expect(step.outputTotalBytes == 14)
        #expect(!step.outputTruncated)
        #expect(!step.outputDeferred)
    }

    @Test func nonSubagentToolExecutionUpdateStreamsOutputDeltaAndDeferredFlag() throws {
        var transcript = RemoteTranscript()
        transcript.apply(event(1, #"{"type":"agent_start"}"#))
        transcript.apply(event(2, #"{"type":"message_end","message":{"role":"assistant","content":[{"type":"toolCall","id":"cli_42","name":"command_execution","arguments":{"command":"cargo test"}}],"timestamp":1000}}"#))
        transcript.apply(event(3, #"{"type":"tool_execution_start","toolCallId":"cli_42","toolName":"command_execution"}"#))
        #expect(transcript.apply(event(4, #"{"type":"tool_execution_update","toolCallId":"cli_42","toolName":"command_execution","partialResult":{"content":[],"details":{"outputDelta":"running 4 tests\n"}}}"#)) == .changed)
        #expect(transcript.apply(event(5, #"{"type":"tool_execution_update","toolCallId":"cli_42","toolName":"command_execution","partialResult":{"content":[],"details":{"outputDelta":"test a ... ok\n"}}}"#)) == .changed)
        #expect(transcript.apply(event(6, #"{"type":"tool_execution_update","toolCallId":"cli_42","toolName":"command_execution","partialResult":{"content":[],"details":{"outputDeferred":true,"totalBytes":8192,"truncated":true}}}"#)) == .changed)

        let step = try #require(transcript.items().last?.steps.first)
        #expect(step.output == "running 4 tests\ntest a ... ok\n")
        #expect(step.outputDeferred)
        #expect(step.outputTruncated)
        #expect(step.outputTotalBytes == 8192)
    }

    @Test func subscribeAndUnsubscribeOutputEnvelopesMatchDaemonAndAbsorbOlderMacErrors() async throws {
        let subEnvelope = RemoteChatCommand.subscribeOutput(toolCallID: "bash-9").envelope(id: "c1")
        #expect(subEnvelope["op"]?.string == "command")
        #expect(subEnvelope["protocolVersion"]?.int == 1)
        #expect(subEnvelope["command"]?["type"]?.string == "subscribe_output")
        #expect(subEnvelope["command"]?["toolCallId"]?.string == "bash-9")

        let unsubOne = RemoteChatCommand.unsubscribeOutput(toolCallID: "bash-9").envelope(id: "c2")
        #expect(unsubOne["command"]?["type"]?.string == "unsubscribe_output")
        #expect(unsubOne["command"]?["toolCallId"]?.string == "bash-9")

        let unsubAll = RemoteChatCommand.unsubscribeOutput(toolCallID: nil).envelope(id: "c3")
        #expect(unsubAll["command"]?["type"]?.string == "unsubscribe_output")
        #expect(unsubAll["command"]?["toolCallId"] == nil)

        // Verify older Mac "Unknown command: subscribe_output" error is absorbed and never yields to transcript.
        final class ScriptedTransport: RemoteSocketTransport {
            private struct State: Sendable {
                var incoming: [String] = []
                var waiters: [CheckedContinuation<String, any Error>] = []
                var sent: [String] = []
                var closed = false
            }

            private let state = Mutex(State())
            var sentCount: Int { state.withLock { $0.sent.count } }

            func push(_ text: String) {
                let waiter: CheckedContinuation<String, any Error>? = state.withLock { state in
                    if !state.waiters.isEmpty { return state.waiters.removeFirst() }
                    state.incoming.append(text)
                    return nil
                }
                waiter?.resume(returning: text)
            }

            func finish() {
                let remaining = state.withLock { state -> [CheckedContinuation<String, any Error>] in
                    state.closed = true
                    let list = state.waiters
                    state.waiters.removeAll()
                    return list
                }
                for waiter in remaining { waiter.resume(throwing: CancellationError()) }
            }

            func receive() async throws -> String {
                try await withCheckedThrowingContinuation { continuation in
                    let immediate: Result<String, any Error>? = state.withLock { state in
                        if !state.incoming.isEmpty { return .success(state.incoming.removeFirst()) }
                        if state.closed { return .failure(CancellationError()) }
                        state.waiters.append(continuation)
                        return nil
                    }
                    if let immediate { continuation.resume(with: immediate) }
                }
            }

            func send(_ text: String) async throws {
                state.withLock { $0.sent.append(text) }
                if let parsed = try? RemoteJSON.decoder.decode(JSONValue.self, from: Data(text.utf8)),
                   let cmdID = parsed["commandId"]?.string {
                    push(#"{"op":"error","protocolVersion":1,"commandId":"\#(cmdID)","message":"Unknown command: subscribe_output"}"#)
                }
            }

            func close() { finish() }
        }

        let transport = ScriptedTransport()
        let socket = RemoteChatSocket(transport: transport)
        let collected = Task { () -> [RemoteChatFrame] in
            var frames: [RemoteChatFrame] = []
            do {
                for try await frame in socket.frames { frames.append(frame) }
            } catch {}
            return frames
        }
        transport.push(#"{"op":"ready","protocolVersion":1,"running":true}"#)
        await socket.subscribeOutput("bash-old")
        try? await Task.sleep(for: .milliseconds(30))
        await socket.subscribeOutput("bash-old-2")
        try? await Task.sleep(for: .milliseconds(20))
        transport.finish()
        let frames = await collected.value
        #expect(frames == [.ready(running: true)])
        #expect(transport.sentCount == 1)
    }

    @Test func forwardSequenceGapTriggersResyncWithoutAdvancingCursorOrDroppingFrames() throws {
        var transcript = RemoteTranscript()
        #expect(transcript.apply(event(1, #"{"type":"agent_start"}"#)) == .changed)
        #expect(transcript.apply(event(2, #"{"type":"message_start","message":{"role":"assistant","content":[],"timestamp":2000}}"#)) == .changed)
        #expect(transcript.apply(event(3, #"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"Hello"}}"#)) == .changed)
        #expect(transcript.cursor == RemoteTranscript.Cursor(runID: "r1", seq: 3))

        // Frame 4 is dropped; frame 5 arrives out of sequence.
        let before = transcript
        let outcome = transcript.apply(event(5, #"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"!"}}"#))
        #expect(outcome == .resyncNeeded)
        #expect(transcript.cursor == RemoteTranscript.Cursor(runID: "r1", seq: 3))
        #expect(transcript.items() == before.items())

        // After reconnect replays frame 4 and 5 in order, transcript resumes cleanly with zero lost text.
        #expect(transcript.apply(event(4, #"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":" world"}}"#)) == .changed)
        #expect(transcript.apply(event(5, #"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"!"}}"#)) == .changed)
        #expect(transcript.cursor == RemoteTranscript.Cursor(runID: "r1", seq: 5))
        #expect(transcript.items().last?.text == "Hello world!")

        // A new run arriving past seq 1 also triggers resync without corrupting cursor.
        #expect(transcript.apply(event(3, #"{"type":"message_start","message":{"role":"assistant","content":[],"timestamp":3000}}"#, run: "r2")) == .resyncNeeded)
        #expect(transcript.cursor == RemoteTranscript.Cursor(runID: "r1", seq: 5))
    }

    @Test func contextUsageParsesCategoriesCacheRateLimitsAndSchemas() throws {
        let nowMs = 1_795_000_000_000.0
        let expiresMs = nowMs + 180_000.0
        let payload = json("""
            {
              "sessionId": "s1",
              "provider": "anthropic",
              "modelId": "claude-sonnet-4-6",
              "totalUsed": 42000,
              "contextWindow": 200000,
              "windowSource": "catalog",
              "autoCompactThreshold": 160000,
              "estimated": true,
              "measurement": {"tokens": 45120, "source": "api", "timestamp": \(Int(nowMs))},
              "schemaSource": "last-request",
              "schemas": [
                {"name": "read_file", "tokens": 420},
                {"name": "mcp__github__list_prs", "tokens": 980, "server": "github"}
              ],
              "categories": [
                {"id": "baseline", "label": "Base prompt & core tools", "tokens": 8000, "share": 0.19},
                {"id": "files", "label": "Files & reads", "tokens": 22000, "share": 0.52},
                {"id": "mcp", "label": "MCP tools", "tokens": 12000, "share": 0.29},
                {"id": "media", "label": "Images & media", "tokens": 0, "share": 0}
              ],
              "topItems": [
                {"category": "files", "label": "read_file: AgentStore.swift", "tokens": 14000}
              ],
              "cache": {
                "lastCacheRead": 36000,
                "lastCacheWrite": 4000,
                "ttlMs": 300000,
                "expiresAt": \(Int(expiresMs)),
                "routeBehavior": "anthropic-ephemeral",
                "warmEligible": true,
                "preExpiryCompactDue": false
              },
              "rateLimits": {
                "requestsRemaining": 42,
                "requestsLimit": 50,
                "requestsResetAt": \(Int(expiresMs)),
                "tokensRemaining": 120000,
                "tokensLimit": 400000,
                "tokensResetAt": \(Int(expiresMs)),
                "updatedAt": \(Int(nowMs))
              },
              "capturedAt": \(Int(nowMs))
            }
            """)

        let usage = try #require(RemoteContextUsage(json: payload))
        #expect(usage.sessionID == "s1")
        #expect(usage.displayUsedTokens == 45_120)
        #expect(usage.contextWindow == 200_000)
        #expect(usage.nonEmptyCategories.map(\.id) == ["files", "mcp", "baseline"])
        #expect(usage.schemas.count == 2)
        #expect(usage.totalSchemaTokens == 1_400)
        #expect(usage.cache?.hitRate == 0.9)
        let now = Date(timeIntervalSince1970: nowMs / 1000)
        #expect(usage.cache?.isWarm(at: now) == true)
        #expect(Int((usage.cache?.remainingSeconds(at: now) ?? 0).rounded()) == 180)
        #expect(usage.rateLimits?.requestsRemaining == 42)
        #expect(usage.rateLimits?.requestsLimit == 50)
        #expect(usage.rateLimits?.tokensRemaining == 120_000)
        #expect(RemoteControl.queries.contains("sessions.contextUsage"))
    }

    @Test func swarmDetailParsesStoragePressureWarning() throws {
        let payload = json("""
            {
              "storagePressure": {"availableGB": 3.4, "area": "project"},
              "swarm": {"swarmId": "sw1", "coordinatorId": "s1", "title": "Launch", "cwd": "/repo", "status": "working", "counts": {"working": 2, "waiting": 0, "stopped": 0, "killed": 0, "total": 2}},
              "members": [],
              "channels": []
            }
            """)
        let detail = try #require(SwarmDetail(json: payload))
        let pressure = try #require(detail.storagePressure)
        #expect(pressure.area == .project)
        #expect(pressure.availableGB == 3.4)
        #expect(pressure.headline == "3.4 GB free on the project disk.")

        let tiny = SwarmStoragePressure(availableGB: 0.04, area: .aux)
        #expect(tiny.headline == "Less than 100 MB free on the Aux disk.")
    }

    @Test func verifyOnStopReadsNestedEffectiveAutoDetectAndRunOnReadOnly() {
        // Exact wire shape returned by Mac `sessions.getVerifyOnStop` (`formatVerifyOnStopReply`):
        // top-level has flat `enabled`, `source`, `commands`, `detectedCommands`, `timeoutMs`,
        // while `autoDetect` and `runOnReadOnly` live inside `effective`.
        let payload = json("""
            {
              "enabled": true,
              "source": "chat",
              "commands": ["swift test"],
              "detectedCommands": ["swift test", "xcodebuild test"],
              "timeoutMs": 90000,
              "effective": {
                "enabled": true,
                "commands": ["swift test"],
                "autoDetect": false,
                "timeoutMs": 90000,
                "runOnReadOnly": true
              },
              "chat": {
                "enabled": true,
                "commands": ["swift test"],
                "autoDetect": false,
                "timeoutMs": 90000,
                "runOnReadOnly": true
              }
            }
            """)
        let config = RemoteVerifyOnStopConfig(json: payload)
        #expect(config.enabled)
        #expect(config.source == "chat")
        #expect(config.commands == ["swift test"])
        #expect(config.detectedCommands == ["swift test", "xcodebuild test"])
        #expect(!config.autoDetect)
        #expect(config.timeoutMs == 90_000)
        #expect(config.runOnReadOnly)
        #expect(config.hasChatOverride)
        #expect(RemoteVerifyOnStopConfig.clampedTimeout(100) == 5_000)
        #expect(RemoteVerifyOnStopConfig.clampedTimeout(2_000_000) == 900_000)
        #expect(RemoteVerifyOnStopConfig.sanitizedCommands(["  swift test ", "", "  ", "npm test"]) == ["swift test", "npm test"])
    }

    @Test func olderMacSnapshotWithoutCheckpointResetsCursorToAvoidResyncLoop() throws {
        var transcript = RemoteTranscript()
        let start = json(#"{"type":"agent_start"}"#)
        #expect(transcript.apply(.event(runID: "r1", seq: 1, event: start)) == .changed)
        #expect(transcript.cursor == .init(runID: "r1", seq: 1))

        // Older Mac sends snapshot with checkpoint == nil after gap resync.
        let snapshot = try #require(RemoteChatSnapshot(json: ["status": "running", "rows": []]))
        #expect(snapshot.checkpoint == nil)
        #expect(transcript.apply(.snapshot(snapshot)) == .changed)
        #expect(transcript.cursor == nil)
        // Next event on the run must now apply cleanly rather than looping on .resyncNeeded.
        let msg = json(#"{"type":"message_start","message":{"role":"assistant","content":[{"type":"text","text":"Hi"}]}}"#)
        #expect(transcript.apply(.event(runID: "r1", seq: 5, event: msg)) == .changed)
    }
}
