import AuxCore
import SwiftUI

/// Glanceable Home Screen widget view for configured provider subscription windows (5h / Weekly usage bars,
/// next reset countdown, and honest offline/stale state). Shared by `AuxControls` (WidgetKit) and `Aux` (previews).
struct SubscriptionQuotaWidgetView: View {
    enum Layout {
        case small
        case medium
    }

    let snapshot: SubscriptionQuotaSnapshot?
    let layout: Layout
    var now: Date = .now

    @Environment(\.colorScheme) private var colorScheme

    static let lightInkTertiaryAlpha: CGFloat = 0.64
    static let lightClaudeBarRGB: (red: CGFloat, green: CGFloat, blue: CGFloat) = (196 / 255, 89 / 255, 56 / 255)

    private var isDark: Bool { colorScheme == .dark }
    private var ink: Color { isDark ? Color(red: 250 / 255, green: 250 / 255, blue: 250 / 255) : Color(red: 23 / 255, green: 23 / 255, blue: 23 / 255) }
    private var inkSecondary: Color { ink.opacity(isDark ? 0.72 : 0.68) }
    private var inkTertiary: Color { ink.opacity(isDark ? 0.60 : Self.lightInkTertiaryAlpha) }
    private var trackFill: Color { ink.opacity(isDark ? 0.14 : 0.10) }
    private var hairline: Color { ink.opacity(isDark ? 0.12 : 0.10) }

    var body: some View {
        Group {
            if let snapshot, !snapshot.providers.isEmpty {
                switch layout {
                case .small:
                    smallBody(snapshot)
                case .medium:
                    mediumBody(snapshot)
                }
            } else {
                emptyBody
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .dynamicTypeSize(...DynamicTypeSize.xLarge)
    }

    // MARK: Small (.systemSmall)

    private func smallBody(_ snapshot: SubscriptionQuotaSnapshot) -> some View {
        let primary = snapshot.providers[0]
        let secondary = snapshot.providers.count > 1 ? snapshot.providers[1] : nil
        let stale = snapshot.isStale(at: now)

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                ArchMark()
                    .fill(ink)
                    .frame(width: 12, height: 12)
                    .accessibilityHidden(true)
                Text(primary.displayName)
                    .font(QuotaWidgetFont.semibold(13))
                    .foregroundStyle(ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                Spacer(minLength: 4)
                statusIndicator(snapshot, compact: true)
            }

            VStack(alignment: .leading, spacing: 7) {
                ForEach(primary.windows.prefix(2)) { window in
                    windowRow(window, providerID: primary.id, stale: stale, compact: true)
                }
            }

            Spacer(minLength: 0)

            if stale {
                Text("Observed \(SubscriptionQuotaSnapshot.relativeAge(from: snapshot.updatedAt, to: now))")
                    .font(QuotaWidgetFont.medium(10.5))
                    .foregroundStyle(inkSecondary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            } else if let secondary, let leadWindow = secondary.windows.first {
                HStack(spacing: 5) {
                    providerDot(for: secondary.id, stale: false)
                    Text(secondary.displayName)
                        .font(QuotaWidgetFont.medium(10.5))
                        .foregroundStyle(inkSecondary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text("\(leadWindow.shortLabel) \(Int(leadWindow.clampedUsedPercent.rounded()))%")
                        .font(QuotaWidgetFont.mono(10.5))
                        .foregroundStyle(inkSecondary)
                        .monospacedDigit()
                        .lineLimit(1)
                }
                .padding(.top, 3)
                .overlay(alignment: .top) {
                    Rectangle().fill(hairline).frame(height: 0.5)
                }
            } else if let reset = primary.nextReset(after: now) {
                Text("Next reset in \(SubscriptionQuotaSnapshot.resetCountdown(to: reset, from: now))")
                    .font(QuotaWidgetFont.medium(10.5))
                    .foregroundStyle(inkSecondary)
                    .lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(accessibilitySummary(snapshot, providers: [primary]))
    }

    // MARK: Medium (.systemMedium)

    private func mediumBody(_ snapshot: SubscriptionQuotaSnapshot) -> some View {
        let shown = Array(snapshot.providers.prefix(2))
        let stale = snapshot.isStale(at: now)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                ArchMark()
                    .fill(ink)
                    .frame(width: 13, height: 13)
                    .accessibilityHidden(true)
                Text("Quota")
                    .font(QuotaWidgetFont.semibold(13))
                    .foregroundStyle(ink)
                Spacer(minLength: 8)
                statusIndicator(snapshot, compact: false)
            }

            if shown.count == 1, let only = shown.first {
                VStack(alignment: .leading, spacing: 8) {
                    providerHeader(only, stale: stale)
                    ForEach(only.windows.prefix(2)) { window in
                        windowRow(window, providerID: only.id, stale: stale, compact: false)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            } else {
                HStack(alignment: .top, spacing: 12) {
                    ForEach(Array(shown.enumerated()), id: \.element.id) { index, provider in
                        if index > 0 {
                            Rectangle()
                                .fill(hairline)
                                .frame(width: 0.5)
                                .padding(.vertical, 2)
                                .accessibilityHidden(true)
                        }
                        VStack(alignment: .leading, spacing: 7) {
                            providerHeader(provider, stale: stale)
                            ForEach(provider.windows.prefix(2)) { window in
                                windowRow(window, providerID: provider.id, stale: stale, compact: true)
                            }
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                    }
                }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(accessibilitySummary(snapshot, providers: shown))
    }

    // MARK: Empty State

    private var emptyBody: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                ArchMark()
                    .fill(ink)
                    .frame(width: 13, height: 13)
                Text("Aux")
                    .font(QuotaWidgetFont.semibold(13))
                    .foregroundStyle(ink)
            }
            Spacer(minLength: 0)
            Text("Connect your Mac")
                .font(QuotaWidgetFont.semibold(14))
                .foregroundStyle(ink)
            Text("Open Aux to sync provider quota windows.")
                .font(QuotaWidgetFont.medium(11.5))
                .foregroundStyle(inkSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Aux Quota. Connect your Mac and open Aux to sync provider quota windows.")
    }

    // MARK: Subviews

    private func providerHeader(_ provider: SubscriptionQuotaSnapshot.Provider, stale: Bool) -> some View {
        HStack(spacing: 6) {
            providerDot(for: provider.id, stale: stale)
            Text(provider.displayName)
                .font(QuotaWidgetFont.semibold(12.5))
                .foregroundStyle(stale ? inkSecondary : ink)
                .lineLimit(1)
            Spacer(minLength: 0)
        }
    }

    private func windowRow(_ window: SubscriptionQuotaSnapshot.Window, providerID: String,
                           stale: Bool, compact: Bool) -> some View {
        let usedPercent = Int(window.clampedUsedPercent.rounded())
        let resetText: String? = window.resetsAt.map { date in
            let countdown = SubscriptionQuotaSnapshot.resetCountdown(to: date, from: now)
            return countdown == "Reset passed" ? "Reset passed" : (compact ? countdown : "Resets in \(countdown)")
        }

        return VStack(alignment: .leading, spacing: 3.5) {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(window.shortLabel)
                    .font(QuotaWidgetFont.medium(11))
                    .foregroundStyle(inkSecondary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                    .layoutPriority(1)
                Spacer(minLength: 4)
                if let resetText {
                    Text(resetText)
                        .font(QuotaWidgetFont.medium(10))
                        .foregroundStyle(inkTertiary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                }
                Text("\(usedPercent)%")
                    .font(QuotaWidgetFont.mono(11))
                    .foregroundStyle(percentageColor(used: window.clampedUsedPercent, stale: stale))
                    .monospacedDigit()
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                    .layoutPriority(2)
            }

            GeometryReader { proxy in
                let fillWidth = max(window.usedFraction > 0 ? 4 : 0, proxy.size.width * window.usedFraction)
                ZStack(alignment: .leading) {
                    Capsule(style: .continuous)
                        .fill(trackFill)
                    if fillWidth > 0 {
                        Capsule(style: .continuous)
                            .fill(barColor(for: window.clampedUsedPercent, providerID: providerID, stale: stale))
                            .frame(width: min(proxy.size.width, fillWidth))
                    }
                }
            }
            .frame(height: 5)
            .accessibilityHidden(true)
        }
    }

    @ViewBuilder
    private func statusIndicator(_ snapshot: SubscriptionQuotaSnapshot, compact: Bool) -> some View {
        let stale = snapshot.isStale(at: now)
        if !snapshot.hostOnline {
            HStack(spacing: 4) {
                Image(systemName: "wifi.slash")
                    .font(.system(size: 10, weight: .semibold))
                Text(compact ? "Offline" : snapshot.statusSummary(at: now))
                    .font(QuotaWidgetFont.medium(10.5))
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
            }
            .foregroundStyle(inkSecondary)
        } else if stale {
            HStack(spacing: 4) {
                Image(systemName: "clock")
                    .font(.system(size: 10, weight: .semibold))
                Text(compact ? "Stale" : snapshot.statusSummary(at: now))
                    .font(QuotaWidgetFont.medium(10.5))
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
            }
            .foregroundStyle(inkSecondary)
        } else {
            HStack(spacing: 4) {
                Circle()
                    .fill(isDark ? Color(red: 52 / 255, green: 211 / 255, blue: 153 / 255) : Color(red: 21 / 255, green: 128 / 255, blue: 61 / 255))
                    .frame(width: 6, height: 6)
                if !compact {
                    Text(snapshot.hostName)
                        .font(QuotaWidgetFont.medium(11))
                        .foregroundStyle(inkSecondary)
                        .lineLimit(1)
                }
            }
        }
    }

    private func providerDot(for providerID: String, stale: Bool) -> some View {
        Circle()
            .fill(providerBrandColor(providerID).opacity(stale ? 0.5 : 1))
            .frame(width: 7, height: 7)
            .accessibilityHidden(true)
    }

    private func providerBrandColor(_ providerID: String) -> Color {
        let lower = providerID.lowercased()
        if lower.contains("claude") || lower.contains("anthropic") {
            return isDark
                ? Color(red: 217 / 255, green: 119 / 255, blue: 87 / 255)
                : Color(red: Self.lightClaudeBarRGB.red, green: Self.lightClaudeBarRGB.green, blue: Self.lightClaudeBarRGB.blue)
        }
        if lower.contains("codex") || lower.contains("openai") {
            return isDark ? Color(red: 147 / 255, green: 197 / 255, blue: 253 / 255) : Color(red: 29 / 255, green: 78 / 255, blue: 216 / 255)
        }
        if lower.contains("gemini") || lower.contains("google") {
            return Color(red: 49 / 255, green: 134 / 255, blue: 255 / 255)
        }
        return ink
    }

    private func barColor(for usedPercent: Double, providerID: String, stale: Bool) -> Color {
        if stale { return ink.opacity(isDark ? 0.42 : 0.36) }
        if usedPercent >= 90 {
            return isDark ? Color(red: 248 / 255, green: 113 / 255, blue: 113 / 255) : Color(red: 185 / 255, green: 28 / 255, blue: 28 / 255)
        }
        if usedPercent >= 75 {
            return isDark ? Color(red: 251 / 255, green: 191 / 255, blue: 36 / 255) : Color(red: 180 / 255, green: 83 / 255, blue: 9 / 255)
        }
        return providerBrandColor(providerID)
    }

    private func percentageColor(used: Double, stale: Bool) -> Color {
        if stale { return inkSecondary }
        if used >= 90 {
            return isDark ? Color(red: 252 / 255, green: 165 / 255, blue: 165 / 255) : Color(red: 153 / 255, green: 27 / 255, blue: 27 / 255)
        }
        if used >= 75 {
            return isDark ? Color(red: 251 / 255, green: 191 / 255, blue: 36 / 255) : Color(red: 146 / 255, green: 64 / 255, blue: 14 / 255)
        }
        return ink
    }

    private func accessibilitySummary(_ snapshot: SubscriptionQuotaSnapshot, providers: [SubscriptionQuotaSnapshot.Provider]) -> String {
        let parts = providers.map { provider in
            let windows = provider.windows.prefix(2).map { window in
                let pct = Int(window.clampedUsedPercent.rounded())
                if let reset = window.resetsAt {
                    let countdown = SubscriptionQuotaSnapshot.resetCountdown(to: reset, from: now)
                    return "\(window.shortLabel) \(pct) percent used, \(countdown == "Reset passed" ? "reset passed" : "resets in \(countdown)")"
                }
                return "\(window.shortLabel) \(pct) percent used"
            }.joined(separator: ", ")
            return "\(provider.displayName): \(windows)"
        }.joined(separator: ". ")
        return "Aux Quota. \(snapshot.statusSummary(at: now)). \(parts)"
    }
}

/// Default Aura light/dark surface shared by the WidgetKit container background and in-app previews.
struct SubscriptionQuotaWidgetSurface: View {
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let isDark = colorScheme == .dark
        ZStack {
            isDark
                ? Color(red: 12 / 255, green: 12 / 255, blue: 12 / 255)
                : Color(red: 247 / 255, green: 247 / 255, blue: 248 / 255)
            LinearGradient(
                colors: [isDark ? .white.opacity(0.05) : .white.opacity(0.65), .clear],
                startPoint: .top,
                endPoint: .init(x: 0.5, y: 0.35)
            )
        }
    }
}

private enum QuotaWidgetFont {
    static func semibold(_ size: CGFloat) -> Font { .custom("Geist-SemiBold", size: size, relativeTo: .caption) }
    static func medium(_ size: CGFloat) -> Font { .custom("Geist-Medium", size: size, relativeTo: .caption2) }
    static func mono(_ size: CGFloat) -> Font { .custom("GeistMono-Medium", size: size, relativeTo: .caption2) }
}
