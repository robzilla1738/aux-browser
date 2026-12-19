import AuxRemote
import Testing
@testable import Aux

@MainActor
@Suite(.serialized)
struct RemoteSuspensionTests {
    @Test func cancellingAQuestionDoesNotClearTheNextChat() async throws {
        let model = AppModel()
        model.remote.loadDemo("sample")
        let questions = try #require(model.remote.session("s2"))
        let approval = try #require(model.remote.session("s1"))
        await model.agent.openRemote(questions)
        let question = try #require(model.agent.pendingSuspension)

        model.agent.cancelQuestions(question)
        #expect(model.agent.answeringSuspension == question.id)
        model.agent.cancelQuestions(question)
        model.agent.newChat(target: .mac)
        #expect(model.agent.answeringSuspension == nil)
        await model.agent.openRemote(approval)
        await Task.yield()

        #expect(model.agent.remoteSession?.id == approval.id)
        #expect(model.agent.pendingSuspension?.id == approval.suspension?.id)
        #expect(model.agent.remoteSession?.status == .suspended)
    }

    @Test func anOldCardCannotSendAnAnswerToTheNewChat() async throws {
        let model = AppModel()
        model.remote.loadDemo("sample")
        let questions = try #require(model.remote.session("s2"))
        let approval = try #require(model.remote.session("s1"))
        let stale = try #require(questions.suspension)
        await model.agent.openRemote(approval)

        model.agent.respond(to: stale, with: .answers([("Database", "Postgres on Neon")]))
        #expect(model.agent.answeringSuspension == nil)
        await Task.yield()
        #expect(model.agent.pendingSuspension?.id == approval.suspension?.id)
    }

    @Test func aSampleQuestionKeepsItsAnswerAndSettlesThatChat() async throws {
        let model = AppModel()
        model.remote.loadDemo("sample")
        let chat = try #require(model.remote.session("s2"))
        await model.agent.openRemote(chat)
        let question = try #require(model.agent.pendingSuspension)

        model.agent.respond(to: question, with: .answers([("Database", "Cloudflare D1")]))
        try await settle(within: .seconds(2)) { model.agent.answeringSuspension == nil }

        let settled = try #require(model.remote.session(chat.id))
        #expect(settled.status == .idle)
        #expect(settled.suspension == nil)
        #expect(model.remote.session("s1")?.status == .suspended)
        await model.agent.openRemote(settled)
        #expect(model.agent.messages.contains { $0.text == "Database: Cloudflare D1" })
        #expect(!model.agent.messages.contains { $0.text.contains("The sign-in test now waits") })
    }

    /// A pull request's card and notification say what's being approved, the Mac's reason first, not "Use pull_request".
    @Test func anApprovalInTheMacsWordsReadsAsTheDesktopsCard() throws {
        let request: JSONValue = [
            "scope": ["type": "tool", "tool": "pull_request", "args": ["title": "Fix the crash"]],
            "reason": "Open a pull request\nTitle: Fix the crash", "once": true,
        ]
        let suspension = RemoteSuspension(id: "a", kind: .approval, toolCallID: "t1", request: request)
        let scope = RemoteApprovalText.scope(try #require(suspension.approval))
        #expect(scope.label == "Pull request")
        #expect(scope.detail == "Open a pull request\nTitle: Fix the crash\nFix the crash")
        #expect(RemoteApprovalText.title(suspension) == "Pull request: Open a pull request")
        // Without the Mac's words the phone's own reading stays.
        let bash = RemoteSuspension(id: "b", kind: .approval, toolCallID: "t2", request: ["scope": ["type": "tool", "tool": "bash", "args": ["command": "ls"]]])
        #expect(RemoteApprovalText.title(bash) == "Run a command: ls")

        // `mac_script` approvals describe shortcuts, opens, dictionaries, and scripts cleanly.
        let shortcut = RemoteSuspension(id: "c", kind: .approval, toolCallID: "t3", request: ["scope": ["type": "tool", "tool": "mac_script", "args": ["shortcut": "Morning Brief"]]])
        #expect(RemoteApprovalText.title(shortcut) == "Run a shortcut: Morning Brief")
        let script = RemoteSuspension(id: "d", kind: .approval, toolCallID: "t4", request: ["scope": ["type": "tool", "tool": "mac_script", "args": ["script": "tell application \"Notes\" to count notes"]]])
        let scriptScope = RemoteApprovalText.scope(try #require(script.approval))
        #expect(scriptScope.label == "Run a Mac script")
        #expect(scriptScope.isCode)
        #expect(scriptScope.symbol == "terminal")
    }

    @Test func macScriptDoesNotStealBrowserLiveViewPreferenceAndDaemonStepKindsMapCleanly() {
        #expect(RemoteStepKind.name(for: "mac_script") == "use_mac")
        #expect(RemoteStepKind.name(for: "history_search") == "search_history")
        #expect(RemoteStepKind.name(for: "memory_search") == "memory")
        #expect(RemoteStepKind.name(for: "aux_settings") == "settings")
        #expect(RemoteStepKind.name(for: "bg_monitor") == "background_command")
        #expect(RemoteStepKind.name(for: "automation_create") == "routine_update")

        let model = AppModel()
        model.agent.messages = [
            DisplayMessage(id: "m1", role: .assistant, text: "", steps: [
                .init(id: "s1", name: "open_url", summary: "Opened example.com", state: .ok, tool: "browser_open"),
                .init(id: "s2", name: "use_mac", summary: "Ran a Mac script", state: .ok, tool: "mac_script"),
            ]),
        ]
        #expect(model.agent.liveViewKind == .browser)

        model.agent.messages = [
            DisplayMessage(id: "m2", role: .assistant, text: "", steps: [
                .init(id: "s1", name: "open_url", summary: "Opened example.com", state: .ok, tool: "browser_open"),
                .init(id: "s2", name: "use_mac", summary: "Opened Notes", state: .ok, tool: "mac_open"),
            ]),
        ]
        #expect(model.agent.liveViewKind == .mac)
    }
}
