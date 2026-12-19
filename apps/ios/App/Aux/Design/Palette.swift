import AuxCore
import SwiftUI

extension Color {
    init(_ rgb: RGBColor, opacity: Double = 1) {
        self.init(.sRGB, red: rgb.red, green: rgb.green, blue: rgb.blue, opacity: opacity)
    }
}

/// Every color a screen needs, derived from the active Space's theme the same way
/// desktop does: one shade C, stepped toward the ink for surfaces and lines.
struct AuxPalette: Equatable {
    var isDark: Bool
    var base: RGBColor
    var accent: RGBColor
    /// Switch/control track tint holding >= 3.5:1 against white thumbs (e.g. Toggle ON track in Dark Default).
    var controlTint: RGBColor
    /// The theme's own vivid colors, for marks that wear the Space's hue rather than its shade.
    var swatch: [RGBColor]
    var grain: Double
    /// An Aura theme's light in this mode, the halo then the core; empty for a flat Space.
    var light: [RGBColor]
    /// Where that light rises and how far it reaches.
    var aura: SpaceTheme.Aura

    var ink: Color { Color(isDark ? RGBColor("#FAFAFA") : RGBColor("#171717")) }
    /// Desktop's muted foreground. Tertiary is the faintest ink that still passes WCAG AA as small
    /// text on a tinted Space or a grouped row.
    var inkSecondary: Color { ink.opacity(isDark ? 0.64 : 0.68) }
    var inkTertiary: Color { ink.opacity(isDark ? 0.54 : 0.62) }
    /// Field placeholder text. The system placeholder gray measures under 2:1, and fields on glass
    /// sit lighter than the sheet in dark mode, so placeholders take secondary ink.
    func prompt(_ text: String) -> Text { Text(text).foregroundStyle(inkSecondary) }
    var background: Color { Color(base) }
    var card: Color { Color(SpaceTheme.surface(.card, of: base, isDark: isDark)) }
    var muted: Color { Color(base.mixed(with: inkRGB, amount: 0.09)) }
    var hover: Color { Color(base.mixed(with: inkRGB, amount: 0.12)) }
    var border: Color { ink.opacity(0.16) }
    var hairline: Color { ink.opacity(isDark ? 0.1 : 0.12) }
    var accentColor: Color { Color(accent) }
    var controlTintColor: Color { Color(controlTint) }
    /// Text and glyphs laid on an accent fill.
    var onAccent: Color { Color(accent.contrastingInk) }
    var colorScheme: ColorScheme { isDark ? .dark : .light }
    /// Set when the Space's mode is Auto: the window then follows the system rather than being forced.
    var followsSystem: Bool
    var preferredScheme: ColorScheme? { followsSystem ? nil : colorScheme }

    /// Adjust only hues that would lose text contrast after a tinted card or row is composited.
    func readable(_ color: RGBColor, on surface: RGBColor) -> RGBColor {
        guard color.contrast(with: surface) < 4.55 else { return color }
        let end = inkRGB.contrast(with: surface) >= 4.55 ? inkRGB : surface.contrastingInk
        var low = 0.0, high = 1.0
        for _ in 0..<12 {
            let middle = (low + high) / 2
            if color.mixed(with: end, amount: middle).contrast(with: surface) >= 4.55 { high = middle }
            else { low = middle }
        }
        return color.mixed(with: end, amount: high)
    }

    var inkRGB: RGBColor { isDark ? RGBColor("#FAFAFA") : RGBColor("#171717") }
    /// Both modes' accents, so chrome flipped over a web page keeps one that reads there.
    private var lightAccent: RGBColor
    private var darkAccent: RGBColor
    private var lightControlTint: RGBColor
    private var darkControlTint: RGBColor
    private var lightBase: RGBColor
    private var darkBase: RGBColor
    private var lightGlow: [RGBColor]
    private var darkGlow: [RGBColor]

    init(theme: SpaceTheme, systemIsDark: Bool = true) {
        let dark = theme.resolvedIsDark(systemIsDark: systemIsDark)
        isDark = dark
        lightBase = theme.windowShade(isDark: false)
        darkBase = theme.windowShade(isDark: true)
        base = dark ? darkBase : lightBase
        lightAccent = theme.resolvedAccent(isDark: false)
        darkAccent = theme.resolvedAccent(isDark: true)
        accent = dark ? darkAccent : lightAccent
        lightControlTint = theme.controlTint(isDark: false)
        darkControlTint = theme.controlTint(isDark: true)
        controlTint = dark ? darkControlTint : lightControlTint
        swatch = theme.swatch
        grain = theme.grain
        lightGlow = theme.light(isDark: false)
        darkGlow = theme.light(isDark: true)
        light = dark ? darkGlow : lightGlow
        aura = theme.shownAura
        followsSystem = theme.mode == .auto
    }

    /// The same Space, with ink flipped to read over a light or dark web page.
    func over(lightPage: Bool?) -> AuxPalette {
        guard let lightPage else { return self }
        var copy = self
        copy.isDark = !lightPage
        copy.base = lightPage ? lightBase : darkBase
        copy.accent = lightPage ? lightAccent : darkAccent
        copy.controlTint = lightPage ? lightControlTint : darkControlTint
        copy.light = lightPage ? lightGlow : darkGlow
        copy.followsSystem = false
        return copy
    }

    static let aux = AuxPalette(theme: ThemePreset.standard.theme)
    static let privateBrowsing = AuxPalette(theme: .privateBrowsing)
}

private struct PaletteKey: EnvironmentKey {
    static let defaultValue = AuxPalette.aux
}

extension EnvironmentValues {
    var palette: AuxPalette {
        get { self[PaletteKey.self] }
        set { self[PaletteKey.self] = newValue }
    }
}

enum Brand {
    /// Unread stays sky in every Space, so it reads as news rather than as the theme.
    static func unread(isDark: Bool) -> Color { Color(isDark ? RGBColor("#38B6F6") : RGBColor("#0369A1")) }
    static let night = Color(RGBColor("#171717"))
    static let paper = Color(RGBColor("#FAFAFA"))
    static let amber = Color(RGBColor("#F59E0B"))
    static let danger = Color(RGBColor("#EF3939"))
    /// Amber and red for words rather than dots, stepped darker on light Spaces to pass WCAG AA.
    static func warningText(isDark: Bool) -> Color { Color(isDark ? RGBColor("#FBBF24") : RGBColor("#92400E")) }
    static func dangerText(isDark: Bool) -> Color { Color(isDark ? RGBColor("#FCA5A5") : RGBColor("#991B1B")) }
}
