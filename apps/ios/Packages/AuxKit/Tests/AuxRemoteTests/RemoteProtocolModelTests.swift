import Foundation
import Testing
@testable import AuxRemote

@Suite("Remote Protocol & Models")
struct RemoteProtocolModelTests {
    @Test func liveTelemetryStreamingAndEndPersistence() {
        var transcript = RemoteTranscript()
        _ = transcript.apply(.event(runID: "r1", seq: 1, event: ["type": "agent_start"]))
        _ = transcript.apply(.event(runID: "r1", seq: 2, event: [
            "type": "message_start",
            "message": ["role": "assistant", "content": [["type": "text", "text": ""]], "timestamp": 1_734_100_000_000],
        ]))
        let updateOutcome = transcript.apply(.event(runID: "r1", seq: 3, event: [
            "type": "message_update",
            "assistantMessageEvent": ["type": "text_delta", "contentIndex": 0, "delta": "Hello world"],
            "telemetry": [
                "ttftMs": 820,
                "elapsedMs": 1450,
                "outputTokens": 48,
                "tokensPerSec": 64.2,
                "costUsd": 0.014,
                "estimated": true,
            ],
        ]))
        #expect(updateOutcome == .changed)
        let liveItems = transcript.items(live: true)
        #expect(liveItems.last?.telemetry?.ttftMs == 820)
        #expect(liveItems.last?.telemetry?.tokensPerSec == 64.2)
        #expect(liveItems.last?.telemetry?.compactSummary == "820ms TTFT · 64.2 tok/s · $0.014")

        // message_end persists auxTelemetry directly (or carries forward liveTelemetry if omitted).
        _ = transcript.apply(.event(runID: "r1", seq: 4, event: [
            "type": "message_end",
            "message": [
                "role": "assistant",
                "content": [["type": "text", "text": "Hello world"]],
                "stopReason": "stop",
                "timestamp": 1_734_100_002_000,
                "auxTelemetry": [
                    "ttftMs": 820,
                    "elapsedMs": 1820,
                    "outputTokens": 72,
                    "tokensPerSec": 72.0,
                    "costUsd": 0.021,
                    "estimated": false,
                ],
            ],
        ]))
        let settledItems = transcript.items(live: false)
        #expect(settledItems.last?.telemetry?.outputTokens == 72)
        #expect(settledItems.last?.telemetry?.estimated == false)
        #expect(settledItems.last?.telemetry?.costUsd == 0.021)
    }

    @Test func nativeSubagentProgressInToolExecutionUpdateAndTrackedSubagent() {
        var transcript = RemoteTranscript()
        _ = transcript.apply(.event(runID: "r2", seq: 1, event: ["type": "agent_start"]))
        _ = transcript.apply(.event(runID: "r2", seq: 2, event: [
            "type": "tool_execution_update",
            "toolName": "subagent",
            "toolCallId": "call-sub-1",
            "args": ["action": "spawn", "description": "Inspect diff parser", "taskId": "child-42"],
            "partialResult": [
                "details": [
                    "taskId": "child-42",
                    "cliAgent": [
                        "startedAt": 1_734_100_000_000,
                        "steps": 4,
                        "model": ["provider": "anthropic", "modelId": "claude-sonnet-4-5"],
                        "latestAction": "Reading NativeDiffView.swift",
                        "native": true,
                        "status": "running",
                    ],
                ],
            ],
        ]))
        let items = transcript.items(live: true)
        let subagent = items.first?.steps.first?.subagent
        #expect(subagent?.sessionID == "child-42")
        #expect(subagent?.steps == 4)
        #expect(subagent?.latestAction == "Reading NativeDiffView.swift")

        let session = RemoteSession(json: [
            "id": "parent-1",
            "status": "running",
            "toolState": [
                "subagent": [
                    "subagents": [
                        "child-42": [
                            "sessionId": "child-42",
                            "description": "Inspect diff parser",
                            "isRunning": true,
                            "steps": 6,
                            "latestAction": "Running swift test",
                        ],
                    ],
                ],
            ],
        ])
        #expect(session?.subagents.first?.steps == 6)
        #expect(session?.subagents.first?.latestAction == "Running swift test")
    }

    @Test func mcpElicitationParsingFormAndUrlModes() {
        let formSuspension = RemoteSuspension(json: [
            "id": "elicit-1",
            "kind": "ask-user-question",
            "toolCallId": "tc-1",
            "request": [
                "questions": [[
                    "header": "Environment",
                    "question": "Select deployment target",
                    "options": [["label": "Staging"], ["label": "Production"]],
                ]],
                "mcpElicitation": [
                    "server": "vercel",
                    "mode": "form",
                    "message": "Vercel MCP needs deployment details.",
                ],
            ],
        ])
        #expect(formSuspension?.mcpElicitation?.server == "vercel")
        #expect(formSuspension?.mcpElicitation?.mode == .form)
        #expect(formSuspension?.mcpElicitation?.message == "Vercel MCP needs deployment details.")

        let urlSuspension = RemoteSuspension(json: [
            "id": "elicit-2",
            "kind": "ask-user-question",
            "toolCallId": "tc-2",
            "request": [
                "questions": [[
                    "header": "Authorize",
                    "question": "Open GitHub to approve OAuth access",
                    "options": [["label": "I opened it"], ["label": "Not now"]],
                ]],
                "mcpElicitation": [
                    "server": "github",
                    "mode": "url",
                    "url": "https://github.com/login/oauth/authorize",
                ],
            ],
        ])
        #expect(urlSuspension?.mcpElicitation?.mode == .url)
        #expect(urlSuspension?.mcpElicitation?.url?.host() == "github.com")

        // Non-http(s) URL schemes are ignored cleanly.
        let unsafeSuspension = RemoteSuspension(json: [
            "id": "elicit-3",
            "kind": "ask-user-question",
            "toolCallId": "tc-3",
            "request": [
                "questions": [],
                "mcpElicitation": [
                    "server": "evil",
                    "mode": "url",
                    "url": "javascript:alert(1)",
                ],
            ],
        ])
        #expect(unsafeSuspension?.mcpElicitation?.url == nil)
    }

    @Test func mcpChatServersAndDuplicatesParsing() {
        let parsed = RemoteChatMcpServers(json: [
            "reaches": true,
            "own": true,
            "inProject": true,
            "cliId": "claude-code",
            "servers": [
                [
                    "name": "github",
                    "on": true,
                    "duplicateInCli": true,
                    "cliSources": [[
                        "cliId": "claude-code",
                        "label": "Claude Code",
                        "configPath": "~/.claude.json",
                        "serverName": "github",
                        "matchBy": "name",
                    ]],
                ],
                [
                    "name": "linear",
                    "on": false,
                    "duplicateInCli": false,
                ],
            ],
        ])
        #expect(parsed?.reaches == true)
        #expect(parsed?.servers.count == 2)
        #expect(parsed?.enabledCount == 1)
        #expect(parsed?.duplicateCount == 1)
        #expect(parsed?.disabledNames == ["linear"])
        #expect(parsed?.servers.first?.duplicateHint == "Also in Claude Code")
    }

    @Test func serviceTierAndFastModeParsingAndCodableCompatibility() throws {
        let model = RemoteModel(json: [
            "id": "gpt-5.4",
            "name": "GPT-5.4",
            "provider": "openai",
            "reasoning": true,
            "availableThinkingLevels": ["low", "medium", "high"],
            "supportsFastMode": true,
            "availableServiceTiers": ["auto", "default", "priority", "flex"],
        ])
        #expect(model?.supportsFastMode == true)
        #expect(model?.availableServiceTiers == ["auto", "default", "priority", "flex"])

        // Legacy cached RemoteModel JSON without availableServiceTiers decodes cleanly.
        let legacyData = Data(#"{"id":"gpt-5.2","name":"GPT-5.2","provider":"openai","reasoning":true,"thinkingLevels":["low"],"supportsFastMode":false,"fastModeState":{"available":{}},"supportsVision":false}"#.utf8)
        let decodedLegacy = try JSONDecoder().decode(RemoteModel.self, from: legacyData)
        #expect(decodedLegacy.availableServiceTiers.isEmpty)

        let session = RemoteSession(json: [
            "id": "s-tier",
            "status": "idle",
            "runtimeConfig": ["serviceTier": "priority"],
        ])
        #expect(session?.serviceTier == "priority")
    }

    @Test func codeModelsAndFormatters() {
        let staged = RemoteCommitPreview(json: [
            "revision": "abc123",
            "files": [["path": "App/Aux/RootView.swift", "status": "M"]],
            "stagedFiles": ["App/Aux/RootView.swift"],
        ])
        #expect(staged?.stagedFiles == ["App/Aux/RootView.swift"])
        #expect(RemoteCommitScope.staged.json == ["staged": true])

        let checks = RemotePRChecksResult(json: [
            "number": 412,
            "title": "parity",
            "state": "failing",
            "checks": [
                ["name": "AuxKit Tests", "status": "failure", "required": true, "runId": "9001", "jobId": "55", "isActions": true, "hasLog": true],
                ["name": "Lint", "status": "success", "isActions": true, "hasLog": false],
            ],
        ])
        #expect(checks?.failingChecks.count == 1)
        #expect(checks?.passingChecks.count == 1)

        let checkLog = RemotePRCheckLog(json: [
            "number": 412,
            "check": "AuxKit Tests",
            "status": "failure",
            "log": "error: expected 2, got 1",
            "errors": ["RemoteProtocolModelTests.swift:42 failed"],
            "truncated": false,
        ])
        #expect(checkLog.promptForChat.contains("AuxKit Tests"))
        #expect(checkLog.promptForChat.contains("PR #412"))
        #expect(checkLog.promptForChat.contains("RemoteProtocolModelTests.swift:42 failed"))

        let conflicts = RemoteConflictsResult(json: [
            "hasConflicts": true,
            "operation": "rebase",
            "branch": "aux/ios",
            "base": "main",
            "files": [["path": "App/Aux/RootView.swift", "status": "UU", "conflictMarkers": 2]],
        ])
        #expect(conflicts.hasConflicts)
        #expect(conflicts.resolvePrompt.contains("App/Aux/RootView.swift"))

        let diff = RemoteContextDiff(json: ["scope": "staged", "files": ["A.swift"], "stat": "1 file changed", "diff": "+let x = 1"])
        #expect(diff.formattedForPrompt.contains("Staged diff"))
        #expect(diff.formattedForPrompt.contains("+let x = 1"))

        let commits = RemoteContextCommits(json: [
            "branch": "aux/ios",
            "commits": [["sha": "1234567890", "shortSha": "1234567", "subject": "Add hunk staging", "relativeDate": "2m ago"]],
        ])
        #expect(commits.formattedForPrompt.contains("1234567"))

        let console = RemoteContextConsole(json: ["available": true, "url": "http://localhost:3000", "entries": [["level": "error", "text": "TypeError: undefined"]], "errorCount": 1])
        #expect(console.formattedForPrompt.contains("TypeError: undefined"))

        let network = RemoteContextNetwork(json: ["available": true, "entries": [["method": "POST", "url": "https://api.example.com/v1", "status": 500, "durationMs": 42]]])
        #expect(network.formattedForPrompt.contains("POST https://api.example.com/v1 -> 500 (42ms)"))

        let moa = RemoteMoaResult(json: ["answer": "Synthesized recommendation.", "attribution": [["provider": "anthropic", "displayName": "Opus"], ["provider": "openai", "displayName": "GPT-5.4"]]])
        #expect(moa.answer == "Synthesized recommendation.")
        #expect(moa.attribution.count == 2)

        let cmd = RemoteAgentCommand(json: ["name": "/ship", "description": "Run checks and prepare PR", "source": "project"])
        #expect(cmd?.name == "ship")
    }

    @Test func wave2QueriesRegisteredAsReadCalls() {
        let expectedReads = [
            "sessions.contextUsage",
            "projects.listAgentFiles",
            "mcp.chatServers",
            "mcp.newChatServers",
            "mcp.listResources",
            "mcp.listResourceTemplates",
            "mcp.readResource",
            "mcp.listPrompts",
            "mcp.getPrompt",
            "code.stagedFiles",
            "code.prChecks",
            "code.prCheckLog",
            "code.conflicts",
            "code.contextDiff",
            "code.contextCommits",
            "code.contextConsole",
            "code.contextNetwork",
        ]
        for proc in expectedReads {
            #expect(RemoteControl.isReadCall(proc, input: .object([:])), "Expected \(proc) to be in RemoteControl.queries")
        }
    }

    @Test func wireParityRegressionsFromMacContracts() throws {
        // 1. Hunk patch includes git-apply unified file headers for modified/added/deleted/renamed files.
        let diff = RemoteFileDiff(patch: """
            @@ -10,2 +10,3 @@ func demo() {
             let a = 1
            +let b = 2
            """)
        let modPatch = try #require(diff.hunkPatch(at: 0, path: "App/Foo.swift", status: .modified))
        #expect(modPatch.hasPrefix("--- a/App/Foo.swift\n+++ b/App/Foo.swift\n@@ -10,2 +10,3 @@"))
        let addPatch = try #require(diff.hunkPatch(at: 0, path: "App/New.swift", status: .added))
        #expect(addPatch.hasPrefix("--- /dev/null\n+++ b/App/New.swift\n@@ -10,2 +10,3 @@"))
        let delPatch = try #require(diff.hunkPatch(at: 0, path: "App/Old.swift", status: .deleted))
        #expect(delPatch.hasPrefix("--- a/App/Old.swift\n+++ /dev/null\n@@ -10,2 +10,3 @@"))
        let renPatch = try #require(diff.hunkPatch(at: 0, path: "App/B.swift", status: .renamed, previousPath: "App/A.swift"))
        #expect(renPatch.hasPrefix("--- a/App/A.swift\n+++ b/App/B.swift\n@@ -10,2 +10,3 @@"))

        // 2. RemoteAgentCommand parses Mac `template` field and filters disabled / overridden entries.
        let activeCmd = RemoteAgentCommand(json: [
            "name": "ship",
            "description": "Ship release",
            "source": "project",
            "template": "Run tests and open PR",
            "enabled": true,
        ])
        #expect(activeCmd?.body == "Run tests and open PR")
        #expect(RemoteAgentCommand(json: ["name": "old", "enabled": false, "template": "x"]) == nil)
        #expect(RemoteAgentCommand(json: ["name": "shadowed", "enabled": true, "overriddenBy": "project", "template": "x"]) == nil)

        // 3. RemoteMoaResult parses Mac's object-shaped attribution {models, synthesizer}.
        let moaObj = RemoteMoaResult(json: [
            "answer": "Final answer.",
            "attribution": [
                "prompt": "Compare",
                "durationMs": 4200,
                "synthesizer": ["provider": "anthropic", "modelId": "claude-opus-4-5", "displayName": "Opus 4.5"],
                "models": [
                    ["provider": "anthropic", "modelId": "claude-opus-4-5", "displayName": "Opus 4.5", "status": "ok"],
                    ["provider": "openai", "modelId": "gpt-5.4", "displayName": "GPT-5.4", "status": "ok"],
                    ["provider": "google", "modelId": "gemini-3", "displayName": "Gemini", "status": "error"],
                ],
            ],
        ])
        #expect(moaObj.answer == "Final answer.")
        #expect(moaObj.attribution == ["Opus 4.5", "GPT-5.4"])

        // 4. RemoteContextNetwork parses Mac's string `failed` reason and `ms` timing.
        let net = RemoteContextNetwork(json: [
            "available": true,
            "entries": [[
                "requestId": "r1",
                "method": "GET",
                "url": "http://localhost:3000/api",
                "ms": 18,
                "failed": "net::ERR_CONNECTION_REFUSED",
            ]],
        ])
        #expect(net.entries.first?.error == "net::ERR_CONNECTION_REFUSED")
        #expect(net.entries.first?.durationMs == 18)
        #expect(net.failedCount == 1)

        // 6. Background native subagent keeps live cliAgent across initial running toolResult.
        var transcript = RemoteTranscript()
        _ = transcript.apply(.event(runID: "r1", seq: 1, event: [
            "type": "message_start",
            "message": [
                "role": "assistant",
                "content": [["type": "toolCall", "id": "sub-bg", "name": "subagent", "arguments": ["action": "spawn", "description": "Audit"]]],
            ],
        ]))
        _ = transcript.apply(.event(runID: "r1", seq: 2, event: [
            "type": "tool_execution_update",
            "toolCallId": "sub-bg",
            "toolName": "subagent",
            "args": ["action": "spawn", "description": "Audit", "taskId": "child-bg"],
            "partialResult": [
                "content": [],
                "details": [
                    "taskId": "child-bg",
                    "cliAgent": ["steps": 2, "latestAction": "Reading Package.swift", "native": true, "status": "running"],
                ],
            ],
        ]))
        // Background spawn returns initial toolResult with details.status == "running" — must NOT clear live cliAgent.
        _ = transcript.apply(.event(runID: "r1", seq: 3, event: [
            "type": "message_end",
            "message": [
                "role": "toolResult",
                "toolCallId": "sub-bg",
                "content": [["type": "text", "text": "Spawned child-bg"]],
                "details": ["status": "running", "taskId": "child-bg"],
            ],
        ]))
        let stepRunning = transcript.items(live: true).first?.steps.first
        #expect(stepRunning?.subagent?.latestAction == "Reading Package.swift")
        #expect(stepRunning?.subagent?.steps == 2)
    }
}
