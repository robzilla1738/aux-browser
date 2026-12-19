import AuxCore
import AuxRemote
import Foundation

struct SavedPrompt: Codable, Equatable, Identifiable, Sendable {
    enum Scope: Codable, Hashable, Identifiable, Sendable {
        case phone(chat: String?, space: String?)
        case mac(account: String, host: String, chat: String?, project: String?)

        var id: Self { self }
    }

    struct File: Codable, Equatable, Sendable {
        let id: UUID
        let name: String
        let mimeType: String
        let size: Int
    }

    let id: UUID
    let scope: Scope
    let text: String
    let page: PageContext?
    let date: Date
    let files: [File]
    var providerInvocations: [RemoteProviderInvocation]? = nil

    var title: String {
        let line = text.split(whereSeparator: \.isNewline).first?.trimmingCharacters(in: .whitespaces)
        return line?.nilIfEmpty ?? page?.title.nilIfEmpty ?? files.first?.name ?? "Draft"
    }
}

@MainActor
@Observable
final class PromptStash {
    struct Draft: Equatable, Sendable {
        let text: String
        let page: PageContext?
        let files: [PendingAttachment]
        var providerInvocations: [RemoteProviderInvocation] = []

        var isEmpty: Bool {
            text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && page == nil && files.isEmpty
        }
    }

    struct Restoration: Sendable {
        let draft: Draft
        let missing: [String]
    }

    private let directory: URL
    private(set) var records: [SavedPrompt] = []
    private(set) var storageProblem: String?

    init(directory: URL = PromptStash.defaultDirectory) {
        self.directory = directory
        do {
            for folder in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) {
                guard let id = UUID(uuidString: folder.lastPathComponent) else { continue }
                let record = recordFile(id)
                guard FileManager.default.fileExists(atPath: record.path(percentEncoded: false)) else { continue }
                do {
                    let item = try JSONDecoder().decode(SavedPrompt.self, from: Data(contentsOf: record))
                    guard item.id == id else { throw CocoaError(.fileReadCorruptFile) }
                    records.append(item)
                } catch {
                    storageProblem = "Aux couldn’t read one of the saved prompts."
                }
            }
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            // The folder is made when the first prompt is saved.
        } catch {
            storageProblem = error.localizedDescription
        }
    }

    private static var defaultDirectory: URL {
        #if DEBUG
        if UserDefaults.standard.bool(forKey: "AuxSavedPromptsDemo") {
            return URL.temporaryDirectory.appending(path: "saved-prompts-demo-\(UUID().uuidString)")
        }
        #endif
        return URL.applicationSupportDirectory.appending(path: "Saved Prompts")
    }

    #if DEBUG
    func seedDemo(in scope: SavedPrompt.Scope) async {
        guard prompts(in: scope).isEmpty else { return }
        let file = URL.temporaryDirectory.appending(path: "\(UUID().uuidString)/checkout.log")
        do {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("Expected one item after refreshing checkout.".utf8).write(to: file)
            let attachment = try AttachmentFile.attachment(for: file)
            defer { AttachmentFile.discard(attachment) }
            let page = PageContext(url: URL(string: "https://example.invalid/checkout")!, title: "Checkout", text: "")
            try await save(.init(text: "Investigate the duplicate line item in checkout", page: page, files: [attachment]), in: scope)
            try await save(.init(text: "Add regression coverage for the totals after refresh", page: nil, files: []), in: scope)
        } catch {
            storageProblem = error.localizedDescription
        }
    }
    #endif

    func prompts(in scope: SavedPrompt.Scope) -> [SavedPrompt] {
        records.filter { $0.scope == scope }.sorted { $0.date > $1.date }
    }

    @discardableResult
    func save(_ draft: Draft, in scope: SavedPrompt.Scope) async throws -> SavedPrompt {
        let prompt = SavedPrompt(id: UUID(), scope: scope, text: draft.text, page: draft.page, date: .now,
                                 files: draft.files.map {
                                     .init(id: UUID(), name: $0.name, mimeType: $0.mimeType, size: $0.size)
                                 }, providerInvocations: draft.providerInvocations.isEmpty ? nil : draft.providerInvocations)
        let folder = folder(prompt.id)
        let record = recordFile(prompt.id)
        let root = directory
        try await Task.detached(priority: .userInitiated) {
            try Self.persist(prompt, from: draft.files, root: root, folder: folder, record: record)
        }.value
        records.append(prompt)
        return prompt
    }

    private nonisolated static func persist(_ prompt: SavedPrompt, from attachments: [PendingAttachment], root: URL,
                                            folder: URL, record: URL) throws {
        let fm = FileManager.default
        try fm.createDirectory(at: folder, withIntermediateDirectories: true,
                               attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        do {
            var local = root
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try local.setResourceValues(values)
            for (attachment, file) in zip(attachments, prompt.files) {
                try fm.copyItem(at: attachment.file, to: folder.appending(path: file.id.uuidString))
            }
            try JSONEncoder().encode(prompt).write(to: record, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            try? fm.removeItem(at: folder)
            throw error
        }
    }

    func restore(_ id: UUID, in scope: SavedPrompt.Scope) async throws -> Restoration {
        guard let prompt = records.first(where: { $0.id == id && $0.scope == scope }) else { throw CocoaError(.fileReadNoSuchFile) }
        let folder = folder(id)
        return await Task.detached(priority: .userInitiated) {
            var files: [PendingAttachment] = []
            var missing: [String] = []
            for metadata in prompt.files {
                let source = folder.appending(path: metadata.id.uuidString)
                do { files.append(try AttachmentFile.restore(source, as: metadata)) }
                catch { missing.append(metadata.name) }
            }
            return Restoration(draft: .init(text: prompt.text, page: prompt.page, files: files,
                                            providerInvocations: prompt.providerInvocations ?? []), missing: missing)
        }.value
    }

    func remove(_ id: UUID, in scope: SavedPrompt.Scope) throws {
        guard records.contains(where: { $0.id == id && $0.scope == scope }) else { return }
        let fm = FileManager.default
        try fm.removeItem(at: recordFile(id))
        records.removeAll { $0.id == id }
        try? fm.removeItem(at: folder(id))
    }

    private func folder(_ id: UUID) -> URL {
        directory.appending(path: id.uuidString, directoryHint: .isDirectory)
    }

    private func recordFile(_ id: UUID) -> URL {
        folder(id).appending(path: "prompt.json")
    }
}
