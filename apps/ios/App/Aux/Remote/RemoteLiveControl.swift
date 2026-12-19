import AuxRemote
import SwiftUI
import UIKit

/// The person driving the Mac window a chat's live view shows, from the full-screen view (`chats.liveControl`). Taking it
/// holds the window for this phone, and the chat's agent waits until it's handed back; the Mac gives it back by itself a
/// few seconds after the phone goes quiet. Inputs go one at a time, in order; scrolls and typing that pile up while one is
/// on its way go together as one.
@MainActor @Observable
final class LiveControl {
    enum State: Equatable { case off, taking, on }

    private(set) var state: State = .off
    private(set) var windowUnavailable = false
    /// A short line about something that didn't go as asked, shown for a moment.
    private(set) var notice: String?
    /// The picture's width over its height, sent with each input so one aimed at a window that changed shape isn't sent.
    var aspect: Double?

    /// None for the sample Mac.
    private let client: RemoteControl?
    private let host: String
    private let session: String
    private var queue: [RemoteLiveInput] = []
    private var sending = false
    /// Bumped on every `take()` and `end()` so stale replies from a prior session can never terminate a new one.
    private(set) var sessionGeneration: UInt64 = 0
    private var keepAlive: Task<Void, Never>?
    private var pumpTask: Task<Void, Never>?
    private var clearNotice: Task<Void, Never>?

    init(client: RemoteControl?, host: String, session: String) {
        self.client = client
        self.host = host
        self.session = session
    }

    func take() async {
        guard state == .off else { return }
        windowUnavailable = false
        sessionGeneration &+= 1
        let generation = sessionGeneration
        // The sample Mac has no window to drive: its picture takes the taps and shows where they'd land.
        guard let client else {
            state = .on
            say("On your Mac, taps here click its window.")
            return
        }
        state = .taking
        do {
            let result = try await client.takeLiveControl(of: session, host: host)
            // Handed back (or the view closed) while it was being taken: the Mac gets it back too.
            guard state == .taking, sessionGeneration == generation else {
                if result.ok { try? await client.handBackLiveControl(of: session, host: host) }
                return
            }
            guard result.ok else {
                state = .off
                invalidateIfUnavailable(result)
                say(result.message ?? "Your Mac couldn't hand over that window.")
                Haptics.warning()
                return
            }
            state = .on
            Haptics.success()
            say("Aux waits while you're in control.")
            keepAlive = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(5))
                    guard let self, !Task.isCancelled, self.state == .on, self.sessionGeneration == generation else { return }
                    await self.renew(generation: generation)
                }
            }
        } catch {
            guard state == .taking, sessionGeneration == generation else { return }
            state = .off
            say("Couldn't reach your Mac.")
        }
    }

    /// Gives the window back to the chat's agent.
    func handBack() {
        guard state != .off else { return }
        end()
        Task { [client, host, session] in try? await client?.handBackLiveControl(of: session, host: host) }
    }

    func send(_ input: RemoteLiveInput) {
        guard state == .on, client != nil else { return }
        switch (queue.last, input) {
        case (.text(let before)?, .text(let more)) where before.utf16.count + more.utf16.count <= RemoteLiveInput.textLimit:
            queue[queue.count - 1] = .text(before + more)
        case (_, .text(let text)):
            queue.append(contentsOf: RemoteLiveInput.textChunks(text).map { .text($0) })
        case (.scroll(_, let dx, let dy)?, .scroll(let at, let moreX, let moreY)):
            queue[queue.count - 1] = .scroll(at, dx: dx + moreX, dy: dy + moreY)
        default:
            queue.append(input)
        }
        pump()
    }

    /// How long one input may take before the next goes: a reply lost on the way doesn't hold up the rest.
    static let inputDeadline: Duration = .seconds(10)

    /// Tells the Mac the phone still has the window; one that let it go says so, and the phone stops. A beat that doesn't
    /// arrive is tried at the next one.
    private func renew(generation: UInt64) async {
        guard let client,
              let result = try? await client.renewLiveControl(of: session, host: host),
              !Task.isCancelled,
              sessionGeneration == generation,
              state == .on,
              !result.ok else { return }
        end()
        invalidateIfUnavailable(result)
        say(result.message ?? "Your Mac took the window back.")
    }

    @discardableResult
    private func invalidateIfUnavailable(_ result: RemoteLiveControlResult) -> Bool {
        guard result.code == "none" || result.code == "gone" || result.code == "not-allowed" else { return false }
        windowUnavailable = true
        return true
    }

    private func end() {
        sessionGeneration &+= 1
        state = .off
        sending = false
        keepAlive?.cancel()
        keepAlive = nil
        pumpTask?.cancel()
        pumpTask = nil
        queue.removeAll()
    }

    private func pump() {
        guard !sending, state == .on, !queue.isEmpty, let client else { return }
        let next = queue.removeFirst()
        let generation = sessionGeneration
        sending = true
        pumpTask = Task { [weak self, aspect, session, host] in
            do {
                let result = try await withThrowingTaskGroup(of: RemoteLiveControlResult?.self) { group in
                    group.addTask { try await client.sendLiveInput(next, aspect: aspect, of: session, host: host) }
                    group.addTask { try await Task.sleep(for: Self.inputDeadline); return nil }
                    defer { group.cancelAll() }
                    return try await group.next() ?? nil
                }
                guard let self, !Task.isCancelled, self.sessionGeneration == generation, self.state == .on else { return }
                guard let result else {
                    self.say("Your Mac didn't answer that in time.")
                    self.sending = false
                    self.pumpTask = nil
                    return self.pump()
                }
                if result.code == "released" {
                    self.end()
                    self.say("Your Mac took the window back. Tap Control to drive it again.")
                    return
                } else if self.invalidateIfUnavailable(result) {
                    self.end()
                    self.say(result.message ?? "That Mac window is no longer available to control.")
                    return
                } else if !result.ok {
                    Haptics.warning()
                    self.say(result.message ?? "That didn't reach the window.")
                } else if result.covered {
                    self.say("Another window is over it on your Mac.")
                }
            } catch is CancellationError {
                return
            } catch {
                guard let self, !Task.isCancelled, self.sessionGeneration == generation, self.state == .on else { return }
                self.say("Couldn't reach your Mac.")
            }
            guard let self, self.sessionGeneration == generation, self.state == .on else { return }
            self.sending = false
            self.pumpTask = nil
            self.pump()
        }
    }

    private func say(_ line: String) {
        notice = line
        clearNotice?.cancel()
        clearNotice = Task { [weak self] in
            try? await Task.sleep(for: .seconds(3))
            guard !Task.isCancelled else { return }
            self?.notice = nil
        }
    }
}

/// The full-screen picture's touch surface while the person drives the Mac window: a tap clicks, a drag drags, two
/// fingers scroll, a long press offers a right-click or double-click, and the keyboard types. Places are taken on the
/// picture as it's fitted in the view, so the bars beside it don't count.
struct LiveControlSurface: UIViewRepresentable {
    var control: LiveControl
    /// The picture's size, for where it sits in the view.
    var picture: CGSize
    @Binding var typing: Bool
    /// A long press at a place in the picture.
    var onPress: (CGPoint) -> Void

    func makeUIView(context: Context) -> SurfaceView {
        let view = SurfaceView()
        view.control = control
        view.onPress = onPress
        return view
    }

    func updateUIView(_ view: SurfaceView, context: Context) {
        view.control = control
        view.picture = picture
        view.onPress = onPress
        if typing, !view.isFirstResponder { _ = view.becomeFirstResponder() } else if !typing, view.isFirstResponder { _ = view.resignFirstResponder() }
    }

    static func dismantleUIView(_ view: SurfaceView, coordinator: ()) {
        if view.isFirstResponder { view.resignFirstResponder() }
    }

    final class SurfaceView: UIView, UIKeyInput, UIGestureRecognizerDelegate {
        var control: LiveControl?
        var picture: CGSize = .zero
        var onPress: ((CGPoint) -> Void)?
        private var path: [CGPoint] = []
        private let trail = CAShapeLayer()
        private var drag: UIPanGestureRecognizer?
        private var scroll: UIPanGestureRecognizer?
        /// A second finger came down during a drag: it's a scroll, and the drag isn't sent.
        private var dragDropped = false

        override init(frame: CGRect) {
            super.init(frame: frame)
            isMultipleTouchEnabled = true
            backgroundColor = .clear
            trail.strokeColor = UIColor.white.withAlphaComponent(0.7).cgColor
            trail.fillColor = nil
            trail.lineWidth = 3
            trail.lineCap = .round
            trail.lineJoin = .round
            layer.addSublayer(trail)
            let press = UILongPressGestureRecognizer(target: self, action: #selector(pressed(_:)))
            press.minimumPressDuration = 0.45
            let tap = UITapGestureRecognizer(target: self, action: #selector(tapped(_:)))
            tap.require(toFail: press)
            let drag = UIPanGestureRecognizer(target: self, action: #selector(dragged(_:)))
            drag.maximumNumberOfTouches = 1
            let scroll = UIPanGestureRecognizer(target: self, action: #selector(scrolled(_:)))
            scroll.minimumNumberOfTouches = 2
            scroll.maximumNumberOfTouches = 2
            // A drag and a two-finger scroll are watched together, so a second finger landing mid-drag turns it into a scroll.
            drag.delegate = self
            scroll.delegate = self
            self.drag = drag
            self.scroll = scroll
            [press, tap, drag, scroll].forEach(addGestureRecognizer)
            isAccessibilityElement = true
            accessibilityLabel = "Your Mac's window"
            accessibilityHint = "Tap to click it."
            accessibilityTraits = .allowsDirectInteraction
        }

        required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        func gestureRecognizer(_ gesture: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            (gesture === drag && other === scroll) || (gesture === scroll && other === drag)
        }

        /// Where the picture sits in the view, fitted as the image is.
        private var fitted: CGRect {
            guard picture.width > 0, picture.height > 0, bounds.width > 0, bounds.height > 0 else { return .zero }
            let scale = min(bounds.width / picture.width, bounds.height / picture.height)
            let size = CGSize(width: picture.width * scale, height: picture.height * scale)
            return CGRect(x: bounds.midX - size.width / 2, y: bounds.midY - size.height / 2, width: size.width, height: size.height)
        }

        /// A place in the view as fractions of the picture; nil off the picture unless `clamped`.
        private func fraction(_ point: CGPoint, clamped: Bool = false) -> CGPoint? {
            let rect = fitted
            guard rect.width > 0, clamped || rect.contains(point) else { return nil }
            return CGPoint(x: min(max((point.x - rect.minX) / rect.width, 0), 1), y: min(max((point.y - rect.minY) / rect.height, 0), 1))
        }

        @objc private func tapped(_ gesture: UITapGestureRecognizer) {
            let point = gesture.location(in: self)
            guard let at = fraction(point) else { return }
            ripple(at: point)
            Haptics.tap()
            control?.send(.click(at))
        }

        @objc private func pressed(_ gesture: UILongPressGestureRecognizer) {
            guard gesture.state == .began else { return }
            let point = gesture.location(in: self)
            guard let at = fraction(point) else { return }
            ripple(at: point)
            Haptics.threshold()
            onPress?(at)
        }

        @objc private func dragged(_ gesture: UIPanGestureRecognizer) {
            let point = gesture.location(in: self)
            switch gesture.state {
            case .began:
                // The press was where the finger came down, before it moved far enough to be a drag.
                let translation = gesture.translation(in: self)
                let start = CGPoint(x: point.x - translation.x, y: point.y - translation.y)
                guard fraction(start) != nil else { gesture.state = .cancelled; return }
                dragDropped = false
                path = [start, point]
                draw()
            case .changed:
                guard !dragDropped, let last = path.last, hypot(point.x - last.x, point.y - last.y) >= 2 else { return }
                path.append(point)
                draw()
            case .ended:
                guard !dragDropped else { path = []; return }
                path.append(point)
                let points = Self.thinned(path, to: 200).compactMap { fraction($0, clamped: true) }
                if points.count >= 2 { control?.send(.drag(points)) }
                path = []
                fade()
            default:
                path = []
                fade()
            }
        }

        /// The drag's path so far, drawn where the finger went.
        private func draw() {
            let line = UIBezierPath()
            if let first = path.first { line.move(to: first); path.dropFirst().forEach(line.addLine) }
            trail.removeAnimation(forKey: "fade")
            trail.opacity = 1
            trail.path = line.cgPath
        }

        @objc private func scrolled(_ gesture: UIPanGestureRecognizer) {
            if gesture.state == .began, !path.isEmpty {
                dragDropped = true
                path = []
                fade()
            }
            guard gesture.state == .changed, let at = fraction(gesture.location(in: self), clamped: true) else { return }
            let rect = fitted, moved = gesture.translation(in: self)
            gesture.setTranslation(.zero, in: self)
            guard rect.width > 0, moved != .zero else { return }
            // The content follows the fingers, as on the phone: fingers moving up show what is further down.
            control?.send(.scroll(at, dx: -moved.x / rect.width, dy: -moved.y / rect.height))
        }

        /// At most `count` of a path's points, spread along it, its ends kept.
        static func thinned(_ points: [CGPoint], to count: Int) -> [CGPoint] {
            guard points.count > count, count >= 2 else { return points }
            return (0..<count).map { points[Int((Double($0) / Double(count - 1) * Double(points.count - 1)).rounded())] }
        }

        private func ripple(at point: CGPoint) {
            let ring = CAShapeLayer()
            ring.path = UIBezierPath(ovalIn: CGRect(x: -22, y: -22, width: 44, height: 44)).cgPath
            ring.position = point
            ring.fillColor = UIColor.white.withAlphaComponent(0.28).cgColor
            ring.strokeColor = UIColor.white.withAlphaComponent(0.8).cgColor
            ring.lineWidth = 1.5
            layer.addSublayer(ring)
            CATransaction.begin()
            CATransaction.setCompletionBlock { ring.removeFromSuperlayer() }
            let grow = CABasicAnimation(keyPath: "transform.scale")
            grow.fromValue = 0.4
            grow.toValue = 1.2
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = 1
            fade.toValue = 0
            let both = CAAnimationGroup()
            both.animations = [grow, fade]
            both.duration = 0.35
            both.timingFunction = CAMediaTimingFunction(name: .easeOut)
            ring.opacity = 0
            ring.add(both, forKey: "ripple")
            CATransaction.commit()
        }

        private func fade() {
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = trail.opacity
            fade.toValue = 0
            fade.duration = 0.4
            trail.opacity = 0
            trail.add(fade, forKey: "fade")
        }

        // MARK: Typing

        override var canBecomeFirstResponder: Bool { true }
        var hasText: Bool { true }
        var autocorrectionType: UITextAutocorrectionType = .no
        var autocapitalizationType: UITextAutocapitalizationType = .none
        var spellCheckingType: UITextSpellCheckingType = .no
        var smartQuotesType: UITextSmartQuotesType = .no
        var smartDashesType: UITextSmartDashesType = .no
        var smartInsertDeleteType: UITextSmartInsertDeleteType = .no

        func insertText(_ text: String) {
            control?.send(text == "\n" ? .keys(["return"]) : .text(text))
        }

        func deleteBackward() {
            control?.send(.keys(["delete"]))
        }
    }
}
