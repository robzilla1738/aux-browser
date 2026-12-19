import Foundation

/// Waits for `condition`, checking every 20 ms, for at most `limit`. WebKit starts a web content process (and for an
/// extension page its extension context) on first use, which with the whole suite running in parallel can take several
/// seconds; a test that waits on what WebKit does waits that long before it reads the result, and stops as soon as it's
/// there. The test's own expectations then say whether it came.
@MainActor
func settle(within limit: Duration = .seconds(20), until condition: () -> Bool) async throws {
    let deadline = ContinuousClock.now + limit
    while !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
}
