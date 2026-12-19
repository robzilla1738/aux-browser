import SwiftUI
import WidgetKit

/// Your Macs' chats waiting on you, on the Home Screen and the Lock Screen.
struct NeedsYouWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: MacChatsSnapshot.needsYouKind, provider: MacChatsProvider()) { entry in
            MacChatsWidgetEntryView(list: .needsYou, entry: entry)
        }
        .configurationDisplayName("Needs You")
        .description("Your Macs’ chats waiting on you. Tap one to answer it.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryRectangular, .accessoryCircular])
    }
}

/// Your Macs' chats that are working.
struct WorkingWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: MacChatsSnapshot.workingKind, provider: MacChatsProvider()) { entry in
            MacChatsWidgetEntryView(list: .working, entry: entry)
        }
        .configurationDisplayName("Working")
        .description("Your Macs’ chats that are working, and for how long.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryRectangular])
    }
}

struct MacChatsEntry: TimelineEntry {
    let date: Date
    let snapshot: MacChatsSnapshot?
}

struct MacChatsProvider: TimelineProvider {
    func placeholder(in context: Context) -> MacChatsEntry {
        MacChatsEntry(date: .now, snapshot: .sample())
    }

    func getSnapshot(in context: Context, completion: @escaping (MacChatsEntry) -> Void) {
        completion(MacChatsEntry(date: .now, snapshot: MacChatsStore.load() ?? (context.isPreview ? .sample() : nil)))
    }

    /// The app reloads these when its lists change; between, the times move on every five minutes for an hour.
    func getTimeline(in context: Context, completion: @escaping (Timeline<MacChatsEntry>) -> Void) {
        let snapshot = MacChatsStore.load()
        let entries = (0..<12).map { MacChatsEntry(date: .now + Double($0) * 300, snapshot: snapshot) }
        completion(Timeline(entries: entries, policy: .atEnd))
    }
}

private struct MacChatsWidgetEntryView: View {
    let list: MacChatsWidgetView.List
    let entry: MacChatsEntry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        MacChatsWidgetView(list: list, snapshot: entry.snapshot, family: family, now: entry.date)
            .containerBackground(for: .widget) {
                if family == .systemSmall || family == .systemMedium { SubscriptionQuotaWidgetSurface() }
            }
    }
}
