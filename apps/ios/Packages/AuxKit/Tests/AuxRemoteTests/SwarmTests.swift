import Foundation
import Testing
@testable import AuxRemote

@Suite struct SwarmTests {
    // MARK: Decoding

    @Test func aPostReadsEveryFieldTheMacSends() throws {
        let message = try #require(SwarmMessage(json: json("""
        {"seq": 12, "agent": "designer", "text": "@coordinator [done] cards laid out, see #9 @#ui",
         "time": "2026-12-01T10:00:00Z", "channel": "ui", "kind": "message",
         "mentions": ["Coordinator"], "channelMentions": ["ui"], "all": false, "extra": {"ignored": true}}
        """)))
        #expect(message.seq == 12 && message.agent == "designer" && message.channel == "ui" && message.kind == .message)
        #expect(message.mentions == ["coordinator"])
        #expect(message.channelMentions == ["ui"])
        #expect(!message.all)
        #expect(message.time == ISO8601DateFormatter().date(from: "2026-12-01T10:00:00Z"))
        #expect(message.marker == .done)
        #expect(message.names("coordinator") && !message.names("copy"))
    }

    @Test func aPostWithOnlyItsNumberStillReadsAndWorksOutItsMentions() throws {
        let message = try #require(SwarmMessage(json: json(#"{"seq": 3, "text": "@parser and @all, [stall] on #2"}"#)))
        #expect(message.agent == "swarm" && message.channel == "main" && message.kind == .message)
        #expect(message.mentions == ["parser"])
        #expect(message.all)
        #expect(message.marker == .stall && message.marker?.isProblem == true)
        // `@parser` names the numbered group.
        #expect(message.names("parser-2"))
        #expect(SwarmMessage(json: json(#"{"agent": "a", "text": "no number"}"#)) == nil)
    }

    @Test func controlBriefUserAndUnknownKindsReadAsThemselves() throws {
        let control = try #require(SwarmMessage(json: json("""
        {"seq": 4, "agent": "coordinator", "text": "", "kind": "control",
         "control": {"op": "create", "channel": "qa", "topic": "Tests", "members": ["tests"]}}
        """)))
        #expect(control.kind == .control && control.isQuiet)
        #expect(control.control == SwarmMessage.Control(op: "create", channel: "qa", topic: "Tests", members: ["tests"]))
        #expect(SwarmMessage(json: json(#"{"seq": 5, "text": "brief", "kind": "brief"}"#))?.kind == .brief)
        #expect(SwarmMessage(json: json(#"{"seq": 6, "text": "hi", "kind": "user", "agent": "you"}"#))?.kind == .user)
        #expect(SwarmMessage(json: json(#"{"seq": 7, "text": "x", "kind": "reaction"}"#))?.kind == .other("reaction"))
        #expect(SwarmMessage.Kind(raw: "reaction").raw == "reaction")
    }

    @Test func aBoardPageSortsItsPostsAndFallsBackToTheirHead() {
        let page = SwarmBoardPage(json: json("""
        {"messages": [{"seq": 9, "text": "b"}, {"seq": 8, "text": "a"}, {"nope": true}], "hasEarlier": true}
        """))
        #expect(page.messages.map(\.seq) == [8, 9])
        #expect(page.head == 9 && page.hasEarlier)
        #expect(SwarmBoardPage(json: json("{}")) == SwarmBoardPage(head: 0, messages: [], hasEarlier: false))
    }

    @Test func aSummaryReadsWithAndWithoutItsOptionalFields() throws {
        let full = try #require(SwarmSummary(json: json("""
        {"swarmId": "sw1", "coordinatorId": "s1", "title": "Polish", "cwd": "/Users/me/Code/field-notes/", "createdAt": 1764583200000,
         "updatedAt": "2026-12-01T10:05:00Z", "head": 26, "done": false, "status": "working",
         "counts": {"working": 2, "waiting": 3, "stopped": 0, "killed": 1, "total": 6},
         "lastMessage": {"seq": 26, "agent": "tests", "text": "[done] green"}, "future": [1, 2]}
        """)))
        #expect(full.id == "sw1" && full.coordinatorID == "s1" && full.title == "Polish" && full.head == 26)
        #expect(full.status == .working && full.counts.working == 2 && full.counts.live == 5)
        #expect(full.folderName == "field-notes")
        #expect(full.lastMessage?.marker == .done)
        #expect(full.createdAt != nil && full.updatedAt != nil)

        let bare = try #require(SwarmSummary(json: json(#"{"id": "sw2", "done": true}"#)))
        #expect(bare.title == "Swarm" && bare.status == .done && bare.head == 0 && bare.folderName == nil && bare.lastMessage == nil)
        #expect(SwarmSummary(json: json(#"{"swarmId": "sw3"}"#))?.status == .waiting)
        #expect(!full.stopped && !full.isArchived && !bare.stopped)
        let archived = try #require(SwarmSummary(json: json(#"{"swarmId": "sw4", "stopped": true, "archivedAt": "2026-12-09T10:00:00.000Z"}"#)))
        #expect(archived.stopped && archived.isArchived && archived.status == .stopped)
        // Aux's own board lines and a member out of quota.
        #expect(SwarmMessage(seq: 3, agent: "aux", text: "Every member was stopped from Aux", kind: .system).isFromAux)
        #expect(!SwarmMessage(seq: 4, agent: "auxiliary", text: "hi").isFromAux)
        let paused = try #require(SwarmMember(json: json(#"{"name": "tests", "state": "waiting", "quotaPaused": true, "joined": true}"#)))
        #expect(paused.quotaPaused && paused.joined)
        #expect(SwarmMember(json: json(#"{"name": "copy"}"#)).map { !$0.quotaPaused && !$0.joined } == true)
        #expect(SwarmSummary(json: json(#"{"title": "no id"}"#)) == nil)
    }

    @Test func membersAndChannelsReadAsArraysOrAsMapsKeyedByName() throws {
        let asArrays = try #require(SwarmDetail(json: json("""
        {"swarm": {"swarmId": "sw1"},
         "members": [{"name": "coordinator", "role": "coordinator", "sessionId": "s1", "state": "working",
                      "model": {"provider": "anthropic", "modelId": "claude-opus-4-5"}, "channels": ["main"]},
                     {"name": "parser-1", "role": "worker", "state": "running", "wakeMode": "anything",
                      "workspace": {"mode": "branch", "path": "/tmp/wt"}, "lastPostSeq": 4, "now": "Reading the grammar"},
                     {"name": "old", "state": "retired", "killedAt": "2026-12-01T09:00:00Z"},
                     {"role": "worker"}],
         "channels": [{"name": "main", "topic": "Everyone"}, {"name": "qa", "archived": true}],
         "graph": {"edges": [{"from": "coordinator", "to": "parser-1", "count": 3}, {"from": "x"}]}}
        """)))
        #expect(asArrays.members.map(\.name) == ["coordinator", "parser-1", "old"])
        #expect(asArrays.coordinator?.sessionID == "s1")
        #expect(asArrays.coordinator?.model?.modelId == "claude-opus-4-5")
        #expect(asArrays.coordinator?.canBeKilled == false)
        let parser = try #require(asArrays.member("Parser-1"))
        #expect(parser.state == .working && parser.wakeMode == .anything && parser.workspace.mode == .branch)
        #expect(parser.lastPostSeq == 4 && parser.now == "Reading the grammar" && parser.canBeKilled)
        let old = try #require(asArrays.member("old"))
        #expect(old.state == .killed && !old.isLive && !old.canBeKilled && old.role == .worker)
        #expect(asArrays.channels.map(\.name) == ["main", "qa"] && asArrays.channels[1].archived)
        #expect(asArrays.edges == [SwarmEdge(from: "coordinator", to: "parser-1", count: 3)])

        let asMaps = try #require(SwarmDetail(json: json("""
        {"swarmId": "sw1",
         "members": {"tests": {"role": "worker", "state": "waiting"}, "narrator": {"role": "narrator", "state": "stopped"}},
         "channels": {"main": {"topic": "Everyone"}},
         "edges": [{"from": "tests", "to": "narrator"}]}
        """)))
        #expect(asMaps.members.map(\.name) == ["narrator", "tests"])
        #expect(asMaps.member("narrator")?.role == .narrator && asMaps.member("narrator")?.state == .stopped)
        #expect(asMaps.channels.first?.name == "main")
        #expect(asMaps.edges.first?.count == 1)
        #expect(asMaps.view == nil)
        #expect(SwarmCounts(members: asMaps.members) == SwarmCounts(working: 0, waiting: 1, stopped: 1, killed: 0, total: 2))
    }

    @Test func theNarratorsViewReadsInEitherCaseAndInsideItsWrapper() throws {
        let view = try #require(SwarmView(json: json("""
        {"json": {"version": 1, "as_of_seq": 31, "updated_at": "2026-10-06T04:20:00Z",
          "headline": "Drafting a design doc.", "goal": {"title": "Ship the doc", "line": "By Friday"},
          "running_summary": "Two workers drafting", "phase": {"label": "Review", "index": 3, "total": 4},
          "progress": {"done": 2, "total": 5}, "now": {"critic": "Reading #12", "old": "Retired"},
          "attention": [
            {"id": "fyi-1", "kind": "fyi", "severity": "low", "title": "FYI", "refs": [{"seq": 2}]},
            {"id": "dec-1", "kind": "decision", "severity": "high", "title": "Decide: HTML or JSON?",
             "short": {"title": "HTML or JSON?", "line": "They disagree."},
             "refs": [{"seq": 12}, {"member": "critic"}],
             "actions": [{"type": "open_conv", "target": "coordinator", "label": "Open coordinator"},
                         {"type": "board_post", "target": 13, "label": "Jump to #13"}]},
            {"id": "fail-1", "kind": "failure", "severity": "medium", "title": "Build broke"}
          ],
          "workstreams": [
            {"id": "ws-a", "title": "Backend", "owners": ["backend"], "state": "done"},
            {"id": "ws-b", "title": "Draft", "owners": ["writer"], "state": "blocked", "note": "Waiting on #12"}
          ],
          "threads": [
            {"id": "t-done", "title": "Research", "workstreams": ["ws-a"]},
            {"id": "t-doc", "title": "Doc", "goal": "Write it", "now": "Blocked", "workstreams": ["ws-b"], "attention": ["dec-1"]}
          ],
          "milestones": [{"id": "m-6", "text": "Backend report posted", "refs": [{"seq": 6}]}, "Kickoff"],
          "risks": [{"id": "r-cost", "text": "Costs tokens"}]}}
        """)))
        #expect(view.asOfSeq == 31 && view.updatedAt != nil && view.headline == "Drafting a design doc.")
        #expect(view.goal?.title == "Ship the doc" && view.goal?.line == "By Friday")
        #expect(view.runningSummary == "Two workers drafting")
        #expect(view.phase?.index == 3 && view.phase?.total == 4)
        #expect(view.progress?.fraction == 0.4)
        #expect(view.now["critic"] == "Reading #12")
        #expect(view.rankedAttention.map(\.id) == ["dec-1", "fail-1", "fyi-1"])
        let decision = view.rankedAttention[0]
        #expect(decision.shortTitle == "HTML or JSON?" && decision.shortLine == "They disagree.")
        #expect(decision.refs.map(\.seq) == [12, nil] && decision.refs[1].member == "critic")
        #expect(decision.actions.map(\.type) == ["open_conv", "board_post"] && decision.actions[1].target == "13")
        #expect(view.orderedThreads.map(\.id) == ["t-doc", "t-done"])
        #expect(view.workstreams(in: view.orderedThreads[0]).map(\.state) == [.blocked])
        #expect(view.attention(in: view.orderedThreads[0]).map(\.id) == ["dec-1"])
        #expect(view.milestones.map(\.title) == ["Backend report posted", "Kickoff"])
        #expect(view.risks.first?.title == "Costs tokens")
        #expect(!view.isEmpty)

        let camel = try #require(SwarmView(json: json(#"{"asOfSeq": 4, "runningSummary": "Going", "attention": "not a list"}"#)))
        #expect(camel.asOfSeq == 4 && camel.runningSummary == "Going" && camel.attention.isEmpty)
        #expect(SwarmView(json: json("{}"))?.isEmpty == true)
        #expect(SwarmView(json: json(#""text""#)) == nil)
    }

    @Test func aChatsMembershipAndAStartReadAsTheSpecSaysAndUnknownsAreDropped() throws {
        #expect(SwarmMembership(json: json(#"{"swarmId": "sw1", "member": "coordinator", "coordinatorId": "s1"}"#))
            == SwarmMembership(swarmID: "sw1", member: "coordinator", coordinatorID: "s1"))
        #expect(SwarmMembership(json: json(#"{"member": "x"}"#)) == nil)
        #expect(SwarmMember.State(raw: "errored") == .stopped && SwarmMember.State(raw: "anything else") == .waiting)
        #expect(SwarmMember.Role(raw: "auditor") == .worker)
    }

    // MARK: Mentions

    @Test func mentionsCountOnlyAtAWordStart() {
        #expect(SwarmText.tokens("mail bob@example.com and @Copy-2, then @#ui and @all: see #12.") == [
            .text("mail bob@example.com and "), .mention("Copy-2"), .text(", then "), .channel("ui"), .text(" and "), .all,
            .text(": see "), .ref(12), .text("."),
        ])
        // A name never ends with a hyphen, a `#` before letters is plain, and a bare `@` is plain.
        #expect(SwarmText.tokens("@parser- done #abc @ x") == [.mention("parser"), .text("- done #abc @ x")])
        #expect(SwarmText.tokens("#12abc") == [.text("#12abc")])
        #expect(SwarmText.mentions(in: SwarmText.tokens("@A @a @b")) == ["a", "b"])
        #expect(SwarmText.refs(in: "#3 then #3 and #1") == [3, 1])
    }

    @Test func aGroupNameReachesEveryNumberedMember() {
        let members = ["coordinator", "parser-1", "parser-2", "parser-x", "parsers"]
        #expect(SwarmText.resolve("parser", among: members) == ["parser-1", "parser-2"])
        #expect(SwarmText.resolve("PARSER-2", among: members) == ["parser-2"])
        #expect(SwarmText.resolve("nobody", among: members).isEmpty)
        #expect(SwarmText.isGroup("parser", of: "parser-10") && !SwarmText.isGroup("parser", of: "parser-"))
    }

    // MARK: Graph

    @Test func theGraphCountsWhoNamesWhomAndSkipsChannelChanges() {
        let members = ["coordinator", "designer", "parser-1", "parser-2"]
        let messages = [
            SwarmMessage(seq: 1, agent: "you", text: "@coordinator go", kind: .user),
            SwarmMessage(seq: 2, agent: "coordinator", text: "@designer @parser start, @all read"),
            SwarmMessage(seq: 3, agent: "coordinator", text: "@designer again @designer"),
            SwarmMessage(seq: 4, agent: "designer", text: "@coordinator [done], also @designer"),
            SwarmMessage(seq: 5, agent: "coordinator", text: "@designer joined", kind: .control),
            SwarmMessage(seq: 6, agent: "swarm", text: "@designer restarted", kind: .system),
        ]
        let edges = SwarmGraph.edges(from: messages, members: members)
        #expect(edges == [
            SwarmEdge(from: "coordinator", to: "designer", count: 2),
            SwarmEdge(from: "coordinator", to: "parser-1", count: 1),
            SwarmEdge(from: "coordinator", to: "parser-2", count: 1),
            SwarmEdge(from: "designer", to: "coordinator", count: 1),
            SwarmEdge(from: "you", to: "coordinator", count: 1),
        ])
    }

    // MARK: Live events

    @Test func eventFramesReadAsReadyUpdatesAndErrors() throws {
        #expect(SwarmStreamEvent(text: #"{"op":"ready"}"#) == .ready)
        let frame = #"{"op":"event","name":"swarm:updated","data":{"accountId":"a","swarmId":"sw1","coordinatorId":"s1","reason":"message","head":27,"message":{"seq":27,"agent":"copy","text":"hi"}}}"#
        guard case .updated(let event) = SwarmStreamEvent(text: frame) else {
            Issue.record("Expected an update")
            return
        }
        #expect(event.swarmID == "sw1" && event.coordinatorID == "s1" && event.reason == .message && event.head == 27)
        #expect(event.message?.seq == 27)
        guard case .updated(let state) = SwarmStreamEvent(text: #"{"op":"event","name":"swarm:updated","data":{"swarmId":"sw1","reason":"mood"}}"#) else {
            Issue.record("Expected an update")
            return
        }
        #expect(state.reason == .other("mood") && state.head == nil && state.message == nil)
        #expect(SwarmStreamEvent(text: #"{"op":"error","message":"Not allowed"}"#) == .error("Not allowed"))
        #expect(SwarmStreamEvent(text: #"{"op":"event","name":"session:updated","data":{"swarmId":"sw1"}}"#) == nil)
        #expect(SwarmStreamEvent(text: #"{"op":"ping"}"#) == nil)
        #expect(SwarmStreamEvent(text: "not json") == nil)
    }

    @Test func aSwarmsStatusFollowsTheMacsRule() throws {
        func members(_ states: [String]) -> [SwarmMember] {
            states.enumerated().compactMap { SwarmMember(json: json(#"{"name": "m\#($0.offset)", "state": "\#($0.element)"}"#)) }
        }
        #expect(SwarmSummary.status(of: members(["working", "waiting"]), done: false, stopped: false) == .working)
        #expect(SwarmSummary.status(of: members(["waiting", "stopped"]), done: false, stopped: false) == .waiting)
        #expect(SwarmSummary.status(of: members(["stopped", "stopped", "killed"]), done: false, stopped: false) == .stopped)
        #expect(SwarmSummary.status(of: members(["killed"]), done: false, stopped: false) == .waiting)
        // Stop All leaves the coordinator waiting, yet the swarm reads as stopped until it works again.
        #expect(SwarmSummary.status(of: members(["waiting", "stopped"]), done: false, stopped: true) == .stopped)
        #expect(SwarmSummary.status(of: members(["working", "stopped"]), done: false, stopped: true) == .working)
        #expect(SwarmSummary.status(of: members(["working"]), done: true, stopped: true) == .done)
    }

    // MARK: Calls

    private static func swarmMac(_ answer: @escaping @Sendable (FakeServer.Request) -> JSONValue) -> FakeServer.Harness {
        FakeServer.make(credentials: signedIn()) { request in
            if request.path.hasSuffix("/remoteControl.status") {
                return .init(body: ["result": ["capabilities": ["protocolVersion": 1, "features": ["swarm-v1"]]]])
            }
            return .init(body: ["result": answer(request)])
        }
    }

    @Test func theCallsSendWhatTheSpecAsksFor() async throws {
        let fake = Self.swarmMac { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/swarm.list":
                request.body["archived"] == true
                    ? ["swarms": [["swarmId": "sw4", "archivedAt": "2026-12-09T10:00:00.000Z", "stopped": true, "status": "stopped"]]]
                    : ["swarms": [["swarmId": "sw1", "title": "One"], ["nope": true]]]
            case "/remote/hosts/h1/trpc/swarm.board": ["head": 30, "hasEarlier": false, "messages": [["seq": 29, "text": "a"], ["seq": 30, "text": "b"]]]
            case "/remote/hosts/h1/trpc/swarm.start": ["swarmId": "sw9", "sessionId": "s7", "created": true]
            case "/remote/hosts/h1/trpc/swarm.forSession": ["swarmId": "sw1", "member": "designer", "coordinatorId": "s1"]
            case "/remote/hosts/h1/trpc/swarm.setModel": [:]
            default: ["ok": true]
            }
        }
        #expect(try await fake.client.swarmList(host: "h1").map(\.id) == ["sw1"])
        #expect(fake.requests.last?.body == [:])
        let archived = try await fake.client.swarmList(archived: true, host: "h1")
        #expect(archived.map(\.id) == ["sw4"] && archived[0].isArchived && archived[0].stopped && archived[0].status == .stopped)
        #expect(fake.requests.last?.body == ["archived": true])
        try await fake.client.swarmArchive("sw1", host: "h1")
        #expect(fake.requests.last?.path == "/remote/hosts/h1/trpc/swarm.archive" && fake.requests.last?.body == ["swarmId": "sw1"])
        try await fake.client.swarmUnarchive("sw4", host: "h1")
        #expect(fake.requests.last?.path == "/remote/hosts/h1/trpc/swarm.unarchive" && fake.requests.last?.body == ["swarmId": "sw4"])

        let page = try await fake.client.swarmBoard("sw1", since: 28, limit: 900, host: "h1")
        #expect(page.messages.map(\.seq) == [29, 30])
        #expect(fake.requests.last?.body == ["swarmId": "sw1", "since": 28, "limit": 500])

        _ = try await fake.client.swarmBoard("sw1", before: 10, limit: 0, channel: "ui", host: "h1")
        #expect(fake.requests.last?.body == ["swarmId": "sw1", "before": 10, "limit": 1, "channel": "ui"])

        let started = try await fake.client.swarmStart(prompt: "Polish it", sessionID: "s7", title: "  ", host: "h1")
        #expect(started == SwarmStartResult(swarmID: "sw9", sessionID: "s7", created: true))
        #expect(fake.requests.last?.body == ["prompt": "Polish it", "sessionId": "s7"])

        let membership = try await fake.client.swarmForSession("s3", host: "h1")
        #expect(membership?.member == "designer")
        #expect(fake.requests.last?.body == ["sessionId": "s3"])

        let model = RemoteModelSelection(provider: "anthropic", modelId: "claude-sonnet-4-5")
        #expect(try await fake.client.swarmSetModel("sw1", name: "copy", model: model, host: "h1") == model)
        #expect(fake.requests.last?.body == ["swarmId": "sw1", "name": "copy", "provider": "anthropic", "modelId": "claude-sonnet-4-5"])

        try await fake.client.swarmKill("sw1", name: "copy", host: "h1")
        #expect(fake.requests.last?.path == "/remote/hosts/h1/trpc/swarm.kill")
        #expect(fake.requests.last?.body == ["swarmId": "sw1", "name": "copy"])
        try await fake.client.swarmWake("sw1", name: "copy", host: "h1")
        #expect(fake.requests.last?.path == "/remote/hosts/h1/trpc/swarm.wake")
        try await fake.client.swarmStop("sw1", host: "h1")
        #expect(fake.requests.last?.body == ["swarmId": "sw1"])
        #expect(try await fake.client.swarmRename("sw1", title: "New", host: "h1") == "New")
        #expect(fake.requests.last?.body == ["swarmId": "sw1", "title": "New"])
    }

    @Test func aMacWithoutSwarmsIsToldApartFromAFailure() async throws {
        let older = FakeServer.make(credentials: signedIn()) { request in
            if request.path.hasSuffix("/remoteControl.status") {
                return .init(body: ["result": ["capabilities": ["protocolVersion": 1, "features": ["code-review-v1"]]]])
            }
            return .init(status: 500, body: ["error": "should not be asked"])
        }
        // A chat on a Mac without swarms simply belongs to none.
        #expect(try await older.client.swarmForSession("s1", host: "h1") == nil)
        await #expect(throws: RemoteError.self) { try await older.client.swarmList(host: "h1") }
        do {
            _ = try await older.client.swarmList(host: "h1")
        } catch let error as RemoteError {
            #expect(error.offersNoSwarm)
        }
        #expect(older.requests.allSatisfy { !$0.path.contains("/swarm.") })
    }

    @Test func swarmReadsAreQueriesAndOnlyItsIdempotentControlsRepeat() {
        for name in ["swarm.list", "swarm.get", "swarm.forSession", "swarm.board"] {
            #expect(RemoteControl.queries.contains(name))
        }
        // A second wake finds the member working; a second rename sets the same title.
        for name in ["swarm.wake", "swarm.rename"] {
            #expect(RemoteControl.repeatable.contains(name))
        }
        // A second kill is refused (the member is gone), and a second stop or model switch posts to the board again.
        for name in ["swarm.kill", "swarm.stop", "swarm.setModel", "swarm.start", "swarm.archive", "swarm.unarchive"] {
            #expect(!RemoteControl.repeatable.contains(name))
        }
        #expect(RemoteFeature(rawValue: "swarm-v1") == .swarm)
        #expect(RemoteFeature(rawValue: "swarm-events-v1") == .swarmEvents)
    }
}
