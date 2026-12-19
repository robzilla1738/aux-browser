import AuxCore
import AuxRemote
import SwiftUI
import Testing
import UIKit
@testable import Aux

@MainActor
@Suite("Native diff, terminal theme, and quota widget")
struct NativeDiffAndQuotaTests {
    @Test func aHiddenSelectionNeverMovesToTheNextFile() throws {
        let sections = CodeSamples.files(for: .latestTurn).compactMap { file -> DiffFileSection? in
            guard let patch = CodeSamples.patches[file.path] else { return nil }
            return DiffFileSection(id: file.path, name: file.name, detail: "", content:
                .rows(DiffLayout(remoteDiff: patch), language: .detect(fileName: file.name), truncated: false))
        }
        let selected = try #require(DiffReviewSelection(.init(section: 2, rows: 1...1), in: sections))
        #expect(selected.path.hasSuffix("RemoteChangesTests.swift"))
        #expect(selected.visible(in: sections.filter { !RemoteChangesSheet.isTestFile($0.id) }) == nil)
        #expect(selected.visible(in: [sections[2]])?.section == 0)
        var changed = sections[2]
        changed.content = sections[3].content
        #expect(selected.visible(in: [changed]) == nil)
    }

    @Test func failedPriorityWaveStillDeliversLaterPatches() async throws {
        var delivered: [String] = []
        let failed = try await RemoteStore.streamPatchBatches([["first"], ["next", "missing"]], maxConcurrent: 2) {
            delivered += $0.keys
        } fetch: { paths in
            if paths == ["first"] { throw URLError(.notConnectedToInternet) }
            return ["next": RemoteFileDiff(lines: [], isBinary: false)]
        }
        #expect(delivered == ["next"])
        #expect(Set(failed.keys) == ["first", "missing"])
    }

    @Test func diffSyntaxColorsHoldWCAGAAContrastInLightAndDark() {
        for dark in [false, true] {
            var palettes = ThemePreset.all.map { preset in
                var theme = preset.theme
                theme.mode = dark ? .dark : .light
                return AuxPalette(theme: theme, systemIsDark: dark)
            }
            if !dark, var blue = palettes.first { blue.base = "#79A1FF"; palettes.append(blue) }
            for palette in palettes { checkContrast(palette) }
        }
    }

    private func checkContrast(_ palette: AuxPalette) {
        let dark = palette.isDark
        let badge = palette.base.mixed(with: palette.inkRGB, amount: dark ? 0.05 : 0.04)
            .mixed(with: RGBColor("#16A34A"), amount: dark ? 0.16 : 0.1)
        #expect(RemoteTone.badgeInk(palette).contrast(with: badge) >= 4.5)
        let visual = DiffVisualTheme(palette: palette)
        let ground = palette.base
        let surfaces: [(String, RGBColor)] = [
            ("base", ground),
            ("added composite", Self.composite(visual.addedEmphasis, over: Self.composite(visual.addedWash, over: ground))),
            ("selected composite", Self.composite(visual.addedEmphasis, over: Self.composite(visual.selectedWash, over: ground))),
            ("addedWash", Self.composite(visual.addedWash, over: ground)),
            ("addedEmphasis", Self.composite(visual.addedEmphasis, over: ground)),
            ("removedWash", Self.composite(visual.removedWash, over: ground)),
            ("removedEmphasis", Self.composite(visual.removedEmphasis, over: ground)),
            ("selectedWash", Self.composite(visual.selectedWash, over: ground)),
        ]
        let kinds: [DiffTokenKind] = [.plain, .keyword, .type, .string, .number, .comment, .function, .property, .attribute]
        for (surfaceName, surface) in surfaces {
            for kind in kinds {
                let rgb = Self.rgb(from: visual.color(for: kind))
                let ratio = rgb.contrast(with: surface)
                #expect(ratio >= 4.5, "Token \(kind) on \(surfaceName) contrast \(ratio) in dark=\(dark) fell below WCAG AA 4.5:1")
            }
        }
    }

    @Test func lightWidgetTertiaryBarAndTerminalDimHoldContrastTargets() {
        let widgetLightGround = RGBColor(red: 247 / 255, green: 247 / 255, blue: 248 / 255)
        let widgetLightInk = UIColor(red: 23 / 255, green: 23 / 255, blue: 23 / 255, alpha: SubscriptionQuotaWidgetView.lightInkTertiaryAlpha)
        let tertiaryRatio = Self.composite(widgetLightInk, over: widgetLightGround).contrast(with: widgetLightGround)
        #expect(tertiaryRatio >= 4.5, "Light widget inkTertiary contrast \(tertiaryRatio) fell below 4.5:1")

        let claudeRGB = SubscriptionQuotaWidgetView.lightClaudeBarRGB
        let claudeBar = RGBColor(red: Double(claudeRGB.red), green: Double(claudeRGB.green), blue: Double(claudeRGB.blue))
        let claudeRatio = claudeBar.contrast(with: widgetLightGround)
        #expect(claudeRatio >= 3.5, "Light Claude bar contrast \(claudeRatio) fell below 3.5:1")

        for dark in [false, true] {
            var theme = ThemePreset.standard.theme
            theme.mode = dark ? .dark : .light
            let palette = AuxPalette(theme: theme, systemIsDark: dark)
            let terminalTheme = TerminalVisualTheme(palette: palette)
            let bg = Self.rgb(from: terminalTheme.background)
            let dimFG = Self.composite(terminalTheme.foreground.withAlphaComponent(terminalTheme.dimAlpha), over: bg)
            let dimRatio = dimFG.contrast(with: bg)
            #expect(dimRatio >= 4.5, "Terminal .dim contrast \(dimRatio) in dark=\(dark) fell below 4.5:1")
        }
    }

    @Test func diffScrollContainerSwitchesCleanlyBetweenWrappedAndHorizontalScroll() {
        let container = DiffScrollContainerView(frame: CGRect(x: 0, y: 0, width: 390, height: 600))
        #expect(container.semanticContentAttribute == .forceLeftToRight)
        #expect(container.horizontalScrollView.semanticContentAttribute == .forceLeftToRight)
        #expect(container.tableView.semanticContentAttribute == .forceLeftToRight)

        container.updateLayout(wrapLines: true, unwrappedWidth: 920, bottomInset: 24)
        container.layoutIfNeeded()
        #expect(container.tableView.frame.width == 390)
        #expect(!container.horizontalScrollView.isScrollEnabled)

        container.updateLayout(wrapLines: false, unwrappedWidth: 920, bottomInset: 84)
        container.layoutIfNeeded()
        #expect(container.tableView.frame.width == 920)
        #expect(container.horizontalScrollView.isScrollEnabled)
        #expect(container.tableView.contentInset.bottom == 84)
    }

    @Test func usageDeepLinkOpensModelUsageDirectlyAndTransientInactiveSkipsRecovery() {
        let model = AppModel()
        model.hasCompletedOnboarding = true
        model.handle(URL(string: "aux://usage")!, from: .outside)
        #expect(model.sheet == .modelUsage)
        #expect(model.outsideLink == nil)

        // Quick Face ID / Control Center / Notification Center overlays must not trigger a fresh dial.
        #expect(!RemoteStore.shouldRecoverOnForeground(wasBackgrounded: false, inactiveFor: nil))
        #expect(!RemoteStore.shouldRecoverOnForeground(wasBackgrounded: false, inactiveFor: .seconds(3)))
        #expect(RemoteStore.shouldRecoverOnForeground(wasBackgrounded: false, inactiveFor: .seconds(20)))
        #expect(RemoteStore.shouldRecoverOnForeground(wasBackgrounded: true, inactiveFor: nil))
    }

    @Test func terminalVisualThemeResolvesAnsi256AndTrueColor() {
        let visual = TerminalVisualTheme(palette: .aux)
        let rgb = Self.rgb(from: visual.resolve(.rgb(12, 134, 255), defaultColor: visual.foreground))
        #expect(abs(rgb.red - 12.0 / 255.0) < 0.01)
        #expect(abs(rgb.green - 134.0 / 255.0) < 0.01)
        #expect(abs(rgb.blue - 1.0) < 0.01)

        // Grayscale ramp index 232 -> shade 8/255
        let gray = Self.rgb(from: visual.resolve(.palette256(232), defaultColor: visual.foreground))
        #expect(abs(gray.red - 8.0 / 255.0) < 0.01)
        #expect(abs(gray.red - gray.blue) < 0.001)
    }

    @Test func quotaWidgetViewRendersLiveOfflineAndEmptySnapshotsWithoutCrash() {
        let live = SubscriptionQuotaSnapshot.sample(hostOnline: true)
        let offline = SubscriptionQuotaSnapshot.sample(hostOnline: false)
        for snapshot in [live, offline, nil] {
            for layout in [SubscriptionQuotaWidgetView.Layout.small, .medium] {
                let host = UIHostingController(rootView: SubscriptionQuotaWidgetView(snapshot: snapshot, layout: layout))
                host.view.frame = CGRect(x: 0, y: 0, width: layout == .small ? 170 : 356, height: 170)
                host.view.layoutIfNeeded()
                #expect(host.view.bounds.width > 0)
            }
        }
    }

    private static func rgb(from color: UIColor) -> RGBColor {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        color.getRed(&r, green: &g, blue: &b, alpha: &a)
        return RGBColor(red: Double(r), green: Double(g), blue: Double(b))
    }

    private static func composite(_ overlay: UIColor, over background: RGBColor) -> RGBColor {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        overlay.getRed(&r, green: &g, blue: &b, alpha: &a)
        let alpha = Double(a)
        return RGBColor(
            red: Double(r) * alpha + background.red * (1 - alpha),
            green: Double(g) * alpha + background.green * (1 - alpha),
            blue: Double(b) * alpha + background.blue * (1 - alpha)
        )
    }
}
