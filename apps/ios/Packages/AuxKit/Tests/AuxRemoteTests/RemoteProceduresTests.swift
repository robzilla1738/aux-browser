import Foundation
import Testing
@testable import AuxRemote

@Suite("Remote Protocols")
struct RemoteProceduresTests {
    @Test("RemoteControl registers all query and repeatable procedures")
    func procedureClassification() {
        let expectedQueries = [
            "canvas.list", "canvas.get", "canvas.versions", "canvas.diff",
            "code.customTools",
            "routines.getTriggers", "routines.getHeartbeat",
            "models.providerCliPoolStatus",
        ]
        for proc in expectedQueries {
            #expect(RemoteControl.queries.contains(proc), "Expected \(proc) in RemoteControl.queries")
            #expect(RemoteControl.isReadCall(proc, input: [:]))
        }

        let expectedRepeatable = [
            "sessions.setMessageControl",
            "code.setCustomToolsTrust",
            "routines.setHeartbeat",
            "models.providerCliRecycleWarm",
        ]
        for proc in expectedRepeatable {
            #expect(RemoteControl.repeatable.contains(proc), "Expected \(proc) in RemoteControl.repeatable")
        }

        // Non-idempotent mutations must never be auto-retried after reaching the Mac.
        for proc in ["canvas.update", "canvas.revert", "swarm.post", "swarm.addMember", "routines.setTriggers", "routines.runHeartbeatNow"] {
            #expect(!RemoteControl.queries.contains(proc))
            #expect(!RemoteControl.repeatable.contains(proc))
        }
    }

    @Test("Canvas models decode summaries, full views, versions, diffs, and live bus events")
    func canvasModelsAndEventBus() {
        let summaryJSON: JSONValue = [
            "id": "revenue-chart",
            "title": "Q4 Revenue Breakdown",
            "kind": "react",
            "language": "tsx",
            "currentVersion": 3,
            "versionCount": 3,
            "sizeBytes": 4120,
            "createdAt": 1_765_000_000_000,
            "updatedAt": 1_765_000_600_000,
        ]
        let summary = RemoteCanvasArtifactSummary(json: summaryJSON)
        #expect(summary?.id == "revenue-chart")
        #expect(summary?.kind == .react)
        #expect(summary?.currentVersion == 3)
        #expect(summary?.sizeBytes == 4120)
        #expect(summary?.updatedAt != nil)

        let artifactJSON: JSONValue = [
            "id": "revenue-chart",
            "sessionId": "s1",
            "title": "Q4 Revenue Breakdown",
            "kind": "html",
            "currentVersion": 3,
            "version": 2,
            "versionCount": 3,
            "content": "<div>Hello</div>",
            "summary": "Added hover tooltips",
            "author": "agent",
            "createdAt": 1_765_000_000_000,
            "updatedAt": 1_765_000_600_000,
        ]
        let artifact = RemoteCanvasArtifact(json: artifactJSON)
        #expect(artifact?.version == 2)
        #expect(artifact?.currentVersion == 3)
        #expect(artifact?.author == .agent)
        #expect(artifact?.content == "<div>Hello</div>")

        let versionsJSON: JSONValue = [
            "artifactId": "revenue-chart",
            "title": "Q4 Revenue Breakdown",
            "kind": "html",
            "currentVersion": 2,
            "versions": [
                ["version": 1, "summary": "Initial draft", "author": "agent", "createdAt": 1_765_000_000_000, "sizeBytes": 1200],
                ["version": 2, "summary": "User edits", "author": "user", "createdAt": 1_765_000_300_000, "sizeBytes": 1450],
            ],
        ]
        let versions = RemoteCanvasVersionsResult(json: versionsJSON)
        #expect(versions?.versions.count == 2)
        #expect(versions?.versions[1].author == .user)

        let diffJSON: JSONValue = [
            "artifactId": "revenue-chart",
            "fromVersion": 1,
            "toVersion": 2,
            "diff": "@@ -1,2 +1,3 @@\n-<h1>Old</h1>\n+<h1>New</h1>\n+<p>Sub</p>",
            "linesAdded": 2,
            "linesDeleted": 1,
        ]
        let diff = RemoteCanvasDiff(json: diffJSON)
        #expect(diff?.fromVersion == 1)
        #expect(diff?.toVersion == 2)
        #expect(diff?.linesAdded == 2)
        #expect(diff?.linesDeleted == 1)

        let frame = """
        {"op":"event","name":"session:canvas-updated","data":{"accountId":1,"sessionId":"s1","artifactId":"revenue-chart","title":"Q4 Revenue Breakdown","kind":"svg","version":4,"action":"reverted","updatedAt":1765000900000}}
        """
        let event = RemoteSessionEvent(text: frame)
        guard case .canvasUpdated(let update) = event else {
            Issue.record("Expected .canvasUpdated, got \(String(describing: event))")
            return
        }
        #expect(update.sessionID == "s1")
        #expect(update.artifactID == "revenue-chart")
        #expect(update.kind == .svg)
        #expect(update.version == 4)
        #expect(update.action == .reverted)
    }

    @Test("Message controls enforce mutual exclusivity and match id, ts:, raw timestamp, and role:timestamp")
    func messageControlsAndContextUsage() {
        let usageJSON: JSONValue = [
            "sessionId": "s1",
            "provider": "anthropic",
            "modelId": "claude-opus-4-5",
            "totalUsed": 42_000,
            "contextWindow": 200_000,
            "messageControls": [
                "pinned": ["row-10", "ts:1765000000123"],
                "excluded": ["row-10", "assistant:1765000000999"],
            ],
        ]
        let usage = RemoteContextUsage(json: usageJSON)
        let controls = usage?.messageControls
        #expect(controls?.pinned == ["row-10", "ts:1765000000123"])
        // Pinned wins over excluded when both contain the same key.
        #expect(controls?.excluded == ["assistant:1765000000999"])
        #expect(controls?.isPinned(messageID: "row-10", timestampMs: nil) == true)
        #expect(controls?.isPinned(messageID: nil, timestampMs: 1_765_000_000_123) == true)
        #expect(controls?.isExcluded(messageID: nil, timestampMs: 1_765_000_000_999, role: "assistant") == true)

        let toggled = controls?.applying(key: "row-10", excluded: true)
        #expect(toggled?.pinned.contains("row-10") == false)
        #expect(toggled?.excluded.contains("row-10") == true)

        let resultJSON: JSONValue = [
            "sessionId": "s1",
            "messageKey": "row-10",
            "pinned": false,
            "excluded": true,
            "controls": ["pinned": ["ts:1765000000123"], "excluded": ["row-10"]],
        ]
        let result = RemoteMessageControlResult(json: resultJSON)
        #expect(result?.excluded == true)
        #expect(result?.pinned == false)
        #expect(result?.controls.excluded == ["row-10"])

        // Canonical key must prefer ts:<epochMs> over a JSONL byte-offset messageID so Mac compaction matches.
        #expect(RemoteMessageControls.key(messageID: "420", timestampMs: 1_765_000_000_123) == "ts:1765000000123")
        #expect(RemoteMessageControls.key(messageID: "420", timestampMs: nil) == "420")

        // matchedPinnedKey / matchedExcludedKey return the exact Mac-stored format (role:ts or raw ts) so clearing works.
        let macControls = RemoteMessageControls(
            pinned: ["1765000000111"],
            excluded: ["assistant:1765000000999"]
        )
        #expect(macControls.matchedPinnedKey(messageID: "420", timestampMs: 1_765_000_000_111, role: "user") == "1765000000111")
        #expect(macControls.matchedExcludedKey(messageID: "840", timestampMs: 1_765_000_000_999, role: "assistant") == "assistant:1765000000999")
        let cleared = macControls.applying(key: "assistant:1765000000999", excluded: false)
        #expect(!cleared.isExcluded(messageID: "840", timestampMs: 1_765_000_000_999, role: "assistant"))
    }

    @Test("Swarm post and addMember results decode cleanly")
    func swarmPostAndAddMember() {
        // Mac SwarmHost.postAsUser emits {agent: "you", kind: "message"} — must normalize to .user so iOS renders SwarmYouBubble.
        let macWirePostJSON: JSONValue = [
            "message": [
                "seq": 13,
                "agent": "you",
                "kind": "message",
                "text": "@coordinator check build status",
                "channel": "main",
                "time": "2026-12-14T15:29:00Z",
            ],
            "head": 13,
        ]
        let macWirePost = RemoteSwarmPostResult(json: macWirePostJSON)
        #expect(macWirePost?.head == 13)
        #expect(macWirePost?.message.agent == "you")
        #expect(macWirePost?.message.kind == .user)

        let postJSON: JSONValue = [
            "message": [
                "seq": 14,
                "agent": "you",
                "kind": "user",
                "text": "@verifier check the new endpoint",
                "channel": "main",
                "time": "2026-12-14T15:30:00Z",
            ],
            "head": 14,
        ]
        let post = RemoteSwarmPostResult(json: postJSON)
        #expect(post?.head == 14)
        #expect(post?.message.seq == 14)
        #expect(post?.message.kind == .user)

        let addJSON: JSONValue = [
            "added": ["verifier"],
            "branches": ["verifier": "swarm/verifier-abc1"],
            "workspaces": [
                "verifier": ["mode": "share", "path": "/tmp/wt/verifier", "branch": "swarm/verifier-abc1"],
            ],
            "head": 15,
        ]
        let added = RemoteSwarmAddMemberResult(json: addJSON)
        #expect(added?.added == ["verifier"])
        #expect(added?.branches["verifier"] == "swarm/verifier-abc1")
        #expect(added?.workspaces["verifier"]?.mode == "share")
        #expect(added?.head == 15)
    }

    @Test("Proactive routine triggers and heartbeat config decode & round-trip JSON")
    func routineTriggersAndHeartbeat() {
        let triggersJSON: JSONValue = [
            "routineId": "r1",
            "webhook": ["enabled": true, "secret": "whsec_demo123", "url": "http://127.0.0.1:21520/webhooks/routines/r1"],
            "fileWatch": ["enabled": true, "cwd": "/Users/demo/Code/Aux", "patterns": ["src/**/*.ts", "package.json"], "debounceMs": 2000],
            "gitEvent": ["enabled": true, "cwd": "/Users/demo/Code/Aux", "events": ["commit", "merge"], "pollIntervalMs": 15000],
            "channelDelivery": ["enabled": true, "connectionId": "conn-1", "transportThreadId": "C123", "platform": "slack"],
        ]
        let triggers = RemoteRoutineTriggers(json: triggersJSON)
        #expect(triggers?.routineID == "r1")
        #expect(triggers?.webhook.enabled == true)
        #expect(triggers?.webhook.secret == "whsec_demo123")
        #expect(triggers?.fileWatch?.patterns == ["src/**/*.ts", "package.json"])
        #expect(triggers?.gitEvent?.events == [.commit, .merge])
        #expect(triggers?.channelDelivery?.platform == .slack)
        #expect(triggers?.activeSummary == "Webhook · File watch · Git · Slack")

        let heartbeatJSON: JSONValue = [
            "enabled": true,
            "intervalMs": 1_800_000,
            "activeHours": ["start": "08:00", "end": "20:00"],
            "filePath": "/Users/demo/Code/Aux/HEARTBEAT.md",
            "exists": true,
            "content": "- Check CI on main\n- Summarize failing tests\n",
            "lastRunAt": 1_765_000_000_000,
            "lastStatus": "ok",
            "lastSummary": "HEARTBEAT_OK",
        ]
        let heartbeat = RemoteHeartbeatConfig(json: heartbeatJSON)
        #expect(heartbeat?.enabled == true)
        #expect(heartbeat?.intervalMinutes == 30)
        #expect(heartbeat?.activeHours == .init(start: "08:00", end: "20:00"))
        #expect(heartbeat?.lastStatus == .ok)
        #expect(heartbeat?.lastRunAt != nil)

        let runResult = RemoteHeartbeatRunResult(json: [
            "ran": true,
            "status": "alert",
            "summary": "2 CI checks failed on main",
            "sessionId": "hb-s1",
            "ranAt": 1_765_000_500_000,
        ])
        #expect(runResult.ran == true)
        #expect(runResult.status == .alert)
        #expect(runResult.sessionID == "hb-s1")
    }

    @Test("Custom tools inspection, CLI warm pool, and upstream CLI version updates decode cleanly")
    func customToolsPoolAndUpdates() {
        let customToolsJSON: JSONValue = [
            "cwd": "/Users/demo/Code/Aux",
            "trustStatus": "untrusted",
            "fingerprint": "sha256:abc123",
            "tools": [
                ["name": "deploy_preview", "filePath": "/Users/demo/Code/Aux/.aux/tools/deploy_preview.ts", "source": "aux", "description": "Deploy a preview build", "trusted": false],
                ["name": "global_note", "filePath": "/Users/demo/.config/aux/tools/global_note.mjs", "source": "global", "trusted": true],
            ],
        ]
        let custom = RemoteCustomToolsResult(json: customToolsJSON)
        #expect(custom?.trustStatus == .untrusted)
        #expect(custom?.hasWorkspaceTools == true)
        #expect(custom?.tools.count == 2)
        #expect(custom?.tools[0].source == .aux)
        #expect(custom?.tools[1].source == .global)

        let poolJSON: JSONValue = [
            "processes": [
                [
                    "pid": 42101,
                    "provider": "claude-code",
                    "cliId": "claude",
                    "driver": "claude-stream",
                    "kind": "warm",
                    "sessionId": "s1",
                    "cwd": "/Users/demo/Code/Aux",
                    "model": "claude-opus-4-5",
                    "state": "busy",
                    "startedAt": 1_765_000_000_000,
                    "uptimeMs": 420_000,
                    "rssBytes": 185_000_000,
                    "mcpStatus": "connected",
                ],
                [
                    "pid": 42199,
                    "provider": "opencode-cli",
                    "cliId": "opencode",
                    "driver": "opencode-server",
                    "kind": "opencode-server",
                    "state": "idle",
                    "startedAt": 1_765_000_100_000,
                    "uptimeMs": 95_000,
                    "rssBytes": 112_000_000,
                    "mcpStatus": "bridged",
                ],
            ],
            "summary": ["total": 2, "busy": 1, "idle": 1, "totalRssBytes": 297_000_000],
        ]
        let pool = RemoteCliPoolStatus(json: poolJSON)
        #expect(pool?.processes.count == 2)
        #expect(pool?.processes[0].state == .busy)
        #expect(pool?.processes[0].formattedUptime == "7m")
        #expect(pool?.processes[1].kind == .openCodeServer)
        #expect(pool?.summary.idle == 1)
        #expect(pool?.summary.totalRssBytes == 297_000_000)

        let recycle = RemoteCliRecycleResult(json: ["recycled": 1, "pids": [42199]])
        #expect(recycle.recycled == 1)
        #expect(recycle.pids == [42199])

        // Upstream CLI version check fields on updates.status, including older-Mac omission fallback.
        let newCli = RemoteCliUpdateItem(json: [
            "id": "claude",
            "label": "Claude Code",
            "product": "Claude Code",
            "version": "2.1.42",
            "needsUpdate": false,
            "latestVersion": "2.1.50",
            "latestCheckedAt": 1_765_000_900_000,
            "latestSource": "npm",
            "updateAvailable": true,
            "updateCommand": "npm install -g @anthropic-ai/claude-code@latest",
        ])
        #expect(newCli?.latestVersion == "2.1.50")
        #expect(newCli?.latestSource == "npm")
        #expect(newCli?.updateAvailable == true)
        #expect(newCli?.hasAvailableUpdate == true)
        #expect(newCli?.latestCheckedAt != nil)

        let legacyCli = RemoteCliUpdateItem(json: [
            "id": "codex",
            "label": "Codex",
            "product": "Codex CLI",
            "version": "0.104.0",
            "needsUpdate": true,
        ])
        #expect(legacyCli?.latestVersion == nil)
        #expect(legacyCli?.updateAvailable == false)
        #expect(legacyCli?.hasAvailableUpdate == true)
    }

    @Test("RemoteChatSocket.admitMessage steers when running, prompts when idle, and waits for matching ack or error")
    func chatSocketAdmitMessageAckAndErrors() async throws {
        // Running chat -> sends .steer and completes only after matching .ack.
        let steerTransport = FakeSocket(
            [#"{"op":"ready","running":true}"#],
            afterFirstSend: [
                #"{"op":"ack","commandId":"other-id","duplicate":false}"#,
                #"{"op":"ack","commandId":"cmd-steer-1","duplicate":false}"#,
            ]
        )
        let steerSocket = RemoteChatSocket(transport: steerTransport)
        try await steerSocket.admitMessage("Focus on tests", steerWhenRunning: true, id: "cmd-steer-1")
        #expect(steerTransport.sent.count == 1)
        #expect(steerTransport.sent[0]["op"]?.string == "command")
        #expect(steerTransport.sent[0]["commandId"]?.string == "cmd-steer-1")
        #expect(steerTransport.sent[0]["command"]?["type"]?.string == "steer")
        #expect(steerTransport.sent[0]["command"]?["message"]?["content"]?.array?.first?["text"]?.string == "Focus on tests")

        // Idle chat -> sends .prompt and waits for matching .ack.
        let promptTransport = FakeSocket(
            [#"{"op":"ready","running":false}"#],
            afterFirstSend: [#"{"op":"ack","commandId":"cmd-prompt-1","duplicate":false}"#]
        )
        let promptSocket = RemoteChatSocket(transport: promptTransport)
        try await promptSocket.admitMessage("Run swift test", steerWhenRunning: true, id: "cmd-prompt-1")
        #expect(promptTransport.sent.count == 1)
        #expect(promptTransport.sent[0]["command"]?["type"]?.string == "prompt")

        // Error matching commandId must surface as RemoteError instead of succeeding.
        let errorTransport = FakeSocket(
            [#"{"op":"ready","running":true}"#],
            afterFirstSend: [#"{"op":"error","commandId":"cmd-err-1","message":"Queue is full"}"#]
        )
        let errorSocket = RemoteChatSocket(transport: errorTransport)
        do {
            try await errorSocket.admitMessage("Steer me", steerWhenRunning: true, id: "cmd-err-1")
            Issue.record("Expected admitMessage to throw on matching error frame")
        } catch let error as RemoteError {
            #expect(error.code == "PROMPT_REFUSED")
            #expect(error.message == "Queue is full")
        }

        // Premature EOF before .ready must throw instead of silently succeeding.
        let eofTransport = FakeSocket([])
        let eofSocket = RemoteChatSocket(transport: eofTransport)
        do {
            try await eofSocket.admitMessage("Hello", steerWhenRunning: true, id: "cmd-eof-1")
            Issue.record("Expected admitMessage to throw when socket closes before ready")
        } catch {
            #expect(eofTransport.sent.isEmpty)
        }
    }
}
