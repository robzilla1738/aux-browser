import CoreGraphics
import Testing
@testable import Aux

struct TranscriptPlacementTests {
    @Test func aTranscriptOpensWhereYouLeftItAtItsEndOrAtItsTop() {
        let ids = ["m1", "m2", "m3"]
        #expect(TranscriptPlacement.target(remembered: "m2", placed: false, messageIDs: ids, overflows: true) == .remembered("m2"))
        // Once placed, it follows its end; a remembered message no longer in the chat doesn't count.
        #expect(TranscriptPlacement.target(remembered: "m2", placed: true, messageIDs: ids, overflows: true) == .end)
        #expect(TranscriptPlacement.target(remembered: "gone", placed: false, messageIDs: ids, overflows: true) == .end)
        #expect(TranscriptPlacement.target(remembered: nil, placed: false, messageIDs: ids, overflows: false) == .top)
    }

    @Test func aTranscriptIsPlacedAgainWhenItsSceneBecomesActive() {
        // The placement task is keyed by this, so an alert's tap bringing Aux forward runs it again once the scene is active.
        #expect(TranscriptPlacement(chat: "c", active: false) != TranscriptPlacement(chat: "c", active: true))
        #expect(TranscriptPlacement(chat: "c", active: true) == TranscriptPlacement(chat: "c", active: true))
    }

    @Test func aResizeOnlyMovesToTheEndWhenTheCompleteTurnJustStoppedFitting() {
        func lostRoom(from old: CGFloat, to height: CGFloat, top: CGFloat? = 2148) -> Bool {
            TranscriptPlacement.lostRoomForTurn(from: old, to: height, questionTop: top, rowsHeight: 2333)
        }
        #expect(lostRoom(from: 494.5, to: 118))
        #expect(lostRoom(from: 205, to: 118))
        #expect(!lostRoom(from: 205, to: 185))
        #expect(!lostRoom(from: 118, to: 205))
        #expect(!lostRoom(from: 118, to: 95))
        #expect(!lostRoom(from: 494.5, to: 118, top: nil))
    }

    @Test func aFollowupKeepsItsOriginAsAnAnswerGrowsAndTheKeyboardMoves() throws {
        #expect(TranscriptPlacement.turnFloor(viewport: 700, questionTop: nil) == nil)
        #expect(TranscriptPlacement.turnFloor(viewport: 700, questionTop: 0) == nil)
        let top: CGFloat = 720
        for viewport: CGFloat in [400, 700, 400, 700] {
            let floor = try #require(TranscriptPlacement.turnFloor(viewport: viewport, questionTop: top))
            #expect(floor - viewport == top)
            #expect(max(top + 1050, floor) == top + 1050)
        }
    }
}
