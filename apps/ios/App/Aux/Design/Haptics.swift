import AuxCore
import CoreHaptics
import UIKit

/// Every haptic in Aux goes through here so it feels consistent and respects the setting.
@MainActor
enum Haptics {
    static let enabledKey = "haptics.enabled"

    static var isEnabled: Bool {
        if let shared = SharedInbox.defaults?.object(forKey: enabledKey) as? Bool {
            return shared
        }
        return UserDefaults.standard.object(forKey: enabledKey) as? Bool ?? true
    }

    static func syncEnabled(_ enabled: Bool) {
        UserDefaults.standard.set(enabled, forKey: enabledKey)
        SharedInbox.defaults?.set(enabled, forKey: enabledKey)
    }

    private static let light = UIImpactFeedbackGenerator(style: .light)
    private static let soft = UIImpactFeedbackGenerator(style: .soft)
    private static let rigid = UIImpactFeedbackGenerator(style: .rigid)
    private static let medium = UIImpactFeedbackGenerator(style: .medium)
    private static let selection = UISelectionFeedbackGenerator()
    private static let notification = UINotificationFeedbackGenerator()
    private static var engine: CHHapticEngine?

    static func prepare() {
        guard isEnabled else { return }
        [light, soft, rigid, medium].forEach { $0.prepare() }
        selection.prepare()
    }

    /// A button or chip press.
    static func tap() { fire { light.impactOccurred(intensity: 0.7) } }
    /// Opening something: a tab, a sheet, a search.
    static func open() { fire { soft.impactOccurred(intensity: 0.9) } }
    /// Closing or dismissing with intent: swiping a tab away.
    static func close() { fire { rigid.impactOccurred(intensity: 0.8) } }
    /// Stepping through a set: Spaces, tabs, models.
    static func tick() { fire { selection.selectionChanged() } }
    /// A threshold crossed while dragging.
    static func threshold(_ intensity: CGFloat = 0.6) { fire { medium.impactOccurred(intensity: intensity) } }
    static func success() { fire { notification.notificationOccurred(.success) } }
    static func warning() { fire { notification.notificationOccurred(.warning) } }
    static func error() { fire { notification.notificationOccurred(.error) } }

    /// The agent waking up: a soft swell into a crisp tap.
    static func summon() {
        play([
            .init(eventType: .hapticContinuous, parameters: [
                .init(parameterID: .hapticIntensity, value: 0.35),
                .init(parameterID: .hapticSharpness, value: 0.1),
            ], relativeTime: 0, duration: 0.14),
            .init(eventType: .hapticTransient, parameters: [
                .init(parameterID: .hapticIntensity, value: 0.75),
                .init(parameterID: .hapticSharpness, value: 0.55),
            ], relativeTime: 0.15),
        ], fallback: open)
    }

    /// Phone and Mac linking up: two taps that rise, then settle.
    static func linked() {
        play([
            .init(eventType: .hapticTransient, parameters: [
                .init(parameterID: .hapticIntensity, value: 0.5),
                .init(parameterID: .hapticSharpness, value: 0.4),
            ], relativeTime: 0),
            .init(eventType: .hapticTransient, parameters: [
                .init(parameterID: .hapticIntensity, value: 0.9),
                .init(parameterID: .hapticSharpness, value: 0.7),
            ], relativeTime: 0.11),
            .init(eventType: .hapticContinuous, parameters: [
                .init(parameterID: .hapticIntensity, value: 0.25),
                .init(parameterID: .hapticSharpness, value: 0.05),
            ], relativeTime: 0.2, duration: 0.25),
        ], fallback: success)
    }

    private static func fire(_ action: () -> Void) {
        guard isEnabled else { return }
        action()
    }

    private static func play(_ events: [CHHapticEvent], fallback: () -> Void) {
        guard isEnabled else { return }
        guard CHHapticEngine.capabilitiesForHardware().supportsHaptics else { return fallback() }
        do {
            if engine == nil {
                let created = try CHHapticEngine()
                created.resetHandler = { Task { @MainActor in try? Haptics.engine?.start() } }
                created.stoppedHandler = { _ in }
                engine = created
            }
            try engine?.start()
            let player = try engine?.makePlayer(with: CHHapticPattern(events: events, parameters: []))
            try player?.start(atTime: 0)
        } catch {
            fallback()
        }
    }
}
