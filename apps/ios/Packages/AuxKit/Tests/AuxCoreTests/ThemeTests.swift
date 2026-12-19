import Foundation
import Testing
@testable import AuxCore

@Test func hexRoundTrips() {
    #expect(RGBColor(hex: "#38BDF8")?.hex == "#38BDF8")
}

@Test(arguments: [false, true])
func designedThemesRead(isDark: Bool) {
    for preset in ThemePreset.all {
        let theme = preset.theme
        let ink = theme.ink(isDark: isDark)
        let ground = theme.windowShade(isDark: isDark)
        #expect(ground.contrast(with: ink) >= 7, "\(preset.name) ground")
        #expect(theme.isLit(isDark: isDark), "\(preset.name) is an Aura")
        for light in theme.light(isDark: isDark) {
            #expect(light.contrast(with: ink) >= 4.5, "\(preset.name) light")
        }
        guard let accent = theme.accent(isDark: isDark) else {
            Issue.record("\(preset.name) has no accent")
            continue
        }
        #expect(accent.contrast(with: ground) >= 4.5, "\(preset.name) accent")
    }
}

@Test func auraGroundsAreDesktops() {
    let tide = ThemePreset.named("Tide")!.theme
    #expect(tide.windowShade(isDark: true).hex == "#070E24")
    #expect(tide.windowShade(isDark: false).hex == "#E1EDFB")
    #expect(tide.light(isDark: true).count == 2)
    let standard = ThemePreset.standard.theme
    #expect(standard.windowShade(isDark: true).hex == "#0C0C0C")
    #expect(standard.windowShade(isDark: false).hex == "#F7F7F8")
    #expect(standard.grain == 0.08)
    #expect(standard.aura == .init(origin: .center, height: 0.53, spread: 1, glow: 0.36, rim: true))
}

@Test func desktopAuraTokensDecode() throws {
    let json = ##"{"tint":"#1F62FF","colors":[],"grain":0,"tintStrength":1,"mode":"dark","effect":"flat","aura":{"origin":"trailing","glow":0.5},"modes":{"for":"#1F62FF","light":{"colors":["#E1EDFB","#8CCBF5","#4C86FF"],"accent":"#1F55D6"},"dark":{"colors":["#070E24","#1C7DC0","#2A5EF0"],"accent":"#6FB2FF"}}}"##
    var theme = try JSONDecoder().decode(SpaceTheme.self, from: Data(json.utf8))
    #expect(theme.aura == .init(origin: .trailing, glow: 0.5))
    #expect(!theme.isLit(isDark: true), "a flat theme shows its ground alone")
    #expect(theme.light(isDark: true).isEmpty)
    theme.effect = nil
    #expect(theme.isLit(isDark: true))
    #expect(ThemePreset.matching(theme)?.name == "Tide", "where the light rises is the person's, on any preset")
}

@Test func thePhoneCentersALightThatNamesNoSide() {
    #expect(ThemePreset.named("Tide")!.theme.shownAura.origin == .center)
    #expect(ThemePreset.standard.theme.shownAura.origin == .center)
    var theme = ThemePreset.named("Fern")!.theme
    theme.aura = .init(origin: .trailing)
    #expect(theme.shownAura.origin == .trailing)
}

@Test func earlierPresetsUpgradeKeepingMode() throws {
    let old = SpaceTheme(tint: "#1D5FA8", colors: ["#1D5FA8", "#0B3B66", "#127A8C"], grain: 0.35, tintStrength: 0.85, mode: .dark)
    let upgraded = ThemePreset.upgraded(old)
    #expect(ThemePreset.matching(upgraded)?.name == "Tide")
    #expect(upgraded.mode == .dark)
    #expect(upgraded.grain == 0.35)
    let custom = SpaceTheme(tint: "#123456", mode: .light)
    #expect(ThemePreset.upgraded(custom) == custom)
}

@Test func designedPresetsMoveToTheirAuraSuccessors() {
    let ocean = SpaceTheme(tint: "#1F7AE0", colors: ["#1F7AE0", "#2BC0B4"], mode: .light,
                           modes: .init(light: .init(colors: ["#CFE4F7", "#CDEDEA"], accent: "#125FA8"), dark: .init(colors: ["#10263F", "#0C2F35"], accent: "#6DABDD")))
    #expect(ThemePreset.matching(ThemePreset.upgraded(ocean))?.name == "Tide")
    let rose = SpaceTheme(tint: "#E07A9E", modes: .init(light: .init(colors: ["#F8E1E8"], accent: "#A1335B"), dark: .init(colors: ["#2C1822"], accent: "#F27FA5")))
    #expect(ThemePreset.matching(ThemePreset.upgraded(rose))?.name == "Orchid")
    let current = ThemePreset.named("Ember")!.theme
    #expect(ThemePreset.upgraded(current) == current)
}

@Test func defaultAccentIsInk() {
    let theme = ThemePreset.standard.theme
    #expect(theme.resolvedAccent(isDark: false) == SpaceTheme.inkAccent(isDark: false))
    #expect(theme.resolvedAccent(isDark: true) == SpaceTheme.inkAccent(isDark: true))
    #expect(SpaceTheme.inkAccent(isDark: false).contrastingInk == .white)
    #expect(SpaceTheme.inkAccent(isDark: true).contrastingInk.hex == "#171717")
}

@Test func retiredDefaultsBecomeTheOwnersAura() {
    for accent in [("#2A2A2E", "#E8E8EC"), ("#0863CF", "#6DA8F7")] {
        let retired = SpaceTheme.Modes(light: .init(colors: ["#F4F4F5"], accent: RGBColor(hex: accent.0)!), dark: .init(colors: ["#19191B"], accent: RGBColor(hex: accent.1)!))
        let kept = ThemePreset.upgraded(SpaceTheme(tint: "#8E8E93", grain: 0.2, mode: .light, modes: retired))
        #expect(kept.modes == ThemePreset.standard.theme.modes)
        #expect(kept.mode == .light)
        #expect(kept.grain == 0.2, "a grain the person chose stays")
        #expect(ThemePreset.upgraded(SpaceTheme(tint: "#8E8E93", modes: retired)).grain == 0.08, "none chosen takes the default's")
    }
}

@Test(arguments: [false, true])
func customAccentsFallBackToInk(isDark: Bool) {
    let gray = SpaceTheme(tint: "#6B6B70")
    #expect(gray.resolvedAccent(isDark: isDark) == SpaceTheme.inkAccent(isDark: isDark))
    let faint = SpaceTheme(tint: "#E0572B", tintStrength: 0.05)
    #expect(faint.resolvedAccent(isDark: isDark) == SpaceTheme.inkAccent(isDark: isDark))
    let vivid = SpaceTheme(tint: "#E0572B")
    let accent = vivid.resolvedAccent(isDark: isDark)
    #expect(accent != SpaceTheme.inkAccent(isDark: isDark))
    #expect(accent.contrast(with: vivid.windowShade(isDark: isDark)) >= 3)
}

@Test func lightCardsLiftTowardWhite() {
    for preset in ThemePreset.all {
        let theme = preset.theme
        let shade = theme.windowShade(isDark: false)
        let card = theme.surface(.card, isDark: false)
        #expect(card == shade.mixed(with: .white, amount: 0.55), "\(preset.name)")
        #expect(card.luminance > shade.luminance, "\(preset.name)")
        #expect(card.contrast(with: theme.ink(isDark: false)) >= 7, "\(preset.name)")
        let darkShade = theme.windowShade(isDark: true)
        #expect(theme.surface(.card, isDark: true).luminance > darkShade.luminance, "\(preset.name)")
    }
}

@Test func olderTokensDecodeWithoutModes() throws {
    let json = ##"{"tint":"#282A36","colors":[],"grain":0.2,"tintStrength":1,"mode":"dark"}"##
    let theme = try JSONDecoder().decode(SpaceTheme.self, from: Data(json.utf8))
    #expect(theme.modes == nil)
    #expect(theme.windowShade(isDark: true).hex == "#282A36")
}

@Test func omniboxParsesHostsAndSearches() {
    #expect(OmniboxInput.navigableURL("github.com")?.absoluteString == "https://github.com")
    #expect(OmniboxInput.navigableURL("what is aux") == nil)
    #expect(OmniboxInput.navigableURL("localhost:3000/x")?.absoluteString == "https://localhost:3000/x")
    #expect(OmniboxInput.navigableURL("example.com?a=1")?.absoluteString == "https://example.com?a=1")
    #expect(OmniboxInput.navigableURL("example.com#top")?.absoluteString == "https://example.com#top")
    #expect(OmniboxInput.navigableURL("example.com?a=1#top")?.absoluteString == "https://example.com?a=1#top")
    #expect(OmniboxInput.navigableURL("Localhost:3000")?.absoluteString == "https://Localhost:3000")
    #expect(OmniboxInput.navigableURL("LOCALHOST")?.absoluteString == "https://LOCALHOST")
    #expect(OmniboxInput.navigableURL("example.xn--p1ai")?.absoluteString == "https://example.xn--p1ai")
    #expect(OmniboxInput.navigableURL("example.XN--80ASEHDB/path?q=1")?.absoluteString == "https://example.xn--80asehdb/path?q=1")
    #expect(OmniboxInput.navigableURL("example.xn--") == nil)
    #expect(OmniboxInput.navigableURL("[::1]:3000")?.absoluteString == "https://[::1]:3000")
    #expect(OmniboxInput.navigableURL("[2001:db8::1]")?.absoluteString == "https://[2001:db8::1]")
    #expect(OmniboxInput.navigableURL("[2001:db8::1]:8080/api?x=1#y")?.absoluteString == "https://[2001:db8::1]:8080/api?x=1#y")
    #expect(OmniboxInput.navigableURL("[not-ipv6]:3000") == nil)
    #expect(OmniboxInput.navigableURL("example.com:abc") == nil)
    #expect(OmniboxInput.navigableURL("foo..com") == nil)
    #expect(OmniboxInput.navigableURL("[::1]:3000", knownPages: [URL(string: "http://[::1]:3000/")!])?.absoluteString == "http://[::1]:3000")
}

@Test(arguments: [false, true])
func controlTintAndContrastingGlyphHoldContrastAcrossAllThemes(isDark: Bool) {
    let themes = ThemePreset.all.map { ($0.name, $0.theme) } + [("Private", SpaceTheme.privateBrowsing)]
    for (name, theme) in themes {
        let tint = theme.controlTint(isDark: isDark)
        let card = theme.surface(.card, isDark: isDark)
        #expect(tint.contrast(with: .white) >= 3.5, "\(name) dark:\(isDark) tint vs white thumb")
        #expect(tint.contrast(with: card) >= 3.0, "\(name) dark:\(isDark) tint vs card")
        if !isDark {
            #expect(tint == theme.resolvedAccent(isDark: false), "\(name) light tint keeps accent")
        }

        let accent = theme.resolvedAccent(isDark: isDark)
        let glyph = accent.contrastingGlyph
        #expect(accent.contrast(with: glyph) >= 3.0, "\(name) dark:\(isDark) glyph contrast")
        #expect(glyph == (isDark ? RGBColor("#171717") : .white), "\(name) dark:\(isDark) glyph polarity")
    }
    let darkDefaultTint = ThemePreset.standard.theme.controlTint(isDark: true)
    #expect(darkDefaultTint.saturation < 0.1, "Dark Default control tint stays neutral")
    #expect(RGBColor("#FFB340").contrastingGlyph == RGBColor("#171717"))
    #expect(RGBColor("#F08A00").contrastingGlyph == RGBColor("#171717"))
    #expect(RGBColor("#007AFF").contrastingGlyph == .white)
}

@Test func aTypedHostRetainsTheSchemeOfItsExactKnownPage() {
    let known = [URL(string: "http://intranet.test:8080/guide?topic=help")!, URL(string: "http://intranet.test/")!]
    #expect(OmniboxInput.navigableURL("intranet.test", knownPages: known)?.absoluteString == "http://intranet.test")
    #expect(OmniboxInput.navigableURL("intranet.test:8080/guide?topic=help#step", knownPages: known)?.absoluteString == "http://intranet.test:8080/guide?topic=help#step")
    #expect(OmniboxInput.navigableURL("https://intranet.test", knownPages: known)?.scheme == "https")
    #expect(OmniboxInput.navigableURL("intranet.test:8081/guide?topic=help", knownPages: known)?.scheme == "https")
    #expect(OmniboxInput.navigableURL("intranet.test:8080/guide?topic=setup", knownPages: known)?.scheme == "https")
    #expect(OmniboxInput.navigableURL("intranet.test/other", knownPages: known)?.scheme == "https")
}

@Test func aPreviouslyNamedAgentKeepsItsLookOnUpgrade() throws {
    let saved = Data(#"{"name":"Nova","look":"custom","avatarHash":"previous-avatar"}"#.utf8)
    let identity = try JSONDecoder().decode(AgentIdentity.self, from: saved)
    #expect(identity == AgentIdentity(look: .custom, avatarHash: "previous-avatar"))
    let fields = try JSONDecoder().decode([String: String].self, from: JSONEncoder().encode(identity))
    #expect(fields["name"] == nil)
}
