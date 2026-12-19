import CryptoKit
import Foundation
import Testing
@testable import AuxRemote

@Suite("Aux 779 iOS parity remote models, RPCs, and Tailscale Serve discovery")
struct ParityRemoteTests {
    @Test func secretRequestParsesPayloadValidatesOnePasswordAndEncodesPrivateAnswers() throws {
        let suspension = try #require(RemoteSuspension(json: [
            "id": "sec-1",
            "kind": "secret-request",
            "toolCallId": "tc-secret",
            "request": [
                "name": "STRIPE_API_KEY",
                "label": "Stripe API key",
                "description": "Used to verify webhook signatures locally.",
                "delivery": "env",
                "envVar": "STRIPE_API_KEY",
                "supportsOnePassword": true,
            ],
        ]))

        #expect(suspension.kind == .secretRequest)
        let secret = try #require(suspension.secretRequest)
        #expect(secret.label == "Stripe API key")
        #expect(secret.delivery == .env)
        #expect(secret.deliveryTarget == "STRIPE_API_KEY")
        #expect(secret.supportsOnePassword == true)

        #expect(RemoteSuspension.SecretRequest.isValidOnePasswordReference("op://Engineering/Stripe/api_key"))
        #expect(RemoteSuspension.SecretRequest.isValidOnePasswordReference("op://Private/Stripe Webhook/Section/signing secret"))
        #expect(RemoteSuspension.SecretRequest.isValidOnePasswordReference("op://Vault/Item/field?attribute=otp"))
        #expect(!RemoteSuspension.SecretRequest.isValidOnePasswordReference("sk_live_not_a_ref"))
        #expect(!RemoteSuspension.SecretRequest.isValidOnePasswordReference("op://OnlyVault/Item"))
        #expect(!RemoteSuspension.SecretRequest.isValidOnePasswordReference("op://Vault/Item/a/b/c"))
        #expect(!RemoteSuspension.SecretRequest.isValidOnePasswordReference("op://Vault/Item/field\nnewline"))

        #expect(RemoteSuspensionResponse.secretValue("top-secret").json == ["mode": "value", "value": "top-secret"])
        #expect(RemoteSuspensionResponse.secretOnePassword(" op://Vault/Item/token ").json == ["mode": "onepassword", "reference": "op://Vault/Item/token"])
        #expect(RemoteSuspensionResponse.secretCancel.json == ["mode": "cancel"])

        let session = RemoteSession(id: "s-sec", title: "Deploy", status: .suspended, suspension: suspension)
        #expect(session.needsYou == true)
    }

    @Test func verifyOnStopEvidenceAttachesToReplyTurnInLiveAndHistoricalTranscripts() throws {
        let verifyRow = try #require(RemoteMessage(json: [
            "role": "verify-evidence",
            "turnId": "t-1",
            "timestamp": 1_765_000_000_000.0,
            "passed": true,
            "durationMs": 4200,
            "cwd": "/Users/dev/app",
            "checks": [
                ["command": "pnpm typecheck", "exitCode": 0, "durationMs": 1800, "passed": true, "summary": "0 errors"],
                ["command": "pnpm test", "exitCode": 0, "durationMs": 2400, "passed": true, "summary": "42 passed"],
            ],
        ]))
        #expect(verifyRow.isVerifyEvidence)
        let evidence = try #require(verifyRow.verifyEvidence)
        #expect(evidence.passed)
        #expect(evidence.checks.count == 2)
        #expect(evidence.compactLabel == "Verified · 2 checks")

        var transcript = RemoteTranscript(messages: [
            .user("Fix the parser"),
            RemoteMessage(role: "assistant", parts: [.text("Fixed and verified.")], stopReason: "stop"),
            verifyRow,
        ])
        let items = transcript.items()
        #expect(items.count == 2)
        #expect(items[1].verifyEvidence == evidence)

        // Streaming `message_end` event path for `verify-evidence`
        let frame = RemoteChatFrame.event(runID: "run-1", seq: 1, event: [
            "type": "message_end",
            "message": [
                "role": "verify-evidence",
                "passed": false,
                "durationMs": 950,
                "checks": [
                    ["command": "swift test", "exitCode": 1, "durationMs": 950, "passed": false, "summary": "1 failure"],
                ],
            ],
        ])
        _ = transcript.apply(frame)
        let updated = transcript.items()
        #expect(updated.last?.verifyEvidence?.passed == false)
        #expect(updated.last?.verifyEvidence?.compactLabel == "1 of 1 checks failed")
    }

    @Test func lifecycleRPCsAndOlderMacFallbacks() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/sessions.lifecycle":
                return .init(body: ["result": [
                    "threads": [
                        "s1": ["settledAt": "2026-12-08T12:00:00Z", "groupId": "g1", "groupName": "Release 779"],
                    ],
                    "groups": [["id": "g1", "name": "Release 779", "createdAt": "2026-12-08T10:00:00Z"]],
                    "needsYou": [[
                        "sessionId": "s2", "title": "Rotate key", "projectId": "p1", "reason": "secret",
                        "detail": "Needs STRIPE_KEY", "updatedAt": "2026-12-08T12:05:00Z",
                    ]],
                    "needsYouCount": 1,
                ]])
            case "/remote/hosts/h1/trpc/sessions.settle":
                return .init(body: ["result": [
                    "sessionId": "s1", "settledAt": "2026-12-08T12:10:00Z",
                    "cleanup": ["stoppedServers": true, "hooksRun": 1, "removedWorktree": "/tmp/wt"],
                ]])
            case "/remote/hosts/h1/trpc/sessions.snooze":
                return .init(body: ["result": [
                    "sessionId": "s2", "snoozedUntil": "2026-12-08T15:00:00Z", "snoozeWakeOn": ["timer", "approval"],
                ]])
            case "/remote/hosts/h1/trpc/sessions.setGroup":
                return .init(body: ["result": ["groupId": "g1", "groupName": "Release 779", "sessionIds": ["s1", "s2"]]])
            default:
                return .init(status: 403, body: ["code": "FORBIDDEN", "error": "Procedure is not allowlisted"])
            }
        }

        let snapshot = try #require(try await fake.client.lifecycle(host: "h1"))
        #expect(snapshot.needsYouCount == 1)
        #expect(snapshot.needsYou.first?.reason == .secret)
        #expect(snapshot.groups.first?.name == "Release 779")
        #expect(snapshot.threads["s1"]?.isSettled == true)

        let settled = try await fake.client.settleSession("s1", settled: true, host: "h1")
        #expect(settled.stoppedServers == true)
        #expect(settled.hooksRun == 1)

        let snoozed = try await fake.client.snoozeSession("s2", until: Date().addingTimeInterval(3600), wakeOn: [.timer, .approval], host: "h1")
        #expect(snoozed.wakeOn == [.timer, .approval])

        let grouped = try await fake.client.setSessionGroup("s2", groupID: "g1", groupName: "Release 779", host: "h1")
        #expect(grouped.sessionIDs == ["s1", "s2"])

        // Older Mac fallback (FORBIDDEN -> nil / empty, never throws)
        let oldFake = FakeServer.make(credentials: signedIn()) { _ in
            .init(status: 403, body: ["code": "FORBIDDEN", "error": "Procedure is not allowlisted"])
        }
        #expect(try await oldFake.client.lifecycle(host: "h1") == nil)
        #expect(try await oldFake.client.compiledPlaybooks(host: "h1").isEmpty)
        #expect(try await oldFake.client.sshHosts(host: "h1").hosts.isEmpty)
        #expect(try await oldFake.client.handoffTargets(host: "h1").isEmpty)
        #expect(try await oldFake.client.codeSubject(of: "s1", host: "h1") == nil)
        #expect(try await oldFake.client.codeStackStatus(of: "s1", host: "h1") == nil)
        #expect(try await oldFake.client.verifyOnStop(sessionID: "s1", host: "h1") == nil)
    }

    @Test func stackedPRsSubjectAndPlaybooksDecodeCleanly() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/code.status":
                return .init(body: ["result": [
                    "repo": true, "branch": "feat/stack-2", "base": "feat/stack-1", "dirty": 2, "aheadOfBase": 3,
                    "subject": [
                        "kind": "pull", "number": 42, "title": "Add stacked PRs",
                        "url": "https://github.com/sample-user/Aux/pull/42", "state": "open",
                        "checks": "passing", "review": "approved", "unresolvedComments": 1,
                    ],
                    "stack": [
                        "stacked": true, "rootBase": "main", "currentBranch": "feat/stack-2",
                        "layers": [
                            ["position": 0, "branch": "feat/stack-1", "base": "main", "head": "aaa", "ahead": 1, "behind": 0, "isCurrent": false],
                            ["position": 1, "branch": "feat/stack-2", "base": "feat/stack-1", "head": "bbb", "ahead": 2, "behind": 0, "isCurrent": true],
                        ],
                    ],
                ]])
            case "/remote/hosts/h1/trpc/playbooks.list":
                return .init(body: ["result": [[
                    "id": "pb-1", "slug": "deploy-staging", "name": "Deploy Staging", "kind": "workflow",
                    "space": "Work", "target": "aux-cloud",
                    "params": [["name": "branch", "label": "Branch", "type": "string", "defaultValue": "main", "required": true]],
                    "steps": [["domain": "shell", "intent": "Run build"]],
                    "stats": ["runs": 4, "lastDurationMs": 980, "lastLlmCalls": 0, "lastStatus": "ok"],
                ]]])
            case "/remote/hosts/h1/trpc/playbooks.run":
                return .init(body: ["result": [
                    "ok": true, "runId": "r-1", "playbookId": "pb-1", "playbookName": "Deploy Staging",
                    "status": "ok", "durationMs": 890, "llmCalls": 0, "repaired": false,
                    "steps": [["index": 0, "domain": "shell", "intent": "Run build", "status": "ok", "durationMs": 890]],
                ]])
            default:
                return .init(body: ["result": [:]])
            }
        }

        let status = try await fake.client.codeStatus(of: "s1", host: "h1")
        #expect(status.subject?.chipLabel == "PR #42 · Checks passing · Approved · 1 unresolved")
        #expect(status.stack?.stacked == true)
        #expect(status.stack?.layers.count == 2)

        let playbooks = try await fake.client.compiledPlaybooks(host: "h1")
        #expect(playbooks.count == 1)
        #expect(playbooks[0].params.first?.name == "branch")

        let run = try await fake.client.runCompiledPlaybook("pb-1", params: ["branch": "main"], runID: "r-1", host: "h1")
        #expect(run.ok && run.llmCalls == 0 && !run.repaired)

        let progressEvent = RemoteSessionEvent(text: """
        {"op":"event","name":"session:playbook-run","data":{"runId":"r-1","playbookId":"pb-1","playbookName":"Deploy Staging","stepIndex":0,"stepCount":2,"stepIntent":"Run build","status":"healed","llmCalls":1,"repaired":true,"durationMs":410}}
        """)
        if case .playbookRun(let progress) = progressEvent {
            #expect(progress.runID == "r-1")
            #expect(progress.repaired == true)
            #expect(progress.llmCalls == 1)
        } else {
            Issue.record("Expected .playbookRun event")
        }
    }

    @Test func tailscaleServeURLValidatesStrictlyInInvitationAndStatus() throws {
        let key = P256.KeyAgreement.PrivateKey().publicKey.x963Representation.base64URL
        let secret = Data(repeating: 7, count: 32).base64URL
        let validURL = URL(string: "auxremote://pair?v=2&id=mac-1&name=Studio&account=1&pk=\(key)&s=\(secret)&p=21530&ts=https%3A%2F%2Fstudio.tail123.ts.net%2Fv2")!
        let invitation = try RemotePairingInvitation(url: validURL)
        #expect(invitation.tailscaleServeURL?.absoluteString == "https://studio.tail123.ts.net/v2")

        // Non-tailnet or insecure URLs are rejected cleanly
        #expect(RemoteLocalReach.validatedTailscaleServeURL("http://studio.tail123.ts.net") == nil)
        #expect(RemoteLocalReach.validatedTailscaleServeURL("https://evil.example.com/v2") == nil)
        #expect(RemoteLocalReach.validatedTailscaleServeURL("https://user:pass@studio.tail123.ts.net") == nil)
        #expect(RemoteLocalReach.validatedTailscaleServeURL("https://100.88.12.34:8443/v2") != nil)

        // Pairing host refreshes tailscaleServeUrl from remoteControl.status
        let paired = RemotePairedHost(hostID: "mac-1", hostName: "Studio", relayHostID: "rh-1", accountID: 1,
                                      publicKey: Data(repeating: 1, count: 65), addresses: ["192.168.1.20"], port: 21530)
        let refreshed = try #require(paired.withStatusAddresses(["tailscaleServeUrl": "https://studio.tail123.ts.net"]))
        let serveURL = try #require(refreshed.tailscaleServeURL)
        #expect(RemoteTailscaleServeWire.webSocketURL(for: serveURL).absoluteString == "wss://studio.tail123.ts.net/remote/sealed")
        let portOrigin = try #require(URL(string: "https://studio.tail123.ts.net:8443"))
        #expect(RemoteTailscaleServeWire.webSocketURL(for: portOrigin).absoluteString == "wss://studio.tail123.ts.net:8443/remote/sealed")
        let customPath = try #require(URL(string: "https://studio.tail123.ts.net/v2"))
        #expect(RemoteTailscaleServeWire.webSocketURL(for: customPath).absoluteString == "wss://studio.tail123.ts.net/v2")
        #expect(refreshed.tailscaleServeURL?.absoluteString == "https://studio.tail123.ts.net")
    }

    @Test func remoteSessionBackwardCompatibleCacheDecodingWithoutLifecycleKeys() throws {
        let legacyJSON = """
        {"id":"s-legacy","title":"Old chat","status":"idle","pinned":false,"unread":false,"ephemeral":false,"incognito":false}
        """
        let decoded = try RemoteJSON.decoder.decode(RemoteSession.self, from: Data(legacyJSON.utf8))
        #expect(decoded.id == "s-legacy")
        #expect(decoded.settledAt == nil)
        #expect(decoded.snoozedUntil == nil)
        #expect(decoded.groupID == nil)
        #expect(decoded.snoozeWakeOn.isEmpty)
    }

    @Test func sessionUpdateAndListRefreshRetainLifecycleMetadataAndDecodeNestedVerifyConfig() throws {
        var existing = RemoteSession(id: "s-life", title: "Release audit", status: .idle)
        existing.settledAt = Date(timeIntervalSince1970: 1_733_600_000)
        existing.snoozedUntil = Date(timeIntervalSince1970: 1_733_700_000)
        existing.snoozeWakeOn = ["error", "approval"]
        existing.groupID = "grp-rel"
        existing.groupName = "Release 779"
        existing.needsYouReason = "pr-ready"

        // Incoming session:updated record omits lifecycle metadata
        let incomingRecord = RemoteSession(id: "s-life", title: "Release audit (updated)", status: .running)
        let afterEvent = existing.updated(by: incomingRecord)
        #expect(afterEvent.title == "Release audit (updated)")
        #expect(afterEvent.settledAt == existing.settledAt)
        #expect(afterEvent.snoozedUntil == existing.snoozedUntil)
        #expect(afterEvent.snoozeWakeOn == ["error", "approval"])
        #expect(afterEvent.groupID == "grp-rel")
        #expect(afterEvent.groupName == "Release 779")
        #expect(afterEvent.needsYouReason == "pr-ready")

        // Incoming sessions.list row omits lifecycle metadata
        let incomingListRow = RemoteSession(id: "s-life", title: "Release audit (listed)", status: .idle)
        let afterList = incomingListRow.keepingRecordFields(of: existing)
        #expect(afterList.settledAt == existing.settledAt)
        #expect(afterList.snoozedUntil == existing.snoozedUntil)
        #expect(afterList.snoozeWakeOn == ["error", "approval"])
        #expect(afterList.groupID == "grp-rel")
        #expect(afterList.groupName == "Release 779")
        #expect(afterList.needsYouReason == "pr-ready")

        // Verify-on-Stop decodes both flat (#105) and nested {effective, chat, detectedCommands} shapes
        let flat = RemoteVerifyOnStopConfig(json: .object([
            "enabled": .bool(true),
            "source": .string("project"),
            "commands": .array([.string("pnpm test")]),
            "detectedCommands": .array([.string("pnpm test")]),
            "timeoutMs": .number(90_000),
        ]))
        #expect(flat.enabled && flat.source == "project" && flat.commands == ["pnpm test"] && flat.timeoutMs == 90_000)

        let nested = RemoteVerifyOnStopConfig(json: .object([
            "effective": .object([
                "enabled": .bool(true),
                "commands": .array([.string("swift test")]),
                "timeoutMs": .number(60_000),
            ]),
            "chat": .object(["enabled": .bool(true)]),
            "detectedCommands": .array([.string("swift test"), .string("npm test")]),
        ]))
        #expect(nested.enabled && nested.source == "chat" && nested.commands == ["swift test"] && nested.detectedCommands.count == 2 && nested.timeoutMs == 60_000)
    }

    private func signedIn() -> RemoteCredentials {
        RemoteCredentials(user: RemoteUser(id: "u1", email: "dev@example.com"),
                          accessToken: "access-1", refreshToken: "refresh-1", expiresAt: .now + 3600)
    }
}
