@testable import Aux
import AuxRemote
import Testing

struct GitHubIssueFormTests {
    @Test func editsKeepEmptyDescriptionsAndSendOnlyChangedFields() throws {
        let issue = try #require(RemoteGitHubIssueDetails(json: [
            "number": 42, "title": "Preview issue", "url": "https://github.com/owner/project/issues/42",
            "state": "OPEN", "body": "Old description",
        ]))
        var edit = GitHubIssueFormValues(action: .edit, original: issue)
        #expect(throws: RemoteError.self) { try edit.draft() }
        edit.body = ""
        edit.people[.addLabels] = "  needs review  \nbug\n needs review \n"
        edit.people[.removeAssignees] = "former"
        let draft = try edit.draft()
        #expect(draft.number == 42)
        #expect(draft.fields.title == nil)
        #expect(draft.fields.body == "")
        #expect(draft.fields.addLabels == ["needs review", "bug"])
        #expect(draft.fields.removeAssignees == ["former"])

        var close = GitHubIssueFormValues(action: .close, original: issue)
        close.reason = .notPlanned
        #expect(try close.draft().fields == .init(reason: .notPlanned))
    }

    @Test @MainActor func issueWritesStayWithTheOriginatingMacChat() async throws {
        let app = AppModel()
        app.remote.loadDemo("github-issues")
        try await app.agent.openRemote(#require(app.remote.session("s4")))
        let scope = try #require(RemoteGitHubIssueScope.active(in: app))
        #expect(scope.session == "s4")
        try await scope.verify(app)
        try await app.agent.openRemote(#require(app.remote.session("s2")))
        await #expect(throws: RemoteError.self) { try await scope.verify(app) }
    }
}
