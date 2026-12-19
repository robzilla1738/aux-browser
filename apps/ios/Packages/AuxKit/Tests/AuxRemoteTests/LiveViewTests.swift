import Foundation
import Testing
@testable import AuxRemote

@Suite("A chat's live view")
struct LiveViewTests {
    @Test func aBrowserPictureDecodesWithItsPlace() throws {
        let json: JSONValue = ["kind": "browser", "live": true, "at": 7, "title": "Example", "url": "https://www.example.com/a",
                               "image": .string("data:image/jpeg;base64," + Data("jpeg".utf8).base64EncodedString()), "width": 720, "height": 450]
        let view = try #require(RemoteLiveView(json: json))
        #expect(view.kind == .browser && view.live && view.at == 7)
        #expect(view.image == Data("jpeg".utf8))
        #expect(view.place == "example.com")
        #expect(RemoteLiveView(json: ["kind": "elsewhere"]) == nil)
        #expect(RemoteLiveView(json: .null) == nil)
    }

    @Test func anAnswerWithoutAPictureKeepsTheOneShownOfTheSameKind() {
        let shown = RemoteLiveView(kind: .mac, live: true, at: 3, app: "Notes", image: Data([1]), width: 9, height: 9, corner: 2)
        let same = RemoteLiveView(kind: .mac, live: false, at: 3, app: "Notes").merged(into: shown)
        #expect(same.image == Data([1]) && same.corner == 2 && !same.live)
        #expect(RemoteLiveView(kind: .browser, live: true, at: 4).merged(into: shown).image == nil, "another kind starts with no picture")
        #expect(RemoteLiveView(kind: .mac, live: true, at: 5, image: Data([2])).merged(into: shown).image == Data([2]))
    }

    @Test func aMacWindowSaysWhetherThePhoneCanDriveIt() throws {
        let mac = try #require(RemoteLiveView(json: ["kind": "mac", "live": true, "at": 2, "app": "Calculator", "controllable": true, "controlled": true]))
        #expect(mac.controllable && mac.controlled)
        let older = try #require(RemoteLiveView(json: ["kind": "mac", "live": true, "at": 2, "app": "Calculator"]))
        #expect(!older.controllable && !older.controlled, "a Mac without the control says nothing, and nothing is offered")
        let page = try #require(RemoteLiveView(json: ["kind": "browser", "live": true, "at": 2, "controllable": true]))
        #expect(!page.controllable, "only a Mac window is driven from the phone")
    }

    @Test func pasteChunksFitTheOriginalMacAndKeepTheirUnicodeText() {
        let accented = "e\u{301}"
        let astronaut = "👩‍🚀"
        for (character, count, expected) in [("x", 2_001, [2_000, 1]), (accented, 1_001, [2_000, 2]), (astronaut, 667, [2_000, 1_335])] {
            let text = String(repeating: character, count: count)
            let chunks = RemoteLiveInput.textChunks(text)
            #expect(chunks.map { $0.utf16.count } == expected)
            #expect(Array(chunks.joined().utf8) == Array(text.utf8))
            #expect(chunks.allSatisfy { chunk in chunk.allSatisfy { String($0) == character } })
            for chunk in chunks {
                #expect(RemoteLiveInput.text(chunk).fields["text"]?.string == chunk)
            }
        }
        let oversizedCharacter = "e" + String(repeating: "\u{301}", count: 2_005)
        #expect(RemoteLiveInput.textChunks(oversizedCharacter).map { $0.utf16.count } == [2_000, 6])
        #expect(Array(RemoteLiveInput.textChunks(oversizedCharacter).joined().utf8) == Array(oversizedCharacter.utf8))
    }

    @Test func anInputIsSentAsFractionsOfThePicture() {
        #expect(RemoteLiveInput.click(CGPoint(x: 0.25, y: 1.4)).fields == ["kind": "click", "points": [[0.25, 1]]])
        #expect(RemoteLiveInput.scroll(CGPoint(x: 0.5, y: 0.5), dx: 0, dy: 12).fields == ["kind": "scroll", "points": [[0.5, 0.5]], "dx": 0, "dy": 10])
        #expect(RemoteLiveInput.drag((0..<500).map { CGPoint(x: Double($0) / 500, y: 0) }).fields["points"]?.array?.count == 400)
        #expect(RemoteLiveInput.keys(["return"]).fields == ["keys": ["return"]])
        #expect(RemoteLiveControlResult(json: ["ok": false, "code": "resized", "message": "Tap again."]) == RemoteLiveControlResult(ok: false, code: "resized", message: "Tap again."))
    }
}

