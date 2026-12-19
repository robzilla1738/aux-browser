import AuxRemote
import Foundation
import Testing
@testable import Aux

@MainActor
@Suite(.serialized)
struct SwarmStoreTests {
    /// A store on the sample Mac, with its own defaults so reads don't leak between tests.
    private func demoStore() async -> (AppModel, SwarmStore) {
        let model = AppModel()
        model.remote.loadDemo("sample")
        let defaults = UserDefaults(suiteName: "swarm-tests-\(UUID().uuidString)")!
        let store = SwarmStore(remote: model.remote, defaults: defaults)
        await store.refreshList()
        return (model, store)
    }

    private let id = RemoteDemo.swarmID

    @Test func theSampleMacHasAWorkingSwarmAndTwoEarlierOnes() async throws {
        let (_, store) = await demoStore()
        #expect(store.isDemo)
        #expect(store.listState == .loaded)
        #expect(store.swarms.count == 3 && store.archived.map(\.id) == ["swarm-notes"])
        #expect(store.activeSwarms.map(\.id) == [id])
        let detail = try #require(store.details[id])
        #expect(detail.coordinator?.sessionID == "s3")
        #expect(detail.members.contains { $0.role == .narrator } && detail.members.contains { $0.role == .monitor })
        #expect(detail.channels.map(\.name).contains("ui"))
        #expect(detail.view?.isEmpty == false)
        #expect(store.boards[id]?.head == 26 && store.messages(id).count == 26)
        // Chats in a swarm know it.
        #expect(store.membership(forSession: "s3")?.member == "coordinator")
        #expect(store.membership(forSession: "s3")?.swarmID == id)
        #expect(store.membership(forSession: "not-a-chat") == nil)
        // The mention graph is read off the board when the Mac sends none.
        #expect(store.edges(id).contains { $0.from == "coordinator" && $0.to == "designer" })
    }

    @Test func postsSinceTheLastLookAreNewUntilRead() async throws {
        let (_, store) = await demoStore()
        #expect(store.lastReadSeq(id) == 21)
        // 22 to 26, a system note among them; channel changes and your own posts never count.
        #expect(store.unreadCount(id) == 5)
        store.markRead(id, through: 24)
        #expect(store.unreadCount(id) == 2)
        // Reading never goes backwards.
        store.markRead(id, through: 3)
        #expect(store.lastReadSeq(id) == 24)
        store.markRead(id)
        #expect(store.unreadCount(id) == 0 && store.lastReadSeq(id) == 26)
        let done = try #require(store.swarms.first { $0.status == .done })
        #expect(store.unreadCount(done.id) == 0)
    }

    @Test func filtersNarrowByChannelMemberAndWords() {
        let messages = [
            SwarmMessage(seq: 1, agent: "you", text: "Start @coordinator", kind: .user),
            SwarmMessage(seq: 2, agent: "coordinator", text: "@parser go, see @#qa"),
            SwarmMessage(seq: 3, agent: "parser-1", text: "[done] Grammar parsed", channel: "qa"),
            SwarmMessage(seq: 4, agent: "coordinator", text: "opened #qa", channel: "qa", kind: .control,
                         control: .init(op: "open", channel: "qa")),
            SwarmMessage(seq: 5, agent: "copy", text: "@all headlines are in"),
            SwarmMessage(seq: 6, agent: "copy", text: "Nothing for anyone", channel: "ui"),
        ]
        func seqs(_ filter: SwarmStore.Filter) -> [Int] { SwarmStore.filtered(messages, by: filter).map(\.seq) }

        #expect(seqs(SwarmStore.Filter()) == [1, 2, 3, 4, 5, 6])
        #expect(!SwarmStore.Filter().isActive)
        // A channel keeps its posts, its own changes and posts that name it.
        #expect(seqs(SwarmStore.Filter(channel: "qa")) == [2, 3, 4])
        // A member keeps what they wrote and what names them, through their group and @all.
        #expect(seqs(SwarmStore.Filter(member: "parser-1")) == [2, 3, 5])
        #expect(seqs(SwarmStore.Filter(member: "you")) == [1, 5])
        #expect(seqs(SwarmStore.Filter(search: "  GRAMMAR ")) == [3])
        #expect(seqs(SwarmStore.Filter(search: "#5")) == [5])
        #expect(seqs(SwarmStore.Filter(channel: "qa", member: "coordinator")) == [2, 4])
        #expect(SwarmStore.Filter(search: " ").isActive == false)
    }

    @Test func aStoredFilterShapesTheFeed() async {
        let (_, store) = await demoStore()
        store.setFilter(SwarmStore.Filter(channel: "ui"), for: id)
        #expect(store.visibleMessages(id).map(\.seq) == [7, 9, 14, 24])
        store.setFilter(SwarmStore.Filter(channel: "qa", search: "snapshot"), for: id)
        #expect(store.visibleMessages(id).map(\.seq) == [13, 17, 20])
        store.setFilter(SwarmStore.Filter(member: "copy"), for: id)
        let copy = store.visibleMessages(id).map(\.seq)
        #expect([4, 10, 11, 15, 26].allSatisfy(copy.contains) && !copy.contains(23))
        // Other swarms keep their own.
        #expect(!store.filter("swarm-cache").isActive)
    }

    @Test func liveEventsAppendTheNextPostAndLeaveGapsForAReread() async throws {
        let (_, store) = await demoStore()
        let next = SwarmMessage(seq: 27, agent: "designer", text: "@coordinator [done] Fade matched.", channel: "ui")
        store.apply(SwarmEvent(swarmID: id, coordinatorID: "s3", reason: .message, head: 27, message: next))
        #expect(store.boards[id]?.head == 27)
        #expect(store.messages(id).last == next)
        #expect(store.summary(id)?.head == 27)
        #expect(store.unreadCount(id) == 6)

        // A post that skips ahead waits for a reread rather than leaving a hole.
        let ahead = SwarmMessage(seq: 30, agent: "tests", text: "late")
        store.apply(SwarmEvent(swarmID: id, reason: .message, head: 30, message: ahead))
        #expect(store.messages(id).map(\.seq).contains(30) == false)
        #expect(store.boards[id]?.head == 27)

        // A post seen before is replaced in place.
        let edited = SwarmMessage(seq: 27, agent: "designer", text: "@coordinator [done] Fade matched, 0.5s.", channel: "ui")
        store.apply(SwarmEvent(swarmID: id, reason: .message, head: 27, message: edited))
        #expect(store.messages(id).last?.text == edited.text && store.messages(id).count == 27)

        // A roster change leaves the board alone.
        store.apply(SwarmEvent(swarmID: id, reason: .member, head: 27))
        #expect(store.boards[id]?.head == 27)
    }

    @Test func youSteerASwarmInItsCoordinatorsChat() async throws {
        let (model, _) = await demoStore()
        await model.swarm.refreshList()
        let coordinator = try #require(model.swarm.summary(id)?.coordinatorID)
        // The split-view UI fixture also edits the sample coordinator. Exercise both starting states.
        await model.openSwarmChat(coordinator)
        let original = model.agent.draft
        defer { model.agent.draft = original }
        model.agent.draft = ""
        await model.openSwarmChat(coordinator, draft: "Please add a narrator.")
        #expect(model.agent.remoteSession?.id == coordinator)
        #expect(model.agent.draft == "Please add a narrator.")
        // A draft of your own is never written over.
        model.agent.draft = "My own words"
        await model.openSwarmChat(coordinator, draft: "Please add a narrator.")
        #expect(model.agent.draft == "My own words")
    }

    @Test func membersChangeAtOnceAndTheSwarmsCountsFollow() async throws {
        let (_, store) = await demoStore()
        await store.kill("designer", in: id)
        let designer = try #require(store.details[id]?.member("designer"))
        #expect(designer.state == .killed && !designer.isLive)
        #expect(store.summary(id)?.counts.killed == 1)

        await store.wake("copy", in: id)
        #expect(store.details[id]?.member("copy")?.state == .working)

        let sonnet = RemoteModelSelection(provider: "claude-code", modelId: "claude-sonnet-4-5")
        await store.setModel(sonnet, for: "tests", in: id)
        #expect(store.details[id]?.member("tests")?.model?.modelId == "claude-sonnet-4-5")

        await store.rename(id, to: "Onboarding polish")
        #expect(store.summary(id)?.title == "Onboarding polish")
        #expect(store.swarms.first { $0.id == id }?.title == "Onboarding polish")

        // Stop All as the Mac does it: every live member stops, the coordinator waits for your next message, and the
        // swarm reads as stopped until something wakes it.
        await store.stopAll(id)
        let members = try #require(store.details[id]?.members)
        #expect(members.filter { $0.isLive && $0.role != .coordinator }.allSatisfy { $0.state == .stopped })
        #expect(members.first { $0.role == .coordinator }?.state == .waiting)
        #expect(store.summary(id)?.stopped == true && store.summary(id)?.status == .stopped)
        await store.wake("tests", in: id)
        #expect(store.summary(id)?.stopped == false && store.summary(id)?.status == .working)
    }

    @Test func archivingMovesASwarmOutOfTheListAndBack() async throws {
        let (_, store) = await demoStore()
        await store.archive(id)
        #expect(!store.swarms.contains { $0.id == id })
        let archived = try #require(store.archived.first)
        #expect(archived.id == id && archived.isArchived && archived.stopped && archived.status == .stopped)
        #expect(store.summary(id)?.isArchived == true)
        await store.unarchive(id)
        #expect(store.swarms.first?.id == id && !store.archived.contains { $0.id == id })
        #expect(store.summary(id)?.isArchived == false)
        // Only archived swarms left still counts as having swarms, so they can be brought back.
        for swarm in store.swarms { await store.archive(swarm.id) }
        #expect(store.swarms.isEmpty && store.hasSwarms)
    }

    @Test func startingASwarmFromAChatMakesItTheCoordinator() async throws {
        let (_, store) = await demoStore()
        let result = try await store.start(prompt: "Tidy the settings screen", sessionID: "s1", title: "Settings")
        #expect(result.created && result.sessionID == "s1")
        #expect(store.swarms.first?.id == result.swarmID && store.summary(result.swarmID)?.title == "Settings")
        #expect(store.membership(forSession: "s1")?.member == "coordinator")
        // The task goes to the coordinator's chat; the board opens with the coordinator, never a post of yours.
        #expect(store.messages(result.swarmID).allSatisfy { $0.agent == "coordinator" })

        // Asking the coordinator again continues the same swarm and wakes it.
        await store.stopAll(result.swarmID)
        let again = try await store.start(prompt: "Also the about screen", sessionID: "s1")
        #expect(!again.created && again.swarmID == result.swarmID)
        #expect(store.summary(result.swarmID)?.status == .working && store.summary(result.swarmID)?.stopped == false)

        await #expect(throws: RemoteError.self) { try await store.start(prompt: "  ", sessionID: nil) }
    }

    @Test func leavingTheSampleMacClearsEverySwarm() async {
        let (model, store) = await demoStore()
        #expect(!store.swarms.isEmpty)
        await model.remote.signOut()
        await store.refreshList()
        #expect(store.swarms.isEmpty && store.details.isEmpty && store.memberships.isEmpty)
    }

    @Test func swarmsStayOutOfSightUntilTheMacHasOne() async {
        let model = AppModel()
        let saved = model.settings.dockPins
        defer { model.settings.dockPins = saved }
        model.settings.dockPins = [.tool(.swarm), .tool(.routines)]
        model.remote.loadDemo("sample")
        // Before the Mac's list is read there's no swarm: no Swarms in More, the dock or the sidebar.
        #expect(!model.swarm.hasSwarms && !model.offers(.swarm))
        #expect(model.dockPins == [.tool(.routines)])
        await model.swarm.refreshList()
        #expect(model.swarm.hasSwarms && model.offers(.swarm))
        #expect(model.dockPins == [.tool(.swarm), .tool(.routines)])
    }

    @Test func theSwarmCommandReadsItsTask() {
        #expect(ChatComposer.swarmTask("/swarm Polish the onboarding") == .some("Polish the onboarding"))
        #expect(ChatComposer.swarmTask("  /SWARM   two words \n") == .some("two words"))
        #expect(ChatComposer.swarmTask("/swarm") == .some(nil))
        #expect(ChatComposer.swarmTask("/swarm   ") == .some(nil))
        #expect(ChatComposer.swarmTask("/swarmy thing") == nil)
        #expect(ChatComposer.swarmTask("please /swarm this") == nil)
    }

    @Test func agesReadAsWordsAtEveryDistance() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        #expect(SwarmAgo.text(now - 10, now: now) == "now")
        #expect(SwarmAgo.span(now - 10, now: now) == nil)
        #expect(SwarmAgo.phrase(now - 10, now: now) == "just now")
        #expect(SwarmAgo.phrase(now - 240, now: now) == "4m ago")
        #expect(SwarmAgo.span(now - 7_200, now: now) == "2h")
        #expect(SwarmAgo.span(now - 10 * 86_400, now: now) == nil)
        #expect(SwarmAgo.phrase(now - 10 * 86_400, now: now).hasPrefix("on "))
    }
}
