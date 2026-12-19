import Foundation
import Testing
@testable import AuxCore

@Suite("Subscription quota widget cache and staleness")
struct SubscriptionQuotaTests {
    private static func tempDir() -> URL {
        FileManager.default.temporaryDirectory.appending(path: "aux-quota-test-\(UUID().uuidString)", directoryHint: .isDirectory)
    }

    @Test func cacheSavesMergesPreservesProvidersAndMarksOfflineHonestly() {
        let dir = Self.tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let cache = SubscriptionQuotaCache(directory: dir)
        let now = Date(timeIntervalSince1970: 1_800_000_000)

        let claude = SubscriptionQuotaSnapshot.Provider(
            id: "claude-code", displayName: "Claude", observedAt: now,
            windows: [
                .init(id: "5h", label: "Five-hour", usedPercent: 32, resetsAt: now.addingTimeInterval(3_600)),
                .init(id: "weekly", label: "Weekly", usedPercent: 45, resetsAt: now.addingTimeInterval(86_400)),
            ]
        )
        let codex = SubscriptionQuotaSnapshot.Provider(
            id: "openai-codex", displayName: "Codex", observedAt: now.addingTimeInterval(60),
            windows: [
                .init(id: "fiveHour", label: "5-hour", usedPercent: 80, resetsAt: now.addingTimeInterval(1_800)),
            ]
        )

        _ = cache.merge(hostID: "mac-1", hostName: "Mac Studio", hostOnline: true, provider: codex, at: now)
        let merged = cache.merge(hostID: "mac-1", hostName: "Mac Studio", hostOnline: true, provider: claude, at: now.addingTimeInterval(60))
        #expect(merged.providers.map(\.id) == ["claude-code", "openai-codex"])
        #expect(merged.providers[0].windows[0].shortLabel == "5h")
        #expect(merged.providers[0].windows[1].shortLabel == "Weekly")

        // Marking Mac offline keeps last observed windows while flagging staleness honestly.
        let offline = cache.updateHostStatus(hostID: "mac-1", hostName: "Mac Studio", online: false)
        #expect(offline?.hostOnline == false)
        #expect(offline?.providers.count == 2)
        #expect(offline?.isStale(at: now.addingTimeInterval(120)) == true)
        #expect(offline?.compactStatusBadge(at: now.addingTimeInterval(120)) == "Offline")

        cache.clear()
        #expect(cache.load() == nil)
    }

    @Test func stalenessCountdownAndTimelineScheduleHandleEdgeCases() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        #expect(SubscriptionQuotaSnapshot.resetCountdown(to: now.addingTimeInterval(-5), from: now) == "Reset passed")
        #expect(SubscriptionQuotaSnapshot.resetCountdown(to: now.addingTimeInterval(30), from: now) == "<1m")
        #expect(SubscriptionQuotaSnapshot.resetCountdown(to: now.addingTimeInterval(48 * 60), from: now) == "48m")
        #expect(SubscriptionQuotaSnapshot.resetCountdown(to: now.addingTimeInterval(2 * 3600 + 15 * 60), from: now) == "2h 15m")
        #expect(SubscriptionQuotaSnapshot.resetCountdown(to: now.addingTimeInterval(3 * 86400 + 5 * 3600), from: now) == "3d 5h")

        let fresh = SubscriptionQuotaSnapshot(
            hostID: "mac-1", hostName: "MacBook Pro", hostOnline: true, updatedAt: now,
            providers: [
                .init(id: "claude-code", displayName: "Claude", observedAt: now, windows: [
                    .init(id: "5h", label: "5h", usedPercent: 25, resetsAt: now.addingTimeInterval(600)),
                ]),
            ]
        )
        #expect(!fresh.isStale(at: now.addingTimeInterval(10 * 60)))
        #expect(fresh.isStale(at: now.addingTimeInterval(31 * 60)))
        // Timeline schedules refresh right at the 10-minute reset boundary.
        #expect(fresh.nextTimelineRefreshDate(after: now) == now.addingTimeInterval(600))
    }
}
