import Foundation
import XCTest
@testable import AuxMemory

/// Dense scanning must keep the exact published similarity and document ordering, including ties.
final class SearchDenseParityTests: XCTestCase {

    /// A deterministic 32-bit generator so a failure reproduces exactly.
    struct Lcg {
        var state: UInt64
        mutating func next() -> UInt32 {
            state = state &* 6364136223846793005 &+ 1442695040888963407
            return UInt32(truncatingIfNeeded: state >> 33)
        }
        mutating func float() -> Float {
            // Spread well beyond the unit interval so scores differ at every magnitude.
            Float(next() % 2001) / 1000 - 1
        }
    }

    /// The scalar loop exactly as the search ran it before: row elements in order, one at a time.
    private func scalarScores(matrix: [Float], rows: Int, query: [Float]) -> [Float] {
        let dimensions = Embedder.dimensions
        var scores = [Float](repeating: 0, count: rows)
        for i in 0..<rows {
            var dot: Float = 0
            var k = i * dimensions
            for x in query { dot = dot + x * matrix[k]; k += 1 }
            scores[i] = dot
        }
        return scores
    }

    private func vectorizedScores(matrix: [Float], rows: Int, query: [Float]) -> [Float] {
        var scores = [Float](repeating: 0, count: rows)
        Search.denseScores(matrix: matrix, rows: rows, query: query, into: &scores)
        return scores
    }

    private func ranking(_ scores: [Float]) -> [Int] {
        scores.enumerated().map { ($0.offset, $0.element) }
            .sorted { $0.1 != $1.1 ? $0.1 > $1.1 : $0.0 < $1.0 }
            .map(\.0)
    }

    private func assertSameRanking(matrix: [Float], rows: Int, query: [Float], _ label: String, file: StaticString = #filePath, line: UInt = #line) {
        let scalar = scalarScores(matrix: matrix, rows: rows, query: query)
        let vectorized = vectorizedScores(matrix: matrix, rows: rows, query: query)
        XCTAssertEqual(vectorized.map(\.bitPattern), scalar.map(\.bitPattern), label, file: file, line: line)
        XCTAssertEqual(ranking(scalar), ranking(vectorized), "\(label): the vectorized pass must rank exactly as the scalar one", file: file, line: line)
    }

    private func corpus(_ rows: Int, seed: UInt64, duplicates: Bool = false) -> (matrix: [Float], query: [Float]) {
        var random = Lcg(state: seed)
        let dimensions = Embedder.dimensions
        var matrix = (0..<rows * dimensions).map { _ in random.float() }
        if duplicates && rows >= 4 {
            // Rows 1 and 2 are the same vector, and so are the tail pair: exact ties in any arithmetic.
            matrix.replaceSubrange((2 * dimensions)..<(3 * dimensions), with: matrix[(1 * dimensions)..<(2 * dimensions)])
            matrix.replaceSubrange(((rows - 1) * dimensions)..<(rows * dimensions), with: matrix[0..<dimensions])
        }
        let query = (0..<dimensions).map { _ in random.float() }
        return (matrix, query)
    }

    func testRandomCorporaRankIdentically() {
        for rows in [1, 2, 3, 5, 17, 100, 384, 1000] {
            let (matrix, query) = corpus(rows, seed: UInt64(rows) &* 2654435761 &+ 12345)
            assertSameRanking(matrix: matrix, rows: rows, query: query, "random \(rows) rows")
        }
    }

    func testDuplicateRowsKeepDocumentOrderTies() {
        let (matrix, query) = corpus(64, seed: 987654321, duplicates: true)
        assertSameRanking(matrix: matrix, rows: 64, query: query, "duplicates")
        // The duplicate pairs tie exactly in both arithmetics, so their document order decides.
        let order = ranking(vectorizedScores(matrix: matrix, rows: 64, query: query))
        for pair in [(1, 2), (0, 63)] {
            guard let first = order.firstIndex(of: pair.0), let second = order.firstIndex(of: pair.1) else {
                XCTFail("both duplicates must be ranked")
                continue
            }
            XCTAssertLessThan(first, second, "document \(pair.0) must rank ahead of its duplicate \(pair.1)")
        }
    }

    func testNearTieRows() {
        // Two rows crafted to score within float noise of each other: whichever order they take,
        // both arithmetics must take the same one.
        var random = Lcg(state: 424242)
        let dimensions = Embedder.dimensions
        let row = (0..<dimensions).map { _ in random.float() }
        var other = row
        other[7] = row[7] + Float.ulpOfOne
        other[200] = row[200] - Float.ulpOfOne
        var third = row
        third[0] += 1
        let matrix = row + other + third + row
        let query = (0..<dimensions).map { _ in random.float() }
        assertSameRanking(matrix: matrix, rows: 4, query: query, "near ties")
    }

    func testZeroAndNegativeCorpora() {
        var random = Lcg(state: 777)
        let dimensions = Embedder.dimensions
        let zero = [Float](repeating: 0, count: 12 * dimensions)
        let query = (0..<dimensions).map { _ in random.float() }
        assertSameRanking(matrix: zero, rows: 12, query: query, "zero matrix")
        let negatives = (0..<40 * dimensions).map { _ in -abs(random.float()) }
        assertSameRanking(matrix: negatives, rows: 40, query: query, "negative matrix")
    }

    func testVectorizedThroughput() {
        // A corpus at the scale of a large memory, timed only to keep the scan honest: the scalar
        // loop took hundreds of microseconds per thousand rows; the vectorized pass must be far
        // under that. No hard bound is asserted — hardware varies — but the measurement is printed.
        let rows = 10_000
        let (matrix, query) = corpus(rows, seed: 31337)
        var scores = [Float](repeating: 0, count: rows)
        let started = DispatchTime.now()
        for _ in 0..<20 { Search.denseScores(matrix: matrix, rows: rows, query: query, into: &scores) }
        let elapsed = Double(DispatchTime.now().uptimeNanoseconds - started.uptimeNanoseconds) / 1_000_000 / 20
        print(String(format: "dense scan of %d rows: %.3f ms per search", rows, elapsed))
        XCTAssertEqual(scores.count, rows)
    }
}
