import Foundation
import Testing
@testable import AuxAI

#if os(macOS)
private let nodePath = ProcessInfo.processInfo.environment["PATH"]?
    .split(separator: ":")
    .map { "\($0)/node" }
    .first(where: { FileManager.default.isExecutableFile(atPath: $0) })
#endif

@Suite("Extraction scripts")
struct ScriptTests {
    @Test func scriptsAreExpressions() {
        for script in [AuxPrompts.pageExtractionScript, AuxPrompts.searchResultExtractionScript] {
            let trimmed = script.trimmingCharacters(in: .whitespacesAndNewlines)
            #expect(trimmed.hasPrefix("(() => {"))
            #expect(trimmed.hasSuffix("})()"))
            #expect(script.contains("JSON.stringify"))
        }
        #expect(!AuxPrompts.pageExtractionScript.contains(".remove()") || AuxPrompts.pageExtractionScript.contains("cloneNode(true)"))
    }

    #if os(macOS)
    @Test(.enabled(if: nodePath != nil), arguments: [
        ("page", AuxPrompts.pageExtractionScript),
        ("search", AuxPrompts.searchResultExtractionScript),
        ("search25", AuxPrompts.searchResultExtractionScript(limit: 25)),
    ])
    func scriptsParseWithNode(name: String, script: String) throws {
        let executable = try #require(nodePath)
        let file = FileManager.default.temporaryDirectory.appending(path: "aux-\(name)-\(UUID().uuidString).js")
        try "const x = \(script);\n".write(to: file, atomically: true, encoding: .utf8)
        defer { try? FileManager.default.removeItem(at: file) }

        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = ["--check", file.path]
        let errors = Pipe()
        process.standardError = errors
        try process.run()
        process.waitUntilExit()
        let message = String(decoding: errors.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        #expect(process.terminationStatus == 0, "\(message)")
    }
    #endif
}
