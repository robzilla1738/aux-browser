import SwiftUI
import Testing
@testable import Aux

@Test func everyProviderGlyphDrawsInsideItsGrid() {
    #expect(ProviderGlyph.keys.count == 34)
    let grid = CGRect(x: 0, y: 0, width: ProviderGlyph.grid, height: ProviderGlyph.grid)
    for key in ProviderGlyph.keys {
        let glyph = ProviderGlyph.glyph(for: key)
        #expect(glyph.key == key)
        #expect(!glyph.layers.isEmpty, "\(key)")
        var union = CGRect.null
        for layer in glyph.layers {
            let bounds = layer.path.boundingRect
            #expect(!layer.path.isEmpty, "\(key)")
            #expect(bounds.width > 0 && bounds.height > 0, "\(key)")
            union = union.union(bounds)
        }
        #expect(grid.insetBy(dx: -0.25, dy: -0.25).contains(union), "\(key) draws at \(union)")
        // A mark fills a good part of the grid; a parse that stops early leaves a sliver.
        #expect(max(union.width, union.height) > 12, "\(key) is only \(union)")
    }
}

@Test func providerIdsResolveToTheirMaker() {
    let expected = [
        "openai-codex": "openai", "claude-code": "claude", "cursor-cli": "cursor", "cursor-sdk": "cursor", "grok-cli": "grok",
        "opencode-cli": "opencode", "muse-cli": "meta", "droid-cli": "factory", "fx-cli": "fx",
        "kiro-cli": "kiro", "antigravity-cli": "antigravity", "copilot-cli": "copilot", "gemini-cli": "gemini",
        "local-agent-cli": "terminal",
        "openai": "openai", "anthropic": "claude", "google": "google", "xai": "xai", "openrouter": "openrouter",
        "groq": "groq", "mistral": "mistral", "deepseek": "deepseek", "ollama": "ollama", "lmstudio": "lmstudio",
        "vercel": "vercel", "qwen": "qwen", "goose": "goose",
        "openAI": "openai", "openRouter": "openrouter", "aiGateway": "vercel",
        "pi-cli": "pi", "moonshotai": "moonshot", "kimi-coding": "kimi", "zai": "zai", "minimax": "minimax",
        "cloudflare-ai-gateway": "cloudflare", "commandcode": "commandcode", "xiaomi": "mimo", "xiaomi-token-plan-cn": "mimo",
        "ollama-6f1c": "ollama", "lm-studio-2b7e": "lmstudio",
        // nativeSessions' tool ids.
        "claude": "claude", "codex": "openai", "t3": "t3", "opencode": "opencode", "cursor": "cursor", "grok": "grok",
        "droid": "factory", "pi": "pi", "muse": "meta", "gemini": "gemini", "copilot": "copilot", "kiro": "kiro",
        "antigravity": "antigravity",
    ]
    for (provider, key) in expected {
        #expect(ProviderGlyph.key(for: provider) == key, "\(provider)")
    }
    #expect(ProviderGlyph.key(for: "something-new") == "api")
    #expect(ProviderGlyph.glyph(for: "something-new").key == "api")
}

@Test func arcsReadPackedFlags() {
    // A half circle from (0,0) to (2,0); sweep 1 bulges up (negative y), sweep 0 down.
    let up = SVGPath.parse("M0 0a1 1 0 012 0").boundingRect
    #expect(abs(up.minX) < 0.001 && abs(up.maxX - 2) < 0.001)
    #expect(abs(up.minY + 1) < 0.001 && abs(up.maxY) < 0.001)
    let down = SVGPath.parse("M0 0a1 1 0 0 0 2 0").boundingRect
    #expect(abs(down.minY) < 0.001 && abs(down.maxY - 1) < 0.001)
    // Groq's ring: two arcs of radius 7 around (12, 9).
    let ring = SVGPath.parse("M12 2a7 7 0 0 1 0 14a7 7 0 0 1 0-14Z").boundingRect
    #expect(abs(ring.minX - 5) < 0.01 && abs(ring.maxX - 19) < 0.01 && abs(ring.minY - 2) < 0.01 && abs(ring.maxY - 16) < 0.01)
    // Radii too small for the chord grow to fit it.
    let grown = SVGPath.parse("M0 0A0.5 0.5 0 0 1 4 0").boundingRect
    #expect(abs(grown.maxX - 4) < 0.001 && abs(grown.minY + 2) < 0.01)
}

@Test func pathNumbersSplitLikeSVG() {
    // ".84.84" is two numbers, "1-2" is two, and exponents stay with their number.
    let packed = SVGPath.parse("M.5.5l1-.5h1e1v.25e1Z").boundingRect
    #expect(abs(packed.minX - 0.5) < 0.001 && abs(packed.maxX - 11.5) < 0.001)
    #expect(abs(packed.minY) < 0.001 && abs(packed.maxY - 2.5) < 0.001)
    let quad = SVGPath.parse("M0 0Q5 10 10 0T20 0").boundingRect
    #expect(abs(quad.maxX - 20) < 0.001 && abs(quad.maxY - 5) < 0.01 && abs(quad.minY + 5) < 0.01)
}

@Test func transformListsApplyRightToLeft() {
    let transform = SVGPath.transform("translate(1 1.26) scale(0.0649) translate(-83.305 -86.547)")
    let point = CGPoint(x: 83.305, y: 86.547).applying(transform)
    #expect(abs(point.x - 1) < 0.0001 && abs(point.y - 1.26) < 0.0001)
    let far = CGPoint(x: 183.305, y: 86.547).applying(transform)
    #expect(abs(far.x - (1 + 6.49)) < 0.0001)
}

@Test func archMarkStillParses() {
    let bounds = ArchMark().path(in: CGRect(x: 0, y: 0, width: 80, height: 80)).boundingRect
    #expect(abs(bounds.minX - 8.68) < 0.05 && abs(bounds.minY - 10.25) < 0.05)
    #expect(bounds.maxX > 71 && bounds.maxX < 72 && bounds.maxY > 67 && bounds.maxY < 68.5)
}
