import AuxCore
import Foundation
import Testing
@testable import AuxLink

@Suite struct LinkBrowseDecodingTests {
    func decode(_ json: String) throws -> LinkBrowseEvent? {
        try LinkJSON.decoder().decode(BrowseEventPayload.self, from: Data(json.utf8)).event
    }

    @Test func mapsBrowseEvents() throws {
        let source = LinkBrowseSource(id: 2, title: "HKDF", url: URL(string: "https://www.rfc-editor.org/rfc/rfc5869")!, state: .reading)
        #expect(try decode(#"{"runID":"r","type":"searching"}"#) == .searching)
        #expect(try decode(#"{"runID":"r","type":"source","source":{"id":2,"title":"HKDF","url":"https://www.rfc-editor.org/rfc/rfc5869","state":"reading"}}"#) == .source(source))
        #expect(try decode(#"{"runID":"r","type":"writing"}"#) == .writing)
        #expect(try decode(#"{"runID":"r","type":"delta","text":"Hi [1]"}"#) == .delta("Hi [1]"))
        #expect(try decode(#"{"runID":"r","type":"done"}"#) == .done)
        #expect(try decode(#"{"runID":"r","type":"failed","message":"No results"}"#) == .failed("No results"))
        #expect(try decode(#"{"runID":"r","type":"failed"}"#) == .failed("Browsing on your Mac ran into a problem."))
        #expect(try decode(#"{"runID":"r","type":"source"}"#) == nil)
        #expect(try decode(#"{"runID":"r","type":"thinking"}"#) == nil)
    }

    @Test func onlyDoneAndFailedEndARun() throws {
        let final = try ["searching", "source", "writing", "delta", "done", "failed", "thinking"].filter {
            try LinkJSON.decoder().decode(BrowseEventPayload.self, from: Data(#"{"runID":"r","type":"\#($0)"}"#.utf8)).isFinal
        }
        #expect(final == ["done", "failed"])
    }

    @Test func decodesAPageReadWithoutOptionalFields() throws {
        let page = try LinkJSON.decoder().decode(LinkPageRead.self, from: Data(#"{"url":"https://example.com/a","title":"A","text":"Body"}"#.utf8))
        #expect(page == LinkPageRead(url: URL(string: "https://example.com/a")!, title: "A", text: "Body"))
    }

    @Test func upsertsSourcesByID() {
        let url = URL(string: "https://example.com")!
        var sources: [LinkBrowseSource] = []
        sources.upsert(.init(id: 3, title: "C", url: url, state: .waiting))
        sources.upsert(.init(id: 1, title: "A", url: url, state: .waiting))
        sources.upsert(.init(id: 2, title: "B", url: url, state: .waiting))
        sources.upsert(.init(id: 1, title: "A", url: url, state: .read))
        sources.upsert(.init(id: 3, title: "C", url: url, state: .skipped))
        #expect(sources.map(\.id) == [1, 2, 3])
        #expect(sources.map(\.state) == [.read, .waiting, .skipped])
    }
}

@MainActor
@Suite(.serialized) struct LinkBrowseClientTests {
    func connect(to mac: FakeMac) async throws -> LinkClient {
        let client = LinkClient(deviceName: "Phone", store: MemoryLinkStore())
        client.useBonjour = false
        try await client.pair(with: mac.invitation)
        #expect(client.state == .connected)
        return client
    }

    nonisolated static func event(_ runID: String, _ type: String, _ extra: String = "") -> FakeMac.Reply {
        .send(#"{"event":"browse.event","data":{"runID":"\#(runID)","type":"\#(type)"\#(extra.isEmpty ? "" : ",\(extra)")}}"#)
    }

    @Test func streamsABrowseRun() async throws {
        let mac = try await FakeMac { request in
            guard request.method == "browse.start" else { return nil }
            let source = #""source":{"id":1,"title":"Wiki","url":"https://en.wikipedia.org/wiki/Tea","state":"#
            return [
                .send(#"{"id":\#(request.id),"result":{"runID":"run-1"}}"#),
                Self.event("run-1", "searching"),
                Self.event("run-1", "source", source + #""waiting"}"#),
                Self.event("other", "delta", #""text":"Not this run""#),
                Self.event("run-1", "thinking"),
                Self.event("run-1", "source", source + #""read"}"#),
                Self.event("run-1", "writing"),
                Self.event("run-1", "delta", #""text":"Tea is a drink [1].""#),
                Self.event("run-1", "done"),
                Self.event("run-1", "delta", #""text":"After done""#),
            ]
        }
        defer { mac.stop() }
        let client = try await connect(to: mac)
        defer { client.forget() }
        #expect(client.canBrowseOnMac && client.canReadPagesOnMac)

        var events: [LinkBrowseEvent] = []
        for try await event in client.browse(query: "what is tea", spaceID: "space-research") {
            events.append(event)
        }
        let wiki = { (state: LinkBrowseSource.State) in
            LinkBrowseEvent.source(.init(id: 1, title: "Wiki", url: URL(string: "https://en.wikipedia.org/wiki/Tea")!, state: state))
        }
        #expect(events == [.started(runID: "run-1"), .searching, wiki(.waiting), wiki(.read), .writing, .delta("Tea is a drink [1]."), .done])

        let start = try await mac.request("browse.start")
        #expect(start.string("query") == "what is tea")
        #expect(start.string("spaceID") == "space-research")
    }

    @Test func cancellingEndsTheRunWithDone() async throws {
        let mac = try await FakeMac { request in
            switch request.method {
            case "browse.start":
                [.send(#"{"id":\#(request.id),"result":{"runID":"run-2"}}"#), Self.event("run-2", "searching")]
            case "browse.cancel":
                [.send(#"{"id":\#(request.id),"result":{}}"#), Self.event(request.string("runID") ?? "", "done")]
            default:
                nil
            }
        }
        defer { mac.stop() }
        let client = try await connect(to: mac)
        defer { client.forget() }

        var events: [LinkBrowseEvent] = []
        for try await event in client.browse(query: "tea", spaceID: nil) {
            events.append(event)
            if event == .searching { try await client.cancelBrowse(runID: "run-2") }
        }
        #expect(events == [.started(runID: "run-2"), .searching, .done])
        #expect(try await mac.request("browse.cancel").string("runID") == "run-2")
        #expect(try await mac.request("browse.start").string("spaceID") == nil)
    }

    @Test func aDroppedConnectionFailsTheRun() async throws {
        let mac = try await FakeMac { request in
            guard request.method == "browse.start" else { return nil }
            return [.send(#"{"id":\#(request.id),"result":{"runID":"run-3"}}"#), Self.event("run-3", "searching"), .drop]
        }
        defer { mac.stop() }
        let client = try await connect(to: mac)
        defer { client.forget() }

        var events: [LinkBrowseEvent] = []
        await #expect(throws: LinkError.notConnected) {
            for try await event in client.browse(query: "tea", spaceID: nil) {
                events.append(event)
            }
        }
        #expect(events == [.started(runID: "run-3"), .searching])
    }

    @Test func readsAPageOnTheMac() async throws {
        let mac = try await FakeMac { request in
            guard request.method == "page.read" else { return nil }
            if request.string("url") == "https://example.com/missing" {
                return [.send(#"{"id":\#(request.id),"error":{"code":"not_found","message":"That page didn't load."}}"#)]
            }
            return [.send(#"{"id":\#(request.id),"result":{"url":"https://example.com/final","title":"Example","text":"Hello","byline":"Ann","siteName":"Example"}}"#)]
        }
        defer { mac.stop() }
        let client = try await connect(to: mac)
        defer { client.forget() }

        let page = try await client.readPage(url: URL(string: "https://example.com/start")!)
        #expect(page == LinkPageRead(url: URL(string: "https://example.com/final")!, title: "Example", text: "Hello", byline: "Ann", siteName: "Example"))
        await #expect(throws: LinkError.remote(code: "not_found", message: "That page didn't load.")) {
            try await client.readPage(url: URL(string: "https://example.com/missing")!)
        }
    }

    @Test func gatesOnTheMacsCapabilities() async throws {
        let unpaired = LinkClient(deviceName: "Phone", store: MemoryLinkStore())
        #expect(!unpaired.canBrowseOnMac && !unpaired.canReadPagesOnMac)
        await #expect(throws: LinkError.notPaired) {
            for try await _ in unpaired.browse(query: "tea", spaceID: nil) {}
        }
        await #expect(throws: LinkError.notPaired) { try await unpaired.readPage(url: URL(string: "https://example.com")!) }

        let mac = try await FakeMac(capabilities: ["state", "agent"])
        defer { mac.stop() }
        let client = try await connect(to: mac)
        defer { client.forget() }
        #expect(!client.canBrowseOnMac && !client.canReadPagesOnMac)
        let unsupported = LinkError.remote(code: "unsupported", message: "Fake Mac needs a newer version of Aux for this.")
        await #expect(throws: unsupported) {
            for try await _ in client.browse(query: "tea", spaceID: nil) {}
        }
        await #expect(throws: unsupported) { try await client.readPage(url: URL(string: "https://example.com")!) }
        #expect(!mac.requests.contains { $0.method == "browse.start" || $0.method == "page.read" })

        client.disconnect()
        #expect(!client.canBrowseOnMac)
    }

    @Test func agentTurnsStillStream() async throws {
        let mac = try await FakeMac { request in
            guard request.method == "agent.chat.send" else { return nil }
            let turn = { (kind: String, extra: String) in
                FakeMac.Reply.send(#"{"event":"agent.turn","data":{"chatID":"c1","turnID":"t1","kind":"\#(kind)"\#(extra)}}"#)
            }
            return [
                .send(#"{"id":\#(request.id),"result":{"chatID":"c1","turnID":"t1"}}"#),
                turn("text", #","text":"Hi""#),
                .send(#"{"event":"browse.event","data":{"runID":"t1","type":"delta","text":"Wrong stream"}}"#),
                turn("done", ""),
            ]
        }
        defer { mac.stop() }
        let client = try await connect(to: mac)
        defer { client.forget() }

        var events: [AgentTurnEvent] = []
        for try await event in client.sendToAgent(text: "Hello", chatID: nil, context: nil) {
            events.append(event)
        }
        #expect(events == [.started(chatID: "c1", turnID: "t1"), .textDelta("Hi"), .done])
    }
}
