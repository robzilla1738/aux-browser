import Foundation
import Testing
@testable import AuxRemote

struct RemoteGoalTests {
    @Test func draftCommandRequiresAnExactTokenAndPreservesTheObjective() {
        #expect(RemoteGoalCommand(draft: "/goalpost") == nil)
        #expect(RemoteGoalCommand(draft: "Explain /goal") == nil)
        #expect(RemoteGoalCommand(draft: " /goal ") == .show)
        #expect(RemoteGoalCommand(draft: "/goal Pause") == .pause)
        #expect(RemoteGoalCommand(draft: "/goal\nRESUME") == .resume)
        #expect(RemoteGoalCommand(draft: "/goal clear ") == .clear)
        #expect(RemoteGoalCommand(draft: "/goal  Pause the deploy\nThen check it. ") == .set("Pause the deploy\nThen check it."))
    }

    @Test func liveUpdatesCarryTheGoalAndAnEmptyRecordClearsIt() throws {
        let event = RemoteSessionEvent(text: """
        {"op":"event","name":"session:updated","data":{"sessionId":"s","session":{"id":"s","status":"running",
        "toolState":{"goal":{"id":"g","objective":"Verify it","status":"active","phase":"checking","round":127}}}}}
        """)
        guard case .updated(let session, _) = try #require(event) else { Issue.record("Expected a chat update"); return }
        let goal = try #require(session.goal)
        #expect(goal.state == "Checking")
        #expect(goal.round == 127 && goal.maxRounds == nil)
        #expect(session.listRow.goal == nil)
        #expect(session.listRow.keepingRecordFields(of: session).goal == goal)
        let saved = try JSONEncoder().encode(session)
        #expect(try JSONDecoder().decode(RemoteSession.self, from: saved).goal == nil)
        let cleared = try #require(RemoteSession(json: ["id": "s", "toolState": [:]]))
        #expect(session.updated(by: cleared).goal == nil)
    }

    @Test func olderLimitsAndTheLatestCheckAreUnderstood() {
        func goal(status: String, cause: String, round: JSONValue = 100) -> RemoteGoal? {
            RemoteGoal(json: ["id": "g", "objective": "Finish", "status": .string(status), "cause": .string(cause),
                              "round": round, "maxRounds": 100, "reason": "Still waiting for approval"])
        }
        #expect(goal(status: "paused", cause: "rounds")?.detail == "Reached the limit of 100 rounds")
        #expect(goal(status: "paused", cause: "stalled")?.detail?.contains("Still waiting for approval") == true)
        #expect(goal(status: "blocked", cause: "")?.state == "Blocked")
        #expect(goal(status: "done", cause: "")?.state == "Done")
        #expect(goal(status: "unknown", cause: "") == nil)
        #expect(goal(status: "paused", cause: "idle", round: 1.2) == nil)
    }

    @Test func settingAGoalAttachesTheDraftOnlyToItsFirstRound() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            if request.path.hasSuffix("/remoteControl.status") {
                return .init(body: ["result": ["capabilities": ["protocolVersion": 1, "features": ["chat-goals-v1"]]]])
            }
            guard request.path.hasSuffix("/sessions.goal") else { return .init(status: 404, body: [:]) }
            return .init(body: ["result": ["id": "s", "status": "running", "toolState": ["goal": [
                "id": "g", "objective": "Review", "round": 1, "status": "active",
            ]]]])
        }
        let file = RemoteAttachment(id: "f", name: "a.txt", mimeType: "text/plain", path: "./attachments/a.txt")
        let chat = try await fake.client.goal(.set("Review"), in: "s", host: "h1", context: "Review the page", attachments: [file])
        #expect(chat.goal?.objective == "Review")
        let request = try #require(fake.requests.last?.body)
        #expect(request["sessionId"] == "s")
        #expect(request["action"] == "set" && request["objective"] == "Review")
        #expect(request["message"]?[0]?["attachments"] == [file.json])
        #expect(request["message"]?[1]?["content"]?[0]?["text"] == "Review the page")
        #expect(RemoteGoalCommand.clear.input(session: "s", context: "unused", attachments: [file]) == ["action": "clear", "sessionId": "s"])
        #expect(RemoteGoalCommand.resume.input(session: "s", context: nil, attachments: []) == ["action": "resume", "sessionId": "s"])
        #expect(RemoteGoalCommand.set("Fix").input(session: "s", context: nil, attachments: [])?["message"] == nil)
    }

    @Test func anOlderChannelNeverReceivesAnUnsupportedCall() async {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(body: ["result": [:]]) }
        await #expect(throws: RemoteControl.notOffered) {
            try await fake.client.goal(.pause, in: "s", host: "h1")
        }
        #expect(fake.requests.allSatisfy { $0.path.hasSuffix("/remoteControl.status") })
    }
}
