import AuxAI
import AuxCore
import CoreMotion
import SwiftUI

/// First run, and Settings › Show Onboarding: one continuous scene on Aux's default Aura (near-black, a blue light from
/// the middle of the foot, fine grain), swiped up slide by slide. Nothing swaps: the light, the Aux mark in Liquid Glass and
/// the glass chips of the agents and tools it brings together are the same objects throughout, each placed by one
/// position that follows the finger. Dragging halfway shows halfway, letting go springs to the nearer slide, and swiping
/// down goes back. The mark rises from under the welcome and settles; the chips stream out of it into two rings and, slide
/// to slide, flow between the rings and back into the mark; the words slide and fade with the swipe. The last slides
/// connect the Mac and choose the agent's model, as the desktop's setup does. Shown again, it leaves out the steps
/// already done. With Reduce Motion the slides fade into each other and nothing drifts.
struct OnboardingView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.dynamicTypeSize) private var typeSize
    /// Where the scene is: 0 the welcome, 1 "Meet Aux.", and so on; between two slides while a swipe is under way.
    @State private var position: CGFloat = 0
    @State private var dragStart: CGFloat?
    /// The glass squashed and stretched by the swipe's speed, springing back like jelly when let go.
    @State private var stretch = CGSize.zero
    @State private var signingIn = false
    @State private var tilt = DeviceTilt()
    /// Settled once, when the scene first appears: a step finished during this run doesn't take its slide away.
    @State private var slides: [Slide] = Slide.all(includingMac: true, includingAgent: true)

    /// The default Aura in the dark, whatever the Space wears.
    static let palette = AuxPalette(theme: { var theme = ThemePreset.standard.theme; theme.mode = .dark; return theme }())
    private var palette: AuxPalette { Self.palette }
    private var current: Int { Int(position.rounded()) }

    var body: some View {
        Group {
            if verticalSizeClass == .compact || typeSize.isAccessibilitySize {
                readableScene
            } else {
                portraitScene
            }
        }
        .background { OnboardingLight().ignoresSafeArea() }
        .environment(\.palette, palette)
        .environment(\.colorScheme, .dark)
        .preferredColorScheme(.dark)
        .tint(palette.accentColor)
        .accessibilityElement(children: .contain)
        .accessibilityAdjustableAction { direction in
            switch direction {
            case .increment: go(to: current + 1)
            case .decrement: go(to: current - 1)
            @unknown default: break
            }
        }
        #if DEBUG
        // `-AuxOnboardingSlide 1.5` holds the scene between two slides for a screenshot.
        .task { position = CGFloat(UserDefaults.standard.double(forKey: "AuxOnboardingSlide")) }
        #endif
        .onAppear {
            slides = planned
        }
        .onChange(of: reduceMotion, initial: true) { _, reduced in
            if reduced { tilt.stop() } else { tilt.start() }
        }
        .onDisappear { tilt.stop() }
        .onChange(of: model.remote.reachesMacs) { _, signedIn in
            guard signedIn else { return }
            signingIn = false
            if slides[safe: current]?.kind == .connect {
                if current >= slides.count - 1 {
                    finish()
                } else {
                    go(to: current + 1)
                }
            }
        }
        .sheet(isPresented: $signingIn) { signIn }
    }

    /// The first run has every slide. Shown again from Settings, connecting the Mac and choosing a model appear only while
    /// they're still to do.
    private var planned: [Slide] {
        guard model.onboardingReplay else { return Slide.all(includingMac: true, includingAgent: true) }
        return Slide.all(includingMac: !model.remote.reachesMacs, includingAgent: model.agent.effectiveModel == nil)
    }

    // MARK: The scene

    private var portraitScene: some View {
        GeometryReader { proxy in
            let size = proxy.size
            TimelineView(.animation(paused: reduceMotion)) { timeline in
                let layout = SceneLayout(size: size)
                ZStack {
                    if let slide = slides[safe: current] {
                        words(slide)
                            .id(slide.kind)
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                            .padding(.top, layout.wordsTop(for: slide.kind))
                            .opacity(Double(max(0, 1 - abs(position - CGFloat(current)) * 2.2)))
                            .offset(y: reduceMotion ? 0 : (CGFloat(current) - position) * 70)
                            .transition(.opacity)
                    }
                    artwork(layout: layout, date: timeline.date)
                    if current == 0 {
                        Label("Swipe up", systemImage: "chevron.up")
                            .font(AuxFont.row)
                            .foregroundStyle(palette.inkTertiary)
                            .position(x: size.width / 2, y: size.height - 52)
                            .opacity(Double(max(0, 1 - position * 4)))
                            .accessibilityHidden(true)
                    }
                }
            }
            .contentShape(.rect)
            .gesture(swipe(in: size))
        }
        .ignoresSafeArea()
        .overlay(alignment: .topTrailing) { skip.padding(.trailing, 20) }
        .safeAreaBar(edge: .bottom, spacing: 0) {
            if let slide = slides[safe: current], slide.kind != .welcome {
                VStack(spacing: 12) { buttons(for: slide.kind, at: current) }
                    .opacity(buttonOpacity(for: slide))
                    .frame(maxWidth: Layout.onboarding)
                    .padding(.horizontal, 24)
                    .padding(.top, 8)
                    .padding(.bottom, 16)
                    .frame(maxWidth: .infinity)
            }
        }
    }

    /// Text and actions share a scroll surface when height is short or type needs more room.
    private var readableScene: some View {
        GeometryReader { proxy in
            let wide = proxy.size.width >= Layout.panel
            let layout = wide ? AnyLayout(HStackLayout(spacing: 24)) : AnyLayout(VStackLayout(spacing: 18))
            let artworkSize = CGSize(width: wide ? proxy.size.width * 0.3 : max(0, proxy.size.width - 48),
                                     height: wide ? 190 : 144)
            ScrollViewReader { scroll in
                ScrollView {
                    layout {
                        TimelineView(.animation(paused: reduceMotion)) { timeline in
                            artwork(layout: SceneLayout(size: artworkSize), date: timeline.date, centered: true)
                        }
                        .frame(width: artworkSize.width, height: artworkSize.height)
                        .contentShape(.rect)
                        .highPriorityGesture(swipe(in: proxy.size))
                        .accessibilityHidden(true)
                        if let slide = slides[safe: current] {
                            VStack(spacing: 18) {
                                words(slide)
                                let actionsLayout = wide && !typeSize.isAccessibilitySize
                                    ? AnyLayout(HStackLayout(spacing: 12)) : AnyLayout(VStackLayout(spacing: 12))
                                actionsLayout { buttons(for: slide.kind, at: current) }
                            }
                            .id(slide.kind)
                            .transition(.opacity)
                            .frame(maxWidth: Layout.onboarding)
                        }
                    }
                    .padding(.horizontal, 24)
                    .padding(.vertical, 12)
                    .frame(maxWidth: Layout.reading, minHeight: proxy.size.height)
                    .frame(maxWidth: .infinity)
                    .id("onboarding-content")
                }
                .scrollBounceBehavior(.basedOnSize)
                .onChange(of: current) { _, _ in scroll.scrollTo("onboarding-content", anchor: .top) }
            }
        }
        .safeAreaBar(edge: .top, spacing: 0) {
            HStack {
                if current > 0 {
                    Button { go(to: current - 1) } label: {
                        Label("Previous Slide", systemImage: "chevron.backward")
                            .labelStyle(.iconOnly)
                            .font(.system(size: 17, weight: .semibold))
                            .foregroundStyle(palette.ink)
                            .frame(width: 44, height: 44)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                }
                Spacer()
                skip
            }
            .frame(maxWidth: Layout.reading)
            .padding(.horizontal, 24)
            .frame(maxWidth: .infinity, minHeight: 44)
        }
    }

    /// Everything placed for `position`: each slide's layout, and between two slides the blend of both.
    private func artwork(layout: SceneLayout, date: Date, centered: Bool = false) -> some View {
        let size = layout.size
        let from = slides[min(max(Int(position.rounded(.down)), 0), slides.count - 1)]
        let to = slides[min(Int(position.rounded(.down)) + 1, slides.count - 1)]
        let blend = position - position.rounded(.down)
        let eased = blend * blend * (3 - 2 * blend)
        let markFrom = layout.mark(for: from.kind), markTo = layout.mark(for: to.kind)
        let side = markFrom.side + (markTo.side - markFrom.side) * eased
        let floating = reduceMotion ? 0 : sin(date.timeIntervalSinceReferenceDate * 0.9) * 4
        let markY = centered ? size.height / 2 : markFrom.y + (markTo.y - markFrom.y) * eased
        let center = CGPoint(x: size.width / 2, y: markY + floating)
        let lean = CGSize(width: tilt.offset.width, height: tilt.offset.height)
        let chips = ChipPlacement.blend(from: from, to: to, amount: eased, layout: layout, center: center, side: side,
                                        time: reduceMotion ? 0 : date.timeIntervalSinceReferenceDate, lean: lean)
        return ZStack {
            chipLayer(chips.filter { $0.depth < 0.5 })
            GlassMark(side: side, stretch: stretch)
                .position(center)
                .onTapGesture { if current == 0 { go(to: 1) } }
                .accessibilityElement()
                .accessibilityLabel(current == 0 ? "Begin" : "Aux")
                .accessibilityAddTraits(current == 0 ? .isButton : .isImage)
                .accessibilityAction { if current == 0 { go(to: 1) } }
                .accessibilityHidden(centered || current != 0)
            chipLayer(chips.filter { $0.depth >= 0.5 })
        }
        .frame(width: size.width, height: size.height)
    }

    private func chipLayer(_ chips: [ChipPlacement]) -> some View {
        ZStack {
            ForEach(chips) { chip in
                GlassChip(diameter: chip.diameter) { chip.face.view(diameter: chip.diameter) }
                    .scaleEffect(chip.scale)
                    .blur(radius: (1 - chip.depth) * 1.4)
                    .opacity(chip.opacity)
                    .position(chip.point)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func words(_ slide: Slide) -> some View {
        VStack(spacing: 14) {
            Text(slide.title)
                .font(AuxFont.display)
                .displayTracking()
                .foregroundStyle(palette.ink)
                // Two lines at most at the usual sizes on every phone; larger text wraps as it needs.
                .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                .minimumScaleFactor(0.7)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            Text(slide.detail(onDevice: AIService.onDeviceStatus == .available))
                .font(AuxFont.body)
                .foregroundStyle(palette.inkSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 28)
        .frame(maxWidth: Layout.onboarding)
        .accessibilityElement(children: .combine)
    }

    // MARK: Swiping

    private func swipe(in size: CGSize) -> some Gesture {
        DragGesture(minimumDistance: 8)
            .onChanged { value in
                if dragStart == nil { dragStart = position }
                let travel = size.height * 0.42
                var next = (dragStart ?? 0) - value.translation.height / travel
                // Past either end it gives, but only a little.
                let last = CGFloat(slides.count - 1)
                if next < 0 { next /= 4 } else if next > last { next = last + (next - last) / 4 }
                position = next
                stretch = reduceMotion ? .zero : GlassMark.stretch(for: value.velocity)
            }
            .onEnded { value in
                let start = dragStart ?? position
                dragStart = nil
                let flung = -value.predictedEndTranslation.height / (size.height * 0.42)
                let target = (start + flung).rounded()
                go(to: Int(min(max(target, start.rounded() - 1), start.rounded() + 1)))
                settleStretch()
            }
    }

    private func go(to index: Int) {
        let previous = current
        let target = min(max(index, 0), slides.count - 1)
        if target != previous { Haptics.tick() }
        withAnimation(reduceMotion ? .easeInOut(duration: 0.3) : .spring(response: 0.7, dampingFraction: 0.86)) { position = CGFloat(target) }
        if target == 1, previous == 0 { Haptics.summon() }
    }

    /// Let go, the glass springs back past its shape and settles, like jelly.
    private func settleStretch() {
        withAnimation(reduceMotion ? .easeOut(duration: 0.15) : .spring(response: 0.42, dampingFraction: 0.32)) { stretch = .zero }
    }

    // MARK: Buttons

    @ViewBuilder
    private var skip: some View {
        let mac = slides.firstIndex { $0.kind == .connect } ?? slides.count - 1
        if current < mac {
            Button { go(to: mac) } label: {
                Text("Skip Tour")
                    .font(AuxFont.row)
                    .foregroundStyle(palette.inkSecondary)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
        }
    }

    /// Continue stays put when swiping between tour slides.
    private func buttonOpacity(for slide: Slide) -> Double {
        let distance = position - CGFloat(current)
        let neighbour = current + (distance > 0 ? 1 : -1)
        if let next = slides[safe: neighbour], next.sharesButtons(with: slide) { return 1 }
        return Double(max(0, 1 - abs(distance) * 2))
    }

    @ViewBuilder
    private func buttons(for kind: Slide.Kind, at index: Int) -> some View {
        switch kind {
        case .welcome:
            Button("Begin") { go(to: 1) }.buttonStyle(PrimaryButtonStyle())
        case .connect:
            Button("Sign In") { signingIn = true }.buttonStyle(PrimaryButtonStyle())
            Button("Not Now") {
                if index >= slides.count - 1 { finish() } else { go(to: index + 1) }
            }.buttonStyle(SecondaryButtonStyle())
        case .agent:
            // Apple Intelligence needs nothing more, so it leads when this device has it.
            if AIService.onDeviceStatus == .available {
                Button("Use Apple Intelligence") { finish() }.buttonStyle(PrimaryButtonStyle())
                Button("Add an AI Key") { addKey() }.buttonStyle(SecondaryButtonStyle())
            } else {
                Button("Add an AI Key") { addKey() }.buttonStyle(PrimaryButtonStyle())
                Button("Maybe Later") { finish() }.buttonStyle(SecondaryButtonStyle())
            }
        default:
            Button(index == slides.count - 1 ? "Done" : "Continue") {
                if index == slides.count - 1 { finish() } else { go(to: index + 1) }
            }
            .buttonStyle(PrimaryButtonStyle())
        }
    }

    private var signIn: some View {
        NavigationStack {
            ScrollView {
                RemoteSignInView()
                    .frame(maxWidth: Layout.panel)
                    .padding(.horizontal, 22)
                    .padding(.vertical, 12)
                    .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(role: .close) { signingIn = false } } }
        }
        .environment(model)
        .environment(\.palette, palette)
        .tint(palette.accentColor)
        .preferredColorScheme(.dark)
        .presentationDetents([.large])
        .presentationCornerRadius(34)
    }

    private func addKey() {
        finish()
        model.sheet = .settings
    }

    private func finish() {
        Haptics.success()
        model.onboardingReplay = false
        model.hasCompletedOnboarding = true
    }
}

// MARK: - Slides

/// One stop of the scene: its words, and which chips circle the mark in which ring.
private struct Slide: Hashable {
    enum Kind: Hashable { case welcome, meet, remote, approvals, browser, device, connect, agent }

    var kind: Kind
    var title: String
    private var body: String
    var inner: [OnboardingFace] = []
    var outer: [OnboardingFace] = []

    /// Whether two slides show the same buttons: every tour slide's Continue.
    func sharesButtons(with other: Slide) -> Bool {
        let plain: Set<Kind> = [.meet, .remote, .approvals, .browser, .device]
        return plain.contains(kind) && plain.contains(other.kind)
    }

    @MainActor func detail(onDevice: Bool) -> String {
        guard kind == .agent else { return body }
        return onDevice ? "Apple Intelligence works right away on this \(Device.kind). Add your own Anthropic, OpenAI or Gemini key for more."
                        : "Bring your own Anthropic, OpenAI, Gemini or OpenRouter key. It stays in your Keychain."
    }

    @MainActor
    static func all(includingMac: Bool, includingAgent: Bool) -> [Slide] {
        var slides = [
            Slide(kind: .welcome, title: "Your Mac’s agent,\nin your pocket.", body: "Chats, approvals and a browser of your own, wherever you are."),
            Slide(kind: .meet, title: "Meet Aux.", body: "Every coding agent on your Mac, a real browser, and an agent of your own, in one place.",
                  inner: [.provider("claude"), .provider("openai"), .provider("gemini"), .provider("cursor"), .provider("grok")],
                  outer: [.symbol("chevron.left.forwardslash.chevron.right"), .provider("copilot"), .symbol("globe"), .provider("kiro"),
                          .symbol("checkmark.shield"), .provider("deepseek"), .symbol("waveform"), .provider("opencode")]),
            Slide(kind: .remote, title: "Your Mac, from anywhere",
                  body: "Start a chat on your Mac from here and follow it live: Claude Code, Codex and the rest, in your Mac’s projects.",
                  inner: [.provider("claude"), .provider("openai"), .provider("gemini")],
                  outer: [.symbol("macbook"), .symbol("chevron.left.forwardslash.chevron.right"), .provider("cursor"), .symbol("folder"),
                          .provider("grok"), .provider("copilot")]),
            Slide(kind: .approvals, title: "Never miss a step",
                  body: "Approve an action, answer a question or review a change from the Lock Screen. Live Activities show what’s working.",
                  inner: [.symbol("checkmark.shield"), .symbol("bell.badge"), .symbol("hand.raised")],
                  outer: [.symbol("text.bubble"), .symbol("waveform"), .symbol("arrow.triangle.branch"), .symbol("lock")]),
            Slide(kind: .browser, title: "A browser for one hand",
                  body: "Spaces, a deck of tabs, and an agent that reads the web for you and works the page you’re on.",
                  inner: [.symbol("globe"), .symbol("square.on.square"), .symbol("magnifyingglass")],
                  outer: [.symbol("book"), .symbol("mic"), .symbol("bookmark"), .symbol("waveform")]),
            Slide(kind: .device, title: "Private on this \(Device.kind)",
                  body: "Chats and projects that run right here, with Apple Intelligence or your own keys.",
                  inner: [.symbol(Device.symbol), .symbol("lock"), .symbol("key")],
                  outer: [.symbol("folder"), .provider("anthropic"), .provider("openrouter"), .symbol("checkmark.shield")]),
        ]
        if includingMac {
            slides.append(Slide(kind: .connect, title: "Bring your Mac along",
                                body: "Sign in to see your Mac’s chats here, approve what its agents do and work in its projects.",
                                inner: [.symbol(Device.symbol), .symbol("macbook")],
                                outer: [.symbol("chevron.left.forwardslash.chevron.right"), .symbol("text.bubble"), .symbol("checkmark.shield"),
                                        .symbol("folder")]))
        }
        if includingAgent {
            slides.append(Slide(kind: .agent, title: "Meet your agent", body: "",
                                inner: [.provider("anthropic"), .provider("openai"), .provider("gemini")],
                                outer: [.provider("openrouter"), .symbol("globe"), .symbol("magnifyingglass"), .symbol("folder")]))
        }
        return slides
    }
}

private extension Array {
    subscript(safe index: Int) -> Element? { indices.contains(index) ? self[index] : nil }
}

// MARK: - Layout

/// Where things sit on each slide, from the screen's size: the welcome's mark large in the lower half under its words;
/// every later slide's mark small near the top with its rings, the words under the rings.
private struct SceneLayout {
    var size: CGSize

    var restingSide: CGFloat { min(size.width * 0.6, size.height * 0.34, 300) }
    var settledSide: CGFloat { min(size.width * 0.32, size.height * 0.16, 150) }
    var settledY: CGFloat { size.height * 0.34 }
    var chip: CGFloat { min(46, size.width * 0.11) }

    func mark(for kind: Slide.Kind) -> (y: CGFloat, side: CGFloat) {
        kind == .welcome ? (size.height * 0.6, restingSide) : (settledY, settledSide)
    }

    /// The rings around the settled mark: the inner close in, the outer reaching toward the screen's sides.
    var innerRadius: CGSize { CGSize(width: settledSide * 1.0, height: settledSide * 0.64) }
    var outerRadius: CGSize { CGSize(width: min(size.width * 0.41, settledSide * 1.65), height: settledSide * 0.98) }

    func wordsTop(for kind: Slide.Kind) -> CGFloat {
        kind == .welcome ? size.height * 0.14 : settledY + outerRadius.height + chip / 2 + 34
    }
}

// MARK: - Chips

/// One chip's place for the scene's position: on its ring on the slides that show it, and folded into the mark's middle on
/// the slides that don't, so between slides every chip travels a continuous path in or out of the mark. `depth` is 1 at
/// a ring's near side, in front of the glass, and 0 at its far side, behind it.
private struct ChipPlacement: Identifiable {
    var id: OnboardingFace
    var face: OnboardingFace { id }
    var point: CGPoint
    var diameter: CGFloat
    var scale: CGFloat
    var opacity: Double
    var depth: CGFloat

    private struct Spot {
        var point: CGPoint
        var scale: CGFloat
        var opacity: Double
        var depth: CGFloat
    }

    static func blend(from: Slide, to: Slide, amount: CGFloat, layout: SceneLayout, center: CGPoint, side: CGFloat,
                      time: Double, lean: CGSize) -> [ChipPlacement] {
        let faces = Array(Set(from.inner + from.outer + to.inner + to.outer))
        return faces.map { face in
            let a = spot(face, on: from, layout: layout, center: center, time: time, lean: lean)
            let b = spot(face, on: to, layout: layout, center: center, time: time, lean: lean)
            let mix = { (x: CGFloat, y: CGFloat) in x + (y - x) * amount }
            return ChipPlacement(id: face, point: CGPoint(x: mix(a.point.x, b.point.x), y: mix(a.point.y, b.point.y)),
                                 diameter: layout.chip, scale: mix(a.scale, b.scale), opacity: Double(mix(a.opacity, b.opacity)),
                                 depth: mix(a.depth, b.depth))
        }
        .filter { $0.opacity > 0.01 }
        .sorted { $0.depth < $1.depth }
    }

    private static func spot(_ face: OnboardingFace, on slide: Slide, layout: SceneLayout, center: CGPoint, time: Double, lean: CGSize) -> Spot {
        let rings: [(faces: [OnboardingFace], radius: CGSize, speed: Double, follow: CGFloat, phase: Double)] = [
            (slide.inner, layout.innerRadius, 0.11, 0.5, 0.3),
            (slide.outer, layout.outerRadius, -0.06, 0.28, 0),
        ]
        for ring in rings {
            guard let index = ring.faces.firstIndex(of: face) else { continue }
            let angle = ring.phase + Double(index) / Double(ring.faces.count) * 2 * .pi + time * ring.speed
            let near = sin(angle)
            let depth = CGFloat(near + 1) / 2
            return Spot(point: CGPoint(x: center.x + ring.radius.width * cos(angle) + lean.width * ring.follow * 30,
                                       y: center.y + ring.radius.height * near + lean.height * ring.follow * 18),
                        scale: 0.68 + 0.32 * depth, opacity: 0.5 + 0.5 * Double(depth), depth: depth)
        }
        // Not on this slide: folded into the mark.
        return Spot(point: center, scale: 0.25, opacity: 0, depth: 0)
    }
}

/// What a chip holds.
enum OnboardingFace: Hashable {
    case provider(String), symbol(String)

    /// Providers draw their mark in their brand's own color (ProviderTile's), on the glass rather than on a tile.
    @MainActor @ViewBuilder
    func view(diameter: CGFloat) -> some View {
        switch self {
        case .provider(let provider):
            ProviderMark(provider: provider, size: diameter * 0.5)
                .foregroundStyle(Self.brandColors[ProviderGlyph.key(for: provider)].map { Color($0) } ?? Color(RGBColor("#FAFAFA")))
        case .symbol(let symbol):
            Image(systemName: symbol).font(.system(size: diameter * 0.38, weight: .medium))
        }
    }

    /// The brand colors in ProviderTile's table, for marks drawn without their tile, lifted a little where they'd be lost
    /// on the dark. Brands whose color is black or white draw in the ink.
    private static let brandColors: [String: RGBColor] = [
        "anthropic": "#D97757", "claude": "#D97757", "gemini": "#3186FF", "antigravity": "#3186FF", "kiro": "#9046FF",
        "deepseek": "#6B85FF", "mistral": "#FA520F", "openrouter": "#C8FF00", "qwen": "#8A86FF", "meta": "#3D8BFF",
        "groq": "#F43E01", "mimo": "#FF6900",
    ]
}

// MARK: - Glass

/// The Aux mark as a piece of the system's Liquid Glass in the arch's own outline: clear, bending what lies behind its
/// edges, lit at its rim, and answering a touch as the system's glass does. `stretch` squashes and stretches it with a
/// swipe's speed (positive is wider or taller). The frame is the mark's whole box with room around it, so nothing of the
/// glass or its light is cut off.
struct GlassMark: View {
    var side: CGFloat
    var stretch = CGSize.zero

    var body: some View {
        Color.clear
            .frame(width: side, height: side)
            .glassEffect(.clear.interactive(), in: ArchMark())
            .scaleEffect(x: 1 + stretch.width, y: 1 + stretch.height)
            .padding(side * 0.12)
            .accessibilityHidden(true)
    }

    /// Moving fast it stretches along the way it goes and narrows across it, up to a fifth, as soft glass would.
    static func stretch(for velocity: CGSize) -> CGSize {
        let along = min(hypot(velocity.width, velocity.height) / 4000, 0.2)
        guard along > 0 else { return .zero }
        let vertical = abs(velocity.height) >= abs(velocity.width)
        return vertical ? CGSize(width: -along * 0.6, height: along) : CGSize(width: along, height: -along * 0.6)
    }
}

/// A round chip of the same Liquid Glass holding one face.
struct GlassChip<Face: View>: View {
    var diameter: CGFloat
    @ViewBuilder var face: Face

    @Environment(\.palette) private var palette

    var body: some View {
        face
            .foregroundStyle(palette.ink)
            .frame(width: diameter, height: diameter)
            .glassEffect(.clear, in: .circle)
    }
}

/// The phone's lean, from its gravity, for the rings' parallax. Device motion asks nothing of the person.
@MainActor
@Observable
final class DeviceTilt {
    private(set) var offset = CGSize.zero
    @ObservationIgnored private let manager = CMMotionManager()

    func start() {
        guard manager.isDeviceMotionAvailable, !manager.isDeviceMotionActive else { return }
        manager.deviceMotionUpdateInterval = 1 / 60
        manager.startDeviceMotionUpdates(to: .main) { [weak self] motion, _ in
            guard let self, let gravity = motion?.gravity else { return }
            // Eased, so a hand's tremor doesn't show.
            offset = CGSize(width: offset.width + (gravity.x - offset.width) * 0.12,
                            height: offset.height + (gravity.y + 0.6 - offset.height) * 0.12)
        }
    }

    func stop() {
        manager.stopDeviceMotionUpdates()
        offset = .zero
    }
}

// MARK: - The light

/// The onboarding's ground: the default Aura's near-black with its blue light rising from the middle of the foot, brought
/// up a little so the glass has light to bend, and its grain.
struct OnboardingLight: View {
    var body: some View {
        let palette = OnboardingView.palette
        var shader = ShaderLibrary.onboardingGlow(
            .boundingRect, .color(palette.background), .color(Color(palette.light.last ?? palette.base))
        )
        // Dither the finished gradient before SwiftUI rounds it to the display's color depth.
        shader.dithersColor = true
        return Rectangle()
            .fill(shader)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}
