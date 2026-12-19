import AuxRemote
import Foundation

/// Draft answers are owned by the pending question on the exact paired Mac. A reconnect can rebuild the card.
@MainActor
@Observable
final class RemoteQuestionDrafts {
    struct Scope: Codable, Hashable, Sendable {
        let account: String
        let host: String
        let chat: String
        let suspension: String
        let toolCall: String
    }

    struct Evidence: Codable, Equatable, Identifiable, Sendable {
        let id: UUID
        let name: String
        let mimeType: String
        var uploaded: RemoteAttachment?
    }

    struct Answer: Codable, Equatable, Sendable {
        var typed = ""
        var picks: [String]? // Label-only drafts saved before option indices.
        var indices: [Int]?
        var files: [Evidence] = []
        var secret: Bool?

        func selection(for question: RemoteSuspension.Question) -> [Int] {
            if let indices { return question.options.indices.filter(indices.contains) }
            if let picks { return question.options.indices.filter { picks.contains(question.options[$0].label) } }
            return question.multiple || question.options.isEmpty ? [] : [0]
        }

        func hasTypedAnswer(for question: RemoteSuspension.Question) -> Bool {
            question.secret ? !typed.isEmpty : !typed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }

        func selectedIndices(for question: RemoteSuspension.Question) -> [Int]? {
            guard !question.options.isEmpty else { return nil }
            if hasTypedAnswer(for: question) { return [] }
            let selected = selection(for: question)
            // Do not guess which duplicate option a legacy label-only draft chose.
            if indices == nil, let picks, selected.count != picks.count { return nil }
            return selected.isEmpty ? nil : selected.map { question.options[$0].originalIndex ?? $0 }
        }

        func response(for question: RemoteSuspension.Question) -> String {
            if hasTypedAnswer(for: question) { return typed }
            if indices == nil, let picks { return picks.joined(separator: ", ") }
            return selection(for: question).map { question.options[$0].label }.joined(separator: ", ")
        }
    }

    struct Draft: Codable, Equatable, Sendable {
        var index = 0
        var answers: [String: Answer] = [:]

        var fileCount: Int { answers.values.reduce(0) { $0 + $1.files.count } }
        var isEmpty: Bool { index == 0 && answers.isEmpty }

        func answer(_ id: String) -> Answer { answers[id] ?? Answer() }
    }

    static let maxFiles = 10
    private let directory: URL
    private(set) var drafts: [Scope: Draft] = [:]
    private var imports: [Scope: UUID] = [:]
    private(set) var problems: [Scope: String] = [:]

    init(directory: URL = RemoteQuestionDrafts.defaultDirectory) {
        self.directory = directory
        if let bytes = try? Data(contentsOf: directory.appending(path: "drafts.json")),
           let retained = try? JSONDecoder().decode([Scope: Draft].self, from: bytes) {
            drafts = retained
        }
    }

    private static var defaultDirectory: URL {
        #if DEBUG
        if UserDefaults.standard.bool(forKey: "AuxQuestionEvidenceDemo") {
            return URL.temporaryDirectory.appending(path: "question-evidence-demo-\(UUID().uuidString)")
        }
        #endif
        return URL.applicationSupportDirectory.appending(path: "Question Drafts")
    }

    func draft(_ scope: Scope) -> Draft { drafts[scope] ?? Draft() }
    func isImporting(_ scope: Scope) -> Bool { imports[scope] != nil }

    func update(_ scope: Scope, _ change: (inout Draft) -> Void) {
        var draft = draft(scope)
        change(&draft)
        guard drafts[scope] != draft else { return }
        drafts[scope] = draft.isEmpty ? nil : draft
        persist(scope)
    }

    func updateAnswer(_ question: RemoteSuspension.Question, in scope: Scope, _ change: (inout Answer) -> Void) {
        updateAnswer(question.id, in: scope) { answer in
            change(&answer)
            if question.secret { answer.secret = true }
        }
    }

    func updateAnswer(_ id: String, in scope: Scope, _ change: (inout Answer) -> Void) {
        update(scope) { draft in
            var answer = draft.answer(id)
            change(&answer)
            draft.answers[id] = answer == Answer() ? nil : answer
        }
    }

    func file(_ evidence: Evidence) -> URL { directory.appending(path: evidence.id.uuidString) }

    func importFiles(_ sources: [@Sendable () async throws -> PendingAttachment], into question: String, scope: Scope) async {
        guard imports[scope] == nil else { return }
        let operation = UUID()
        imports[scope] = operation
        problems[scope] = nil
        defer { if imports[scope] == operation { imports[scope] = nil } }
        var failures: [String] = []
        for source in sources {
            guard imports[scope] == operation else { return }
            guard draft(scope).fileCount < Self.maxFiles else {
                failures.append("A reply can include up to \(Self.maxFiles) files.")
                break
            }
            do {
                let picked = try await source()
                defer { AttachmentFile.discard(picked) }
                try await retain(picked, for: question, scope: scope, operation: operation)
            } catch is CancellationError {
                return
            } catch {
                failures.append(error.localizedDescription)
            }
        }
        if !failures.isEmpty { problems[scope] = failures.joined(separator: " ") }
    }

    private func retain(_ picked: PendingAttachment, for question: String, scope: Scope, operation: UUID) async throws {
        guard picked.size <= RemoteControl.questionEvidenceCap else {
            throw RemoteError(code: "FILE", message: "“\(picked.name)” is larger than 10 MB.")
        }
        let evidence = Evidence(id: UUID(), name: picked.name, mimeType: picked.mimeType)
        let target = file(evidence)
        let directory = directory
        try await Task.detached(priority: .userInitiated) {
            try Self.prepare(directory)
            try FileManager.default.copyItem(at: picked.file, to: target)
        }.value
        if Task.isCancelled || imports[scope] != operation {
            try? FileManager.default.removeItem(at: target)
            throw CancellationError()
        }
        updateAnswer(question, in: scope) { $0.files.append(evidence) }
    }

    func remove(_ id: UUID, from question: String, scope: Scope) {
        guard let original = drafts[scope] else { return }
        var draft = original
        var answer = draft.answer(question)
        guard let index = answer.files.firstIndex(where: { $0.id == id }) else { return }
        let evidence = answer.files.remove(at: index)
        draft.answers[question] = answer == Answer() ? nil : answer
        drafts[scope] = draft.isEmpty ? nil : draft
        if persist(scope) { try? FileManager.default.removeItem(at: file(evidence)) }
        else { drafts[scope] = original }
    }

    func clear(_ scope: Scope) {
        imports[scope] = nil
        guard let draft = drafts.removeValue(forKey: scope) else { return }
        guard persist(scope) else {
            drafts[scope] = draft
            return
        }
        problems[scope] = nil
        for answer in draft.answers.values {
            for evidence in answer.files { try? FileManager.default.removeItem(at: file(evidence)) }
        }
    }

    func note(_ problem: String?, scope: Scope) { problems[scope] = problem }

    @discardableResult
    private func persist(_ scope: Scope) -> Bool {
        do {
            try Self.prepare(directory)
            // A password field participates in the live draft and retries, never the saved draft.
            let saved = drafts.mapValues { draft in
                var saved = draft
                saved.answers = draft.answers.mapValues { answer in
                    answer.secret == true ? Answer(files: answer.files) : answer
                }
                return saved
            }
            try JSONEncoder().encode(saved).write(to: directory.appending(path: "drafts.json"),
                                                   options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            return true
        } catch {
            problems[scope] = "Aux couldn’t save this answer on your iPhone. \(error.localizedDescription)"
            return false
        }
    }

    private nonisolated static func prepare(_ directory: URL) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var location = directory
        try location.setResourceValues(values)
    }
}
