import AuxCore
import AuxRemote
import Foundation
import Testing
@testable import Aux

@MainActor
@Suite("iOS app core features")
struct AppCoreFeatureTests {
    private let mac = RemoteHost(id: "h1", deviceName: "MacBook Pro", lastSeenAt: .now)

    @Test func moaCommandParsesPromptAndIgnoresUnrelatedSlashCommands() {
        #expect(AgentStore.moaPrompt(from: "/moa compare Swift vs Rust") == "compare Swift vs Rust")
        #expect(AgentStore.moaPrompt(from: "  /MOA\nSummarize options  ") == "Summarize options")
        #expect(AgentStore.moaPrompt(from: "/moa") == "")
        #expect(AgentStore.moaPrompt(from: "/moab test") == nil)
        #expect(AgentStore.moaPrompt(from: "hello /moa") == nil)
    }

    @Test func composerMentionsInjectContextBlocksAndStripCleanlyForDisplay() {
        let diff = ComposerMention(id: "diff:unstaged", kind: .diff, label: "@diff", detail: "1 file", content: "diff --git a/A.swift b/A.swift\n+let x = 1")
        let console = ComposerMention(id: "console:recent", kind: .console, label: "@console", detail: "1 error", content: "[error] ReferenceError")
        let wire = AgentStore.remotePrompt("Fix this crash", page: nil, mentions: [diff, console], priorMessages: [])
        #expect(wire.contains("<context kind=\"diff\" label=\"@diff\">"))
        #expect(wire.contains("<context kind=\"console\" label=\"@console\">"))
        #expect(wire.contains("+let x = 1"))
        #expect(AgentStore.userDisplayText(of: wire) == "Fix this crash")
    }

    @Test func terminalErrorSnippetExtractsErrorContextOrRecentTail() {
        let lines = (1...50).map { "line \($0): ok" } + [
            "Compiling RemoteTranscript.swift",
            "/App/AgentStore.swift:42: error: cannot find 'foo' in scope",
            "** BUILD FAILED **",
        ]
        let snippet = RemoteTerminalSession.extractErrorSnippet(from: lines, maxLines: 20)
        #expect(snippet.contains("error: cannot find 'foo' in scope"))
        #expect(snippet.contains("** BUILD FAILED **"))
        #expect(!snippet.contains("line 1: ok"))

        let clean = ["$ echo hi", "hi"]
        #expect(RemoteTerminalSession.extractErrorSnippet(from: clean, maxLines: 10) == "$ echo hi\nhi")
    }

    @Test func inboxRowSupportsApproveDeclineAndQuickAnswerCapabilities() {
        let approvalChat = RemoteSession(id: "a1", title: "Run tests", status: .suspended, permissionMode: .auto, suspension: RemoteDemo.approval)
        let approvalRow = InboxRow(session: approvalChat, host: mac)
        #expect(approvalRow.canApproveFromList)
        #expect(approvalRow.canDeclineFromList)
        #expect(!approvalRow.canQuickAnswerQuestion)

        let questionChat = RemoteSession(id: "q1", title: "Pick DB", status: .suspended, permissionMode: .readOnly, suspension: RemoteDemo.question)
        let questionRow = InboxRow(session: questionChat, host: mac)
        #expect(!questionRow.canApproveFromList)
        #expect(!questionRow.canDeclineFromList)
        #expect(questionRow.canQuickAnswerQuestion)

        let mcpElicitChat = RemoteSession(id: "m1", title: "Linear OAuth", status: .suspended, permissionMode: .auto, suspension: RemoteDemo.mcpElicitationQuestion)
        let mcpElicitRow = InboxRow(session: mcpElicitChat, host: mac)
        #expect(mcpElicitRow.canQuickAnswerQuestion)
        #expect(mcpElicitChat.suspension?.mcpElicitation?.server == "linear")
        #expect(mcpElicitChat.suspension?.mcpElicitation?.mode == .url)

        var closed = questionChat
        closed.suspension?.isOpen = false
        #expect(!InboxRow(session: closed, host: mac).canQuickAnswerQuestion)
    }

    @Test func diffHunkPatchExtractsExactZeroBasedHunks() throws {
        let diff = try #require(CodeSamples.patches["App/Aux/Remote/MacHome.swift"])
        let first = try #require(diff.hunkPatch(at: 0, path: "App/Aux/Remote/MacHome.swift", status: .modified))
        let second = try #require(diff.hunkPatch(at: 1, path: "App/Aux/Remote/MacHome.swift", status: .modified))
        #expect(first.hasPrefix("--- a/App/Aux/Remote/MacHome.swift\n+++ b/App/Aux/Remote/MacHome.swift\n@@ -41,11 +41,16 @@"))
        #expect(!first.contains("@@ -88,8 +93,12 @@"))
        #expect(second.hasPrefix("--- a/App/Aux/Remote/MacHome.swift\n+++ b/App/Aux/Remote/MacHome.swift\n@@ -88,8 +93,12 @@"))
        #expect(diff.hunkPatch(at: 2, path: "App/Aux/Remote/MacHome.swift") == nil)
    }

    @Test func inboxQuickAnswerFormatsCustomPrefixSelectedIndicesAndPreservesSecretWhitespace() throws {
        let optionsQuestion = try #require(RemoteDemo.question?.questions.first)
        // Picked option sends selectedIndices and label.
        let picked = try #require(InboxQuickAnswerSheet.buildAnswer(for: optionsQuestion, picks: [0], typed: ""))
        #expect(picked.answer == "Postgres on Neon")
        #expect(picked.selectedIndices == [0])

        // Typed custom text alongside options uses `custom: ` prefix and empty selectedIndices.
        let custom = try #require(InboxQuickAnswerSheet.buildAnswer(for: optionsQuestion, picks: [], typed: "  SQLite WAL  "))
        #expect(custom.answer == "custom: SQLite WAL")
        #expect(custom.selectedIndices == [])

        // Secret question preserves leading/trailing whitespace verbatim.
        let secretQuestion = RemoteSuspension.Question(header: "Token", question: "Enter token", options: [], multiple: false, secret: true)
        let secret = try #require(InboxQuickAnswerSheet.buildAnswer(for: secretQuestion, picks: [], typed: "  abc 123  "))
        #expect(secret.answer == "  abc 123  ")
        #expect(secret.selectedIndices == nil)
    }

    @Test func serviceTierLabelsAndStepLiveOutputFlags() {
        #expect(ModelPicker.serviceTierLabel("auto") == "Auto")
        #expect(ModelPicker.serviceTierLabel("default") == "Standard")
        #expect(ModelPicker.serviceTierLabel("priority") == "Fast (Priority)")
        #expect(ModelPicker.serviceTierLabel("flex") == "Flex")

        let bashStep = DisplayMessage.Step(id: "s1", name: "run_command", summary: "Run tests", state: .running, tool: "Bash")
        let readStep = DisplayMessage.Step(id: "s2", name: "read_file", summary: "Read file", state: .ok, tool: "Read")
        #expect(bashStep.supportsLiveOutput)
        #expect(!readStep.supportsLiveOutput)
    }
}
