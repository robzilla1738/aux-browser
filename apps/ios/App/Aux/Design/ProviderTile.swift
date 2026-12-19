import SwiftUI

/// A provider's mark on its brand tile, as the desktop draws it (apps/agent-extension/src/kit/ProviderLogo.tsx and
/// kit.css `.aux-tile`): a rounded rectangle 1.3 times as wide as it is tall, in the brand's own color with a soft
/// glass sheen and hairline edges. The brand colors are the same in light and dark; only the outer hairline changes.
/// A provider without a brand gets a quiet tile in the ink around it.
struct ProviderTile: View {
    var provider: String
    /// The tile's height; its width follows.
    var size: CGFloat = 20

    @Environment(\.palette) private var palette

    var body: some View {
        let brand = Self.brand(for: ProviderGlyph.key(for: provider))
        let glyph = (size * brand.scale * (size < 24 ? 1.1 : 1)).rounded()
        GlossTile(fill: brand.fill, size: size) {
            ProviderMark(provider: provider, size: glyph)
                .foregroundStyle(brand.fill == nil ? palette.ink.opacity(0.72) : brand.glyph)
        }
    }

    struct Brand {
        var fill: AnyShapeStyle?
        var glyph: Color = .white
        var scale: CGFloat = 0.6
    }

    private static func solid(_ hex: String, glyph: String = "#FFFFFF", scale: CGFloat = 0.6) -> Brand {
        Brand(fill: AnyShapeStyle(Color(hex: hex)), glyph: Color(hex: glyph), scale: scale)
    }

    /// The desktop's table, keyed by glyph. Marks the desktop draws in color take their brand's main color here.
    static func brand(for key: String) -> Brand {
        switch key {
        case "openai": solid("#FFFFFF", glyph: "#000000")
        case "anthropic", "claude": solid("#D97757")
        case "meta": solid("#0064E0", scale: 0.66)
        case "opencode": solid("#131010", scale: 0.56)
        case "cursor": solid("#000000", glyph: "#F2F2F2")
        case "grok", "goose": solid("#000000")
        case "xai": solid("#000000", scale: 0.54)
        case "fx": solid("#000000")
        case "factory": solid("#000000", scale: 0.62)
        case "vercel": solid("#000000", scale: 0.52)
        case "gemini", "antigravity": solid("#FFFFFF", glyph: "#3186FF")
        case "google": solid("#FFFFFF", glyph: "#4285F4", scale: 0.56)
        case "qwen": solid("#FFFFFF", glyph: "#615CED")
        case "copilot": solid("#0D1117")
        case "kiro": solid("#9046FF")
        case "openrouter": solid("#03080A", glyph: "#C8FF00")
        case "deepseek": solid("#4D6BFE", scale: 0.66)
        case "mistral": solid("#000000", glyph: "#FA520F", scale: 0.56)
        case "groq": solid("#F43E01")
        case "ollama": solid("#FFFFFF", glyph: "#000000", scale: 0.66)
        case "pi": solid("#111111", glyph: "#F6F6F6", scale: 0.52)
        case "t3": solid("#000000", scale: 0.62)
        case "cloudflare": solid("#FFFFFF", glyph: "#F38020", scale: 0.7)
        case "minimax": solid("#FFFFFF", glyph: "#E73562")
        case "moonshot", "kimi": solid("#000000")
        case "zai": solid("#000000", scale: 0.52)
        case "commandcode": solid("#000000", scale: 0.5)
        case "mimo": solid("#FF6900", scale: 0.84)
        case "lmstudio": Brand(fill: AnyShapeStyle(LinearGradient(colors: [Color(hex: "#6B74ED"), Color(hex: "#5018C0")], startPoint: .topLeading, endPoint: .bottomTrailing)))
        default: Brand(fill: nil, scale: 0.6)
        }
    }
}

/// The brand tile's chrome: a rounded rectangle 1.3 times as wide as it is tall, with a soft glass sheen and hairline
/// edges. Without a fill it's a quiet tile in the ink around it. Provider marks and the More cards both draw on it.
struct GlossTile<Mark: View>: View {
    var fill: AnyShapeStyle?
    /// The tile's height; its width follows.
    var size: CGFloat
    @ViewBuilder var mark: Mark

    @Environment(\.palette) private var palette

    var body: some View {
        let width = size + (size * 0.3 / 2).rounded() * 2
        let shape = RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
        ZStack {
            if let fill {
                shape.fill(fill)
                shape.fill(LinearGradient(stops: [
                    .init(color: .white.opacity(0.18), location: 0),
                    .init(color: .white.opacity(0.06), location: 0.3),
                    .init(color: .clear, location: 0.55),
                    .init(color: .clear, location: 0.75),
                    .init(color: .black.opacity(0.08), location: 1),
                ], startPoint: .top, endPoint: .bottom))
                mark
                shape.strokeBorder(LinearGradient(colors: [.white.opacity(0.26), .white.opacity(0.1)], startPoint: .top, endPoint: .center), lineWidth: 0.5)
            } else {
                shape.fill(palette.ink.opacity(0.08))
                mark
            }
        }
        .frame(width: width, height: size)
        .overlay(shape.inset(by: -0.5).stroke(.black.opacity(palette.isDark ? 0.4 : 0.1), lineWidth: 0.5))
        .shadow(color: fill == nil ? .clear : .black.opacity(0.18), radius: 1, y: 1)
        .accessibilityHidden(true)
    }
}

private extension Color {
    init(hex: String) {
        let value = UInt64(hex.dropFirst(), radix: 16) ?? 0
        self.init(red: Double((value >> 16) & 0xFF) / 255, green: Double((value >> 8) & 0xFF) / 255, blue: Double(value & 0xFF) / 255)
    }
}
