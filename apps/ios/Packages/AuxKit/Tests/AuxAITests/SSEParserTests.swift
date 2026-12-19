import Foundation
import Testing
@testable import AuxAI

@Suite("SSEParser")
struct SSEParserTests {
    @Test func dispatchesOnBlankLine() {
        var parser = SSEParser()
        #expect(parser.push("event: ping\n").isEmpty)
        #expect(parser.push("data: {\"a\":1}\n").isEmpty)
        #expect(parser.push("\n") == [SSEEvent(event: "ping", data: "{\"a\":1}")])
    }

    @Test func joinsMultiLineData() {
        let events = SSEParser.events(in: "data: one\ndata: two\ndata:\ndata: four\n\n")
        #expect(events == [SSEEvent(data: "one\ntwo\n\nfour")])
    }

    @Test func handlesCRLFAndBareCR() {
        let crlf = SSEParser.events(in: "event: a\r\ndata: 1\r\n\r\nevent: b\r\ndata: 2\r\n\r\n")
        #expect(crlf == [SSEEvent(event: "a", data: "1"), SSEEvent(event: "b", data: "2")])
        let cr = SSEParser.events(in: "data: x\r\rdata: y\r\r")
        #expect(cr == [SSEEvent(data: "x"), SSEEvent(data: "y")])
    }

    @Test func crlfSplitAcrossChunks() {
        var parser = SSEParser()
        var events = parser.push("data: split\r")
        events += parser.push("\n\r")
        events += parser.push("\n")
        #expect(events == [SSEEvent(data: "split")])
    }

    @Test func ignoresComments() {
        let events = SSEParser.events(in: ": OPENROUTER PROCESSING\n\n:keep-alive\ndata: hi\n: inline comment\n\n")
        #expect(events == [SSEEvent(data: "hi")])
    }

    @Test func stripsOnlyOneLeadingSpace() {
        #expect(SSEParser.events(in: "data:  two spaces\n\n") == [SSEEvent(data: " two spaces")])
        #expect(SSEParser.events(in: "data:nospace\n\n") == [SSEEvent(data: "nospace")])
        #expect(SSEParser.events(in: "data: a: b: c\n\n") == [SSEEvent(data: "a: b: c")])
    }

    @Test func fieldWithoutColonAndUnknownFields() {
        let events = SSEParser.events(in: "retry: 3000\nfoo\ndata\n\ndata: real\n\n")
        // "data" with no colon is an empty data line; on its own it isn't dispatched.
        #expect(events == [SSEEvent(data: "real")])
    }

    @Test func emptyDataIsNotDispatchedAndEventNameResets() {
        let events = SSEParser.events(in: "event: error\ndata:\n\ndata: next\n\n")
        #expect(events == [SSEEvent(data: "next")])
    }

    @Test func eventNameDoesNotLeakIntoNextEvent() {
        let events = SSEParser.events(in: "event: first\ndata: 1\n\ndata: 2\n\n")
        #expect(events.map(\.event) == ["first", nil])
    }

    @Test func idPersists() {
        let events = SSEParser.events(in: "id: 7\ndata: a\n\ndata: b\n\n")
        #expect(events.map(\.id) == ["7", "7"])
    }

    @Test func finishDispatchesUnterminatedEvent() {
        #expect(SSEParser.events(in: "data: tail") == [SSEEvent(data: "tail")])
        #expect(SSEParser.events(in: "data: tail\n") == [SSEEvent(data: "tail")])
        #expect(SSEParser.events(in: "data: done\n\n").count == 1)
    }

    @Test func stripsByteOrderMark() {
        #expect(SSEParser.events(in: "\u{FEFF}data: bom\n\n") == [SSEEvent(data: "bom")])
    }

    @Test func byteAtATimeMatchesWholeBodyIncludingUTF8() throws {
        let body = "event: content_block_delta\ndata: {\"text\":\"café ☕️ 日本語 👩‍👩‍👧\"}\n\n"
        var parser = SSEParser()
        var events: [SSEEvent] = []
        for byte in Array(body.utf8) {
            if let event = parser.push(byte) { events.append(event) }
        }
        #expect(events == SSEParser.events(in: body))
        #expect(events.first?.data.contains("👩‍👩‍👧") == true)
    }

    @Test func anthropicFixtureShape() throws {
        let events = SSEParser.events(in: try Fixture.text("anthropic_stream.txt"))
        #expect(events.count == 12)
        #expect(events.first?.event == "message_start")
        #expect(events.last?.event == "message_stop")
        #expect(events.filter { $0.event == "content_block_delta" }.count == 4)
    }

    @Test func openRouterFixtureWithCRLF() throws {
        let body = try Fixture.text("openrouter_stream.txt").replacingOccurrences(of: "\n", with: "\r\n")
        let events = SSEParser.events(in: body)
        #expect(events.count == 4)
        #expect(events.last?.data == "[DONE]")
    }
}
