import AuxCore
import SwiftUI

/// Fine film grain, painted once and tiled, the way desktop paints `grain` across a window.
enum Grain {
    @MainActor static let tile: UIImage = {
        let size = 128
        var pixels = [UInt8](repeating: 0, count: size * size * 4)
        var generator = SystemRandomNumberGenerator()
        for i in stride(from: 0, to: pixels.count, by: 4) {
            let v = UInt8.random(in: 0...255, using: &generator)
            pixels[i] = v
            pixels[i + 1] = v
            pixels[i + 2] = v
            pixels[i + 3] = UInt8.random(in: 18...70, using: &generator)
        }
        let provider = CGDataProvider(data: Data(pixels) as CFData)!
        let image = CGImage(
            width: size, height: size, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: size * 4,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.last.rawValue),
            provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent
        )!
        return UIImage(cgImage: image, scale: 2, orientation: .up)
    }()
}

struct GrainOverlay: View {
    var amount: Double

    var body: some View {
        Image(uiImage: Grain.tile)
            .resizable(resizingMode: .tile)
            .blendMode(.overlay)
            .opacity(min(max(amount, 0), 1) * 0.55)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

/// The Space's ground, with optional grain. `lit` adds an Aura theme's light: the workspace, the splash and onboarding
/// glow as the desktop's window does, while sheets, like the desktop's pages, keep the plain ground.
struct SpaceBackdrop: View {
    var palette: AuxPalette
    var lit = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        palette.background
            .overlay { if lit, !palette.light.isEmpty { AuraLight(palette: palette) } }
            .overlay { GrainOverlay(amount: palette.grain) }
            .ignoresSafeArea()
            .animation(Motion.respectingReduceMotion(Motion.glide, reduceMotion), value: palette)
    }
}

/// An Aura theme's light over its ground, drawn as the desktop's `ThemedBackground::PaintAura` draws it: the core and
/// its halo rising from the bottom edge at the theme's origin, a fainter pool across from it, and a rim along the top.
/// `.tile` is the theme picker's version, where the whole tile is the light. Static: nothing in it moves.
struct AuraLight: View {
    enum Layout { case window, tile }

    var palette: AuxPalette
    var layout = Layout.window
    @Environment(\.layoutDirection) private var direction

    var body: some View {
        let isRTL = direction == .rightToLeft
        Canvas { context, size in
            guard let core = palette.light.last else { return }
            let halo = palette.light.count > 1 ? palette.light[0] : core
            let between = core.mixed(with: halo, amount: 0.5)
            let rim: RGBColor = palette.isDark ? halo : .white
            let aura = palette.aura, strength = aura.glow, dark = palette.isDark
            let origin: Double = switch aura.origin {
            case .center: 0.5
            case .trailing: 0.94
            case .leading: 0.06
            }
            /// One soft ellipse of light centered at (x, y), fractions of the surface from its leading edge, with radii as
            /// fractions of its size, each stop's alpha scaled by `scale`.
            func glow(_ x: Double, _ y: Double, _ rx: Double, _ ry: Double, _ scale: Double, _ stops: [(RGBColor, Double, Double)]) {
                guard scale > 0 else { return }
                var layer = context
                let cx = size.width * (isRTL ? 1 - x : x), cy = size.height * y
                let sx = min(max(size.width * rx, 1), 1600), sy = max(size.height * ry, 1)
                layer.translateBy(x: cx, y: cy)
                layer.scaleBy(x: sx, y: sy)
                let gradient = Gradient(stops: stops.map { .init(color: Color($0.0, opacity: $0.1 * scale), location: $0.2) })
                let surface = CGRect(x: -cx / sx, y: -cy / sy, width: size.width / sx, height: size.height / sy)
                layer.fill(Path(surface), with: .radialGradient(gradient, center: .zero, startRadius: 0, endRadius: 1))
            }
            switch layout {
            case .tile:
                glow(0.32 + (origin - 0.06) * (0.36 / 0.88), 0.86, 0.95, 1.05, strength,
                     [(core, 1, 0), (between, 0.85, 0.30), (halo, 0.55, 0.62), (halo, 0.15, 1)])
                if aura.rim { glow(0.5, -0.1, 1.1, 0.5, 1, [(rim, dark ? 0.18 : 0.5, 0), (halo, 0, 1)]) }
            case .window:
                let centerY = 1.06, fade = 0.92
                glow(origin, centerY, aura.spread, (centerY - 1 + aura.height) / fade, strength,
                     [(core, 1, 0), (between, 0.82, 0.24), (halo, 0.52, 0.48), (halo, 0.2, 0.70), (halo, 0, fade)])
                glow(origin < 0.5 ? 0.72 : origin > 0.5 ? 0.28 : 0.5, 1.14, 0.6, 0.5, strength, [(halo, 0.55, 0), (halo, 0, 0.78)])
                if aura.rim { glow(0.5, -0.08, 1.2, 0.26, 1, [(rim, dark ? 0.10 : 0.45, 0), (halo, 0, 0.70)]) }
            }
        }
        .colorEffect(ShaderLibrary.auxDither())
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}
