import CoreML
import Foundation

/// Row-wise int8 word embeddings gathered on the host, the 64- or 512-token Core ML graph for the
/// masked mean, then host L2 normalization.
///
/// Queries and incremental syncs run both graphs on the CPU. A bulk build (first sync or rebuild)
/// uses an accelerated embedder when a probe helper has proven this OS build can (`Accelerator`): the
/// 512-token graph with `.all` compute units, loaded under the accelerator's record and falling back to
/// the CPU if that can't load (`ModelCache.loadAccelerated`). This matches the reference bit for bit, including where the two differ.
/// Every load goes through `ModelCache`, with one prediction on an empty input as its warm-up.
final class Embedder {
    static let dimensions = 384
    static let maxTokens = 512

    let tokenizer: Tokenizer
    private let words: MappedFile, scales: MappedFile
    private let directory: URL
    private let accelerator: Accelerator?
    private let cache: ModelCache
    private struct Graph {
        let model: MLModel
        let features: MLDictionaryFeatureProvider
        let mask: MLMultiArray
        let input: MLMultiArray
    }
    private var graphs: [Int: Graph] = [:]
    private let lock = NSLock()

    init(directory: URL, accelerator: Accelerator? = nil, cache: ModelCache = .shared) throws {
        self.directory = directory
        self.accelerator = accelerator
        self.cache = cache
        tokenizer = try Tokenizer(directory: directory)
        words = try MappedFile(directory.appendingPathComponent("word-embeddings.i8"))
        scales = try MappedFile(directory.appendingPathComponent("word-scales.f32"))
        guard words.count % Self.dimensions == 0, scales.count * Self.dimensions / 4 == words.count else {
            throw HelperError("Invalid local model file size: word-embeddings.i8")
        }
    }

    var rows: Int { scales.count / 4 }

    private func graph(_ length: Int) throws -> Graph {
        if let graph = graphs[length] { return graph }
        let graph = try load(length, accelerator: length == 512 ? accelerator : nil)
        graphs[length] = graph
        return graph
    }

    /// The graph for `length`, warmed up by one prediction on an empty input; with `accelerator`, on all compute units
    /// under its record if it can (`ModelCache.loadAccelerated`), else on the CPU.
    private func load(_ length: Int, accelerator: Accelerator?) throws -> Graph {
        let mask = try MLMultiArray(shape: [1, NSNumber(value: length)], dataType: .float32)
        let input = try MLMultiArray(shape: [1, NSNumber(value: length), NSNumber(value: Self.dimensions)], dataType: .float32)
        let features = try MLDictionaryFeatureProvider(dictionary: ["attention_mask": mask, "word_embeddings": input])
        mask.withUnsafeMutableBufferPointer(ofType: Float.self) { mask, _ in
            for i in 0..<length { mask[i] = i == 0 ? 1 : 0 }
        }
        input.withUnsafeMutableBufferPointer(ofType: Float.self) { input, _ in
            input.baseAddress!.update(repeating: 0, count: input.count)
        }
        let url = directory.appendingPathComponent("model-\(length).mlmodelc")
        let warmUp = { (model: MLModel) throws -> Graph in
            _ = try model.prediction(from: features)
            return Graph(model: model, features: features, mask: mask, input: input)
        }
        guard let accelerator else { return try cache.load(url, units: .cpuOnly, warmUp: warmUp) }
        return try cache.loadAccelerated(url, accelerator: accelerator, warmUp: warmUp).value
    }

    /// The accelerator probe's work: the 512-token graph under the record, on all compute units if it can.
    func probeAccelerated() throws {
        guard let accelerator else { throw HelperError("The accelerator probe needs its record") }
        _ = try load(512, accelerator: accelerator)
    }

    func embed(_ text: String) throws -> [Float] {
        try embed(ids: tokenizer.encode(text, limit: Self.maxTokens))
    }

    /// Launcher embeddings use the fixed 64-token graph even when the general embedder would choose 512.
    func embed64(_ text: String) throws -> [Float] {
        try embed(ids: tokenizer.encode(text, limit: 64))
    }

    func embed(ids: [Int32]) throws -> [Float] {
        lock.lock(); defer { lock.unlock() }
        let length = ids.count <= 64 ? 64 : 512
        let d = Self.dimensions
        let graph: Graph
        do { graph = try self.graph(length) } catch { throw HelperError("Local model execution failed") }
        graph.mask.withUnsafeMutableBufferPointer(ofType: Float.self) { mask, _ in
            for i in 0..<length { mask[i] = i < ids.count ? 1 : 0 }
        }
        try graph.input.withUnsafeMutableBufferPointer(ofType: Float.self) { input, _ in
            let written = ids.count * d
            input.baseAddress!.advanced(by: written).update(repeating: 0, count: input.count - written)
            let embeddingRows = words.pointer.assumingMemoryBound(to: Int8.self)
            for (position, id) in ids.enumerated() {
                guard id >= 0, Int(id) < rows else { throw HelperError("Tokenizer returned an invalid embedding row") }
                let scale = scales.pointer.loadUnaligned(fromByteOffset: Int(id) * 4, as: Float.self)
                let row = embeddingRows + Int(id) * d
                for k in 0..<d { input[position * d + k] = Float(row[k]) * scale }
            }
        }
        let output: MLFeatureProvider
        do { output = try graph.model.prediction(from: graph.features) } catch { throw HelperError("Local model execution failed") }
        guard let result = output.featureValue(for: "sentence_embedding")?.multiArrayValue, result.count == d else {
            throw HelperError("Missing sentence_embedding")
        }
        let vector: [Float]
        if result.dataType == .float32, result.shape.last?.intValue == d, result.strides.last?.intValue == 1 {
            vector = result.withUnsafeBufferPointer(ofType: Float.self) { Array($0.prefix(d)) }
        } else {
            vector = (0..<d).map { result[$0].floatValue }
        }
        return try normalize(vector)
    }

    func normalize(_ vector: [Float]) throws -> [Float] {
        let norm = Mossvec.norm(vector[...])
        guard norm.isFinite, norm > 0, vector.allSatisfy(\.isFinite) else {
            throw HelperError("Non-finite or invalid model output (norm: \(norm))")
        }
        return vector.map { $0 / norm }
    }
}
