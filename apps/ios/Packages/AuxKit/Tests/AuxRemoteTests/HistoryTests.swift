import Foundation
import Testing
@testable import AuxRemote

struct HistoryTests {
    private func page(_ ordinals: [Int], revision: Int = 2, older: Int? = nil, version: Int = 1) throws -> RemoteHistoryPage {
        var response: [String: JSONValue] = [
            "transcriptRevision": .number(Double(revision)),
            "turns": .array(ordinals.map {
                ["id": .string("turn-\($0)"), "ordinal": .number(Double($0)), "status": "completed", "bodyVersion": .number(Double(version)),
                 "input": ["role": "user", "content": .string("Question \($0)")],
                 "finalMessage": [["role": "assistant", "content": .string("Answer \($0)")]]]
            }),
        ]
        if let older { response["nextCursor"] = .number(Double(older)) }
        return try RemoteHistoryPage(json: .object(response))
    }

    @Test func theReopenedChatUsesTheCurrentMacTurnsDurableStart() throws {
        let older: JSONValue = ["id": "previous", "ordinal": 1, "status": "completed", "startedAt": 1_700_000_000_000]
        let active: JSONValue = ["id": "current", "ordinal": 2, "status": "working", "startedAt": 1_700_000_120_000]
        let page = try RemoteHistoryPage(json: ["transcriptRevision": 3, "turns": [older, active]])
        let ended = try RemoteHistoryPage(json: ["transcriptRevision": 3, "turns": [older]])
        let expected = Date(timeIntervalSince1970: 1_700_000_120)

        #expect(page.activeTurnStartedAt == expected)
        #expect(ended.activeTurnStartedAt == nil)
        var reopened = RemoteTranscript()
        let reply = RemoteMessage(role: "assistant", parts: [], timestamp: expected + 20)
        reopened.load([.user("Review", at: expected), reply], running: true, startedAt: page.activeTurnStartedAt)
        reopened.apply(.ready(running: true))
        #expect(reopened.workingSince == expected)

        reopened.apply(.event(runID: "first", seq: 4, event: ["type": "agent_end"]))
        reopened.appendLocalPrompt("Follow up", at: expected + 40)
        reopened.setRunning(true)
        #expect(reopened.workingSince == nil)
        reopened.apply(.event(runID: "next", seq: 1, event: ["type": "message_start", "message": [
            "role": "assistant", "content": [], "timestamp": 1_700_000_163_000
        ]]))
        #expect(reopened.workingSince == expected + 43)
    }

    @Test func aNativeCodexImageSurvivesReplayASettledReloadAndTheFilesChannel() async throws {
        let bytes = try #require(Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jio4AAAAASUVORK5CYII="))
        let path = "artifacts/codex-image-112233aabbccddee.png"
        let message: JSONValue = [
            "role": "toolResult", "toolName": "generate_image", "toolCallId": "cli_draw", "isError": false,
            "timestamp": 2, "content": [["type": "text", "text": "Saved the image."]],
            "details": ["providerName": "Codex", "images": [
                ["path": .string(path), "mimeType": "image/png", "bytes": .number(Double(bytes.count))],
                ["path": "artifacts/other.png", "mimeType": "image/png", "bytes": 10],
                ["path": .string(path), "mimeType": "image/png", "bytes": 0.5],
                ["path": .string(path), "mimeType": "image/webp", "bytes": 10],
            ]],
        ]
        let prompt: JSONValue = ["role": "user", "content": "Draw a tile"]
        let answer: JSONValue = ["role": "assistant", "content": "Here it is."]
        var live = RemoteTranscript(messages: try [prompt, answer].map { try #require(RemoteMessage(json: $0)) })
        for sequence in 1...2 {
            live.apply(.event(runID: "run", seq: sequence, event: ["type": "message_end", "message": message]))
        }
        let received = try #require(live.items().last?.generatedImages.first)
        #expect(live.items().last?.generatedImages == [received])
        #expect(received.bytes == bytes.count)

        let fixture: JSONValue = ["transcriptRevision": 7, "turns": [
            ["id": "turn", "ordinal": 3, "status": "completed", "hasBody": true,
             "input": [prompt], "finalMessage": [answer], "imageResults": [message, message]],
        ]]
        let restored = try RemoteHistoryPage(json: fixture)
        var window = RemoteHistoryWindow()
        window.refresh(restored)
        let turn = try #require(window.turns.first)
        let reply = try #require(RemoteTranscript(messages: window.messages(of: turn)).items().last)
        #expect(reply.text == "Here it is.")
        #expect(reply.generatedImages == [received])

        let socket = FakeSocket([
            #"{"op":"ready"}"#,
            #"{"op":"chunk","id":"image-file","data":"\#(bytes.base64EncodedString())"}"#,
            #"{"op":"end","id":"image-file","bytes":\#(bytes.count)}"#,
        ])
        let file = try await RemoteControl.readFile(received.path, id: "image-file", over: socket, maxBytes: received.bytes)
        #expect(file == bytes)
        #expect(socket.sent == [["op": "get", "id": "image-file", "path": .string(path)]])

        let destination = FileManager.default.temporaryDirectory.appending(path: "\(UUID().uuidString)-image.png")
        defer { try? FileManager.default.removeItem(at: destination) }
        let diskSocket = FakeSocket([
            #"{"op":"ready"}"#,
            #"{"op":"chunk","id":"image-disk","data":"\#(bytes.base64EncodedString())"}"#,
            #"{"op":"end","id":"image-disk","bytes":\#(bytes.count)}"#,
        ])
        let written = try await RemoteControl.readFileToURL(received.path, id: "image-disk", over: diskSocket, to: destination, maxBytes: received.bytes)
        #expect(written == received.bytes)
        #expect(try Data(contentsOf: destination) == bytes)
        #expect(diskSocket.sent == [["op": "get", "id": "image-disk", "path": .string(path)]])
    }

    @Test func aCompletedCliAnswerStaysVisibleBesideItsToolsAndTrailingActivity() throws {
        let answer: JSONValue = ["role": "assistant", "timestamp": 2000, "content": [
            ["type": "text", "text": "The app is running at http://localhost:3000."],
            ["type": "toolCall", "id": "start", "name": "Bash", "arguments": ["command": "npm run dev"]],
        ]]
        let fixture: JSONValue = ["transcriptRevision": 1, "turns": [
            ["id": "cli", "ordinal": 1, "status": "completed", "bodyVersion": 1,
             "input": ["role": "user", "content": "Make a simple app and run it locally"],
             "finalMessage": answer,
             "trailingMessages": [
                ["role": "assistant", "content": [["type": "toolCall", "id": "check", "name": "Bash", "arguments": ["command": "curl localhost:3000"]]]],
                ["role": "toolResult", "toolCallId": "check", "content": "OK"],
             ]],
        ]]
        var window = RemoteHistoryWindow()
        window.refresh(try RemoteHistoryPage(json: fixture))
        let turn = try #require(window.turns.first)
        let reply = try #require(window.items(of: turn).last)
        #expect(reply.text == "The app is running at http://localhost:3000.")
        #expect(reply.steps.map(\.id) == ["start", "check"])
        #expect(!reply.isStreaming)

        let expanded = window.expand(turn, revision: 1, messages: turn.summary)
        #expect(expanded)
        #expect(window.items(of: turn).last == reply)
        window.refresh(try RemoteHistoryPage(json: fixture))
        #expect(window.items(of: turn).last == reply)
    }

    @Test func olderPagesStayInOrderAndRefreshesDoNotDuplicateTheLatestTurn() throws {
        var window = RemoteHistoryWindow()
        window.refresh(try page([11, 12, 13], older: 11))
        let prepended = window.prepend(try page([8, 9, 10], older: 8), requested: 11)
        #expect(prepended)
        window.refresh(try page([12, 13, 14], older: 12))
        #expect(window.olderCursor == 8)
        #expect(window.turns.map(\.ordinal) == Array(8...14))
        let first = try #require(window.turns.first)
        #expect(window.messages(of: first).map(\.text) == ["Question 8", "Answer 8"])
        let duplicateAccepted = try window.prepend(page([8, 9, 10]), requested: 11)
        #expect(!duplicateAccepted)
        #expect(window.turns.count == 7)
    }

    @Test func aRewindOrEditDoesNotCombineOldAndNewRevisions() throws {
        var window = RemoteHistoryWindow()
        window.refresh(try page([11, 12, 13], older: 11))
        let turn = try #require(window.turns.first)
        let expanded = window.expand(turn, revision: 2, messages: [.user("Previously expanded")])
        #expect(expanded)
        window.refresh(try page([10, 11, 12], revision: 3, older: 10))
        #expect(!window.expanded(turn.id))
        let stalePageAccepted = try window.prepend(page([7, 8, 9], older: 7), requested: 10)
        let staleExpansionAccepted = window.expand(turn, revision: 2, messages: [.user("Stale")])
        #expect(!stalePageAccepted)
        #expect(!staleExpansionAccepted)
        #expect(window.turns.map(\.ordinal) == [10, 11, 12])
    }

    @Test func turnOverviewCannotAddressAnUnindexedLegacyMessage() throws {
        let error = RemoteError(code: "LEGACY_HISTORY", message: "This Mac chat has older transcript records.")
        #expect(throws: error) {
            try RemoteHistoryPage(json: ["transcriptRevision": 1, "turns": [["ordinal": 3, "id": .null]]])
        }
    }

    @Test func loadsRecentTurnsThroughTheBoundedProcedure() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            guard request.path.hasSuffix("/sessions.turns.list") else {
                return .init(status: 500, body: ["message": "Unexpected broad history request"])
            }
            return .init(body: ["result": ["transcriptRevision": 5, "turns": [], "nextCursor": 100]])
        }
        let page = try await fake.client.historyPage(of: "chat", host: "mac", olderThan: 200, limit: 6)
        #expect(page.revision == 5)
        #expect(page.olderCursor == 100)
        let request = try #require(fake.requests.first)
        #expect(request.body["sessionId"]?.string == "chat")
        #expect(request.body["cursor"]?.int == 200)
        #expect(request.body["limit"]?.int == 6)
        #expect(request.body["includeActivity"]?.bool == true)
        #expect(request.body["includeRows"]?.bool == true)
        #expect(page.messageRows == nil)
        #expect(fake.requests.count == 1)
    }

    @Test func pagedRowsStayScopedToTheirSettledAndActiveTurns() async throws {
        let page = try RemoteHistoryPage(json: [
            "transcriptRevision": 5,
            "turns": [
                ["id": "older", "ordinal": 9999, "status": "completed", "input": ["role": "user", "content": "First"]],
                ["id": "active", "ordinal": 10000, "status": "running", "input": ["role": "user", "content": "Next"]],
            ],
            "messageRows": [
                ["id": "new-id", "turnId": "active", "role": "user"],
                ["id": "old-id", "turnId": "older", "role": "user"],
            ],
        ])
        let rows = try #require(page.messageRows)
        var window = RemoteHistoryWindow()
        window.refresh(page)
        window.applyMessageRows(rows)
        #expect(window.turns.map { $0.summary.first?.id } == ["old-id", "new-id"])
        #expect(page.activeRows(in: rows).map(\.id) == ["new-id"])
        #expect(try JSONDecoder().decode(RemoteHistoryPage.self, from: JSONEncoder().encode(page)) == page)
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(body: ["result": []]) }
        let empty = try await fake.client.messageRows(of: "chat", turnIDs: [], host: "mac")
        #expect(empty.isEmpty && fake.requests.isEmpty)
        _ = try await fake.client.messageRows(of: "chat", turnIDs: page.turns.map(\.id), host: "mac")
        #expect(fake.requests.first?.body["turnIds"] == ["older", "active"])
    }

    @Test func aSettledOverviewShowsCitationsSubagentsAppsAndErrorsWithoutOpeningActivity() throws {
        let fixture: JSONValue = ["transcriptRevision": 1, "turns": [
            ["id": "turn", "ordinal": 1, "status": "interrupted", "error": "Lost the provider connection.",
             "input": ["role": "user", "content": "Find it"],
             "activityMessages": [
                ["role": "assistant", "content": [
                    ["type": "text", "text": "I’ll check the sources."],
                    ["type": "toolCall", "id": "sources", "name": "websearch"],
                    ["type": "toolCall", "id": "agent", "name": "subagent", "arguments": ["action": "spawn", "description": "Check the files"]],
                    ["type": "toolCall", "id": "app", "name": "mcp__demo__show"],
                ]],
                ["role": "toolResult", "toolCallId": "sources", "details": ["sources": [["id": "src", "url": "https://example.com", "title": "Example"]]]],
                ["role": "toolResult", "toolCallId": "agent", "details": ["taskId": "r_subagent"]],
                ["role": "toolResult", "toolCallId": "app", "details": ["mcpApp": ["title": "Example App", "server": "demo", "result": ["content": []]]]],
             ],
             "finalMessage": ["role": "assistant", "content": "<citation refs=\"src\">Found it.</citation>"]],
        ]]
        var window = RemoteHistoryWindow()
        window.refresh(try RemoteHistoryPage(json: fixture))
        let turn = try #require(window.turns.first)
        let reply = try #require(window.items(of: turn).last)
        #expect(!window.expanded(turn.id))
        #expect(reply.text == "Found it. [1]")
        #expect(reply.sources.first?.title == "Example")
        #expect(reply.steps.first?.summary == "I’ll check the sources.")
        #expect(reply.steps.compactMap(\.subagent).first?.sessionID == "r_subagent")
        #expect(reply.steps.compactMap(\.mcpApp).first?.title == "Example App")
        #expect(reply.error == "Lost the provider connection.")
    }

    @Test func duplicateTurnIDsInRefreshAndPrependKeepLatestWithoutCrashing() throws {
        var window = RemoteHistoryWindow()
        let firstPage = try RemoteHistoryPage(json: [
            "transcriptRevision": 1,
            "turns": [
                ["id": "t1", "ordinal": 1, "bodyVersion": 1, "input": ["role": "user", "content": "One"]],
                ["id": "t2", "ordinal": 2, "bodyVersion": 1, "input": ["role": "user", "content": "Old 2"]],
            ],
            "nextCursor": 1,
        ])
        window.refresh(firstPage)
        let turn2 = try #require(window.turns.last)
        let expanded = window.expand(turn2, revision: 1, messages: [.user("Detailed 2")])
        #expect(expanded)
        #expect(window.expanded("t2"))

        // Duplicate `t2` in the same refresh payload (with updated bodyVersion on the second copy) must not crash.
        let duplicatedRefresh = try RemoteHistoryPage(json: [
            "transcriptRevision": 1,
            "turns": [
                ["id": "t2", "ordinal": 2, "bodyVersion": 1, "input": ["role": "user", "content": "Old 2"]],
                ["id": "t2", "ordinal": 2, "bodyVersion": 2, "input": ["role": "user", "content": "Updated 2"]],
                ["id": "t3", "ordinal": 3, "bodyVersion": 1, "input": ["role": "user", "content": "Three"]],
            ],
        ])
        window.refresh(duplicatedRefresh)
        #expect(window.turns.map(\.id) == ["t1", "t2", "t3"])
        #expect(window.turns.first(where: { $0.id == "t2" })?.bodyVersion == 2)
        // Changed bodyVersion invalidated the cached expanded detail.
        #expect(!window.expanded("t2"))

        // Prepend with duplicate IDs also deduplicates cleanly.
        let duplicatedPrepend = try RemoteHistoryPage(json: [
            "transcriptRevision": 1,
            "turns": [
                ["id": "t0", "ordinal": 0, "bodyVersion": 1, "input": ["role": "user", "content": "Zero A"]],
                ["id": "t0", "ordinal": 0, "bodyVersion": 2, "input": ["role": "user", "content": "Zero B"]],
            ],
        ])
        let prepended = window.prepend(duplicatedPrepend, requested: 1)
        #expect(prepended)
        #expect(window.turns.map(\.id) == ["t0", "t1", "t2", "t3"])
        #expect(window.turns.first?.bodyVersion == 2)
    }

    @Test func historyWindowHydratesMessageRowIDsOntoTurnItems() throws {
        var window = RemoteHistoryWindow()
        let fixture: JSONValue = ["transcriptRevision": 2, "turns": [
            ["id": "t1", "ordinal": 1,
             "input": ["role": "user", "content": "Hi", "timestamp": 1_767_225_600_000],
             "finalMessage": ["role": "assistant", "content": "Hello", "timestamp": 1_767_225_601_000]],
        ]]
        window.refresh(try RemoteHistoryPage(json: fixture))
        let rows = [
            RemoteMessageRow(id: "row-1", messageKey: "k1", role: "user", timestamp: Date(timeIntervalSince1970: 1_767_225_600)),
            RemoteMessageRow(id: "row-2", messageKey: "k2", role: "assistant", timestamp: Date(timeIntervalSince1970: 1_767_225_601)),
        ]
        window.applyMessageRows(rows)
        let turn = try #require(window.turns.first)
        #expect(window.items(of: turn).map(\.messageID) == ["row-1", "row-2"])
    }
}
