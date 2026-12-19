@testable import Aux
import AuxRemote
import Foundation
import Testing

@MainActor
struct RemoteQuestionDraftTests {
    private let scope = RemoteQuestionDrafts.Scope(account: "account", host: "mac", chat: "chat",
                                                    suspension: "pending", toolCall: "question")
    private let question = RemoteSuspension.Question(header: "Database", question: "Which database?",
                                                      options: [.init(label: "Postgres"), .init(label: "SQLite")])

    @Test func selectedOptionsKeepTheirPositionsEvenWhenLabelsRepeatOrContainCommas() throws {
        let question = RemoteSuspension.Question(header: "Fruit", question: "Which?",
            options: [.init(label: "Apples, pears"), .init(label: "Orange"), .init(label: "Orange")], multiple: true)
        var draft = RemoteQuestionDrafts.Answer(indices: [2, 0])
        let reply = RemoteSuspensionResponse.answersWithEvidence([
            .init(header: question.header, answer: draft.response(for: question), selectedIndices: draft.selectedIndices(for: question))
        ])
        #expect(reply.json == ["answers": [["header": "Fruit", "answer": "Apples, pears, Orange", "selectedIndices": [0, 2]]]])
        draft.typed = "Orange"
        #expect(draft.selectedIndices(for: question) == [])
        let custom = RemoteSuspensionResponse.answersWithEvidence([
            .init(header: "Fruit", answer: "Orange, pear", selectedIndices: draft.selectedIndices(for: question))
        ])
        #expect(custom.json == ["answers": [["header": "Fruit", "answer": "Orange, pear", "selectedIndices": []]]])
        #expect(draft.response(for: question) == "Orange")
        let legacy = try JSONDecoder().decode(RemoteQuestionDrafts.Answer.self, from: Data(#"{"typed":"","picks":["Orange"],"files":[]}"#.utf8))
        #expect(legacy.selectedIndices(for: question) == nil)
        #expect(legacy.response(for: question) == "Orange")
    }

    @Test func skippedLabelsDoNotRenumberProviderOptionsOrMergeDuplicatePrompts() throws {
        let prompt: JSONValue = ["header": "Fruit", "question": "Which?", "options": [[:], ["label": " One "], ["label": " One "]]]
        let suspension = RemoteSuspension(id: "q", kind: .question, toolCallID: "t", request: ["questions": [prompt, prompt]])
        let questions = suspension.questions
        let first = try #require(questions.first)
        #expect(questions.last?.id != first.id)
        let answer = RemoteQuestionDrafts.Answer(indices: [1])
        #expect(answer.selectedIndices(for: first) == [2])
        #expect(answer.response(for: first) == " One ")
    }

    @Test func aSecretQuestionKeepsExactTextOnlyInMemory() throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let suspension = RemoteSuspension(id: "q", kind: .question, toolCallID: "t", request: ["questions": [
            ["header": " Value ", "question": "Which?", "secret": true, "options": [["label": "1"], ["label": "1"]]]
        ]])
        let question = try #require(suspension.questions.first)
        let drafts = RemoteQuestionDrafts(directory: folder)
        drafts.updateAnswer(question, in: scope) { $0.typed = "  Example, 123  " }
        let answer = drafts.draft(scope).answer(question.id)
        #expect(answer.selectedIndices(for: question) == [])
        #expect(answer.response(for: question) == "  Example, 123  ")
        #expect(suspension.alertAnswer("1")?.json == ["answers": [["header": " Value ", "answer": "1", "selectedIndices": []]]])
        #expect(RemoteQuestionDrafts.Answer(typed: " ").selectedIndices(for: question) == [])
        drafts.updateAnswer(question, in: scope) { $0.typed = ""; $0.indices = [1] }
        let choice = drafts.draft(scope).answer(question.id)
        #expect(choice.selectedIndices(for: question) == [1])
        let file = RemoteAttachment(id: "test", name: "test.txt", mimeType: "text/plain", path: "./attachments/test.txt")
        let reply = RemoteSuspensionResponse.answersWithEvidence([
            .init(header: question.header, answer: choice.response(for: question), attachments: [file],
                  selectedIndices: choice.selectedIndices(for: question))
        ])
        let sent = try #require(reply.json["answers"]?.array?.first)
        #expect(sent["answer"] == "1")
        #expect(sent["selectedIndices"] == [1])
        #expect(sent["attachments"]?.array?.count == 1)
        let reopened = RemoteQuestionDrafts(directory: folder).draft(scope).answer(question.id)
        #expect(reopened.typed.isEmpty)
        #expect(reopened.indices == nil)
        #expect(!(try String(contentsOf: folder.appending(path: "drafts.json"), encoding: .utf8)).contains("Example"))
    }

    @Test func typedAnswersAndStableEvidenceSurviveReopenAndAFailedSubmit() async throws {
        let directory = URL.temporaryDirectory.appending(path: "question-test-\(UUID().uuidString)")
        let archive = directory.appending(path: "drafts")
        defer { try? FileManager.default.removeItem(at: directory) }
        let draft = RemoteQuestionDrafts(directory: archive)
        let file = try attachment(in: directory)
        draft.updateAnswer(question.id, in: scope) { $0.typed = "Use Postgres for preview branches." }
        await draft.importFiles([{ file }], into: question.id, scope: scope)
        draft.note("Connection lost", scope: scope)

        let reopened = RemoteQuestionDrafts(directory: archive)
        let answer = reopened.draft(scope).answer(question.id)
        let retained = try #require(answer.files.first)
        #expect(answer.response(for: question) == "Use Postgres for preview branches.")
        #expect(!FileManager.default.fileExists(atPath: file.file.path()))
        #expect(try Data(contentsOf: reopened.file(retained)) == Data("fresh branch log".utf8))
        #expect(draft.draft(scope).answer(question.id).files.first?.id == retained.id)
        let other = RemoteQuestionDrafts.Scope(account: "other", host: scope.host, chat: scope.chat,
                                               suspension: scope.suspension, toolCall: scope.toolCall)
        #expect(reopened.draft(other).answer(question.id).files.isEmpty)
        #expect(reopened.draft(other).answer(question.id).typed.isEmpty)

        reopened.updateAnswer(question.id, in: scope) { $0.typed += " Keep the log attached." }
        #expect(reopened.draft(scope).answer(question.id).files.first?.id == retained.id)
        reopened.clear(scope)
        #expect(!FileManager.default.fileExists(atPath: reopened.file(retained).path()))
        #expect(RemoteQuestionDrafts(directory: archive).draft(scope).isEmpty)
    }

    @Test func explicitCancellationDoesNotAllowALateFileToReviveTheAnswer() async throws {
        let directory = URL.temporaryDirectory.appending(path: "question-test-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let draft = RemoteQuestionDrafts(directory: directory.appending(path: "drafts"))
        let file = try attachment(in: directory)
        let started = AsyncStream<Void>.makeStream()
        let release = AsyncStream<Void>.makeStream()
        let transfer = Task {
            await draft.importFiles([{
                started.continuation.yield()
                var iterator = release.stream.makeAsyncIterator()
                _ = await iterator.next()
                return file
            }], into: question.id, scope: scope)
        }
        var iterator = started.stream.makeAsyncIterator()
        _ = await iterator.next()
        draft.clear(scope)
        release.continuation.yield()
        await transfer.value

        #expect(draft.draft(scope).isEmpty)
        #expect(!draft.isImporting(scope))
        #expect(!FileManager.default.fileExists(atPath: file.file.path()))
    }

    private func attachment(in directory: URL) throws -> PendingAttachment {
        let staging = directory.appending(path: "selection")
        try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)
        let url = staging.appending(path: "checkout.log")
        try Data("fresh branch log".utf8).write(to: url)
        return try AttachmentFile.attachment(for: url)
    }

    @Test @MainActor func dismissingAnIndependentQuestionLeavesTheBlockingApprovalAlone() async throws {
        let model = AppModel()
        model.remote.loadDemo("async-question")
        var session = try #require(model.remote.session("s3"))
        let approval = try #require(RemoteDemo.approval)
        session.status = .suspended
        session.suspension = approval
        await model.agent.openRemote(session)
        let card = try #require(model.agent.activeProviderQuestions.first)
        let scope = try #require(model.agent.questionScope(for: card.suspension))
        #expect(scope.chat == session.id && scope.suspension == card.id && scope.toolCall == card.id)
        #expect(model.agent.pendingSuspension == approval)
        await model.agent.dismissProviderQuestion(card)
        #expect(model.agent.activeProviderQuestions.isEmpty)
        #expect(model.agent.pendingSuspension == approval)
        #expect(model.agent.remoteSession?.status == .suspended)
        #expect(model.agent.questionScope(for: card.suspension) == nil)
    }

    @Test @MainActor func retryingAnIndependentQuestionKeepsTheChatRunning() async throws {
        let model = AppModel()
        model.remote.loadDemo("async-question-sending")
        let session = try #require(model.remote.session("s3"))
        await model.agent.openRemote(session)
        let card = try #require(model.agent.activeProviderQuestions.first)
        #expect(card.status == .sending)
        #expect(model.agent.isRunning)
        await model.agent.dismissProviderQuestion(card)
        #expect(model.agent.activeProviderQuestions == [card])
        await model.agent.resumeProviderQuestion(card)
        #expect(model.agent.activeProviderQuestions.isEmpty)
        #expect(model.agent.remoteSession?.status == .running)
        #expect(model.agent.isRunning)
    }

}
