import CryptoKit
import XCTest
@testable import AuxMemory

final class SparseVocabularyTests: XCTestCase {
    func testVocabularyMatchesExistingIndexes() {
        let words = SparseText.stopwords.sorted().joined(separator: "\n")
        let digest = SHA256.hash(data: Data(words.utf8)).map { String(format: "%02x", $0) }.joined()
        XCTAssertEqual(SparseText.stopwords.count, 179)
        XCTAssertEqual(digest, "63c081f949766b37ecdc95ac5b55639990d34295166996357ff47df805fda211")
    }

    func testContractionsAndTheirFragments() {
        XCTAssertEqual(SparseText.tokens("YOU'VE you ve won't won t we'd stone"), ["we'd", "stone"])
    }
}
