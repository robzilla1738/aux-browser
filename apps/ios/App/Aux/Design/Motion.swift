import SwiftUI

enum Motion {
    /// Default for state changes on screen.
    static let snappy = Animation.spring(response: 0.34, dampingFraction: 0.86)
    /// Things that move a long way: cards, sheets, Spaces.
    static let glide = Animation.spring(response: 0.5, dampingFraction: 0.84)
    /// Small, lively feedback: chips, toggles, badges.
    static let bouncy = Animation.spring(response: 0.32, dampingFraction: 0.62)
    static let fade = Animation.easeInOut(duration: 0.22)

    static func respectingReduceMotion(_ animation: Animation, _ reduce: Bool) -> Animation {
        reduce ? .easeInOut(duration: 0.18) : animation
    }
}

extension View {
    /// Inserts and removes with `transition`, or with a cross-fade when Reduce Motion is on.
    func motionTransition(_ transition: AnyTransition) -> some View {
        modifier(MotionTransition(transition: transition))
    }
}

private struct MotionTransition: ViewModifier {
    var transition: AnyTransition
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content.transition(reduceMotion ? .opacity : transition)
    }
}

/// Presses scale down slightly and spring back, the way glass buttons feel.
struct PressableStyle: ButtonStyle {
    var scale: CGFloat = 0.94
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? scale : 1)
            .opacity(configuration.isPressed && reduceMotion ? 0.78 : 1)
            .animation(Motion.respectingReduceMotion(Motion.bouncy, reduceMotion), value: configuration.isPressed)
    }
}

extension ButtonStyle where Self == PressableStyle {
    static var pressable: PressableStyle { PressableStyle() }
}
