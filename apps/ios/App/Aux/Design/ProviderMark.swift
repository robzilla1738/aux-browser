import AuxRemote
import SwiftUI

/// A monochrome 24-unit provider symbol, drawn in the current Space’s foreground color.
struct ProviderMark: View {
    var provider: String
    var size: CGFloat

    init(provider: String, size: CGFloat = 16) {
        self.provider = provider
        self.size = size
    }

    var body: some View {
        ZStack {
            ForEach(Array(ProviderGlyph.glyph(for: provider).layers.enumerated()), id: \.offset) { _, layer in
                GridShape(path: layer.path)
                    .fill(.foreground, style: FillStyle(eoFill: layer.evenOdd))
                    .opacity(layer.opacity)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    /// A path on the 24-unit grid, scaled to fit and centered.
    private struct GridShape: Shape {
        var path: Path

        func path(in rect: CGRect) -> Path {
            let side = min(rect.width, rect.height)
            let scale = side / ProviderGlyph.grid
            return path.applying(CGAffineTransform(translationX: rect.midX - side / 2, y: rect.midY - side / 2).scaledBy(x: scale, y: scale))
        }
    }
}

struct ProviderGlyph: Sendable {
    struct Layer: Sendable {
        var path: Path
        var opacity: Double
        var evenOdd: Bool
    }

    static let grid: CGFloat = 24

    let key: String
    let layers: [Layer]

    /// The glyph key for a provider id: desktop's ids, the Remote Control agent CLIs, raw provider
    /// names and the glyph keys themselves. Anything else is the custom API mark.
    static func key(for provider: String) -> String {
        if RemoteProviders.isNamedCodex(provider) { return "openai" }
        var id = provider.lowercased()
        // A saved local server is `<preset>-<uuid>` and a MiMo plan `xiaomi-token-plan-<region>`: each takes its maker's mark.
        if let maker = ["ollama", "lm-studio"].first(where: { id.hasPrefix("\($0)-") }) { id = maker }
        if id.hasPrefix("xiaomi-token-plan") { id = "xiaomi" }
        if let key = providers[id] { return key }
        return all[id] == nil ? "api" : id
    }

    static func glyph(for provider: String) -> ProviderGlyph {
        all[key(for: provider)] ?? all["api"]!
    }

    static let all: [String: ProviderGlyph] = Dictionary(uniqueKeysWithValues: sources.map { key, paths in
        (key, ProviderGlyph(key: key, layers: paths.map { source in
            var path = SVGPath.parse(source.d)
            if let transform = source.transform { path = path.applying(SVGPath.transform(transform)) }
            return Layer(path: path, opacity: source.opacity, evenOdd: source.evenOdd)
        }))
    })

    /// Every glyph, in desktop's order.
    static let keys: [String] = sources.map(\.key)

    static let providers: [String: String] = [
        "openai": "openai",
        "openai-codex": "openai",
        // The Anthropic API wears Claude's mark, as on the desktop: its keys come from the Claude Console.
        "anthropic": "claude",
        "claude-code": "claude",
        "cursor-cli": "cursor",
        "cursor-sdk": "cursor",
        "xai": "xai",
        "grok-cli": "grok",
        "xai-grok-oauth": "grok",
        "opencode": "opencode",
        "opencode-go": "opencode",
        "opencode-cli": "opencode",
        "google": "google",
        "gemini-cli": "gemini",
        "github-copilot": "copilot",
        "copilot-cli": "copilot",
        "vercel-ai-gateway": "vercel",
        "openrouter": "openrouter",
        "groq": "groq",
        "mistral": "mistral",
        "deepseek": "deepseek",
        "ollama": "ollama",
        "lm-studio": "lmstudio",
        "local-agent-cli": "terminal",
        "droid-cli": "factory",
        "fx-cli": "fx",
        "kiro-cli": "kiro",
        "antigravity-cli": "antigravity",
        "muse-cli": "meta",
        "meta-muse": "meta",
        "meta": "meta",
        "qwen-token-plan": "qwen",
        "antigravity": "antigravity",
        "goose": "goose",
        "custom-json": "api",
        "lmstudio": "lmstudio",
        "vercel": "vercel",
        "qwen": "qwen",
        "aigateway": "vercel",
        "gemini": "gemini",
        "moonshotai": "moonshot",
        "moonshot": "moonshot",
        "kimi-coding": "kimi",
        "kimi": "kimi",
        "zai": "zai",
        "minimax": "minimax",
        "cloudflare-ai-gateway": "cloudflare",
        "cloudflare": "cloudflare",
        "commandcode": "commandcode",
        "xiaomi": "mimo",
        "pi-cli": "pi",
        "pi": "pi",
        // The Mac also returns tool IDs for sessions started outside Aux.
        "codex": "openai",
        "droid": "factory",
        "muse": "meta",
        "t3": "t3",
        "t3-code": "t3",
    ]

    struct Source {
        var d: String
        var opacity: Double = 1
        var evenOdd = false
        var transform: String?
    }
}

#if DEBUG
/// Preview provider marks at two sizes.
struct ProviderMarkGallery: View {
    var body: some View {
        LazyVGrid(columns: Array(repeating: GridItem(.fixed(84), spacing: 8), count: 6), spacing: 14) {
            ForEach(ProviderGlyph.keys, id: \.self) { key in
                VStack(spacing: 6) {
                    ProviderMark(provider: key, size: 40)
                    HStack(spacing: 4) {
                        ProviderMark(provider: key, size: 16)
                        Text(key).font(.system(size: 10)).lineLimit(1)
                    }
                }
                .frame(width: 84, height: 72)
            }
        }
        .padding(16)
    }
}

#Preview {
    ProviderMarkGallery()
}
#endif
