import CoreML
import Foundation

struct BertEncoding {
    let inputIds: [Int32]
    let attentionMask: [Int32]
}

/// BERT's uncased WordPiece tokenizer, implemented directly so the router sees the same pieces as
/// HuggingFace's `google/bert_uncased_L-4_H-256_A-4` tokenizer.
final class BertWordPieceTokenizer {
    static let sequenceLength = 64
    private static let maximumWordScalars = 100

    private let vocabulary: [String: Int32]
    private let pad: Int32, unknown: Int32, cls: Int32, sep: Int32

    init(directory: URL) throws {
        let text = try String(contentsOf: directory.appendingPathComponent("router-vocab.txt"), encoding: .utf8)
        var lines = text.split(separator: "\n", omittingEmptySubsequences: false).map { token -> String in
            var token = String(token)
            if token.hasSuffix("\r") { token.removeLast() }
            return token
        }
        if lines.last == "" { lines.removeLast() }
        var vocabulary: [String: Int32] = [:]
        vocabulary.reserveCapacity(lines.count)
        for (index, token) in lines.enumerated() {
            guard index <= Int32.max else { throw HelperError("Invalid intent router vocabulary") }
            vocabulary[token] = Int32(index)
        }
        guard let pad = vocabulary["[PAD]"], let unknown = vocabulary["[UNK]"], let cls = vocabulary["[CLS]"], let sep = vocabulary["[SEP]"] else {
            throw HelperError("Intent router vocabulary is missing its special tokens")
        }
        self.vocabulary = vocabulary
        self.pad = pad
        self.unknown = unknown
        self.cls = cls
        self.sep = sep
    }

    private func isControl(_ scalar: Unicode.Scalar) -> Bool {
        if scalar == "\t" || scalar == "\n" || scalar == "\r" { return false }
        switch scalar.properties.generalCategory {
        case .control, .format, .surrogate, .privateUse, .unassigned: return true
        default: return false
        }
    }

    private func isWhitespace(_ scalar: Unicode.Scalar) -> Bool {
        scalar.properties.isWhitespace || scalar.properties.generalCategory == .spaceSeparator
    }

    private func isChinese(_ scalar: Unicode.Scalar) -> Bool {
        let value = scalar.value
        return (0x4E00...0x9FFF).contains(value) || (0x3400...0x4DBF).contains(value) || (0x20000...0x2A6DF).contains(value)
            || (0x2A700...0x2B73F).contains(value) || (0x2B740...0x2B81F).contains(value) || (0x2B820...0x2CEAF).contains(value)
            || (0xF900...0xFAFF).contains(value) || (0x2F800...0x2FA1F).contains(value)
    }

    private func isPunctuation(_ scalar: Unicode.Scalar) -> Bool {
        let value = scalar.value
        if (0x21...0x2F).contains(value) || (0x3A...0x40).contains(value) || (0x5B...0x60).contains(value) || (0x7B...0x7E).contains(value) { return true }
        switch scalar.properties.generalCategory {
        case .closePunctuation, .connectorPunctuation, .dashPunctuation, .finalPunctuation, .initialPunctuation, .openPunctuation, .otherPunctuation:
            return true
        default:
            return false
        }
    }

    private func stripAccents(_ text: String) -> String {
        String(String.UnicodeScalarView(text.decomposedStringWithCanonicalMapping.unicodeScalars.filter { $0.properties.generalCategory != .nonspacingMark }))
    }

    /// BERT's basic tokens: cleaned, lowercased, accents removed, and punctuation isolated.
    func basicPieces(_ text: String) -> [String] {
        var cleaned: [Unicode.Scalar] = []
        for scalar in text.unicodeScalars where scalar.value != 0 && scalar.value != 0xFFFD && !isControl(scalar) {
            if isChinese(scalar) {
                cleaned.append(" ")
                cleaned.append(scalar)
                cleaned.append(" ")
            } else {
                cleaned.append(isWhitespace(scalar) ? " " : scalar)
            }
        }
        var tokens: [String] = []
        // Split punctuation after lowercasing and accent stripping, as BasicTokenizer does.
        var runs: [String] = []
        var current = String.UnicodeScalarView()
        func flushRun() {
            guard !current.isEmpty else { return }
            runs.append(String(current))
            current.removeAll()
        }
        for scalar in cleaned {
            if isWhitespace(scalar) {
                flushRun()
            } else {
                current.append(scalar)
            }
        }
        flushRun()
        for run in runs {
            let normalized = stripAccents(run.lowercased())
            var piece = String.UnicodeScalarView()
            func flushPiece() {
                guard !piece.isEmpty else { return }
                tokens.append(String(piece))
                piece.removeAll()
            }
            for scalar in normalized.unicodeScalars {
                if isPunctuation(scalar) {
                    flushPiece()
                    tokens.append(String(scalar))
                } else {
                    piece.append(scalar)
                }
            }
            flushPiece()
        }
        return tokens
    }

    private func wordPieces(_ token: String) -> [String] {
        let scalars = Array(token.unicodeScalars)
        guard scalars.count <= Self.maximumWordScalars else { return ["[UNK]"] }
        var pieces: [String] = []
        var start = 0
        while start < scalars.count {
            var end = scalars.count
            var matched: String?
            var matchedEnd = start
            while start < end {
                var piece = String.UnicodeScalarView()
                if start > 0 {
                    piece.append("#")
                    piece.append("#")
                }
                piece.append(contentsOf: scalars[start..<end])
                let text = String(piece)
                if vocabulary[text] != nil {
                    matched = text
                    matchedEnd = end
                    break
                }
                end -= 1
            }
            guard let matched else { return ["[UNK]"] }
            pieces.append(matched)
            start = matchedEnd
        }
        return pieces
    }

    private func wordPiece(_ token: String) -> [Int32] {
        wordPieces(token).map { vocabulary[$0] ?? unknown }
    }

    /// The flattened WordPiece tokens, before special tokens and truncation.
    func pieces(_ text: String) -> [String] {
        basicPieces(text).flatMap(wordPieces)
    }

    func encode(_ text: String) -> BertEncoding {
        let pieces = basicPieces(text).flatMap(wordPiece).prefix(Self.sequenceLength - 2)
        var inputIds = [Int32](repeating: pad, count: Self.sequenceLength)
        var attentionMask = [Int32](repeating: 0, count: Self.sequenceLength)
        inputIds[0] = cls
        for (index, id) in pieces.enumerated() { inputIds[index + 1] = id }
        inputIds[pieces.count + 1] = sep
        for index in 0...(pieces.count + 1) { attentionMask[index] = 1 }
        return BertEncoding(inputIds: inputIds, attentionMask: attentionMask)
    }
}

/// The launcher intent router's fixed 64-token Core ML graph.
final class IntentRouter {
    private let tokenizer: BertWordPieceTokenizer
    private let model: MLModel
    private let features: MLDictionaryFeatureProvider
    private let inputIds: MLMultiArray
    private let attentionMask: MLMultiArray
    private let lock = NSLock()

    init(directory: URL, accelerator: Accelerator? = nil, cache: ModelCache = .shared) throws {
        tokenizer = try BertWordPieceTokenizer(directory: directory)
        let url = directory.appendingPathComponent("intent-router-64.mlmodelc")
        let ids = try MLMultiArray(shape: [1, NSNumber(value: BertWordPieceTokenizer.sequenceLength)], dataType: .int32)
        let mask = try MLMultiArray(shape: [1, NSNumber(value: BertWordPieceTokenizer.sequenceLength)], dataType: .int32)
        let features = try MLDictionaryFeatureProvider(dictionary: ["input_ids": ids, "attention_mask": mask])
        // The warm-up: an empty input with its first position unmasked, predicted once while the lock is held.
        for i in 0..<ids.count { ids[i] = 0; mask[i] = i == 0 ? 1 : 0 }
        let warmUp = { (model: MLModel) throws -> MLModel in _ = try model.prediction(from: features); return model }
        // Only touch the Neural Engine once the Accelerator probe has proven this OS build can load Core ML off the CPU;
        // otherwise stay on CPU so an E5RT abort on a broken OS build cannot kill the helper.
        let loaded: MLModel
        if let accelerator {
            loaded = try cache.loadAccelerated(url, accelerator: accelerator, units: .cpuAndNeuralEngine, warmUp: warmUp).value
        } else {
            loaded = try cache.load(url, units: .cpuOnly, warmUp: warmUp)
        }
        model = loaded
        inputIds = ids
        attentionMask = mask
        self.features = features
    }

    func classify(_ text: String) throws -> [Float] {
        let encoded = tokenizer.encode(text)
        lock.lock(); defer { lock.unlock() }
        inputIds.withUnsafeMutableBufferPointer(ofType: Int32.self) { target, _ in
            for index in 0..<encoded.inputIds.count { target[index] = encoded.inputIds[index] }
        }
        attentionMask.withUnsafeMutableBufferPointer(ofType: Int32.self) { target, _ in
            for index in 0..<encoded.attentionMask.count { target[index] = encoded.attentionMask[index] }
        }
        let output: MLFeatureProvider
        do { output = try model.prediction(from: features) } catch { throw HelperError("Intent router execution failed") }
        guard let logits = output.featureValue(for: "logits")?.multiArrayValue, logits.count == 6 else { throw HelperError("Missing intent router logits") }
        let values: [Float]
        if logits.dataType == .float32, logits.strides.last?.intValue == 1 {
            values = logits.withUnsafeBufferPointer(ofType: Float.self) { Array($0.prefix(6)) }
        } else {
            values = (0..<6).map { logits[$0].floatValue }
        }
        guard values.allSatisfy(\.isFinite) else { throw HelperError("Non-finite intent router logits") }
        let peak = values.max() ?? 0
        let exponentials = values.map { exp($0 - peak) }
        let total = exponentials.reduce(0, +)
        guard total.isFinite, total > 0 else { throw HelperError("Invalid intent router logits") }
        return exponentials.map { $0 / total }
    }

    static func quantizeSq8(_ vector: [Float]) -> (base64: String, scale: Float) {
        precondition(vector.count == 384, "SQ8 launcher vectors are 384-dimensional")
        let maximum = vector.reduce(0) { max($0, abs($1)) }
        let scale = maximum / 127.0
        var bytes = vector.map { value -> Int8 in
            scale > 0 ? Int8(clamping: Int(roundf(value / scale))) : 0
        }
        return (Data(bytes: &bytes, count: bytes.count).base64EncodedString(), scale)
    }
}
