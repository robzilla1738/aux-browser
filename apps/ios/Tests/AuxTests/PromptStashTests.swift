@testable import Aux
import AuxCore
import Foundation
import Testing

@MainActor
struct PromptStashTests {
    @Test func twoPromptsAndTheirFilesStayWithTheOriginatingMacChat() async throws {
        let fixture = try Fixture()
        defer { fixture.cleanup() }
        let project = SavedPrompt.Scope.mac(account: "account", host: "imac", chat: "checkout", project: nil)
        let anotherChat = SavedPrompt.Scope.mac(account: "account", host: "imac", chat: "other", project: nil)
        let anotherMac = SavedPrompt.Scope.mac(account: "account", host: "macbook", chat: "checkout", project: nil)
        let anotherAccount = SavedPrompt.Scope.mac(account: "other", host: "imac", chat: "checkout", project: nil)
        let stash = PromptStash(directory: fixture.archive)
        let page = PageContext(url: URL(string: "https://example.invalid/checkout")!, title: "Checkout", text: "Order total")
        let file = try fixture.attachment("checkout.log", content: "duplicate row")
        let report = try await stash.save(.init(text: "Investigate this checkout.", page: page, files: [file]), in: project)
        let coverage = try await stash.save(.init(text: "Add coverage.", page: nil, files: []), in: project)
        AttachmentFile.discard(file)

        let reopened = PromptStash(directory: fixture.archive)
        #expect(Set(reopened.prompts(in: project).map(\.id)) == [report.id, coverage.id])
        #expect(reopened.prompts(in: anotherChat).isEmpty)
        #expect(reopened.prompts(in: anotherMac).isEmpty)
        #expect(reopened.prompts(in: anotherAccount).isEmpty)
        await #expect(throws: CocoaError.self) { try await reopened.restore(report.id, in: anotherMac) }
        try reopened.remove(report.id, in: anotherAccount)

        let restored = try await reopened.restore(report.id, in: project)
        defer { restored.draft.files.forEach(AttachmentFile.discard) }
        #expect(restored.draft.text == "Investigate this checkout.")
        #expect(restored.draft.page == page)
        #expect(restored.missing.isEmpty)
        let restoredFile = try #require(restored.draft.files.first)
        #expect(restoredFile.name == file.name)
        #expect(restoredFile.mimeType == file.mimeType)
        #expect(restoredFile.id != file.id)
        #expect(try String(contentsOf: restoredFile.file, encoding: .utf8) == "duplicate row")
        #expect(reopened.prompts(in: project).contains(report))

        try reopened.remove(report.id, in: project)
        #expect(PromptStash(directory: fixture.archive).prompts(in: project) == [coverage])
        #expect(try String(contentsOf: restoredFile.file, encoding: .utf8) == "duplicate row")
    }

    @Test func aMissingFileIsNamedAndTheRestOfTheDraftRemainsEditable() async throws {
        let fixture = try Fixture()
        defer { fixture.cleanup() }
        let chat = SavedPrompt.Scope.mac(account: "account", host: "imac", chat: "checkout", project: nil)
        let stash = PromptStash(directory: fixture.archive)
        let evidence = try fixture.attachment("evidence.log", content: "Use a second browser.")
        let available = try fixture.attachment("steps.txt", content: "Press checkout.")
        let saved = try await stash.save(.init(text: "Reproduce", page: nil, files: [evidence, available]), in: chat)
        let missing = try #require(saved.files.first)
        try FileManager.default.removeItem(at: fixture.archive.appending(path: saved.id.uuidString).appending(path: missing.id.uuidString))

        let reopened = PromptStash(directory: fixture.archive)
        let restored = try await reopened.restore(saved.id, in: chat)
        defer { restored.draft.files.forEach(AttachmentFile.discard) }
        #expect(restored.draft.text == "Reproduce")
        #expect(restored.missing == ["evidence.log"])
        #expect(restored.draft.files.map(\.name) == ["steps.txt"])
        #expect(reopened.prompts(in: chat) == [saved])
    }

    private struct Fixture {
        let root: URL
        let archive: URL

        init() throws {
            root = URL.temporaryDirectory.appending(path: "stash-test-\(UUID().uuidString)")
            archive = root.appending(path: "archive")
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        }

        func attachment(_ name: String, content: String) throws -> PendingAttachment {
            let directory = root.appending(path: UUID().uuidString)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let file = directory.appending(path: name)
            try Data(content.utf8).write(to: file)
            return try AttachmentFile.attachment(for: file)
        }

        func cleanup() { try? FileManager.default.removeItem(at: root) }
    }
}
