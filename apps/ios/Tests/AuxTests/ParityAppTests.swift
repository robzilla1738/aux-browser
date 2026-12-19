import AuxCore
import AuxRemote
import Foundation
import Testing
@testable import Aux

@MainActor
@Suite("iOS & iPad Parity — Two-Way Coding, Mission Control, Secrets, Playbooks", .serialized)
struct ParityAppTests {
    @Test func secretRequestAnswersPrivatelyWithoutLeakingPlaintextAndOffersNextJump() async throws {
        let model = AppModel()
        model.remote.loadDemo("sample")
        var chat = try #require(model.remote.session("s1"))
        chat.suspension = RemoteDemo.secretRequest
        model.remote.upsert(chat)
        await model.agent.openRemote(chat)

        let secretSuspension = try #require(model.agent.pendingSuspension)
        #expect(secretSuspension.kind == .secretRequest)
        #expect(RemoteApprovalText.title(secretSuspension) == "Secret: Vercel Deploy Token")
        #expect(chat.badge == "Secret")

        let secretToken = "vercel_live_super_secret_987654"
        model.agent.respond(to: secretSuspension, with: .secretValue(secretToken))
        try await settle(within: .seconds(2)) { model.agent.answeringSuspension == nil }

        // Plaintext secret MUST NEVER appear in transcript, draft, or session preview.
        #expect(!model.agent.draft.contains(secretToken))
        #expect(model.agent.messages.allSatisfy { !$0.text.contains(secretToken) })
        #expect(model.remote.session("s1")?.previewText?.contains(secretToken) != true)
        // Other waiting thread (`s2`) remains, so 1-tap Next Waiting jump is ready.
        #expect(model.agent.justAnsweredNeedsYou)
        #expect(model.agent.nextNeedsYouSessions.contains { $0.id == "s2" })

        await model.agent.jumpToNextNeedsYou()
        #expect(model.agent.remoteSession?.id == "s2")
        #expect(!model.agent.justAnsweredNeedsYou)
    }

    @Test func diffCommentsAppendCleanlyAndHideTestsFilterMatchesMultiLanguageTests() {
        let model = AppModel()
        model.agent.draft = "Please address these:"
        model.agent.appendDiffComments([
            DiffLineComment(filePath: "App/Aux/Remote/MacHome.swift", lineLabel: "L42-L48", text: "Guard against empty list"),
            DiffLineComment(filePath: "App/Aux/Remote/RemoteChanges.swift", lineLabel: "L110", text: "Keep monochrome style"),
        ])
        #expect(model.agent.draft.contains("Please address these:"))
        #expect(model.agent.draft.contains("- `App/Aux/Remote/MacHome.swift:L42-L48`: Guard against empty list"))
        #expect(model.agent.draft.contains("- `App/Aux/Remote/RemoteChanges.swift:L110`: Keep monochrome style"))

        #expect(RemoteChangesSheet.isTestFile("Tests/AuxTests/RemoteChangesTests.swift"))
        #expect(RemoteChangesSheet.isTestFile("src/__tests__/auth.ts"))
        #expect(RemoteChangesSheet.isTestFile("src/components/Card.test.tsx"))
        #expect(RemoteChangesSheet.isTestFile("pkg/store/client_test.go"))
        #expect(RemoteChangesSheet.isTestFile("tests/test_router.py"))
        #expect(!RemoteChangesSheet.isTestFile("App/Aux/Remote/RemoteChanges.swift"))
        #expect(!RemoteChangesSheet.isTestFile("src/contest/engine.ts"))
    }

    @Test func worktreeBranchNamingAndProjectResetStayClean() {
        #expect(RemoteStore.NewChat.worktreeBranchName(requested: "feat/custom", prompt: "Anything") == "feat/custom")
        #expect(RemoteStore.NewChat.worktreeBranchName(requested: "", prompt: "Fix the flaky sign-in test!") == "aux/fix-the-flaky-sign-in")
        #expect(RemoteStore.NewChat.worktreeBranchName(requested: "   ", prompt: "!!!", fallbackID: "abcdef1234") == "aux/task-abcdef")

        let model = AppModel()
        model.remote.loadDemo("sample")
        model.agent.newChat(target: .mac)
        model.agent.setRemoteProject("p1")
        model.agent.setNewChatWorktree(branch: "feat/worktree-test", base: "main")
        #expect(model.remote.newChat.wantsWorktree)
        #expect(model.remote.newChat.worktreeBranch == "feat/worktree-test")
        #expect(model.remote.newChat.worktreeBase == "main")

        // Clearing project clears one-shot worktree config automatically.
        model.agent.setRemoteProject(nil)
        #expect(!model.remote.newChat.wantsWorktree)
        #expect(model.remote.newChat.worktreeBranch == nil)
    }

    @Test func missionControlSettleSnoozeAndThreadGroupsOrganizeCleanly() async throws {
        let model = AppModel()
        model.remote.loadDemo("sample")

        // Zero grouped chrome when nothing is grouped.
        #expect(model.remote.groupedSessions.isEmpty)
        #expect(model.remote.settledSessions.isEmpty)
        #expect(model.remote.snoozedSessions.isEmpty)

        let chat = try #require(model.remote.session("s5"))
        model.remote.setGroup(chat, groupID: "grp-1", groupName: "Release 779")
        #expect(model.remote.groupedSessions.count == 1)
        #expect(model.remote.groupedSessions[0].name == "Release 779")
        #expect(model.remote.groupedSessions[0].sessions.contains { $0.id == "s5" })

        let settleTarget = try #require(model.remote.session("s7"))
        model.remote.settle(settleTarget, settled: true)
        #expect(model.remote.settledSessions.contains { $0.id == "s7" })
        #expect(!model.remote.ungroupedRecent.contains { $0.id == "s7" })

        model.remote.settle(settleTarget, settled: false)
        #expect(!model.remote.settledSessions.contains { $0.id == "s7" })

        let snoozeTarget = try #require(model.remote.session("s6"))
        model.remote.snooze(snoozeTarget, until: .now + 3_600, wakeOn: [.timer, .error])
        #expect(model.remote.snoozedSessions.contains { $0.id == "s6" })
        model.remote.snooze(snoozeTarget, until: nil)
        #expect(!model.remote.snoozedSessions.contains { $0.id == "s6" })
    }

    @Test func compiledPlaybooksEncodeParamsRunForZeroDollarsAndRevertRepair() async throws {
        let params: [RemotePlaybookParam] = [
            .init(name: "branch", label: "Branch", type: .string, defaultValue: "main", required: true),
            .init(name: "scale", label: "Scale", type: .number, defaultValue: "2"),
            .init(name: "clean", label: "Clean", type: .boolean, defaultBool: false),
        ]
        let encoded = PlaybookParametersSheet.encode(
            params: params,
            textValues: ["branch": "release/779", "scale": "3"],
            boolValues: ["clean": true]
        )
        #expect(encoded["branch"] == .string("release/779"))
        #expect(encoded["scale"] == .number(3))
        #expect(encoded["clean"] == .bool(true))

        let model = AppModel()
        model.remote.loadDemo("sample")
        let playbook = try #require(model.remote.compiledPlaybooks.first)
        #expect(!playbook.repairs.isEmpty)

        let outcome = try await model.remote.runCompiledPlaybook(playbook, params: encoded, runID: "test-run-1")
        #expect(outcome.ok)
        #expect(outcome.llmCalls == 0)
        #expect(model.remote.activePlaybookProgress["test-run-1"]?.stepCount == playbook.steps.count)

        try await model.remote.revertPlaybookRepair(playbook)
        #expect(model.remote.compiledPlaybooks.first(where: { $0.id == playbook.id })?.repairs.isEmpty == true)
    }

    @Test func sshProjectCreationAndThreadHandoffWorkEndToEndInDemo() async throws {
        let model = AppModel()
        model.remote.loadDemo("sample")
        let host = try #require(model.remote.host?.id)
        let sshHost = try #require(model.remote.sshInventory.hosts.first)

        let detected = try await model.remote.loadSshDetectedProjects(sshHostID: sshHost.id)
        #expect(!detected.isEmpty)

        let created = try await model.remote.createSshProject(
            sshHostID: sshHost.id,
            remotePath: "/srv/worker-edge",
            name: "Worker Edge",
            color: .blue,
            host: host
        )
        #expect(model.remote.sshHost(forProjectID: created.id)?.host.id == sshHost.id)

        let target = try #require(model.remote.handoffTargets.first)
        let preview = try await model.remote.prepareHandoff(sessionID: "s4", includeWorkingTree: true)
        #expect(preview.withinLimit && preview.dirtyCount > 0)

        let receipt = try await model.remote.sendHandoff(sessionID: "s4", target: target, includeWorkingTree: true)
        #expect(receipt.canRollback)
        try await model.remote.rollbackHandoff(handoffID: receipt.handoffID)
    }

    @Test func applyLifecycleClearsStaleNeedsYouReasonAndRemovedThreadLifecycleFields() async throws {
        let model = AppModel()
        model.remote.loadDemo("sample")
        let targetID = "s5"

        // First snapshot sets settled, group, and pr-ready needsYouReason on s5
        let initial = RemoteLifecycleSnapshot(
            threads: [
                targetID: RemoteThreadLifecycle(
                    settledAt: Date(timeIntervalSince1970: 1_733_600_000),
                    snoozedUntil: Date(timeIntervalSinceNow: 3600),
                    snoozeWakeOn: [.error],
                    groupID: "grp-1",
                    groupName: "Release 779"
                ),
            ],
            groups: [.init(id: "grp-1", name: "Release 779")],
            needsYou: [.init(sessionID: targetID, title: "Summarize PRs", reason: .prReady, detail: "PR ready")]
        )
        model.remote.applyLifecycle(initial)
        let populated = try #require(model.remote.session(targetID))
        #expect(populated.settledAt != nil)
        #expect(populated.groupID == "grp-1")
        #expect(populated.groupName == "Release 779")
        #expect(populated.needsYouReason == "pr-ready")

        // Subsequent snapshot omits s5 from threads & needsYou (unsettled, ungrouped, PR merged/reviewed on Mac)
        let cleared = RemoteLifecycleSnapshot(threads: [:], groups: [], needsYou: [])
        model.remote.applyLifecycle(cleared)
        let refreshed = try #require(model.remote.session(targetID))
        #expect(refreshed.settledAt == nil)
        #expect(refreshed.snoozedUntil == nil)
        #expect(refreshed.snoozeWakeOn.isEmpty)
        #expect(refreshed.groupID == nil)
        #expect(refreshed.groupName == nil)
        #expect(refreshed.needsYouReason == nil)
    }
}
