import SwiftUI

/// The Aux mark pressed into the surface, as the desktop's New Tab and empty chat show it (tokens.css
/// `.aux-idle-mark`): the face at 40% of the edge color with a lit 1pt top edge, and a 1pt highlight under it.
/// It takes no color of its own, so it sits in any Space, light or dark.
struct IdleMark: View {
    var size: CGFloat = 76
    /// Set to draw for a given appearance rather than the Space's.
    var dark: Bool?
    @Environment(\.palette) private var palette

    var body: some View {
        let isDark = dark ?? palette.isDark
        let edge = isDark ? Color(white: 0.98).opacity(0.2) : Color(white: 0.04).opacity(0.15)
        let under = isDark ? Color(white: 0.04).opacity(0.3) : Color(white: 0.98).opacity(0.85)
        ZStack {
            Rectangle().fill(edge)
                .mask {
                    ZStack {
                        ArchMark().fill(.black)
                        ArchMark().fill(.black.opacity(0.6)).offset(y: 1).blendMode(.destinationOut)
                    }
                    .compositingGroup()
                }
            Rectangle().fill(under)
                .mask {
                    ZStack {
                        ArchMark().fill(.black).offset(y: 1)
                        ArchMark().fill(.black).blendMode(.destinationOut)
                    }
                    .compositingGroup()
                }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// The active Space's first screen. It takes over from the system launch screen's plain ground (LaunchBackground, the
/// default Aura's ground) and stays only until the workspace has what it first shows from this device (`ready`), a
/// second at most, its light rising and the mark tracing meanwhile. Onboarding draws its own mark.
struct SplashView: View {
    static let longest: Duration = .seconds(1)

    var tracesMark: Bool
    var ready: Bool
    var onFinish: () -> Void

    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var lit = false
    @State private var finished = false

    var body: some View {
        ZStack {
            palette.background
            AuraLight(palette: palette).opacity(lit ? 1 : 0)
            GrainOverlay(amount: palette.grain)
            if tracesMark {
                ArchMarkReveal(color: palette.ink, lineWidth: 1.4, delay: 0.05)
                    .frame(width: 96, height: 96)
            }
        }
        .ignoresSafeArea()
        .onAppear { withAnimation(reduceMotion ? nil : .easeOut(duration: 0.9)) { lit = true } }
        .onChange(of: ready, initial: true) { if ready || !tracesMark { finish() } }
        .task {
            try? await Task.sleep(for: Self.longest)
            finish()
        }
    }

    private func finish() {
        guard !finished else { return }
        finished = true
        if tracesMark { Haptics.summon() }
        onFinish()
    }
}
