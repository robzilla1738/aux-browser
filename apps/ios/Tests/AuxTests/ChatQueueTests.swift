import AuxRemote
import Foundation
import Testing
@testable import Aux

/// The chat's held messages, quoting a message into the composer, and the place a chat opens at.
@MainActor
struct ChatQueueTests {
    private let first = RemoteHeldMessage(kind: .queued, text: "first", timestamp: 1)
    private let second = RemoteHeldMessage(kind: .queued, text: "second", timestamp: 2)
    private let third = RemoteHeldMessage(kind: .queued, text: "third", timestamp: 3)

    @Test func movingUpGoesBeforeTheOneItPassed() throws {
        let move = try #require(AppModel.moving(third, by: -1, in: [first, second, third]))
        #expect(move.queue.map(\.text) == ["first", "third", "second"])
        #expect(move.before == second)
    }

    @Test func movingDownToTheEndGoesBeforeNothing() throws {
        let move = try #require(AppModel.moving(second, by: 1, in: [first, second, third]))
        #expect(move.queue.map(\.text) == ["first", "third", "second"])
        #expect(move.before == nil)
    }

    @Test func aMovePastEitherEndIsRefused() {
        #expect(AppModel.moving(first, by: -1, in: [first, second]) == nil)
        #expect(AppModel.moving(second, by: 1, in: [first, second]) == nil)
        #expect(AppModel.moving(third, by: -1, in: [first, second]) == nil)
    }

    @Test func aQuoteSitsAboveWhatWasTyped() {
        #expect(MessageMenu.quoting("Ship it\n\nthen tag", into: "") == "> Ship it\n>\n> then tag\n\n")
        #expect(MessageMenu.quoting("  Ship it ", into: "Why? ") == "> Ship it\n\nWhy?")
    }

    @Test func aChatOpensWhereItWasLeft() {
        let chat = "chat-\(UUID().uuidString)"
        #expect(ChatReadPlaces.place(in: chat) == nil)
        ChatReadPlaces.remember("m3", in: chat)
        #expect(ChatReadPlaces.place(in: chat) == "m3")
        ChatReadPlaces.remember(nil, in: chat)
        #expect(ChatReadPlaces.place(in: chat) == nil)
    }
}
