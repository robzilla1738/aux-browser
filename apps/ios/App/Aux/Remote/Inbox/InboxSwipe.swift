import SwiftUI
import UIKit

/// One action behind a row: the outermost on each side runs on a full swipe.
struct InboxSwipeAction: Identifiable {
    enum Tint { case ink, attention }

    var title: String
    var symbol: String
    var tint: Tint = .ink
    var run: () -> Void

    var id: String { title }
}

/// How a row's swipe settles, as Mail's do: past the commit line it runs the outermost action; past half the actions'
/// width (or flung outward) it stays open on them; otherwise it closes.
enum InboxSwipeGeometry {
    static let slot: CGFloat = 64

    static func revealWidth(actions: Int) -> CGFloat { CGFloat(actions) * slot }

    /// Where a full swipe commits: past the actions with room to spare, and never before 58% of the row.
    static func commitDistance(actions: Int, rowWidth: CGFloat) -> CGFloat {
        max(revealWidth(actions: actions) + 44, rowWidth * 0.58)
    }

    enum Outcome: Equatable { case close, reveal, commit }

    /// `distance` and `velocity` are measured outward, away from the edge the actions are on.
    static func outcome(distance: CGFloat, velocity: CGFloat, actions: Int, rowWidth: CGFloat) -> Outcome {
        guard actions > 0, distance > 0 else { return .close }
        if distance >= commitDistance(actions: actions, rowWidth: rowWidth) { return .commit }
        if velocity < -300 { return .close }
        if distance >= revealWidth(actions: actions) / 2 || velocity > 500 { return .reveal }
        return .close
    }
}

/// A row with swipe actions on either side. One row in the list is open at a time; a tap elsewhere in it closes.
struct InboxSwipeRow<Content: View>: View {
    var id: String
    var leading: [InboxSwipeAction]
    var trailing: [InboxSwipeAction]
    var enabled = true
    @ViewBuilder var content: Content

    @Environment(InboxState.self) private var inbox
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.layoutDirection) private var layoutDirection
    @State private var offset: CGFloat = 0
    @State private var start: CGFloat = 0
    @State private var armed = false
    @State private var width: CGFloat = 320

    /// Positive offsets show the leading actions.
    private var side: [InboxSwipeAction] { offset >= 0 ? leading : trailing }
    private var commit: CGFloat { InboxSwipeGeometry.commitDistance(actions: side.count, rowWidth: width) }
    /// Offsets don't mirror right to left; the stacks around them do.
    private var physicalOffset: CGFloat { layoutDirection == .rightToLeft ? -offset : offset }

    var body: some View {
        ZStack {
            if offset != 0 { actions }
            content
                .offset(x: physicalOffset)
                .allowsHitTesting(offset == 0)
            if offset != 0 {
                // A tap on the row while it's open closes it, as Mail's rows do.
                Color.clear
                    .contentShape(.rect)
                    .offset(x: physicalOffset)
                    .onTapGesture { settle(to: 0) }
            }
        }
        .clipped()
        // Offset content must never steal a swipe that starts in the sidebar's clear margin.
        .contentShape(.rect)
        .onGeometryChange(for: CGFloat.self, of: { $0.size.width }) { width = $0 }
        .gesture(RowPan(width: width, enabled: enabled && (!leading.isEmpty || !trailing.isEmpty), isRTL: layoutDirection == .rightToLeft,
                        began: began, changed: changed, ended: ended, cancelled: { settle(to: 0) }))
        .onChange(of: inbox.openSwipe) { _, open in
            if open != id, offset != 0 { settle(to: 0) }
        }
        .onChange(of: enabled) { _, on in if !on { settle(to: 0) } }
        #if DEBUG
        .task(id: inbox.listed.first?.id) { showDemoSwipe() }
        #endif
    }

    #if DEBUG
    /// Screenshot states (`-AuxInboxSwipe leading|trailing|armed`): the list's first row, swiped open or past its line.
    private func showDemoSwipe() {
        guard let demo = UserDefaults.standard.string(forKey: "AuxInboxSwipe"), inbox.listed.first?.id == id else { return }
        switch demo {
        case "leading": offset = InboxSwipeGeometry.revealWidth(actions: leading.count)
        case "trailing": offset = -InboxSwipeGeometry.revealWidth(actions: trailing.count)
        case "armed":
            offset = -(InboxSwipeGeometry.commitDistance(actions: trailing.count, rowWidth: width) + 20)
            armed = true
        default: return
        }
        inbox.openSwipe = id
    }
    #endif

    private var actions: some View {
        let shown = side
        let reveal = abs(offset)
        let primary = offset > 0 ? shown.first?.id : shown.last?.id
        return HStack(spacing: 0) {
            if offset < 0 { Spacer(minLength: 0) }
            ForEach(shown) { action in
                let isPrimary = action.id == primary
                let slotWidth = armed ? (isPrimary ? reveal : 0) : reveal / CGFloat(max(shown.count, 1))
                button(action, armed: armed && isPrimary, progress: min(1, reveal / InboxSwipeGeometry.revealWidth(actions: shown.count)))
                    .frame(width: slotWidth)
                    .clipped()
            }
            if offset > 0 { Spacer(minLength: 0) }
        }
        .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: armed)
    }

    private func button(_ action: InboxSwipeAction, armed: Bool, progress: CGFloat) -> some View {
        let fill = action.tint == .attention ? RemoteTone.attention(palette.isDark) : palette.ink
        return Button {
            run(action)
        } label: {
            VStack(spacing: 4) {
                Image(systemName: action.symbol)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(palette.isDark ? Brand.night : Brand.paper)
                    .frame(width: 40, height: 40)
                    .background(fill, in: .circle)
                    .scaleEffect(armed ? 1.12 : 0.6 + 0.4 * progress)
                Text(action.title)
                    .font(AuxFont.label)
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
                    .fixedSize()
            }
            .opacity(Double(progress))
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(action.title)
    }

    private func began() {
        start = offset
        armed = false
        inbox.openSwipe = id
    }

    private func changed(_ translation: CGFloat) {
        var next = start + translation
        if leading.isEmpty { next = min(0, next) }
        if trailing.isEmpty { next = max(0, next) }
        offset = next
        let isArmed = abs(next) >= commit
        if isArmed != armed {
            armed = isArmed
            Haptics.threshold(isArmed ? 0.7 : 0.35)
        }
    }

    private func ended(_ velocity: CGFloat) {
        let outward = offset >= 0 ? velocity : -velocity
        switch InboxSwipeGeometry.outcome(distance: abs(offset), velocity: outward, actions: side.count, rowWidth: width) {
        case .commit:
            let action = offset > 0 ? leading.first : trailing.last
            if let action { run(action) }
        case .reveal:
            settle(to: (offset > 0 ? 1 : -1) * InboxSwipeGeometry.revealWidth(actions: side.count))
        case .close:
            settle(to: 0)
        }
    }

    private func run(_ action: InboxSwipeAction) {
        settle(to: 0)
        action.run()
    }

    private func settle(to target: CGFloat) {
        armed = false
        if target == 0, inbox.openSwipe == id { inbox.openSwipe = nil }
        withAnimation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion)) { offset = target }
    }
}

/// A sideways pan on a row that leaves vertical scrolling to the list: it begins only when the finger moves mostly
/// sideways, and the list's own pan waits on it to fail.
private struct RowPan: UIGestureRecognizerRepresentable {
    var width: CGFloat
    var enabled: Bool
    var isRTL: Bool
    var began: () -> Void
    var changed: (CGFloat) -> Void
    var ended: (CGFloat) -> Void
    var cancelled: () -> Void

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var enabled = true
        var width: CGFloat = 0
        let converter: CoordinateSpaceConverter

        init(converter: CoordinateSpaceConverter) { self.converter = converter }

        // SwiftUI extends hit targets beyond their visible bounds. Keep the extra
        // tap area, but only let a horizontal pan start on the actual card.
        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            let x = converter.convert(globalPoint: touch.location(in: nil), to: .local).x
            return enabled && x >= 0 && x < width
        }

        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            guard enabled, let pan = recognizer as? UIPanGestureRecognizer, let view = pan.view else { return false }
            let velocity = pan.velocity(in: view)
            return abs(velocity.x) > abs(velocity.y) * 1.3
        }

        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            guard let scrollView = other.view as? UIScrollView else { return false }
            return other === scrollView.panGestureRecognizer
        }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator(converter: converter) }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.delegate = context.coordinator
        pan.maximumNumberOfTouches = 1
        return pan
    }

    func updateUIGestureRecognizer(_ recognizer: UIPanGestureRecognizer, context: Context) {
        context.coordinator.width = width
        context.coordinator.enabled = enabled
        recognizer.isEnabled = enabled
    }

    func handleUIGestureRecognizerAction(_ recognizer: UIPanGestureRecognizer, context: Context) {
        guard let view = recognizer.view else { return }
        let sign: CGFloat = isRTL ? -1 : 1
        switch recognizer.state {
        case .began:
            began()
        case .changed:
            changed(sign * recognizer.translation(in: view).x)
        case .ended:
            ended(sign * recognizer.velocity(in: view).x)
        case .cancelled, .failed:
            cancelled()
        default:
            break
        }
    }
}
