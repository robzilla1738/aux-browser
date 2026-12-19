import Foundation

/// Mirrors the desktop Space theme tokens (`aux.theme.spaces`): a tint, up to three colors, grain and intensity, a
/// light/dark/auto mode, and for Aux's designed themes, the shades and accent each mode shows (`modes`). With two or
/// more colors the theme is an Aura: the first is the ground every surface and its text sit on,
/// and the rest are a light rising from the bottom edge (`aura`), as `ThemedBackground::PaintAura` paints it.
public struct SpaceTheme: Codable, Sendable, Hashable {
    public enum Mode: String, Codable, Sendable, CaseIterable {
        case auto, light, dark
    }

    /// The desktop's `effect` token: `flat` shows only the ground, whatever the colors.
    public enum Effect: String, Codable, Sendable {
        case flat, aura
    }

    /// Where an Aura's light rises and how far it reaches (desktop `aura` tokens, `aux_theme::Aura` defaults).
    public struct Aura: Codable, Sendable, Hashable {
        public enum Origin: String, Codable, Sendable {
            case leading, center, trailing
        }

        public var origin: Origin
        /// How far up the surface the light fades out.
        public var height: Double
        /// How far to each side it reaches, as a share of the width.
        public var spread: Double
        /// Its strength.
        public var glow: Double
        /// A faint rim of light along the top, as on lit glass.
        public var rim: Bool

        public init(origin: Origin = .leading, height: Double = 0.65, spread: Double = 0.6, glow: Double = 1, rim: Bool = true) {
            self.origin = origin
            self.height = height
            self.spread = spread
            self.glow = glow
            self.rim = rim
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            let standard = Aura()
            origin = (try? c.decodeIfPresent(Origin.self, forKey: .origin)) ?? standard.origin
            height = (try? c.decodeIfPresent(Double.self, forKey: .height)) ?? standard.height
            spread = (try? c.decodeIfPresent(Double.self, forKey: .spread)) ?? standard.spread
            glow = (try? c.decodeIfPresent(Double.self, forKey: .glow)) ?? standard.glow
            rim = (try? c.decodeIfPresent(Bool.self, forKey: .rim)) ?? standard.rim
        }
    }

    /// What a designed theme shows in one mode: its shade, or a gradient of them, and its accent.
    public struct Rendering: Codable, Sendable, Hashable {
        public var colors: [RGBColor]
        public var accent: RGBColor

        public init(colors: [RGBColor], accent: RGBColor) {
            self.colors = colors
            self.accent = accent
        }
    }

    public struct Modes: Codable, Sendable, Hashable {
        public var light: Rendering
        public var dark: Rendering

        public init(light: Rendering, dark: Rendering) {
            self.light = light
            self.dark = dark
        }
    }

    public var tint: RGBColor
    public var colors: [RGBColor]
    public var grain: Double
    public var tintStrength: Double
    public var mode: Mode
    /// Present only on a designed theme. Editing its colors makes it a custom theme, so drop this then.
    public var modes: Modes?
    /// How an Aura's light rises; absent means the desktop's defaults.
    public var aura: Aura?
    public var effect: Effect?

    public init(tint: RGBColor, colors: [RGBColor] = [], grain: Double = 0, tintStrength: Double = 1, mode: Mode = .auto, modes: Modes? = nil,
                aura: Aura? = nil, effect: Effect? = nil) {
        self.tint = tint
        self.colors = colors
        self.grain = grain
        self.tintStrength = tintStrength
        self.mode = mode
        self.modes = modes
        self.aura = aura
        self.effect = effect
    }

    /// The theme's own colors, as its picker swatch shows them.
    public var swatch: [RGBColor] {
        colors.isEmpty ? [tint] : colors
    }

    /// The colors this mode lays over the base: a designed theme's own, else the swatch.
    public func stops(isDark: Bool) -> [RGBColor] {
        guard let modes else { return swatch }
        return (isDark ? modes.dark : modes.light).colors
    }

    public func accent(isDark: Bool) -> RGBColor? {
        modes.map { isDark ? $0.dark.accent : $0.light.accent }
    }

    /// Aux's own accent is ink, not a color, so nothing in a default window turns blue.
    public static func inkAccent(isDark: Bool) -> RGBColor {
        isDark ? "#E8E8EC" : "#2A2A2E"
    }

    /// A designed theme's accent; for any other theme, its first color when that is vivid and laid
    /// on strongly enough to read as the Space's hue, else ink, as desktop picks it. The color is
    /// deepened (light) or lifted (dark) only as far as it takes to hold 3:1 on the window shade.
    public func resolvedAccent(isDark: Bool) -> RGBColor {
        if let accent = accent(isDark: isDark) { return accent }
        let ink = Self.inkAccent(isDark: isDark)
        guard let first = swatch.first, first.saturation >= 0.25, tintStrength >= 0.1 else { return ink }
        let shade = windowShade(isDark: isDark)
        let toward: RGBColor = isDark ? .white : .black
        for step in stride(from: 0.0, through: 0.6, by: 0.05) {
            let candidate = first.mixed(with: toward, amount: step)
            if candidate.contrast(with: shade) >= 3 { return candidate }
        }
        return ink
    }

    /// Accent darkened only as far as needed to hold >= 3.5:1 against a white control thumb (such as an ON `Toggle`
    /// track) while staying distinct (>= 3:1) on dark cards. Light accents already meet this and return unchanged.
    public func controlTint(isDark: Bool) -> RGBColor {
        let accent = resolvedAccent(isDark: isDark)
        if accent.contrast(with: .white) >= 3.5 { return accent }
        for step in stride(from: 0.02, through: 1.0, by: 0.02) {
            let candidate = accent.mixed(with: .black, amount: step)
            if candidate.contrast(with: .white) >= 3.5 { return candidate }
        }
        return RGBColor("#76767A")
    }

    /// Text is near white in dark mode and near black in light mode.
    public func ink(isDark: Bool) -> RGBColor {
        isDark ? RGBColor("#FAFAFA") : RGBColor("#171717")
    }

    /// What the tint is laid over. A designed theme fades into Aux's neutral; older
    /// themes keep the base they were saved against, so they look as they did.
    public func base(isDark: Bool) -> RGBColor {
        if modes != nil { return isDark ? Self.neutralDark : Self.neutralLight }
        return isDark ? RGBColor("#171717") : RGBColor("#FFFFFF")
    }

    public static let neutralLight: RGBColor = "#F4F4F5"
    public static let neutralDark: RGBColor = "#19191B"

    /// A color laid over the mode's base at the chosen intensity, eased back only
    /// as far as needed to hold 7:1 against the ink.
    public func shade(of color: RGBColor, isDark: Bool) -> RGBColor {
        let base = base(isDark: isDark)
        let ink = ink(isDark: isDark)
        var strength = min(max(tintStrength, 0), 1)
        var candidate = base.mixed(with: color, amount: strength)
        while candidate.contrast(with: ink) < 7, strength > 0 {
            strength -= 0.02
            candidate = base.mixed(with: color, amount: max(strength, 0))
        }
        return candidate
    }

    /// Each stop as the window shows it.
    public func shades(isDark: Bool) -> [RGBColor] {
        stops(isDark: isDark).map { shade(of: $0, isDark: isDark) }
    }

    /// The one shade C every surface and its text sit on: the ground, the first color (desktop `WindowShades`).
    public func windowShade(isDark: Bool) -> RGBColor {
        shade(of: stops(isDark: isDark).first ?? tint, isDark: isDark)
    }

    /// Whether this mode is lit: two or more colors, unless the theme is set flat.
    public func isLit(isDark: Bool) -> Bool {
        effect != .flat && stops(isDark: isDark).count > 1
    }

    /// An Aura's light in this mode, the halo then the core, each laid over the ground at the theme's intensity and
    /// eased toward it only as far as text over the light still reads at 4.5:1 (desktop `GlowTint`). Empty when flat.
    public func light(isDark: Bool) -> [RGBColor] {
        guard isLit(isDark: isDark) else { return [] }
        let ground = windowShade(isDark: isDark), ink = ink(isDark: isDark)
        let strength = min(max(tintStrength, 0), 1)
        return stops(isDark: isDark).dropFirst().map { stop in
            let glow = ground.mixed(with: stop, amount: strength)
            for alpha in stride(from: 1.0, to: 0, by: -0.03) {
                let candidate = ground.mixed(with: glow, amount: alpha)
                if candidate.contrast(with: ink) >= 4.5 { return candidate }
            }
            return ground
        }
    }

    /// Desktop steps surfaces from C toward the ink: cards 6%, muted 9%, hover 12%, borders 16%.
    /// Raised surfaces lift toward the light in both modes, so a light card is C 55% toward white.
    public enum Step: Double, Sendable {
        case card = 0.06, muted = 0.09, hover = 0.12, border = 0.16
    }

    public func surface(_ step: Step, isDark: Bool) -> RGBColor {
        Self.surface(step, of: windowShade(isDark: isDark), isDark: isDark)
    }

    public static func surface(_ step: Step, of shade: RGBColor, isDark: Bool) -> RGBColor {
        if step == .card, !isDark { return shade.mixed(with: .white, amount: 0.55) }
        return shade.mixed(with: isDark ? RGBColor("#FAFAFA") : RGBColor("#171717"), amount: step.rawValue)
    }

    public func resolvedIsDark(systemIsDark: Bool) -> Bool {
        switch mode {
        case .auto: systemIsDark
        case .light: false
        case .dark: true
        }
    }

    /// Same colors, ignoring mode, intensity and grain, which the picker keeps when you change themes.
    public func hasSameColors(as other: SpaceTheme) -> Bool {
        tint == other.tint && swatch == other.swatch && modes == other.modes
    }

    /// How the light rises on the phone: the theme's own, or from the middle of the bottom edge when it names none
    /// (centered by default on mobile, with an option to align to one side).
    public var shownAura: Aura {
        aura ?? Aura(origin: .center)
    }

    /// The desktop's limits for the light (`kAuraMinHeight`, `kAuraMinSpread`; strength from none to full).
    public static let auraHeights: ClosedRange<Double> = 0.15...1
    public static let auraSpreads: ClosedRange<Double> = 0.2...1
}

public struct ThemePreset: Identifiable, Sendable, Hashable {
    public var id: String { name }
    public let name: String
    public let theme: SpaceTheme
}

extension ThemePreset {
    /// The desktop Aura presets match `aux_theme_presets.cc`. The default, then eight glow-lit themes, cool
    /// to warm. Each mode is a ground, a halo and a core: grounds hold text at 7:1 and the accent at 4.5:1, and the light
    /// is eased to 4.5:1.
    public static let all: [ThemePreset] = [
        // The default Aura (`DefaultTokens`): near-black, a blue light from the center, a rim, fine grain, ink accent.
        ThemePreset(name: "Default", theme: SpaceTheme(
            tint: "#0C0C0C", colors: ["#0C0C0C", "#8BA8DE"], grain: 0.08,
            modes: .init(light: .init(colors: ["#F7F7F8", "#8BA8DE"], accent: "#2A2A2E"), dark: .init(colors: ["#0C0C0C", "#8BA8DE"], accent: "#E8E8EC")),
            aura: .init(origin: .center, height: 0.53, spread: 1, glow: 0.36, rim: true))),
        aura("Graphite", "#5B6270", light: ("#ECEDF0", "#C5C9D1", "#9AA1AD", "#4B5160"), dark: ("#16181C", "#3E434C", "#7C8492", "#AEB6C4")),
        aura("Orchid", "#FF2D8A", light: ("#F4E1F0", "#EC9ACB", "#F2509F", "#A8215F"), dark: ("#1C0A17", "#8E2A6C", "#E0287C", "#FF7DB8")),
        aura("Tide", "#1F62FF", light: ("#E1EDFB", "#8CCBF5", "#4C86FF", "#1F55D6"), dark: ("#070E24", "#1C7DC0", "#2A5EF0", "#6FB2FF")),
        aura("Fern", "#16C23C", light: ("#E3F3DA", "#A7E089", "#4FCB62", "#1F7A33"), dark: ("#06170B", "#3F8F30", "#169E35", "#7FE08F")),
        aura("Ember", "#FF4A1C", light: ("#FCE6DC", "#F6A0B8", "#FF7A4A", "#B4401A"), dark: ("#1D0A06", "#A83A62", "#E04018", "#FF9A6E")),
        aura("Iris", "#5B2DFF", light: ("#E9E2FC", "#C29BFA", "#8A66FF", "#5B3BC4"), dark: ("#0E0826", "#6E40C8", "#5B2DFF", "#B9A2FF")),
        aura("Amber", "#FF9200", light: ("#FBF0D6", "#F7CF6E", "#FFAA2E", "#8F5A00"), dark: ("#1A1004", "#A8781E", "#D97A00", "#FFC260")),
        aura("Glacier", "#6CC4FF", light: ("#E5F2F9", "#BFE3F5", "#8CCDF4", "#1B6E9E"), dark: ("#081621", "#3E7FA6", "#4BA6DE", "#9AD8FF")),
    ]

    public static let standard = all[0]

    /// A preset as the desktop's picker writes it (`PresetTokens`): its swatch, each mode's ground, halo and core, and accent.
    private static func aura(_ name: String, _ swatch: RGBColor, light: (RGBColor, RGBColor, RGBColor, RGBColor), dark: (RGBColor, RGBColor, RGBColor, RGBColor)) -> ThemePreset {
        ThemePreset(name: name, theme: SpaceTheme(
            tint: swatch,
            modes: .init(light: .init(colors: [light.0, light.1, light.2], accent: light.3), dark: .init(colors: [dark.0, dark.1, dark.2], accent: dark.3))
        ))
    }

    public static func named(_ name: String) -> ThemePreset? {
        all.first { $0.name.caseInsensitiveCompare(name) == .orderedSame }
    }

    /// The preset a theme was made from, whatever mode, intensity and grain it was given since.
    public static func matching(_ theme: SpaceTheme) -> ThemePreset? {
        all.first { $0.theme.hasSameColors(as: theme) }
    }

    /// Phone Spaces saved with an earlier preset move to the Aura theme that replaced it, as the desktop's
    /// `UpgradeRetiredPreset` moves its own, keeping their mode and grain (the old Default, which had none, takes the new
    /// one's). Anything else keeps its own colors. Mac Spaces render as the Mac sends them.
    public static func upgraded(_ theme: SpaceTheme) -> SpaceTheme {
        let successor: String? = if let modes = theme.modes {
            retired.first { $0.modes == modes && $0.swatch == theme.swatch }?.successor
        } else {
            legacy[theme.swatch.map(\.hex)]
        }
        guard let successor, var upgraded = named(successor)?.theme else { return theme }
        upgraded.mode = theme.mode
        if theme.grain > 0 || successor != standard.name { upgraded.grain = theme.grain }
        return upgraded
    }

    /// The designed presets the phone shipped until 2026-11-30, each with its Aura successor.
    private static let retired: [(swatch: [RGBColor], modes: SpaceTheme.Modes, successor: String)] = [
        (["#8E8E93"], designed(light: (["#F4F4F5"], "#2A2A2E"), dark: (["#19191B"], "#E8E8EC")), "Default"),
        (["#8E8E93"], designed(light: (["#F4F4F5"], "#0863CF"), dark: (["#19191B"], "#6DA8F7")), "Default"),
        (["#5B6270"], designed(light: (["#E8E9EC"], "#4B5160"), dark: (["#22252B"], "#AEB6C4")), "Graphite"),
        (["#1F7AE0", "#2BC0B4"], designed(light: (["#CFE4F7", "#CDEDEA"], "#125FA8"), dark: (["#10263F", "#0C2F35"], "#6DABDD")), "Tide"),
        (["#2FD69A", "#5B8DEF"], designed(light: (["#CFEFE1", "#D6E0F8"], "#00695A"), dark: (["#0C2B26", "#172145"], "#6EF2B8")), "Glacier"),
        (["#5E8F5A"], designed(light: (["#E2ECD8"], "#366E2A"), dark: (["#1A2719"], "#9DC2A0")), "Fern"),
        (["#C9A27E"], designed(light: (["#F2E9D4"], "#8C530D"), dark: (["#272117"], "#E8A860")), "Amber"),
        (["#FF7A59", "#F5B748"], designed(light: (["#FBDDCF", "#FAEBC4"], "#9C4220"), dark: (["#351A18", "#2F2312"], "#F0955C")), "Ember"),
        (["#E07A9E"], designed(light: (["#F8E1E8"], "#A1335B"), dark: (["#2C1822"], "#F27FA5")), "Orchid"),
        (["#6E56CF", "#B48EF0"], designed(light: (["#E6E0F6"], "#6A4BB0"), dark: (["#1F1933"], "#C9A1F0")), "Iris"),
    ]

    private static func designed(light: ([RGBColor], RGBColor), dark: ([RGBColor], RGBColor)) -> SpaceTheme.Modes {
        .init(light: .init(colors: light.0, accent: light.1), dark: .init(colors: dark.0, accent: dark.1))
    }

    /// The gradient presets from before designed themes, by their colors.
    private static let legacy: [[String]: String] = [
        ["#3A3A40", "#26262B", "#1B1B1F"]: "Graphite",
        ["#1D5FA8", "#0B3B66", "#127A8C"]: "Tide",
        ["#5B4BDB", "#3A2F8F", "#8B5CF6"]: "Iris",
        ["#0F766E", "#1E40AF", "#7C3AED"]: "Glacier",
        ["#C2410C", "#BE185D", "#5B21B6"]: "Ember",
        ["#E11D48", "#9D174D"]: "Orchid",
        ["#A16207", "#78350F"]: "Amber",
        ["#3F6212", "#14532D"]: "Fern",
        ["#B91C1C", "#7C2D12"]: "Ember",
        ["#BAE6FD", "#E0F2FE", "#C7D2FE"]: "Tide",
    ]
}

extension RGBColor: ExpressibleByStringLiteral {
    public init(stringLiteral value: String) {
        guard let color = RGBColor(hex: value) else { preconditionFailure("Invalid hex color \(value)") }
        self = color
    }
}

extension SpaceTheme {
    /// What private browsing wears in place of the Space's theme: always dark, on a cool slate ground with a low dusk
    /// light from the middle and a soft lavender accent, so it reads as private at a glance and stays calm. Its light
    /// mode is there for what follows a page's own lightness.
    public static let privateBrowsing = SpaceTheme(
        tint: "#7C77B0", colors: ["#111116", "#3B3858", "#7C77B0"], grain: 0.08, mode: .dark,
        modes: .init(light: .init(colors: ["#ECEBF3", "#C9C6E2", "#8F89C2"], accent: "#4A4470"),
                     dark: .init(colors: ["#111116", "#3B3858", "#7C77B0"], accent: "#C9C5EA")),
        aura: .init(origin: .center, height: 0.45, spread: 0.9, glow: 0.3, rim: true))
}
