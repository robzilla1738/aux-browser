import Foundation
import Testing
@testable import AuxRemote

struct HeldMessageTests {
    @Test func heldMessagesKeepTheirTimestampAndContentToSendBack() throws {
        let content: JSONValue = [["type": "text", "text": "Then run the tests"], ["type": "image", "mimeType": "image/png", "data": "AA=="]]
        let session = try #require(RemoteSession(json: [
            "id": "s1", "status": "running",
            "steeringMessages": [["role": "user", "content": "Use the new name", "timestamp": 1_765_000_000_123]],
            "queuedMessages": [["role": "user", "content": content, "timestamp": 1_765_000_000_456], ["role": "assistant", "content": "skip"]],
        ]))
        #expect(session.steeringMessages == ["Use the new name"] && session.queuedMessages == ["Then run the tests"])
        let queued = try #require(session.heldMessages.last)
        #expect(queued.kind == .queued && queued.timestamp == 1_765_000_000_456)
        #expect(queued.json == ["role": "user", "content": content, "timestamp": .number(1_765_000_000_456)])
    }

    @Test func settingTextsKeepsTheMacsPlaceForUnchangedOnes() throws {
        var session = try #require(RemoteSession(json: [
            "id": "s1", "status": "running",
            "queuedMessages": [["role": "user", "content": "First", "timestamp": 10], ["role": "user", "content": "Second", "timestamp": 20]],
        ]))
        session.queuedMessages = ["Second", "Third"]
        #expect(session.heldMessages.map(\.timestamp) == [20, 1])
        session.steeringMessages = ["Now"]
        #expect(session.heldMessages.map(\.kind) == [.steering, .queued, .queued])
    }

    @Test func aCompareStartNamesEachModelsChat() throws {
        let start = try #require(RemoteCompareStart(json: ["id": "cmp_1", "chats": [["sessionId": "a"], ["error": "No key"]]]))
        #expect(start.groupID == "cmp_1" && start.started == ["a"] && start.chats.last?.error == "No key")
    }
}
