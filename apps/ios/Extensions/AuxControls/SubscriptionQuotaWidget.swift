import AuxCore
import SwiftUI
import WidgetKit

/// iOS Home Screen WidgetKit extension showing configured Mac provider subscription quota windows
/// (Claude, Codex 5h & weekly bars + next reset countdown) with honest stale/offline handling.
struct SubscriptionQuotaWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: SubscriptionQuotaWidgetKind.id, provider: SubscriptionQuotaProvider()) { entry in
            SubscriptionQuotaWidgetEntryView(entry: entry)
                .containerBackground(for: .widget) {
                    SubscriptionQuotaWidgetSurface()
                }
                .widgetURL(URL(string: "aux://usage"))
        }
        .configurationDisplayName("Subscription Quota")
        .description("Track your paired Mac’s Claude, Codex, and provider usage windows and reset timers.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

private struct SubscriptionQuotaEntry: TimelineEntry {
    let date: Date
    let snapshot: SubscriptionQuotaSnapshot?
}

private struct SubscriptionQuotaProvider: TimelineProvider {
    func placeholder(in context: Context) -> SubscriptionQuotaEntry {
        SubscriptionQuotaEntry(date: .now, snapshot: .sample())
    }

    func getSnapshot(in context: Context, completion: @escaping (SubscriptionQuotaEntry) -> Void) {
        let cached = SubscriptionQuotaCache.shared.load()
        let snapshot = cached ?? (context.isPreview ? .sample() : nil)
        completion(SubscriptionQuotaEntry(date: .now, snapshot: snapshot))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<SubscriptionQuotaEntry>) -> Void) {
        let now = Date.now
        let snapshot = SubscriptionQuotaCache.shared.load()
        guard let snapshot else {
            let entry = SubscriptionQuotaEntry(date: now, snapshot: nil)
            completion(Timeline(entries: [entry], policy: .after(now.addingTimeInterval(30 * 60))))
            return
        }

        // Schedule exact timeline entries for upcoming window resets and the 30-minute staleness threshold
        // so countdowns and stale/reset states update honestly even while Aux is closed.
        var dates: [Date] = [now]
        let nextRefresh = snapshot.nextTimelineRefreshDate(after: now)
        if nextRefresh > now {
            dates.append(nextRefresh)
        }
        let entries = dates.map { SubscriptionQuotaEntry(date: $0, snapshot: snapshot) }
        completion(Timeline(entries: entries, policy: .after(nextRefresh)))
    }
}

private struct SubscriptionQuotaWidgetEntryView: View {
    let entry: SubscriptionQuotaEntry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        SubscriptionQuotaWidgetView(
            snapshot: entry.snapshot,
            layout: family == .systemSmall ? .small : .medium,
            now: entry.date
        )
    }
}
