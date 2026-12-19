import Foundation
import Testing
@testable import AuxRemote

/// The files half of a rewind: the plan is a read, and the rewind and its undo carry the command ID the Mac expects.
struct CodeRewindTests {
    @Test func aRewindPlanReadsWhetherAndWhyNot() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            request.body["messageId"]?.string == "m1"
                ? .init(body: ["result": ["available": true]])
                : .init(body: ["result": ["available": false, "reason": "Stop the agent before rewinding."]])
        }
        #expect(try await fake.client.codeRewindPlan("s1", toMessageID: "m1", host: "h1") == RemoteRewindPlan(available: true))
        let refused = try await fake.client.codeRewindPlan("s1", toMessageID: "m2", host: "h1")
        #expect(!refused.available && refused.reason == "Stop the agent before rewinding.")
        let sent = try #require(fake.requests(to: "/remote/hosts/h1/trpc/code.rewindPlan").first)
        #expect(sent.body == ["sessionId": "s1", "messageId": "m1"])
        #expect(RemoteControl.queries.contains("code.rewindPlan"))
    }

    @Test func aRewindAndItsUndoSendTheirCommandIDs() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            request.path.hasSuffix("/code.rewind") ? .init(body: ["result": ["rewound": true]]) : .init(body: ["result": ["undone": true]])
        }
        let rewind = UUID(), undo = UUID()
        try await fake.client.codeRewind("s1", toMessageID: "m1", commandID: rewind, host: "h1")
        try await fake.client.codeUndoRewind("s1", commandID: undo, host: "h1")
        let rewound = try #require(fake.requests(to: "/remote/hosts/h1/trpc/code.rewind").first)
        #expect(rewound.body == ["sessionId": "s1", "messageId": "m1", "commandId": .string(rewind.uuidString.lowercased())])
        let undone = try #require(fake.requests(to: "/remote/hosts/h1/trpc/code.undoRewind").first)
        #expect(undone.body == ["sessionId": "s1", "commandId": .string(undo.uuidString.lowercased())])
        #expect(!RemoteControl.queries.contains("code.rewind") && !RemoteControl.queries.contains("code.undoRewind"))
    }
}
