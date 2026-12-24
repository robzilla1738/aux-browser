import AuxCore
import SwiftUI

/// One choice in the orb's hold menu.
struct QuickAction: Identifiable {
    var id: String
    var title: String
    var symbol: String
    var perform: () -> Void
}

/// The agent's orb in the browser bar. Tap to talk. Hold, and a fan of shortcuts opens around it:
/// slide onto one and let go to run it, or let go anywhere else to close.
struct QuickActionOrb: View {
    var size: CGFloat = 50
    var orbSize: CGFloat = 28
    /// For a bar at the top of the screen, where the fan has no room above.
    var opensDown = false
    var status: ChatStatus = .idle
    var label: String
    var actions: () -> [QuickAction]
    var onTap: () -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.scenePhase) private var scenePhase
    @State private var items: [QuickAction] = []
    @State private var hovered: String?
    @State private var rowWidth: CGFloat = 0
    @State private var measuredRowHeight: CGFloat = 46

    private var isOpen: Bool { !items.isEmpty }

    private var backing: Color {
        palette.background.mix(with: palette.accentColor, by: 0.35).opacity(palette.isDark ? 0.55 : 0.35)
    }

    var body: some View {
        AgentOrb(look: model.agentIdentity.look, size: orbSize, status: status)
            .frame(width: size, height: size)
            .contentShape(.circle)
            // The same glass as the buttons beside it, but not interactive: that stretches toward the
            // finger while it's held, and holding is how the menu opens.
            .readableGlass(palette, in: .circle)
            .scaleEffect(isOpen && !reduceMotion ? 0.92 : 1)
            .overlay {
                OrbControl(tap: tap, hold: hold)
                    .frame(width: size, height: size)
                    .accessibilityHidden(true)
            }
            .background {
                ZStack { if isOpen { dimmer } }
                    .allowsHitTesting(isOpen)
            }
            .overlay(alignment: opensDown ? .topTrailing : .bottomTrailing) { if isOpen { fan } }
            .onChange(of: model.tabIsInFront) { close() }
            .onChange(of: scenePhase) { if scenePhase != .active { close() } }
            .onDisappear { close() }
            .animation(Motion.respectingReduceMotion(Motion.bouncy, reduceMotion), value: isOpen)
            .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: hovered)
            .onAppear {
                #if DEBUG
                if UserDefaults.standard.bool(forKey: "AuxQuickActions") {
                    items = actions()
                    hovered = items.dropFirst().first?.id
                }
                #endif
            }
            .accessibilityElement()
            .accessibilityLabel(label)
            .accessibilityAddTraits(.isButton)
            .accessibilityValue(isOpen ? "Quick actions open" : "")
            .accessibilityAction { tap() }
            .modifier(QuickActionAccessibility(actions: actions()))
    }

    // MARK: Layout

    private let rowHeight: CGFloat = 46
    private let rowSpacing: CGFloat = 6
    private let lift: CGFloat = 14

    /// Row centers in the orb's own coordinates; the first action sits closest to the orb.
    private func rowCenterY(_ index: Int) -> CGFloat {
        let height = max(rowHeight, measuredRowHeight)
        let distance = lift + height / 2 + CGFloat(index) * (height + rowSpacing)
        return opensDown ? size + distance : -distance
    }

    private var fan: some View {
        let rows = Array(items.enumerated())
        return VStack(alignment: .trailing, spacing: rowSpacing) {
            ForEach(opensDown ? rows : rows.reversed(), id: \.element.id) { index, item in
                row(item)
                    .onGeometryChange(for: CGSize.self) { $0.size } action: { size in
                        rowWidth = max(rowWidth, size.width)
                        measuredRowHeight = max(measuredRowHeight, size.height)
                    }
                    .motionTransition(.scale(scale: 0.6, anchor: opensDown ? .topTrailing : .bottomTrailing).combined(with: .opacity)
                        .combined(with: .offset(y: CGFloat(index + 1) * (opensDown ? -18 : 18))))
                    .animation(reduceMotion ? Motion.fade : Motion.bouncy.delay(Double(index) * 0.03), value: isOpen)
            }
        }
        .fixedSize()
        .offset(y: opensDown ? size + lift : -(size + lift))
        .allowsHitTesting(false)
    }

    private func row(_ item: QuickAction) -> some View {
        let active = hovered == item.id
        let onInk = palette.isDark ? Brand.night : Brand.paper
        // Every row matches the widest, so the stack reads as one menu rather than loose pills.
        return HStack(spacing: 12) {
            Text(item.title)
                .font(AuxFont.row)
                .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: typeSize.isAccessibilitySize ? 260 : 200, alignment: .leading)
            Spacer(minLength: 0)
            Image(systemName: item.symbol)
                .font(.system(size: 15, weight: .semibold))
                .frame(width: 22)
        }
        .foregroundStyle(active ? onInk : palette.ink)
        .padding(.leading, 18)
        .padding(.trailing, 14)
        .padding(.vertical, 10)
        .frame(minWidth: max(rowWidth, 170), minHeight: rowHeight)
        .background {
            // Solid fills rather than glass: the bar's glass container would melt neighbors together.
            Capsule().fill(active ? AnyShapeStyle(palette.ink) : AnyShapeStyle(.regularMaterial))
                .overlay { if !active { Capsule().fill(backing.opacity(0.5)) } }
        }
        .overlay(Capsule().stroke(palette.ink.opacity(active ? 0 : 0.12), lineWidth: 0.5))
        .shadow(color: .black.opacity(0.25), radius: 14, y: 6)
        .scaleEffect(active && !reduceMotion ? 1.06 : 1, anchor: .trailing)
    }

    private var dimmer: some View {
        Rectangle()
            .fill(.black.opacity(palette.isDark ? 0.45 : 0.25))
            .frame(width: 4000, height: 4000)
            .contentShape(.rect)
            .onTapGesture { close() }
            .accessibilityAction(.escape) { close() }
            .transition(.opacity)
    }

    // MARK: Gesture

    private func hold(_ state: UIGestureRecognizer.State, _ location: CGPoint) {
        switch state {
        case .began:
            if model.tabIsInFront, scenePhase == .active { open() }
        case .changed:
            if isOpen { track(location) }
        case .ended:
            guard isOpen else { return }
            track(location)
            let chosen = items.first { $0.id == hovered }
            close()
            if let chosen, model.tabIsInFront, scenePhase == .active {
                Haptics.success()
                chosen.perform()
            }
        default:
            close()
        }
    }

    private func tap() {
        close()
        onTap()
    }

    private func open() {
        guard !isOpen else { return }
        items = actions()
        rowWidth = 0
        measuredRowHeight = rowHeight
        Haptics.summon()
    }

    private func close() {
        guard isOpen else { return }
        items = []
        hovered = nil
    }

    private func track(_ location: CGPoint) {
        var match: String?
        let height = max(rowHeight, measuredRowHeight)
        // Generous on x so a thumb drifting left of a short row still counts.
        if location.x > size - 300, location.x < size + 40 {
            match = items.indices.first { abs(location.y - rowCenterY($0)) <= (height + rowSpacing) / 2 }.map { items[$0].id }
        }
        if match != hovered {
            if match != nil { Haptics.tick() }
            hovered = match
        }
    }
}

/// As on More's cards, the native button owns the tap. Once the hold succeeds UIKit cancels the
/// button's touch, and its recognizer keeps tracking the finger outside the button until release.
private struct OrbControl: UIViewRepresentable {
    var tap: () -> Void
    var hold: (UIGestureRecognizer.State, CGPoint) -> Void

    func makeUIView(context: Context) -> Control {
        let control = Control()
        control.isAccessibilityElement = false
        control.accessibilityElementsHidden = true
        control.addAction(UIAction { [weak control] _ in control?.tap() }, for: .primaryActionTriggered)
        let press = UILongPressGestureRecognizer(target: control, action: #selector(Control.pressed(_:)))
        press.minimumPressDuration = 0.32
        control.addGestureRecognizer(press)
        return control
    }

    func updateUIView(_ control: Control, context: Context) {
        control.tap = tap
        control.hold = hold
    }

    final class Control: UIButton {
        var tap: () -> Void = {}
        var hold: (UIGestureRecognizer.State, CGPoint) -> Void = { _, _ in }

        @objc func pressed(_ press: UILongPressGestureRecognizer) {
            hold(press.state, press.location(in: self))
        }
    }
}

/// The same shortcuts as VoiceOver actions, since holding and sliding isn't an option there.
private struct QuickActionAccessibility: ViewModifier {
    var actions: [QuickAction]

    func body(content: Content) -> some View {
        actions.reduce(AnyView(content)) { view, action in
            AnyView(view.accessibilityAction(named: action.title, action.perform))
        }
    }
}
