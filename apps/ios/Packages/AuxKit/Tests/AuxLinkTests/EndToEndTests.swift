import AuxCore
import Foundation
import Testing
@testable import AuxLink

/// Run with `node tools/test-link.mjs` from apps/ios to start a fresh local server and HTTP fixture.
@MainActor
@Suite(.enabled(if: ProcessInfo.processInfo.environment["AUX_LINK_E2E"] == "1"), .serialized)
struct EndToEndTests {
    func invitationURL() throws -> URL {
        if let text = ProcessInfo.processInfo.environment["AUX_LINK_URL"], let url = URL(string: text) { return url }
        let file = URL(filePath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "tools/aux-link-dev-server/.state/invitation.txt")
        let text = try String(contentsOf: file, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
        return try #require(URL(string: text))
    }

    func waitUntil(_ timeout: Duration = .seconds(10), _ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + timeout
        while !condition() {
            guard ContinuousClock.now < deadline else { throw LinkError.timedOut }
            try await Task.sleep(for: .milliseconds(50))
        }
    }

    @Test func pairsFetchesAndResumes() async throws {
        let client = LinkClient(deviceName: "AuxKit E2E", store: MemoryLinkStore())
        let started = ContinuousClock.now
        try await client.pair(with: PairingInvitation(url: invitationURL()))
        print("Paired in \(ContinuousClock.now - started) with \(client.macInfo?.name ?? "?")")
        #expect(client.state == .connected)
        #expect(client.macInfo?.capabilities.contains("agent") == true)

        try await waitUntil { client.snapshot != nil }
        let snapshot = try #require(client.snapshot)
        print("Snapshot r\(snapshot.revision): \(snapshot.spaces.map(\.name)), \(snapshot.tabs.count) tabs, \(snapshot.chats.count) chats")
        #expect(snapshot.spaces.count == 3)

        let url = URL(string: "https://example.com/aux-link-e2e")!
        try await client.openTab(url: url, spaceID: snapshot.spaces[2].id)
        try await waitUntil { client.snapshot?.tabs.contains { $0.url == url } == true }

        #expect(await client.favicon(for: URL(string: "https://github.com/")!)?.prefix(4) == Data([0x89, 0x50, 0x4E, 0x47]))

        var events: [AgentTurnEvent] = []
        for try await event in client.sendToAgent(text: "Please send the weekly report", chatID: nil, context: nil) {
            events.append(event)
            if case .approvalRequested(let approval) = event {
                try await client.respond(toApproval: approval.id, allow: true)
            }
        }
        guard case .started(let chatID, _) = events.first else {
            Issue.record("The turn didn't start with .started: \(events)")
            return
        }
        #expect(events.last == .done)
        #expect(events.contains { if case .approvalRequested = $0 { true } else { false } })
        let reply = events.compactMap { if case .textDelta(let text) = $0 { text } else { nil } }.joined()
        print("Agent said: \(reply)")
        #expect(reply.contains("dev server"))
        let messages = try await client.chatMessages(chatID: chatID)
        #expect(messages.map(\.role) == [.user, .assistant])

        #expect(client.canBrowseOnMac && client.canReadPagesOnMac)
        var browse: [LinkBrowseEvent] = []
        var sources: [LinkBrowseSource] = []
        for try await event in client.browse(query: "Is green tea good for you?", spaceID: snapshot.spaces[2].id) {
            browse.append(event)
            if case .source(let source) = event { sources.upsert(source) }
        }
        guard case .started = browse.first else {
            Issue.record("The browse didn't start with .started: \(browse)")
            return
        }
        #expect(browse.last == .done)
        #expect(sources.map(\.id) == [1, 2, 3, 4, 5])
        #expect(sources.map(\.state) == [.read, .read, .read, .read, .skipped])
        let answer = browse.compactMap { if case .delta(let text) = $0 { text } else { nil } }.joined()
        print("Browse answer:\n\(answer)")
        #expect((1 ... 4).allSatisfy { answer.contains("[\($0)]") })

        var cancelled: [LinkBrowseEvent] = []
        for try await event in client.browse(query: "tea", spaceID: nil) {
            cancelled.append(event)
            if event == .searching, case .started(let runID) = cancelled.first {
                try await client.cancelBrowse(runID: runID)
            }
        }
        #expect(cancelled.last == .done)
        #expect(!cancelled.contains(.writing))

        let fixture = try #require(ProcessInfo.processInfo.environment["AUX_LINK_PAGE_URL"])
        let page = try await client.readPage(url: #require(URL(string: fixture)))
        print("Read \(page.url): “\(page.title)”, \(page.text.count) characters")
        #expect(page.title == "Field notes")
        #expect(page.text.contains("The trail opens at sunrise."))

        client.disconnect()
        #expect(client.state == .offline(reason: "Disconnected"))
        client.connect()
        try await waitUntil { client.state == .connected && client.snapshot != nil }
        try await client.closeTab(id: #require(client.snapshot?.tabs.first { $0.url == url }?.id))
        try await waitUntil { client.snapshot?.tabs.contains { $0.url == url } == false }
        client.forget()
        #expect(client.state == .unpaired)
    }
}
