import AuxRemote
import Foundation
import Testing
@testable import Aux

struct MacWidgetTests {
    let record: JSONValue = [
        "id": "widget", "revision": 4, "kind": "trend", "title": "Build time",
        "pins": ["home": true, "mini": true], "spaceId": "work",
        "position": ["dock": "bottom"], "unit": "s", "size": "wide",
        "intervalMinutes": 15, "source": ["kind": "json", "url": "https://example.test/private"],
        "data": ["series": [3, ["value": 2]]], "summary": "private text",
        "instruction": "private prompt", "actions": [["kind": "url", "target": "https://example.test/private"]]
    ]

    @Test func automaticPalettePreservesAuthorPaint() throws {
        func automatic(_ appearance: JSONValue) throws -> Bool {
            let widget = try #require(MacWidget([
                "id": "clock", "revision": 1, "kind": "clock", "title": "Local time",
                "appearance": appearance, "accent": "#12AB33"
            ]))
            return widget.usesAutomaticPalette
        }
        #expect(try automatic([:]))
        #expect(try automatic(["preset": "auto", "fill": "default"]))
        #expect(try !automatic(["preset": "orchid"]))
        #expect(try !automatic(["fill": "glow"]))
        #expect(try !automatic(["fill": "transparent"]))
        #expect(try !automatic(["foreground": "#111111"]))
        #expect(try !automatic(["background": "#EEEEEE"]))
        #expect(try !automatic(["secondary": "#444444"]))
    }

    @MainActor
    @Test func trendUsesDesktopBarBaselineAndLineRange() {
        #expect(WidgetChart(points: [12, 16], bars: true, tint: .black).range == 0...16)
        #expect(WidgetChart(points: [-4, -2], bars: true, tint: .black).range == -4...0)
        #expect(WidgetChart(points: [-3, 12], bars: true, tint: .black).range == -3...12)
        #expect(WidgetChart(points: [12, 16], bars: false, tint: .black).range == 12...16)
        #expect(WidgetChart(points: [12], bars: false, tint: .black).range == 12...12)
    }

    @Test func galleryReadsTheLatestPointAndHonorsSpaceIndependentlyOfPins() throws {
        let widget = try #require(MacWidget(record))
        #expect(widget.pinned)
        #expect(widget.visible(in: "work"))
        #expect(!widget.visible(in: "personal"))
        #expect(!widget.visible(in: nil))
        #expect(widget.points == [3, 2])
        #expect(widget.lines == ["2s"])
        let change = widget.edit(pin: false)
        #expect(change["revision"] == 4)
        #expect(change["spec"]?["data"] == nil)
        #expect(change["spec"]?["pins"]?["mini"] == true)
        #expect(change["spec"]?["pins"]?["home"] == false)
        #expect(change["spec"]?["source"] == record["source"])
    }

    @Test func sharedTemplateExcludesAccountsResultsPromptsAndActions() throws {
        let widget = try #require(MacWidget(record))
        let template = try #require(widget.template)
        #expect(!template.contains("private"))
        let package = try JSONDecoder().decode(JSONValue.self, from: Data(template.utf8))
        #expect(package["format"] == "aux.widget")
        #expect(package["version"] == 1)
        let spec = try #require(package["widget"])
        #expect(spec["source"] == ["kind": "json"])
        #expect(spec["paused"] == true)
        #expect(spec["pins"] == ["home": false, "mini": false])
        #expect(spec["spaceId"] == nil)
        #expect(spec["id"] == nil)
        #expect(spec["data"] == nil)
    }
}

extension MacWidgetTests {
    @Test func unpinnedAndMiniOnlyWidgetsRemainAvailableInTheGallery() throws {
        let widget = try #require(MacWidget([
            "id": "new", "revision": 2, "kind": "list", "title": "Agenda",
            "pins": ["home": false, "mini": true], "summary": "{\"items\":[\"Review\",\"Test\"]}"
        ]))
        #expect(!widget.pinned)
        #expect(widget.visible(in: nil))
        #expect(widget.visible(in: "work"))
        #expect(widget.lines == ["Review", "Test"])
        #expect(widget.summary == nil)
    }

    @Test func refreshingTheSamePayloadKeepsTheInteractiveDocumentStable() throws {
        let a = try #require(MacWidget([
            "id": "note", "kind": "custom", "title": "Note", "revision": 1, "html": "<textarea></textarea>",
            "data": ["a": 1, "b": ["y": 2, "x": "</script>"]]
        ]))
        let b = try #require(MacWidget([
            "id": "note", "kind": "custom", "title": "Note", "revision": 2, "html": "<textarea></textarea>",
            "data": ["b": ["x": "</script>", "y": 2], "a": 1]
        ]))
        let html = try #require(a.document(compact: false))
        #expect(html == b.document(compact: false))
        #expect(html.components(separatedBy: "</script>").count == 2)
    }

    @Test func blockPathsAndLinksMatchTheirDesktopValues() throws {
        let widget = try #require(MacWidget([
            "id": "stats", "title": "Forecast", "revision": 1, "kind": "blocks",
            "data": ["city": ["hourly": [28, 41]], "a/b": ["~x": true]]
        ]))
        #expect(widget.field(at: "city.hourly.1") == 41)
        #expect(widget.field(at: "/a~1b/~0x") == true)
        #expect(widget.field(at: "city.hourly.8") == nil)
        #expect(MacWidget.link("https://example.org")?.host == "example.org")
        #expect(MacWidget.link("https://admin:example@example.org/") == nil)
        #expect(MacWidget.link("file:///tmp/sample") == nil)
    }

    @Test func savesAndExportsAreNeverAllowedToCarryInteractiveValues() throws {
        let widget = try #require(MacWidget([
            "id": "note", "kind": "custom", "revision": 9, "title": "Note", "modelData": "local",
            "state": ["private": "secret"], "stateVersion": 32, "appearance": ["preset": "lime"]
        ]))
        let edit = try #require(widget.edit(pin: true)["spec"])
        #expect(edit["state"] == nil)
        #expect(edit["stateVersion"] == nil)
        #expect(edit["modelData"] == nil)
        let template = try #require(widget.template)
        #expect(!template.contains("secret"))
        #expect(!template.contains("local"))
        #expect(template.contains("lime"))
    }

    @Test func detailAndDockPreferencesSurviveRoundTripAndOlderSettingsStayQuiet() throws {
        let prior = try JSONDecoder().decode(AppSettings.self, from: Data(#"{"onboarded":true}"#.utf8))
        #expect(prior.messageDetails == [.copy, .share])
        let legacy = try JSONDecoder().decode(AppSettings.self, from: Data(#"{"version":2,"messageDetails":[]}"#.utf8))
        #expect(legacy.messageDetails == [.copy, .share])
        let custom = try JSONDecoder().decode(AppSettings.self, from: Data(#"{"version":2,"messageDetails":["speed"]}"#.utf8))
        #expect(custom.messageDetails == [.speed])
        var settings = prior
        settings.messageDetails = []
        #expect(try JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(settings)).messageDetails.isEmpty)
        settings.messageDetails = [.ttft, .copy]
        settings.dockPins = [.tool(.widgets)]
        let decoded = try JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(settings))
        #expect(decoded.messageDetails == [.copy, .ttft])
        #expect(decoded.dockPins == [.tool(.widgets)])
        #expect(decoded.onboarded)
    }

    @Test func replyMetricsOnlyAppearWhenRequested() {
        var message = DisplayMessage(role: .assistant, text: "Done")
        message.telemetry = RemoteLiveTelemetry(ttftMs: 125, elapsedMs: 3500, outputTokens: 52, tokensPerSec: 24, costUsd: 0.006)
        for streaming in [true, false] {
            message.isStreaming = streaming
            #expect(MessageDetail.summary(message, showing: AppSettings().messageDetails) == nil)
            #expect(MessageDetail.summary(message, showing: [.copy, .share]) == nil)
            #expect(MessageDetail.summary(message, showing: [.speed]) == "24 tok/s")
            #expect(MessageDetail.summary(message, showing: [.ttft, .tokens]) == "125ms TTFT · 52 tokens")
        }
    }

    @Test func onlyExactWidgetEventAndFeatureNamesAreAccepted() {
        #expect(RemoteSessionEvent(text: #"{"op":"event","name":"widgets:changed"}"#) == .widgetsChanged)
        #expect(RemoteSessionEvent(text: #"{"op":"event","name":"widgets:changed.extra"}"#) == nil)
        #expect(RemoteFeature(rawValue: "widgets-events-v1") == .widgetEvents)
        #expect(RemoteFeature(rawValue: "widgets-state-v1") == .widgetState)
    }
}
