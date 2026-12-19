import AuxCore
import SwiftUI
import WidgetKit

/// The Needs you and Working widgets: your Macs' chats waiting on you or working, as the Code inbox lists them, in ink
/// on the default Aura's ground, green only for what needs you, each chat with its model's tile and opening into it.
struct MacChatsWidgetView: View {
    enum List {
        case needsYou, working

        var title: String { self == .needsYou ? "Needs you" : "Working" }
        var symbol: String { self == .needsYou ? "hand.raised.fill" : "circle.dotted" }
        var empty: String { self == .needsYou ? "Nothing needs you" : "Nothing working" }
    }

    let list: List
    let snapshot: MacChatsSnapshot?
    let family: WidgetFamily
    var now: Date = .now

    @Environment(\.colorScheme) private var colorScheme

    private var isDark: Bool { colorScheme == .dark }
    private var ink: Color { isDark ? Color(red: 250 / 255, green: 250 / 255, blue: 250 / 255) : Color(red: 23 / 255, green: 23 / 255, blue: 23 / 255) }
    private var inkSecondary: Color { ink.opacity(isDark ? 0.72 : 0.68) }
    private var inkTertiary: Color { ink.opacity(isDark ? 0.6 : 0.64) }
    /// The inbox's attention green (RemoteTone.attention), AA on either ground.
    private var attention: Color { isDark ? Color(red: 74 / 255, green: 222 / 255, blue: 128 / 255) : Color(red: 20 / 255, green: 83 / 255, blue: 45 / 255) }
    private var tone: Color { list == .needsYou ? attention : inkSecondary }
    /// The list's symbol: green when it needs you, full ink otherwise, so the thin dotted ring holds up on either ground.
    private var symbolTone: Color { list == .needsYou ? attention : ink }

    private var chats: [MacChatsSnapshot.Chat] {
        guard let snapshot else { return [] }
        return list == .needsYou ? snapshot.needsYou : snapshot.working
    }

    var body: some View {
        Group {
            switch family {
            case .accessoryRectangular: rectangular
            case .accessoryCircular: circular
            case .systemMedium: medium
            default: small
            }
        }
        .environment(\.palette, isDark ? .aux : AuxPalette(theme: ThemePreset.standard.theme, systemIsDark: false))
    }

    // MARK: Home Screen

    private var small: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                Image(systemName: list.symbol)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(chats.isEmpty ? inkTertiary : symbolTone)
                    .accessibilityHidden(true)
                Spacer(minLength: 4)
                Text(chats.count, format: .number)
                    .font(MacChatsFont.semibold(30))
                    .monospacedDigit()
                    .foregroundStyle(chats.isEmpty ? inkTertiary : ink)
                    .contentTransition(.numericText())
            }
            Spacer(minLength: 6)
            Text(list.title)
                .font(MacChatsFont.semibold(15))
                .foregroundStyle(ink)
            if let chat = chats.first {
                Text(chat.title)
                    .font(MacChatsFont.medium(12.5))
                    .foregroundStyle(inkSecondary)
                    .lineLimit(2)
                    .privacySensitive()
                    .padding(.top, 2)
                status(chat, namesMac: false)
                    .padding(.top, 4)
            } else {
                Text(snapshot == nil ? "Open Aux to see your Macs" : list.empty)
                    .font(MacChatsFont.medium(12.5))
                    .foregroundStyle(inkTertiary)
                    .lineLimit(2)
                    .padding(.top, 2)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .widgetURL(chats.first?.url ?? AuxDeepLink.make("mac"))
        .accessibilityElement(children: .combine)
    }

    private var medium: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: list.symbol)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(chats.isEmpty ? inkTertiary : symbolTone)
                    .accessibilityHidden(true)
                Text(list.title)
                    .font(MacChatsFont.semibold(14))
                    .foregroundStyle(ink)
                Spacer(minLength: 4)
                if !chats.isEmpty {
                    Text(chats.count, format: .number)
                        .font(MacChatsFont.semibold(13))
                        .monospacedDigit()
                        .foregroundStyle(inkSecondary)
                }
            }
            if chats.isEmpty {
                Spacer(minLength: 0)
                Text(snapshot == nil ? "Open Aux to see your Macs" : list.empty)
                    .font(MacChatsFont.medium(13))
                    .foregroundStyle(inkTertiary)
                Spacer(minLength: 0)
            } else {
                VStack(alignment: .leading, spacing: 9) {
                    ForEach(chats.prefix(3)) { chat in
                        Link(destination: chat.url) { row(chat) }
                    }
                }
                Spacer(minLength: 0)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .widgetURL(AuxDeepLink.make("mac"))
    }

    private func row(_ chat: MacChatsSnapshot.Chat) -> some View {
        HStack(alignment: .center, spacing: 8) {
            if let provider = chat.provider {
                ProviderTile(provider: provider, size: 13)
            } else {
                Color.clear.frame(width: 17, height: 13)
            }
            VStack(alignment: .leading, spacing: 1) {
                Text(chat.title)
                    .font(MacChatsFont.semibold(13))
                    .foregroundStyle(ink)
                    .lineLimit(1)
                    .privacySensitive()
                status(chat)
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
    }

    /// Where it stands and for how long, then its Mac when there's room and more than one.
    private func status(_ chat: MacChatsSnapshot.Chat, namesMac: Bool = true) -> some View {
        let parts = [chat.status + (chat.since.map { " " + Self.since($0, now: now) } ?? ""),
                     namesMac && snapshot?.showsMac == true ? chat.hostName : nil].compactMap { $0 }
        return (Text(parts[0]).foregroundStyle(tone)
            + Text(parts.dropFirst().map { " · " + $0 }.joined()).foregroundStyle(inkTertiary))
            .font(MacChatsFont.medium(11))
            .lineLimit(1)
    }

    // MARK: Lock Screen

    private var rectangular: some View {
        VStack(alignment: .leading, spacing: 1) {
            Label {
                Text(chats.isEmpty ? list.empty : "\(list.title) · \(chats.count)")
            } icon: {
                Image(systemName: list.symbol)
            }
            .font(MacChatsFont.semibold(14))
            .widgetAccentable()
            if let chat = chats.first {
                Text(chat.title)
                    .font(MacChatsFont.medium(13))
                    .lineLimit(1)
                    .privacySensitive()
                Text(chat.status + (chat.since.map { " " + Self.since($0, now: now) } ?? ""))
                    .font(MacChatsFont.medium(12))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .widgetURL(chats.first?.url ?? AuxDeepLink.make("mac"))
        .accessibilityElement(children: .combine)
    }

    private var circular: some View {
        ZStack {
            AccessoryWidgetBackground()
            VStack(spacing: 0) {
                Image(systemName: list.symbol)
                    .font(.system(size: 12, weight: .semibold))
                    .widgetAccentable()
                Text(chats.count, format: .number)
                    .font(MacChatsFont.semibold(20))
                    .monospacedDigit()
            }
        }
        .widgetURL(chats.first?.url ?? AuxDeepLink.make("mac"))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(list.title), \(chats.count)")
    }

    /// How long, as the inbox counts it: "now", "4m", "2h", "3d".
    static func since(_ date: Date, now: Date) -> String {
        let minutes = Int(now.timeIntervalSince(date) / 60)
        if minutes < 1 { return "now" }
        if minutes < 60 { return "\(minutes)m" }
        if minutes < 60 * 24 { return "\(minutes / 60)h" }
        return "\(minutes / (60 * 24))d"
    }
}

private enum MacChatsFont {
    static func semibold(_ size: CGFloat) -> Font { .custom("Geist-SemiBold", size: size, relativeTo: .caption) }
    static func medium(_ size: CGFloat) -> Font { .custom("Geist-Medium", size: size, relativeTo: .caption2) }
}
