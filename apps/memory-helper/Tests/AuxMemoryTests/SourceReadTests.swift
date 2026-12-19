import Foundation
import XCTest
@testable import AuxMemory

final class SourceReadTests: XCTestCase {
    func testSyncDropsIndexedSourceThatBecameUnreadable() async throws {
        let files = FileManager.default
        let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let model = root.appendingPathComponent("model")
        let directory = root.appendingPathComponent("memory")
        try files.createDirectory(at: model, withIntermediateDirectories: true)
        defer { try? files.removeItem(at: root) }
        try files.createDirectory(at: directory, withIntermediateDirectories: true)
        try Data(#"{"formatVersion":1,"id":"\#(Memory.coreMLModelId)","files":{}}"#.utf8)
            .write(to: model.appendingPathComponent("model.json"))
        let note = directory.appendingPathComponent("notes.md")
        let contents = Data("An already indexed note".utf8)
        try contents.write(to: note)

        let memory = try Memory(modelDirectory: model)
        let index = directory.appendingPathComponent(".local-memory")
            .appendingPathComponent(memory.indexDirectoryName)
        let document = Doc(id: "existing-note", text: "An already indexed note",
                           source: .object([("path", .string("notes.md"))]))
        let snapshot = Snapshot(generation: 1, docs: [document],
                                vectors: Array(repeating: 0, count: Embedder.dimensions),
                                sources: ["notes.md": SourceStamp(file: "prior stamp", hash: sha256Hex(contents))])
        try Storage.commit(snapshot, directory: directory, index: index, modelId: memory.modelId)
        let account = try memory.account(directory.path)
        defer { try? memory.close(directory.path) }
        XCTAssertEqual(account.status()["count"]?.int, 1)

        try files.setAttributes([.posixPermissions: 0], ofItemAtPath: note.path)
        guard access(note.path, R_OK) != 0 else {
            throw XCTSkip("This user can still read a mode-000 file")
        }
        let result: JSON = try await withCheckedThrowingContinuation { continuation in
            account.sync(rebuild: false) { continuation.resume(with: $0) }
        }

        XCTAssertEqual(result["files"]?.int, 0)
        XCTAssertEqual(result["count"]?.int, 0)
        XCTAssertEqual(result["changed"]?.int, 1)
        let stored = try XCTUnwrap(try Storage.load(index: index, modelId: memory.modelId))
        XCTAssertTrue(stored.docs.isEmpty)
        XCTAssertTrue(stored.sources.isEmpty)
    }
}
