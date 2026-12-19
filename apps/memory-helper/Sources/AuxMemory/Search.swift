import Foundation

/// Hybrid search: the top 2 × topK of the dense cosine ranking and of the sparse BM25 ranking,
/// fused by reciprocal rank (k = 30), weighted by `alpha` (default 0.8, clamped to 0…1) and
/// scaled so a document ranked first by both scores 1. Ties keep document order.
/// `score` is a rank, so it says which hit is best, not whether any is good. Each hit therefore also
/// carries `similarity`, its cosine to the query (Aux's addition; the supplied helper has none),
/// which the daemon uses to leave out hits that are not about the question. With `alpha` 0 no
/// query vector exists and the field is absent.
enum Search {
    static let defaultAlpha: Float = 0.8
    static let rankConstant: Float = 30

    static func run(snapshot: Snapshot, query: String, topK: Int, alpha: Double?, embedder: Embedder, sparse: SparseIndex) throws -> [JSON] {
        guard topK > 0, !snapshot.docs.isEmpty else { return [] }
        let a = min(max(alpha.map(Float.init) ?? defaultAlpha, 0), 1)
        let pool = candidates(topK)
        var fused: [Int: Float] = [:]
        var cosine: [Float] = []
        if a > 0 {
            let q = try embedder.embed(query)
            cosine = [Float](repeating: 0, count: snapshot.docs.count)
            denseScores(matrix: snapshot.vectors, rows: snapshot.docs.count, query: q, into: &cosine)
            var similarity: [(doc: Int, score: Float)] = []
            similarity.reserveCapacity(cosine.count)
            for (i, score) in cosine.enumerated() { similarity.append((i, score)) }
            similarity.sort { $0.score != $1.score ? $0.score > $1.score : $0.doc < $1.doc }
            for (rank, hit) in similarity.prefix(pool).enumerated() {
                fused[hit.doc, default: 0] += a / (rankConstant + Float(rank + 1))
            }
        }
        if a < 1 {
            for (rank, hit) in sparse.search(query).prefix(pool).enumerated() {
                fused[hit.doc, default: 0] += (1 - a) / (rankConstant + Float(rank + 1))
            }
        }
        let best = 1 / (rankConstant + 1)
        return fused.map { (doc: $0.key, score: $0.value / best) }
            .sorted { $0.score != $1.score ? $0.score > $1.score : $0.doc < $1.doc }
            .prefix(topK)
            .map { hit in
                let doc = snapshot.docs[hit.doc]
                var fields: [String: JSON] = ["id": .string(doc.id), "score": .double(Double(hit.score)), "source": doc.source, "text": .string(doc.text)]
                if !cosine.isEmpty { fields["similarity"] = .double(Double(cosine[hit.doc])) }
                return .object(fields)
            }
    }

    /// Each ranking contributes its best 2 × topK hits to the fusion.
    static func candidates(_ topK: Int) -> Int { 2 * topK }

    /// Score four documents together, with one document per SIMD lane. Each lane adds its products
    /// in the original scalar order, so rounding cannot change which document wins a near tie.
    static func denseScores(matrix: [Float], rows: Int, query: [Float], into: inout [Float]) {
        let dimensions = Embedder.dimensions
        guard rows > 0, query.count == dimensions, matrix.count == rows * dimensions, into.count == rows else { return }
        matrix.withUnsafeBufferPointer { a in
            query.withUnsafeBufferPointer { x in
                into.withUnsafeMutableBufferPointer { scores in
                    let first = a.baseAddress!, terms = x.baseAddress!
                    let grouped = rows - rows % 4
                    for doc in stride(from: 0, to: grouped, by: 4) {
                        var score = SIMD4<Float>.zero
                        let row0 = first + doc * dimensions
                        let row1 = row0 + dimensions, row2 = row1 + dimensions, row3 = row2 + dimensions
                        for column in 0..<dimensions {
                            score = score + SIMD4(repeating: terms[column]) *
                                SIMD4(row0[column], row1[column], row2[column], row3[column])
                        }
                        scores[doc] = score[0]
                        scores[doc + 1] = score[1]
                        scores[doc + 2] = score[2]
                        scores[doc + 3] = score[3]
                    }
                    for doc in grouped..<rows {
                        let row = first + doc * dimensions
                        var score: Float = 0
                        for column in 0..<dimensions {
                            score = score + terms[column] * row[column]
                        }
                        scores[doc] = score
                    }
                }
            }
        }
    }
}
