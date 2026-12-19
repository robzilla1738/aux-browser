import AuxCore
import AuxRemote
import Foundation
import Testing
@testable import Aux

@MainActor
@Suite("iOS app automation")
struct AppAutomationTests {
    @Test func canvasDemoLifecycleUpdatesVersionsAndReverts() async throws {
        let model = AppModel()
        model.remote.loadDemo("ready")
        let session = try #require(model.remote.sessions.first(where: { $0.id == "s1" }))
        await model.agent.openRemote(session)

        #expect(!model.agent.canvasArtifacts.isEmpty)
        let first = try #require(model.agent.canvasArtifacts.first)
        let loaded = try #require(await model.agent.loadCanvasArtifact(first.id))
        #expect(loaded.currentVersion == 2)
        #expect(loaded.content.contains("Relay Round-Trip Latency"))

        let versions = try #require(await model.agent.loadCanvasVersions(first.id))
        #expect(versions.versions.count == 2)

        let diff = try #require(await model.agent.loadCanvasDiff(first.id, from: 1, to: 2))
        #expect(diff.linesAdded > 0)

        let reverted = try await model.agent.revertCanvasArtifact(first.id, to: 1)
        #expect(reverted.version == 3)
        #expect(reverted.author == .user)

        let liveEvent = RemoteCanvasUpdatedEvent(sessionID: "s1", artifactID: "new-svg", title: "Live Diagram", kind: .svg, version: 1, action: .created, updatedAt: .now)
        model.agent.handleCanvasUpdated(liveEvent, host: model.remote.host?.id ?? "demo")
        #expect(model.agent.lastCanvasUpdate == liveEvent)
        #expect(model.agent.canvasArtifacts.contains(where: { $0.id == "new-svg" }))

        let svgDoc = CanvasViewerSheet.svgDocument("<svg><circle r='5'/></svg>")
        #expect(svgDoc.contains("color-scheme: light dark"))
        #expect(svgDoc.contains("<svg><circle r='5'/></svg>"))
    }

    @Test func messagePinAndExcludeControlsAreMutuallyExclusive() async throws {
        let model = AppModel()
        model.remote.loadDemo("ready")
        let session = try #require(model.remote.sessions.first(where: { $0.id == "s1" }))
        await model.agent.openRemote(session)

        let userMessage = try #require(model.agent.messages.first(where: { $0.role == .user }))
        #expect(!model.agent.isMessagePinned(userMessage))
        #expect(!model.agent.isMessageExcluded(userMessage))

        await model.agent.toggleMessagePin(userMessage)
        #expect(model.agent.isMessagePinned(userMessage))
        #expect(!model.agent.isMessageExcluded(userMessage))

        await model.agent.toggleMessageExclude(userMessage)
        #expect(!model.agent.isMessagePinned(userMessage))
        #expect(model.agent.isMessageExcluded(userMessage))

        await model.agent.toggleMessageExclude(userMessage)
        #expect(!model.agent.isMessageExcluded(userMessage))

        // Prefer ts:<epochMs> over JSONL byte-offset messageID and clear pre-existing Mac role:ts keys.
        var macRow = DisplayMessage(role: .assistant, text: "Check compaction")
        macRow.remoteMessageID = "420"
        macRow.remoteTimestampMs = 1_765_000_000_999
        #expect(model.agent.messageControlKey(for: macRow) == "ts:1765000000999")
        model.agent.applyMessageControls(RemoteMessageControls(pinned: ["assistant:1765000000999"], excluded: []))
        #expect(model.agent.isMessagePinned(macRow))
        #expect(model.agent.resolvedMessageControlKey(for: macRow, pinned: false, excluded: nil) == "assistant:1765000000999")
        await model.agent.toggleMessagePin(macRow)
        #expect(!model.agent.isMessagePinned(macRow))
        #expect(model.agent.messageControls.pinned.isEmpty)
    }

    @Test func swarmBoardPostAndAddWorkerUpdateDemoSwarmState() async throws {
        let model = AppModel()
        model.remote.loadDemo("ready")
        await model.swarm.refreshList()
        let swarmID = RemoteDemo.swarmID
        await model.swarm.open(swarmID)

        let initialHead = model.swarm.boards[swarmID]?.head ?? 0
        let posted = await model.swarm.postToBoard(swarmID, text: "@coordinator verify Launch", channel: "main")
        #expect(posted)
        #expect((model.swarm.boards[swarmID]?.head ?? 0) == initialHead + 1)
        #expect(model.swarm.boards[swarmID]?.messages.last?.kind == .user)

        let added = await model.swarm.addWorker(swarmID, name: "auditor", brief: "Audit accessibility labels", workspace: .share)
        #expect(added)
        #expect(model.swarm.details[swarmID]?.members.contains(where: { $0.name == "auditor" }) == true)
        #expect(model.swarm.boards[swarmID]?.messages.last?.kind == .brief)
    }

    @Test func routineTriggersHeartbeatAndFormattersWorkInDemo() async throws {
        let model = AppModel()
        model.remote.loadDemo("ready")

        let triggers = try #require(await model.remote.routineTriggers(routineID: "r1"))
        #expect(triggers.webhook.enabled)
        let originalSecret = triggers.webhook.secret

        let rotated = try await model.remote.setRoutineTriggers(routineID: "r1", webhookEnabled: true, rotateWebhookSecret: true)
        #expect(rotated.webhook.secret != originalSecret)
        #expect(RoutineTriggersSheet.seconds(1_500) == "1.5s")
        #expect(RoutineTriggersSheet.seconds(2_000) == "2s")

        let hb = try #require(await model.remote.heartbeat())
        #expect(hb.enabled)
        #expect(HeartbeatSheet.interval(1_800_000) == "30 min")
        #expect(HeartbeatSheet.interval(3_600_000) == "1 hour")
        #expect(HeartbeatSheet.interval(7_200_000) == "2 hours")

        let updatedHB = try await model.remote.setHeartbeat(intervalMs: 3_600_000, content: "- Verify builds\n")
        #expect(updatedHB.intervalMs == 3_600_000)
        #expect(updatedHB.content == "- Verify builds\n")

        let run = try await model.remote.runHeartbeatNow()
        #expect(run.ran)
        #expect(run.status == .ok)
    }

    @Test func customToolsTrustToggleAndWarmCliPoolRecycle() async throws {
        let model = AppModel()
        model.remote.loadDemo("ready")
        let session = try #require(model.remote.sessions.first(where: { $0.id == "s1" }))
        await model.agent.openRemote(session)

        await model.agent.refreshCustomTools()
        #expect(model.agent.customTools?.trustStatus == .untrusted)
        await model.agent.setCustomToolsTrust(true)
        #expect(model.agent.customTools?.trustStatus == .trusted)
        #expect(model.agent.customTools?.tools.allSatisfy(\.trusted) == true)

        let pool = try #require(await model.remote.providerCliPoolStatus())
        #expect(pool.summary.total == 3)
        #expect(pool.summary.busy == 1)
        #expect(pool.summary.idle == 2)
        let codexRow = try #require(pool.processes.first(where: { $0.cliID == "codex" }))
        #expect(codexRow.provider == "openai-codex")
        #expect(model.remote.providerDisplayName(codexRow.provider) == "ChatGPT")
        #expect(ProviderGlyph.key(for: codexRow.provider) == "openai")

        // Recycling all idle preserves the busy process.
        let recycled = try await model.remote.providerCliRecycleWarm(all: true)
        #expect(recycled.recycled == 2)
        let after = try #require(await model.remote.providerCliPoolStatus())
        #expect(after.summary.total == 1)
        #expect(after.summary.busy == 1)
    }
}
