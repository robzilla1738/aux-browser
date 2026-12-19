import Foundation
import Testing
@testable import AuxRemote

private func event(_ seq: Int, _ body: String, run: String = "r1") -> RemoteChatFrame {
    .event(runID: run, seq: seq, event: json(body))
}

struct TranscriptTests {
    /// One run as the Mac streams it: the prompt's echo, a reply that calls a tool, its result, then the answer.
    static let run: [RemoteChatFrame] = [
        .ready(running: false),
        event(1, #"{"type":"agent_start"}"#),
        event(2, #"{"type":"message_start","message":{"role":"user","content":[{"type":"text","text":"Run the tests"}],"timestamp":1000}}"#),
        event(3, #"{"type":"message_end","message":{"role":"user","content":[{"type":"text","text":"Run the tests"}],"timestamp":1000}}"#),
        event(4, #"{"type":"message_start","message":{"role":"assistant","content":[],"timestamp":2000}}"#),
        event(5, #"{"type":"message_update","assistantMessageEvent":{"type":"text_start","contentIndex":0}}"#),
        event(6, #"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"Running "}}"#),
        event(7, #"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"them now."}}"#),
        event(8, #"{"type":"message_update","assistantMessageEvent":{"type":"toolcall_start","contentIndex":1,"id":"c1","toolName":"Bash"}}"#),
        event(9, #"{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Running them now."},{"type":"toolCall","id":"c1","name":"Bash","arguments":{"command":"swift test"}}],"timestamp":2000}}"#),
        event(10, #"{"type":"tool_execution_start","toolCallId":"c1","toolName":"Bash","args":{"command":"swift test"}}"#),
    ]

    static let finish: [RemoteChatFrame] = [
        event(11, #"{"type":"tool_execution_end","toolCallId":"c1","toolName":"Bash","isError":false}"#),
        event(12, #"{"type":"message_end","message":{"role":"toolResult","toolCallId":"c1","toolName":"Bash","content":[{"type":"text","text":"All 42 passed"}],"isError":false,"timestamp":3000}}"#),
        event(13, #"{"type":"message_start","message":{"role":"assistant","content":[],"timestamp":4000}}"#),
        event(14, #"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"All 42 tests pass."}}"#),
        event(15, #"{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"All 42 tests pass."}],"timestamp":4000}}"#),
        event(16, #"{"type":"agent_end"}"#),
    ]

    @Test func aLiveRunBecomesOnePromptAndOneReplyWithSteps() {
        var transcript = RemoteTranscript()
        transcript.appendLocalPrompt("Run the tests", at: Date(timeIntervalSince1970: 0.5))
        for frame in Self.run { transcript.apply(frame) }

        var items = transcript.items()
        #expect(items.count == 2)
        #expect(items[0].role == .user && items[0].text == "Run the tests")
        #expect(items[1].isStreaming)
        #expect(items[1].steps.map(\.summary) == ["Running them now.", "Running swift test"])
        #expect(items[1].steps[1].state == .running)
        #expect(items[1].steps[1].detail == "swift test")
        #expect(transcript.runningTools == ["c1"])

        var outcome = RemoteTranscript.Outcome.unchanged
        for frame in Self.finish { outcome = transcript.apply(frame) }
        #expect(outcome == .ended)
        items = transcript.items()
        #expect(items.count == 2)
        #expect(!items[1].isStreaming)
        #expect(items[1].text == "All 42 tests pass.")
        #expect(items[1].steps.map(\.summary) == ["Running them now.", "Ran swift test"])
        #expect(items[1].steps[1].state == .ok)
        #expect(transcript.messages.count == 4)
    }

    @Test func aTerminalCliMessageShowsItsAnswerEvenWhenItAlsoCarriesToolCalls() throws {
        var transcript = RemoteTranscript()
        transcript.appendLocalPrompt("Build the app")
        transcript.apply(event(1, #"{"type":"agent_start"}"#))
        transcript.apply(event(2, #"{"type":"message_start","message":{"role":"assistant","content":[],"timestamp":2000}}"#))
        transcript.apply(event(3, #"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"Ready at http://localhost:3000."}}"#))
        transcript.apply(event(4, #"{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Ready at http://localhost:3000."},{"type":"toolCall","id":"start","name":"Bash","arguments":{"command":"npm run dev"}}],"stopReason":"stop","timestamp":2000}}"#))
        transcript.apply(event(5, #"{"type":"agent_end"}"#))
        let reply = try #require(transcript.items().last)
        #expect(reply.text == "Ready at http://localhost:3000.")
        #expect(reply.steps.map(\.id) == ["start"])
        #expect(!reply.isStreaming)
        transcript.load(transcript.messages, running: false)
        #expect(transcript.items().last == reply)
    }

    @Test func replayedFramesAfterLoadingHistoryDoNotRepeatMessages() {
        var live = RemoteTranscript()
        for frame in Self.run { live.apply(frame) }
        let history = live.messages

        // The phone reopens the chat mid-run: it loads the stored messages, and the socket replays the run.
        var reopened = RemoteTranscript()
        reopened.load(history, running: true)
        for frame in Self.run { reopened.apply(frame) }
        #expect(reopened.messages.count == history.count)
        #expect(reopened.items().count == 2)

        // A frame it has already seen is dropped by its sequence number.
        let before = reopened
        #expect(reopened.apply(Self.run[6]) == .unchanged)
        #expect(reopened == before)
    }

    @Test func loadingPersistedHistoryDuringAReplyKeepsTextAndAcceptsLaterDeltas() throws {
        var transcript = RemoteTranscript()
        for frame in Self.run.prefix(7) { transcript.apply(frame) }
        let user = try #require(transcript.messages.first)
        let cursor = transcript.cursor

        // The Mac has committed the user message but not the assistant's live message.
        transcript.load([user], running: true)
        #expect(transcript.cursor == cursor)
        #expect(transcript.items().last?.text == "Running")
        #expect(transcript.apply(Self.run[7]) == .changed)
        #expect(transcript.items().last?.text == "Running them now.")

        for frame in Self.run.suffix(3) + Self.finish { transcript.apply(frame) }
        #expect(transcript.items().last?.text == "All 42 tests pass.")
        #expect(transcript.items().count == 2)
    }

    @Test func aReplayGapRequestsHistoryWithoutChangingTheCursor() {
        var transcript = RemoteTranscript()
        transcript.apply(Self.run[1])
        let cursor = transcript.cursor
        let frame = RemoteChatFrame(text: #"{"op":"resync","protocolVersion":1,"reason":"replay-gap"}"#)
        #expect(frame == .resync)
        #expect(transcript.apply(frame!) == .unchanged)
        #expect(transcript.cursor == cursor)
    }

    @Test func aFailedToolAndAnErrorShowOnTheReply() {
        var transcript = RemoteTranscript()
        transcript.apply(event(1, #"{"type":"agent_start"}"#))
        transcript.apply(event(2, #"{"type":"message_end","message":{"role":"assistant","content":[{"type":"toolCall","id":"c9","name":"Read","arguments":{"file_path":"/repo/App.swift"}}],"timestamp":5}}"#))
        transcript.apply(event(3, #"{"type":"tool_execution_end","toolCallId":"c9","isError":true}"#))
        transcript.apply(event(4, #"{"type":"agent_error","errorMessage":"Claude Code isn't signed in."}"#))
        transcript.apply(event(5, #"{"type":"agent_end"}"#))
        let items = transcript.items()
        #expect(items.count == 1)
        #expect(items[0].steps.first?.summary == "Read App.swift")
        #expect(items[0].steps.first?.state == .failed)
        #expect(items[0].error == "Claude Code isn't signed in.")
    }

    @Test func aSnapshotRestoresTheLiveReplyAndCursorAfterAReplayGap() throws {
        let frame = try #require(RemoteChatFrame(text: #"{"op":"snapshot","protocolVersion":1,"status":"running","truncated":false,"rows":[{"id":"1","jsonlReadSize":1,"msg":{"role":"turn-lifecycle","event":"started","turnId":"t1","timestamp":900}},{"id":"2","jsonlReadSize":1,"msg":{"role":"user","content":[{"type":"text","text":"Run the tests"}],"timestamp":1000}}],"checkpoint":{"runId":"r2","seq":6,"live":{"role":"assistant","content":[{"type":"text","text":"Running"}],"timestamp":2000},"cliAgents":{}}}"#))
        var transcript = RemoteTranscript()
        #expect(transcript.apply(frame) == .changed)
        #expect(transcript.cursor == RemoteTranscript.Cursor(runID: "r2", seq: 6))
        #expect(transcript.messages.map(\.isUser) == [true, false])
        #expect(transcript.items().last?.text == "Running")

        #expect(transcript.apply(event(7, #"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":" them now."}}"#, run: "r2")) == .changed)
        #expect(transcript.items().last?.text == "Running them now.")
    }

    @Test func aLiveCliWorkerAppearsBeforeItsToolCallCommits() throws {
        var transcript = RemoteTranscript()
        transcript.appendLocalPrompt("Fix the tests", at: Date(timeIntervalSince1970: 1))
        transcript.apply(event(1, #"{"type":"agent_start"}"#))
        transcript.apply(event(2, #"{"type":"tool_execution_update","toolCallId":"cli-1","toolName":"subagent","args":{"action":"spawn","description":"Inspect the failures"},"partialResult":{"details":{"cliAgent":{"startedAt":1000,"steps":2,"provider":"claude","latestAction":"Reading the test output","model":{"provider":"claude","modelId":"sonnet","thinkingLevel":"","fastMode":false}}}}}"#))

        let step = try #require(transcript.items().last?.steps.first)
        #expect(step.state == .running)
        #expect(step.subagent?.description == "Inspect the failures")
        #expect(step.subagent?.model?.modelId == "sonnet")
        #expect(step.subagent?.sessionID == nil)
        #expect(transcript.cliAgents["cli-1"]?.activity.latestAction == "Reading the test output")

        transcript.apply(event(3, #"{"type":"message_end","message":{"role":"assistant","content":[{"type":"toolCall","id":"cli-1","name":"subagent","arguments":{"action":"spawn","description":"Inspect the failures"}}],"timestamp":2000}}"#))
        transcript.apply(event(4, #"{"type":"message_end","message":{"role":"toolResult","toolCallId":"cli-1","toolName":"subagent","content":[{"type":"text","text":"done"}],"isError":false,"timestamp":3000}}"#))
        #expect(transcript.cliAgents.isEmpty)
    }

    @Test func partialToolCallsUseTheirOriginalBlockAndStreamingArguments() throws {
        var transcript = RemoteTranscript()
        transcript.appendLocalPrompt("Run the tests")
        transcript.apply(event(1, #"{"type":"agent_start"}"#))
        transcript.apply(event(2, #"{"type":"message_start","message":{"role":"assistant","content":[],"timestamp":1000}}"#))
        transcript.apply(event(3, #"{"type":"message_update","assistantMessageEvent":{"type":"toolcall_start","contentIndex":0,"partial":{"content":[{"type":"toolCall","id":"c2","name":"Bash"}]}}}"#))
        transcript.apply(event(4, #"{"type":"message_update","assistantMessageEvent":{"type":"toolcall_delta","contentIndex":0,"delta":"{\"command\":\"swift te"}}"#))
        transcript.apply(event(5, #"{"type":"message_update","assistantMessageEvent":{"type":"toolcall_delta","contentIndex":0,"delta":"st\"}"}}"#))

        let step = try #require(transcript.items().last?.steps.first)
        #expect(step.id == "c2")
        #expect(step.summary == "Running swift test")
        #expect(step.detail == "swift test")
    }

    @Test func partialArgumentsHandlesMalformedBracesEscapesAndNestedKeysWithoutCrashing() {
        #expect(partialArguments("}") == nil)
        #expect(partialArguments("]") == nil)
        #expect(partialArguments(#"{"command":"ls"}}"#) == nil)
        #expect(partialArguments(#"{"command":"ls"]"#) == nil)
        #expect(partialArguments(#"{"command":"hi\"#) == ["command": "hi"])
        #expect(partialArguments(#"{"command":"hi\u00"#) == ["command": "hi"])
        #expect(partialArguments(#"{"command":"hi\\u00"#) == ["command": #"hi\u00"#])
        #expect(partialArguments(#"{"path":"a.swift","nested":{"k"#) == ["path": "a.swift", "nested": [:]])
        #expect(partialArguments(#"{"path":"a.swift","nested":{"key""#) == ["path": "a.swift", "nested": [:]])
    }

    /// Fed a piece at a time, the scanner reads each character once and ends with exactly what one parse of the whole
    /// text gives, every prefix reading as a fresh scanner over that prefix does.
    @Test func theArgumentScannerReadsEachCharacterOnceAndMatchesOneParse() throws {
        let text = #"{"path":"a \u00e9 \ud83d\ude00.swift","edits":[{"old":"x\"y\n","new":"z"},{"old":"q","n":-1.5e3}],"nested":{"deep":{"k":1,"t":true,"f":false,"z":null}},"empty":[],"done":true}"#
        let whole = try RemoteJSON.decoder.decode(JSONValue.self, from: Data(text.utf8))
        let scalars = Array(text.unicodeScalars)
        for step in [1, 3, 7, scalars.count] {
            var scanner = PartialArgumentsScanner()
            var fed = 0
            while fed < scalars.count {
                let end = min(fed + step, scalars.count)
                var piece = ""
                piece.unicodeScalars.append(contentsOf: scalars[fed..<end])
                scanner.feed(piece)
                fed = end
                var prefix = ""
                prefix.unicodeScalars.append(contentsOf: scalars[..<fed])
                #expect(scanner.arguments == partialArguments(prefix))
            }
            #expect(scanner.scanned == scalars.count)
            #expect(scanner.arguments == whole)
        }
        #expect(partialArguments(#"{"a":"long text so fa"#) == ["a": "long text so fa"])
        #expect(partialArguments(#"{"a":1,"b":tr"#) == nil)
        #expect(PartialArgumentsScanner(#"{"a":1,"b":tr"#).settledArguments == ["a": 1])
        var broken = PartialArgumentsScanner(#"{"a":1]"#)
        broken.feed(#", "b":2}"#)
        #expect(broken.arguments == nil)
        #expect(broken.scanned == 7)
    }

    /// A call that arrived in a checkpoint mid-stream is read from its text once, then each later piece on its own.
    @Test func aToolCallFromACheckpointKeepsReadingFromWhereItWas() throws {
        let frame = try #require(RemoteChatFrame(text: #"{"op":"snapshot","protocolVersion":1,"status":"running","rows":[],"checkpoint":{"runId":"r3","seq":4,"live":{"role":"assistant","content":[{"type":"toolCall","id":"c3","name":"Bash","arguments":{},"partialJson":"{\"command\":\"swift"}],"timestamp":2000}}}"#))
        var transcript = RemoteTranscript()
        transcript.apply(frame)
        transcript.apply(event(5, #"{"type":"message_update","assistantMessageEvent":{"type":"toolcall_delta","contentIndex":0,"delta":" test\"}"}}"#, run: "r3"))
        guard case .toolCall(let call) = transcript.messages.last?.parts.first else { Issue.record("no tool call"); return }
        #expect(call.arguments == ["command": "swift test"])
        #expect(call.partialJson == #"{"command":"swift test"}"#)
    }

    /// `agent_error` ends the run on the Mac (agent-chat.ts), with or without an `agent_end` after it.
    @Test func anAgentErrorEndsTheRunAtOnce() {
        var transcript = RemoteTranscript()
        transcript.apply(event(1, #"{"type":"agent_start"}"#))
        #expect(transcript.isRunning)
        #expect(transcript.apply(event(2, #"{"type":"agent_error","errorMessage":"The model is overloaded."}"#)) == .ended)
        #expect(!transcript.isRunning)
        #expect(transcript.error == "The model is overloaded.")
        // The end that may follow changes nothing more, so the chat isn't reloaded twice, even if a status check in
        // between still said it was running.
        transcript.setRunning(true)
        #expect(transcript.apply(event(3, #"{"type":"agent_end"}"#)) == .changed)
        #expect(!transcript.isRunning)
        transcript.apply(event(4, #"{"type":"agent_start"}"#))
        #expect(transcript.apply(event(5, #"{"type":"agent_end"}"#)) == .ended)
    }

    @Test func retriesShowTheDesktopsWords() {
        var transcript = RemoteTranscript()
        transcript.apply(event(1, #"{"type":"auto_retry_start","attempt":2,"maxAttempts":3,"delayMs":4000,"errorMessage":"overloaded"}"#))
        #expect(transcript.notice == "Retrying (attempt 2) in 4s")
        transcript.apply(event(2, #"{"type":"auto_retry_end","success":true}"#))
        #expect(transcript.notice == nil)
    }

    @Test func aPromptTheMacHasNotStoredYetSurvivesAReload() {
        var transcript = RemoteTranscript()
        transcript.load([.user("First", at: Date(timeIntervalSince1970: 1))], running: false)
        transcript.appendLocalPrompt("Second")
        transcript.load([.user("First", at: Date(timeIntervalSince1970: 1))], running: true)
        #expect(transcript.messages.map(\.text) == ["First", "Second"])
        let items = transcript.items()
        #expect(items.last?.role == .reply && items.last?.isStreaming == true)
    }

    @Test func aPromptThatNeverLeftComesBackOutOfTheChat() {
        var transcript = RemoteTranscript()
        transcript.load([.user("First", at: Date(timeIntervalSince1970: 1))], running: false)
        transcript.appendLocalPrompt("Second")
        #expect(transcript.withdrawLocalPrompt() == "Second")
        #expect(transcript.messages.map(\.text) == ["First"])
        // Nothing local is left to take back, and the Mac's own messages stay.
        #expect(transcript.withdrawLocalPrompt() == nil)
        #expect(transcript.messages.count == 1)
    }

    /// A coding CLI's reply streams under the turn's start time and ends under its tool's: one message, said once.
    @Test func aReplyEndedUnderANewTimeReplacesTheOneThatStreamed() {
        var transcript = RemoteTranscript()
        transcript.appendLocalPrompt("Best price for fire stick")
        for frame: RemoteChatFrame in [
            event(1, #"{"type":"agent_start"}"#),
            event(2, #"{"type":"message_start","message":{"role":"assistant","content":[],"timestamp":1000}}"#),
            event(3, #"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"I’ll check prices."}}"#),
            event(4, #"{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"I’ll check prices."},{"type":"toolCall","id":"c1","name":"browser_open","arguments":{"url":"https://www.amazon.com/s?k=fire+tv+stick"}}],"timestamp":1600}}"#),
            event(5, #"{"type":"message_end","message":{"role":"toolResult","toolCallId":"c1","toolName":"browser_open","content":[{"type":"text","text":"Opened s1."}],"isError":false,"timestamp":1600}}"#),
            event(6, #"{"type":"message_start","message":{"role":"assistant","content":[],"timestamp":1000}}"#),
            event(7, #"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"It’s $15.99."}}"#),
        ] { transcript.apply(frame) }

        let reply = transcript.items()[1]
        #expect(reply.steps.map(\.summary) == ["I’ll check prices.", "Opened amazon.com"])
        #expect(reply.text == "It’s $15.99.")
        #expect(transcript.messages.filter(\.isAssistant).count == 2)
    }

    @Test func toolLabelsReadNaturally() {
        func label(_ name: String, _ args: JSONValue, running: Bool = false) -> String {
            RemoteToolLabel.summary(for: RemoteToolCall(id: "x", name: name, arguments: args), running: running)
        }
        #expect(label("Edit", ["file_path": "/a/b/Login.swift"]) == "Edited Login.swift")
        #expect(label("Write", ["file_path": "/a/README.md"], running: true) == "Writing README.md")
        #expect(label("Grep", ["pattern": "TODO"]) == "Searched for “TODO”")
        #expect(label("WebFetch", ["url": "https://www.apple.com/iphone"]) == "Read apple.com")
        #expect(label("TodoWrite", ["todos": []]) == "Updated the plan")
        #expect(label("browser_take_screenshot", [:]) == "Browser take screenshot")
        #expect(label("Bash", ["command": "npm test\nnpm run lint"]) == "Ran npm test")
        // Aux's own search sends three queries and an objective; with none it says no dangling "for".
        #expect(label("websearch", ["objective": "Fire Stick deals", "search_queries": ["fire tv stick walmart", "b", "c"]]) == "Searched the web for “fire tv stick walmart” +2")
        #expect(label("websearch", [:]) == "Searched the web")
        let search = RemoteToolCall(id: "search", name: "websearch", arguments: ["search_queries": ["first", "second"]])
        #expect(RemoteToolLabel.detail(for: search) == "first\nsecond")
        #expect(label("subagent_wait", ["task_ids": ["a"]]) == "Waited for sub-agents")
        #expect(label("subagent", ["action": "list_models"]) == "Chose a model")
        #expect(label("browser_observe", ["handle": "s1"]) == "Read the page")
        #expect(label("browser_open", ["url": "https://www.amazon.com/s?k=x"], running: true) == "Opening amazon.com")
        #expect(label("browser_open", [:], running: true) == "Opening a page")
        let actions: JSONValue = ["actions": [["type": "wait"], ["type": "click", "target": ["name": "Submit"]], ["type": "key", "key": "Enter"]]]
        #expect(label("browser_act", actions, running: true) == "Clicking on “Submit” +2")
        #expect(label("simulator", ["action": "tap", "label": "Continue"]) == "Tapped “Continue”")
        #expect(label("pull_request", ["action": "read", "number": 42], running: true) == "Reading PR #42")
        #expect(label("issue", ["action": "comment", "number": 7]) == "Commented on issue #7")
        #expect(label("generate_image", [:], running: true) == "Generating an image")
        #expect(label("mac_open", ["app": "/Applications/Xcode.app"]) == "Opened Xcode")
        #expect(label("webfetch", ["url": "https://www.bestbuy.com/x"]) == "Read bestbuy.com")
        // A CLI notice from the Mac reads as its own words, not "Notification".
        let notice = RemoteToolCall(id: "notice-1", name: "notification", arguments: ["title": "Aux left out an image", "message": "Codex can't take images."])
        #expect(RemoteToolLabel.summary(for: notice, running: false) == "Aux left out an image")
        #expect(RemoteToolLabel.detail(for: notice) == "Codex can't take images.")

        // Computer Use protocol 6 + mac_script + browser_act extensions + daemon history/memory/settings tools.
        #expect(label("mac_script", ["shortcut": "Morning Brief"], running: true) == "Running shortcut “Morning Brief”")
        #expect(label("mac_script", ["dictionary": "/System/Applications/Notes.app"]) == "Read Notes scripting commands")
        #expect(label("mac_script", ["open": "https://www.linear.app/issues"]) == "Opened linear.app")
        #expect(label("mac_script", ["open": "/Users/demo/Desktop/Spec.pdf"]) == "Opened Spec.pdf")
        #expect(label("mac_script", ["script": "tell application \"Notes\" to count notes"]) == "Ran a Mac script")
        #expect(RemoteToolLabel.detail(for: RemoteToolCall(id: "ms1", name: "mac_script", arguments: ["shortcut": "Morning Brief"])) == "Morning Brief")
        #expect(label("mac_open", ["app": "Notes", "op": "quit"], running: true) == "Quitting Notes")
        #expect(label("mac_open", ["app": "Notes", "op": "activate"]) == "Brought Notes to the front")
        #expect(label("mac_observe", ["system": "dock"]) == "Checked the Dock")
        #expect(label("mac_observe", ["windowId": 1, "find": "Export"], running: true) == "Searching your Mac for “Export”")
        #expect(label("mac_observe", ["windowId": 1, "menu": true]) == "Read app menus")
        #expect(label("mac_observe", ["windowId": 1, "table": "t1"]) == "Read a table on your Mac")
        #expect(label("mac_observe", ["windowId": 1, "recognize": true]) == "Read text on your Mac")
        #expect(label("mac_act", ["windowId": 1, "replay": ["id": "pb-1"]], running: true) == "Replaying a playbook")
        #expect(label("mac_act", ["windowId": 1, "menu": "File > Export…"]) == "Chose “File > Export…”")
        #expect(label("mac_act", ["windowId": 1, "steps": [["name": "Save"], ["name": "Done"]]]) == "Acted on “Save” +1")
        #expect(label("mac_keys", ["windowId": 1, "clipboard": ["op": "read"]]) == "Read the clipboard")
        #expect(label("mac_keys", ["windowId": 1, "clipboard": ["op": "write", "text": "hi"]]) == "Copied to the clipboard")
        #expect(label("mac_keys", ["windowId": 1, "keys": ["cmd+s", "return"]]) == "Pressed cmd+s +1")
        #expect(label("mac_keys", ["windowId": 1, "text": "Hello"]) == "Typed on your Mac")
        #expect(label("mac_pointer", ["windowId": 1, "kind": "draw"], running: true) == "Drawing on your Mac")
        #expect(label("browser_observe", ["handle": "s1", "find": "Pricing"], running: true) == "Looking for “Pricing”")
        #expect(label("browser_observe", ["handle": "s1", "clipboard": true]) == "Read the page clipboard")
        #expect(label("browser_act", ["handle": "s1", "actions": [["type": "hover", "target": ["name": "Menu"]]]]) == "Hovered over “Menu”")
        #expect(label("browser_act", ["handle": "s1", "actions": [["type": "upload", "files": ["/tmp/a.png", "/tmp/b.png"]]]]) == "Uploaded a.png +1")
        #expect(label("browser_act", ["handle": "s1", "actions": [["type": "click", "button": "right", "target": ["name": "Row"]]]]) == "Right-clicked on “Row”")
        #expect(label("browser_act", ["handle": "s1", "actions": [["type": "click", "count": 2, "target": ["name": "Row"]]]]) == "Double-clicked on “Row”")
        #expect(label("browser_act", ["handle": "s1", "replay": ["id": "pb-2"]]) == "Replayed a playbook")
        #expect(label("browser_act", ["handle": "s1", "signIn": ["username": "u"]]) == "Answered a sign-in prompt")
        #expect(label("browser_act", ["handle": "s1", "actions": [["type": "click", "target": ["name": "Go"]]], "alongside": [["handle": "s2", "actions": [["type": "scroll"]]]]]) == "Clicked on “Go” +1")
        #expect(label("history_search", ["queries": ["swift", "webkit"]]) == "Searched history for “swift” +1")
        #expect(RemoteToolLabel.detail(for: RemoteToolCall(id: "hs1", name: "history_search", arguments: ["queries": ["swift", "webkit"]])) == "swift\nwebkit")
        #expect(label("memory_search", ["queries": ["release checklist"]], running: true) == "Searching memory for “release checklist”")
        #expect(label("memory_read", [:]) == "Read memory")
        #expect(label("aux_settings", ["action": "set", "key": "theme"]) == "Changed theme")
        #expect(label("bg_monitor", [:], running: true) == "Watching a background command")
        #expect(label("automation_create", [:]) == "Scheduled a routine")
    }
}

@Suite("Sub-agents in a reply")
struct SubagentStepTests {
    @Test func aTrackedChildCanBeOpenedBeforeItsSpawnReturns() throws {
        let parent = try #require(RemoteSession(json: ["id": "parent", "toolState": ["subagent": ["subagents": [
            "child": ["sessionId": "child", "description": "Check the build", "isRunning": true, "startedAt": 1_700_000_000_000],
        ]]]]))
        #expect(parent.subagents.first?.id == "child")
        #expect(parent.subagents.first?.isRunning == true)
        let child = try #require(RemoteSession(json: [
            "id": "child", "parentId": "parent", "status": "running", "trigger": ["type": "subagent", "toolCallId": "spawn-id"],
        ]))
        let transcript = RemoteTranscript(messages: [
            .user("Check the build"),
            .init(role: "assistant", parts: [.toolCall(.init(id: "spawn-id", name: "subagent",
                                                            arguments: ["action": "spawn", "description": "Check the build"]))]),
        ])
        let call = try #require(child.triggerToolCallID)
        let step = try #require(transcript.items(live: true, childrenByCallID: [call: child]).last?.steps.first)
        #expect(step.subagent?.sessionID == "child")
        #expect(step.state == .running)
    }

    @Test func aSpawnBecomesASubagentStepWithItsChatAndModel() {
        var transcript = RemoteTranscript()
        transcript.load([
            RemoteMessage(role: "user", parts: [.text("Fix it")]),
            RemoteMessage(role: "assistant", parts: [
                .toolCall(RemoteToolCall(id: "c1", name: "subagent", arguments: ["action": "spawn", "description": "Read the tests"])),
                .toolCall(RemoteToolCall(id: "c2", name: "subagent", arguments: ["action": "spawn", "description": "Check the build"])),
            ]),
            RemoteMessage(role: "toolResult", parts: [], toolCallID: "c1", details: ["taskId": "r_child"]),
            RemoteMessage(role: "toolResult", parts: [], toolCallID: "c2", details: ["cliAgent": ["model": ["provider": "claude-code", "modelId": "claude-haiku-4-5"], "startedAt": 1_700_000_000_000, "endedAt": 1_700_000_065_000]]),
        ], running: false)
        let steps = transcript.items(live: false).last?.steps ?? []
        #expect(steps.map(\.subagent?.description) == ["Read the tests", "Check the build"])
        #expect(steps.first?.subagent?.sessionID == "r_child")
        #expect(steps.last?.subagent?.model?.provider == "claude-code")
        #expect(steps.last?.subagent.flatMap { agent in agent.endedAt.flatMap { end in agent.startedAt.map { end.timeIntervalSince($0) } } } == 65)
    }

    @Test func otherSubagentActionsAreOrdinarySteps() {
        var transcript = RemoteTranscript()
        transcript.load([
            RemoteMessage(role: "user", parts: [.text("Go")]),
            RemoteMessage(role: "assistant", parts: [.toolCall(RemoteToolCall(id: "c1", name: "subagent", arguments: ["action": "status"]))]),
        ], running: false)
        #expect(transcript.items(live: false).last?.steps.first?.subagent == nil)
    }

    @Test func streamedSourceTagsStayHiddenAndMalformedSourcesRetainPrices() throws {
        let known = ["s1": RemoteCitations.Known(url: try #require(URL(string: "https://a.example")), title: "Price")]
        for tag in ["<", "</", "<c", "<航", "<航cit", "<citation refs=\"s", "</cit", "\u{E200}cit"] {
            #expect(RemoteCitations.numbered("Price " + tag, known: known, streaming: true).text == "Price ")
        }
        let quote = #"<航citation refs="s1">$47,404.68–$48,661.10</citation>"#
        let answer = RemoteCitations.numbered(quote, known: known)
        #expect(answer.text == "$47,404.68–$48,661.10 [1]")
        #expect(answer.sources.first?.url.host() == "a.example")
        #expect(RemoteCitations.passage("Price " + quote) == "Price $47,404.68–$48,661.10")
        #expect(RemoteCitations.passage("x < y") == "x < y")
    }

    @Test func citedPassagesBecomeNumberedChipsWithTheirSources() {
        let search = #"{"session_id":"s","results":[{"source_id":"aa","url":"https://a.example/deal","title":"Deal"},{"source_id":"bb","url":"https://b.example/"}]}"#
        var transcript = RemoteTranscript()
        transcript.load([
            RemoteMessage(role: "user", parts: [.text("Best deal?")]),
            RemoteMessage(role: "assistant", parts: [.toolCall(RemoteToolCall(id: "c1", name: "websearch", arguments: [:])),
                                                     .toolCall(RemoteToolCall(id: "c2", name: "webfetch", arguments: [:]))]),
            RemoteMessage(role: "toolResult", parts: [.text(search)], toolCallID: "c1", toolName: "websearch"),
            RemoteMessage(role: "toolResult", parts: [.text("page")], toolCallID: "c2", toolName: "webfetch",
                          details: ["sources": [["id": "cc", "url": "https://c.example/review", "title": "Review"]]]),
            RemoteMessage(role: "assistant", parts: [.text(
                #"<citation refs="bb, aa">It's $20.</citation> <citation refs='cc#1'><quote>Great</quote> remote.</citation> \#u{E200}citation refs="aa"\#u{E201} <citation refs="zz">Unsourced.</citation>"#
            )]),
        ], running: false)
        let reply = transcript.items(live: false).last
        #expect(reply?.text == "It's $20. [1][2] Great remote. [3] [2] Unsourced.")
        #expect(reply?.sources.map(\.number) == [1, 2, 3])
        #expect(reply?.sources.map { $0.url.host() } == ["b.example", "a.example", "c.example"])
        #expect(reply?.sources.map(\.title) == [nil, "Deal", "Review"])
    }

    @Test func repeatingAnOptimisticOutboxPromptDoesNotDuplicateIt() {
        var transcript = RemoteTranscript()
        let date = Date(timeIntervalSince1970: 42)
        transcript.appendLocalPrompt("Queued for the Mac", at: date)
        transcript.appendLocalPrompt("Queued for the Mac", at: date)
        #expect(transcript.messages.count == 1)
    }

    @Test func repeatedIdenticalOptimisticPromptSurvivesReloadAgainstOlderHistory() {
        var transcript = RemoteTranscript()
        let olderHistory: [RemoteMessage] = [
            .user("yes", at: Date(timeIntervalSince1970: 10)),
            RemoteMessage(role: "assistant", parts: [.text("Done.")], timestamp: Date(timeIntervalSince1970: 20)),
        ]
        transcript.load(olderHistory, running: false)

        // The user sends the exact same prompt ("yes") again in a later turn before the Mac persists it.
        transcript.appendLocalPrompt("yes", at: Date(timeIntervalSince1970: 30))
        transcript.load(olderHistory, running: true)
        #expect(transcript.messages.filter(\.isUser).map(\.text) == ["yes", "yes"])

        // Once the Mac persists the newer "yes" echo, the optimistic copy is replaced rather than duplicated.
        transcript.load(olderHistory + [.user("yes", at: Date(timeIntervalSince1970: 31))], running: true)
        #expect(transcript.messages.filter(\.isUser).map(\.text) == ["yes", "yes"])
        #expect(transcript.withdrawLocalPrompt() == nil)

        // Attachment-only empty prompts follow the same rule across turns.
        let photo = RemoteAttachment(id: "a2", name: "two.jpg", mimeType: "image/jpeg", path: "")
        let olderEmpty: [RemoteMessage] = [
            RemoteMessage(role: "user", parts: [.text("")], timestamp: Date(timeIntervalSince1970: 40)),
        ]
        var emptyTranscript = RemoteTranscript()
        emptyTranscript.load(olderEmpty, running: false)
        emptyTranscript.appendLocalPrompt("", attachments: [photo], at: Date(timeIntervalSince1970: 50))
        emptyTranscript.load(olderEmpty, running: true)
        #expect(emptyTranscript.messages.filter(\.isUser).count == 2)
    }

    @Test func snapshotWithoutCheckpointClearsStaleLiveRunState() throws {
        var transcript = RemoteTranscript()
        transcript.load([.user("Fix it", at: Date(timeIntervalSince1970: 1))], running: true, startedAt: Date(timeIntervalSince1970: 1))
        transcript.apply(event(1, #"{"type":"agent_start"}"#))
        transcript.apply(event(2, #"{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"delayMs":2000,"errorMessage":"overloaded"}"#))
        transcript.apply(event(3, #"{"type":"tool_execution_start","toolCallId":"c1","toolName":"Bash","args":{"command":"swift test"}}"#))
        transcript.apply(event(4, #"{"type":"tool_execution_update","toolCallId":"cli-1","toolName":"subagent","args":{"action":"spawn","description":"Check"},"partialResult":{"details":{"cliAgent":{"startedAt":1000,"steps":1,"provider":"claude","latestAction":"Working"}}}}"#))
        #expect(transcript.isRunning)
        #expect(transcript.workingSince != nil)
        #expect(!transcript.runningTools.isEmpty)
        #expect(!transcript.cliAgents.isEmpty)
        #expect(transcript.notice != nil)

        // Idle snapshot with `checkpoint: null` clears all stale live-run state and preserves row IDs.
        let idleSnapshot = try #require(RemoteChatFrame(text: #"{"op":"snapshot","protocolVersion":1,"status":"idle","truncated":false,"rows":[{"id":"row-0","jsonlReadSize":1,"msg":{"role":"turn-lifecycle","event":"started","turnId":"t1","timestamp":900}},{"id":"row-1","jsonlReadSize":2,"msg":{"role":"user","content":[{"type":"text","text":"Fix it"}],"timestamp":1000}},{"id":"row-2","jsonlReadSize":3,"msg":{"role":"assistant","content":[{"type":"text","text":"All set."}],"timestamp":2000}}],"checkpoint":null}"#))
        #expect(transcript.apply(idleSnapshot) == .changed)
        #expect(!transcript.isRunning)
        #expect(transcript.workingSince == nil)
        #expect(transcript.runningTools.isEmpty)
        #expect(transcript.cliAgents.isEmpty)
        #expect(transcript.notice == nil)
        #expect(transcript.items().map(\.messageID) == ["row-1", "row-2"])
    }

    @Test func citationsAcceptOnlyHttpAndHttpsURLs() {
        let search = #"{"session_id":"s","results":[{"source_id":"ok1","url":"https://a.example/deal","title":"Safe"},{"source_id":"ok2","url":"HTTP://b.example/path","title":"Upper"},{"source_id":"bad1","url":"javascript:alert(1)","title":"JS"},{"source_id":"bad2","url":"data:text/html,hi","title":"Data"},{"source_id":"bad3","url":"file:///etc/passwd","title":"File"},{"source_id":"bad4","url":"aux://open","title":"Aux"},{"source_id":"bad5","url":"https://","title":"NoHost"}]}"#
        let searchMessage = RemoteMessage(role: "toolResult", parts: [.text(search)], toolCallID: "c1", toolName: "websearch")
        let fetchMessage = RemoteMessage(role: "toolResult", parts: [.text("page")], toolCallID: "c2", toolName: "webfetch", details: [
            "sources": [
                ["id": "ok3", "url": "https://c.example/doc", "title": "Doc"],
                ["id": "bad6", "url": "tel:+15551234567", "title": "Phone"],
                ["id": "bad7", "url": "javascript:void(0)", "title": "JS2"],
            ],
        ])
        let sources = RemoteCitations.sources(of: searchMessage).merging(RemoteCitations.sources(of: fetchMessage)) { _, next in next }
        #expect(Set(sources.keys) == ["ok1", "ok1#1", "ok2", "ok2#1", "ok3", "ok3#1"])
        #expect(sources["ok1"]?.url.absoluteString == "https://a.example/deal")
        #expect(sources["ok2"]?.url.scheme?.lowercased() == "http")
        #expect(sources["ok3"]?.url.absoluteString == "https://c.example/doc")
    }

    @Test func transcriptPreservesRealRowIDsFromWrappersLiveEventsAndMessageRows() throws {
        // Direct row wrapper `{id, msg}` and direct `{id, role, ...}` both decode `RemoteMessage.id`.
        let wrapped = try #require(RemoteMessage(json: json(#"{"id":"row-user-1","msg":{"role":"user","content":"Hello","timestamp":1000}}"#)))
        let direct = try #require(RemoteMessage(json: json(#"{"id":"row-asst-1","role":"assistant","content":[{"type":"text","text":"Step 1"},{"type":"toolCall","id":"t1","name":"Read","arguments":{"file_path":"a.swift"}}],"timestamp":2000}"#)))
        let finalReply = try #require(RemoteMessage(json: json(#"{"messageId":"row-asst-2","role":"assistant","content":[{"type":"text","text":"Done."}],"timestamp":3000}"#)))
        #expect(wrapped.id == "row-user-1")
        #expect(direct.id == "row-asst-1")
        #expect(finalReply.id == "row-asst-2")

        var transcript = RemoteTranscript()
        transcript.load([wrapped, direct, RemoteMessage(role: "toolResult", parts: [], toolCallID: "t1"), finalReply], running: false)
        // Multi-step assistant reply keeps the last assistant message ID so forking captures the full turn.
        #expect(transcript.items().map(\.messageID) == ["row-user-1", "row-asst-2"])

        // Live event-level `messageId` is preserved onto the item too.
        transcript.apply(event(1, #"{"type":"message_end","messageId":"row-user-2","message":{"role":"user","content":[{"type":"text","text":"Next"}],"timestamp":4000}}"#))
        #expect(transcript.items().last?.messageID == "row-user-2")

        // `applyMessageRows` hydrates IDs onto messages loaded without row IDs (like `sessions.messages`).
        var unindexed = RemoteTranscript()
        unindexed.load([
            .user("First", at: Date(timeIntervalSince1970: 1)),
            RemoteMessage(role: "assistant", parts: [.text("Reply")], timestamp: Date(timeIntervalSince1970: 2)),
        ], running: false)
        #expect(unindexed.items().map(\.messageID) == [nil, nil])
        let rows = [
            RemoteMessageRow(id: "r10", messageKey: "k10", role: "user", timestamp: Date(timeIntervalSince1970: 1)),
            RemoteMessageRow(id: "r11", messageKey: "k11", role: "assistant", timestamp: Date(timeIntervalSince1970: 2)),
        ]
        unindexed.applyMessageRows(rows)
        #expect(unindexed.items().map(\.messageID) == ["r10", "r11"])
    }

    @Test func streamingToolCallGrowingAStringUsesSettledArgumentsInsteadOfNull() throws {
        var transcript = RemoteTranscript()
        transcript.appendLocalPrompt("Edit file")
        transcript.apply(event(1, #"{"type":"agent_start"}"#))
        transcript.apply(event(2, #"{"type":"message_start","message":{"role":"assistant","content":[],"timestamp":1000}}"#))
        transcript.apply(event(3, #"{"type":"message_update","assistantMessageEvent":{"type":"toolcall_start","contentIndex":0,"partial":{"content":[{"type":"toolCall","id":"c-edit","name":"Edit"}]}}}"#))
        // First delta sets a complete `file_path` and starts a growing `old_string` (so `isGrowingString == true`).
        transcript.apply(event(4, #"{"type":"message_update","assistantMessageEvent":{"type":"toolcall_delta","contentIndex":0,"delta":"{\"file_path\":\"/repo/App.swift\",\"old_string\":\"hello"}}"#))
        guard case .toolCall(let call) = transcript.messages.last?.parts.first else { Issue.record("no tool call"); return }
        #expect(call.arguments["file_path"]?.string == "/repo/App.swift")
    }

    @Test func shouldSettleRunningHandlesClockSkewAndStalePreTurnSnapshots() {
        let now = Date(timeIntervalSince1970: 1_000)
        // Freshly sent turn (< 2s) with unchanged updatedAt does NOT prematurely settle.
        #expect(!RemoteTranscript.shouldSettleRunning(
            previousStatus: .idle,
            previousUpdatedAt: Date(timeIntervalSince1970: 950),
            recordUpdatedAt: Date(timeIntervalSince1970: 950),
            workingSince: Date(timeIntervalSince1970: 999),
            now: now
        ))
        // Once the Mac's updatedAt advances past previousUpdatedAt, settle immediately even with phone/Mac clock skew.
        #expect(RemoteTranscript.shouldSettleRunning(
            previousStatus: .idle,
            previousUpdatedAt: Date(timeIntervalSince1970: 500),
            recordUpdatedAt: Date(timeIntervalSince1970: 505),
            workingSince: Date(timeIntervalSince1970: 999),
            now: now
        ))
        // Transition from previously running to idle always settles immediately.
        #expect(RemoteTranscript.shouldSettleRunning(
            previousStatus: .running,
            previousUpdatedAt: Date(timeIntervalSince1970: 500),
            recordUpdatedAt: Date(timeIntervalSince1970: 500),
            workingSince: Date(timeIntervalSince1970: 999.5),
            now: now
        ))
        // Equal non-nil timestamps do NOT settle an idle->idle turn, even past 2s (guards slow TTFT).
        #expect(!RemoteTranscript.shouldSettleRunning(
            previousStatus: .idle,
            previousUpdatedAt: Date(timeIntervalSince1970: 500),
            recordUpdatedAt: Date(timeIntervalSince1970: 500),
            workingSince: Date(timeIntervalSince1970: 997),
            now: now
        ))
        // When timestamps are missing, fall back to the 2s stale-snapshot window.
        #expect(!RemoteTranscript.shouldSettleRunning(
            previousStatus: .idle,
            previousUpdatedAt: nil,
            recordUpdatedAt: nil,
            workingSince: Date(timeIntervalSince1970: 999),
            now: now
        ))
        #expect(RemoteTranscript.shouldSettleRunning(
            previousStatus: .idle,
            previousUpdatedAt: nil,
            recordUpdatedAt: nil,
            workingSince: Date(timeIntervalSince1970: 997),
            now: now
        ))
    }
}
