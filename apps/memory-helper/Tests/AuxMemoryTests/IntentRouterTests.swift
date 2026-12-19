import Foundation
import XCTest
@testable import AuxMemory

final class IntentRouterTests: XCTestCase {
    private func makeTokenizer() throws -> (BertWordPieceTokenizer, URL) {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let tokens = [
            "[PAD]", "[UNK]", "[CLS]", "[SEP]",
            "[", "]", "s", "=", "cm", "##d", "-", "t", "p", "1", "0", "a", "aux", "l",
            "draft", "play", "##ing", "cafe", "email", "repeat", "hello", "world",
        ]
        try tokens.joined(separator: "\n").write(to: root.appendingPathComponent("router-vocab.txt"), atomically: true, encoding: .utf8)
        return (try BertWordPieceTokenizer(directory: root), root)
    }

    func testWordPieceTokenizationMatchesBertShape() throws {
        let (tokenizer, root) = try makeTokenizer()
        defer { try? FileManager.default.removeItem(at: root) }
        XCTAssertEqual(tokenizer.pieces("[s=cmd-t p=1 t=0 a=aux l=0] Draft a Café email"), [
            "[", "s", "=", "cm", "##d", "-", "t", "p", "=", "1", "t", "=", "0", "a", "=", "aux", "l", "=", "0", "]",
            "draft", "a", "cafe", "email",
        ])
        XCTAssertEqual(tokenizer.pieces("playing"), ["play", "##ing"])
        XCTAssertEqual(tokenizer.pieces("zzzz"), ["[UNK]"])
    }

    func testEncodingPadsAndTruncatesToSixtyFour() throws {
        let (tokenizer, root) = try makeTokenizer()
        defer { try? FileManager.default.removeItem(at: root) }
        let encoded = tokenizer.encode("hello world")
        XCTAssertEqual(encoded.inputIds.count, 64)
        XCTAssertEqual(encoded.attentionMask.count, 64)
        XCTAssertEqual(encoded.inputIds[0], 2)
        XCTAssertEqual(encoded.inputIds[3], 3)
        XCTAssertEqual(Array(encoded.inputIds[4...]), Array(repeating: 0, count: 60))
        XCTAssertEqual(Array(encoded.attentionMask[0...3]), [1, 1, 1, 1])
        XCTAssertEqual(Array(encoded.attentionMask[4...]), Array(repeating: 0, count: 60))

        let long = tokenizer.encode(Array(repeating: "repeat", count: 80).joined(separator: " "))
        XCTAssertEqual(long.inputIds.count, 64)
        XCTAssertEqual(long.inputIds[0], 2)
        XCTAssertEqual(long.inputIds[63], 3)
        XCTAssertEqual(long.attentionMask, Array(repeating: 1, count: 64))
    }

    func testQuantizeSq8PreservesDirectionAndHandlesZero() throws {
        var vector = (0..<384).map { Float(sin(Double($0) * 0.37) + cos(Double($0) * 0.11)) }
        let norm = sqrt(vector.reduce(0) { $0 + $1 * $1 })
        vector = vector.map { $0 / norm }
        let quantized = IntentRouter.quantizeSq8(vector)
        let bytes = try XCTUnwrap(Data(base64Encoded: quantized.base64))
        XCTAssertEqual(bytes.count, 384)
        var restored: [Float] = []
        for byte in bytes { restored.append(Float(Int8(bitPattern: byte)) * quantized.scale) }
        let dot = zip(vector, restored).reduce(0) { $0 + $1.0 * $1.1 }
        let restoredNorm = sqrt(restored.reduce(0) { $0 + $1 * $1 })
        XCTAssertGreaterThan(dot / restoredNorm, 0.999)

        let zero = IntentRouter.quantizeSq8(Array(repeating: 0, count: 384))
        XCTAssertEqual(zero.scale, 0)
        XCTAssertEqual(try XCTUnwrap(Data(base64Encoded: zero.base64)).count, 384)
    }

    func testRequestParsesLauncherMethods() throws {
        let signals = try Request(Array(#"{"id":7,"method":"query_signals","params":{"text":"draft email","context":"[s=mini p=0 t=0 a=other l=0]"}}"#.utf8))
        guard case .querySignals(let text, let context, let directory) = signals.command else { return XCTFail("wrong command") }
        XCTAssertEqual(text, "draft email")
        XCTAssertEqual(context, "[s=mini p=0 t=0 a=other l=0]")
        XCTAssertNil(directory)

        let withDir = try Request(Array(#"{"id":12,"method":"query_signals","params":{"text":"draft email","context":"[s=mini p=0 t=0 a=other l=0]","directory":"/tmp/mem"}}"#.utf8))
        guard case .querySignals(_, _, let parsedDir) = withDir.command else { return XCTFail("wrong command") }
        XCTAssertEqual(parsedDir, "/tmp/mem")

        let batch = try Request(Array(#"{"id":8,"method":"embed_batch","params":{"texts":["one","two"]}}"#.utf8))
        guard case .embedBatch(let texts) = batch.command else { return XCTFail("wrong command") }
        XCTAssertEqual(texts, ["one", "two"])

        XCTAssertThrowsError(try Request(Array(#"{"id":9,"method":"query_signals","params":{"text":"missing context"}}"#.utf8)))
        XCTAssertThrowsError(try Request(Array(#"{"id":10,"method":"embed_batch","params":{"texts":"one"}}"#.utf8)))
        XCTAssertThrowsError(try Request(Array(#"{"id":11,"method":"embed_batch","params":{"texts":["one",2]}}"#.utf8)))
        XCTAssertThrowsError(try Request(Array(#"{"id":13,"method":"query_signals","params":{"text":"x","context":"y","directory":42}}"#.utf8)))
    }

    func testMossvecRejectsHeaderAndLengthOverflowWithoutTrapping() throws {
        var header = Mossvec.encode([], rows: 0)
        // Corrupt header offset (bytes 24..32) to UInt64.max — previously trapped in Int(u64(24)).
        header.withUnsafeMutableBytes { raw in
            raw.baseAddress!.storeBytes(of: UInt64.max.littleEndian, toByteOffset: 24, as: UInt64.self)
        }
        XCTAssertThrowsError(try Mossvec.read(header, rows: 0))

        // Corrupt header offset to Int.max - 10 with rows = 1 — previously trapped in header + rows * stride.
        var overflow = Mossvec.encode([], rows: 0)
        overflow.withUnsafeMutableBytes { raw in
            raw.baseAddress!.storeBytes(of: UInt64(1).littleEndian, toByteOffset: 16, as: UInt64.self)
            raw.baseAddress!.storeBytes(of: UInt64(Int.max - 10).littleEndian, toByteOffset: 24, as: UInt64.self)
        }
        XCTAssertThrowsError(try Mossvec.read(overflow, rows: 1))
    }
}
