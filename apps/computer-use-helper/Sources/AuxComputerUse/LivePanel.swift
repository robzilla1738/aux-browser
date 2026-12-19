import AppKit
import Carbon.HIToolbox
import QuartzCore

/// Display-only messages from the Live coordinator. Only the panel's own input can submit a command.
struct LiveStatus {
    enum State: String { case ready, working, done, error }
    let state: State
    let text: String

    static func isCalmWorkingStatus(_ text: String) -> Bool {
        if text.contains("\n") || text.count > 40 { return false }
        let lower = text.lowercased()
        return lower == "watching button" || lower == "working…" || lower == "working..." || lower == "working"
            || lower == "working in the tab…" || lower == "reading the page…"
            || lower == "looking at the screen…" || lower == "thinking…"
            || lower == "transcribing…" || lower == "review in mini"
            || lower == "starting mic…" || lower == "asking aux…" || lower == "asking aux..."
    }

    static func readingTime(_ text: String, error: Bool, scrolling: Bool) -> TimeInterval {
        let floor: TimeInterval = error ? 6 : 3.5
        return max(floor, min(scrolling ? 42 : 18, 1.5 + Double(text.count) / 17))
    }

    init?(_ line: JSON) {
        guard line.count == 3, line["command"] as? String == "live",
              let raw = line["state"] as? String, let state = State(rawValue: raw),
              let text = line["text"] as? String else { return nil }
        self.state = state
        self.text = text
    }
}

struct LiveTaskItem: Equatable {
    enum State: String { case working, done, error, watching }
    let id: String
    let label: String
    let state: State
    let text: String

    var isActive: Bool { state == .working || state == .watching }

    init?(_ raw: JSON) {
        guard raw.count == 4,
              let id = raw["id"] as? String, !id.isEmpty, id.utf16.count <= 64,
              let label = raw["label"] as? String, label.utf16.count <= 160,
              let stateRaw = raw["state"] as? String, let state = State(rawValue: stateRaw),
              let text = raw["text"] as? String, text.utf16.count <= 4096 else { return nil }
        self.id = id
        self.label = label
        self.state = state
        self.text = text
    }
}

struct LiveTasks: Equatable {
    static let maxItems = 16
    let tasks: [LiveTaskItem]

    var activeCount: Int { tasks.filter(\.isActive).count }
    var hasWorking: Bool { tasks.contains(where: \.isActive) }
    var showsStack: Bool { tasks.count >= 2 }

    init(tasks: [LiveTaskItem] = []) {
        self.tasks = tasks
    }

    init?(_ line: JSON) {
        guard line.count == 2, line["command"] as? String == "liveTasks",
              let rawList = line["tasks"] as? [Any], rawList.count <= Self.maxItems else { return nil }
        var parsed: [LiveTaskItem] = []
        parsed.reserveCapacity(rawList.count)
        for entry in rawList {
            guard let dict = entry as? JSON, let item = LiveTaskItem(dict) else { return nil }
            parsed.append(item)
        }
        self.tasks = parsed
    }
}

struct LiveDodge: Equatable {
    let hide: Bool

    init?(_ line: JSON) {
        guard line.count == 2, line["command"] as? String == "liveDodge",
              let raw = line["hide"] as? NSNumber,
              CFGetTypeID(raw) == CFBooleanGetTypeID() else { return nil }
        self.hide = raw.boolValue
    }
}

struct LiveEscape {
    private var last: TimeInterval?

    mutating func isStop(at time: TimeInterval) -> Bool {
        defer { last = time }
        guard let last else { return false }
        return time > last && time - last <= 0.5
    }
}

/// Mark work pending locally so a fast correction can interrupt before the first
/// daemon progress event. Interrupting an idle session discards "do that" context.
struct LiveWork {
    private var pending = false
    private(set) var active = false

    mutating func submitted() {
        pending = true
        active = true
    }

    mutating func receive(_ state: LiveStatus.State) {
        // A completion for the previous task may already be in the pipe.
        if pending && state != .working && state != .ready { return }
        pending = false
        active = state == .working
    }

    mutating func interrupt() -> Bool {
        defer { pending = false; active = false }
        return active
    }
}

/// Resolve a transcript by its own audio source. A silent or dropped phrase
/// must never consume the following phrase's target.
struct LiveSpokenTargets<Capture> {
    private var captures: [LiveUtterance: Capture] = [:]
    private var ended: [LiveUtterance: TimeInterval] = [:]
    private var active: LiveUtterance?

    mutating func began(_ id: LiveUtterance, capture: Capture, at now: TimeInterval) -> [Capture] {
        let expired = ended.compactMap { now - $0.value > 15 ? $0.key : nil }
        var discarded = expired.compactMap { take($0, consume: true) }
        if let replaced = captures.updateValue(capture, forKey: id) { discarded.append(replaced) }
        ended[id] = nil
        active = id
        return discarded
    }

    mutating func end(at now: TimeInterval) {
        if let active, captures[active] != nil { ended[active] = now }
        active = nil
    }

    mutating func take(_ id: LiveUtterance, consume: Bool) -> Capture? {
        guard consume else { return captures[id] }
        ended[id] = nil
        return captures.removeValue(forKey: id)
    }

    mutating func clear() {
        self = Self()
    }
}

/// Pure, lightweight typography formatter & exact layout measurer for Slipstream replies.
enum LiveFormatting {
    static let bodyFontSize: CGFloat = 13.5

    /// Truncates to at most `maxUnits` UTF-16 code units without splitting surrogate pairs,
    /// matching JS `string.length` limits in the daemon's Zod schema.
    static func truncateUtf16(_ raw: String, maxUnits: Int) -> String {
        guard maxUnits > 0, raw.utf16.count > maxUnits else { return raw }
        var end = raw.startIndex
        var units = 0
        for scalar in raw.unicodeScalars {
            let cost = scalar.utf16.count
            if units + cost > maxUnits { break }
            units += cost
            end = raw.unicodeScalars.index(after: end)
        }
        return String(raw[..<end])
    }

    static func stripResidualMarkup(_ raw: String) -> String {
        var text = raw.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        if text.contains("<citation") {
            if let paired = try? NSRegularExpression(pattern: "<citation\\b[^>]*>([\\s\\S]*?)</citation>", options: .caseInsensitive) {
                let range = NSRange(text.startIndex..<text.endIndex, in: text)
                text = paired.stringByReplacingMatches(in: text, range: range, withTemplate: "$1")
            }
            if let selfClosing = try? NSRegularExpression(pattern: "<citation\\b[^>]*/>", options: .caseInsensitive) {
                let range = NSRange(text.startIndex..<text.endIndex, in: text)
                text = selfClosing.stringByReplacingMatches(in: text, range: range, withTemplate: "")
            }
        }
        while text.contains("\n\n\n") {
            text = text.replacingOccurrences(of: "\n\n\n", with: "\n\n")
        }
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func attributed(_ raw: String, fontSize: CGFloat = bodyFontSize, color: NSColor,
                           codeBackground: NSColor) -> NSAttributedString {
        let cleaned = stripResidualMarkup(raw)
        guard !cleaned.isEmpty else { return NSAttributedString() }

        let regular = NSFont.systemFont(ofSize: fontSize, weight: .regular)
        let bold = NSFont.systemFont(ofSize: fontSize, weight: .semibold)
        let mono = NSFont.monospacedSystemFont(ofSize: max(11, fontSize - 1), weight: .regular)

        let normalParagraph = NSMutableParagraphStyle()
        normalParagraph.lineHeightMultiple = 1.38
        normalParagraph.paragraphSpacing = 6
        normalParagraph.lineBreakMode = .byWordWrapping

        let bulletParagraph = NSMutableParagraphStyle()
        bulletParagraph.lineHeightMultiple = 1.36
        bulletParagraph.paragraphSpacing = 4
        bulletParagraph.firstLineHeadIndent = 0
        bulletParagraph.headIndent = 14
        bulletParagraph.tabStops = [NSTextTab(textAlignment: .left, location: 14)]
        bulletParagraph.lineBreakMode = .byWordWrapping

        let lines = cleaned.components(separatedBy: "\n")
        let output = NSMutableAttributedString()
        var pendingSpacer = false

        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty {
                pendingSpacer = output.length > 0
                continue
            }
            if output.length > 0 {
                output.append(NSAttributedString(string: pendingSpacer ? "\n\n" : "\n", attributes: [
                    .font: regular,
                    .foregroundColor: color,
                    .paragraphStyle: normalParagraph,
                ]))
                pendingSpacer = false
            }

            let bulletBody: String?
            if trimmed.hasPrefix("• ") {
                bulletBody = String(trimmed.dropFirst(2))
            } else if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") {
                bulletBody = String(trimmed.dropFirst(2))
            } else {
                bulletBody = nil
            }

            if let body = bulletBody {
                let prefix = NSAttributedString(string: "•\t", attributes: [
                    .font: bold,
                    .foregroundColor: color.withAlphaComponent(0.72),
                    .paragraphStyle: bulletParagraph,
                ])
                output.append(prefix)
                appendInline(body, to: output, regular: regular, bold: bold, mono: mono,
                             color: color, codeBackground: codeBackground, paragraph: bulletParagraph)
            } else {
                appendInline(trimmed, to: output, regular: regular, bold: bold, mono: mono,
                             color: color, codeBackground: codeBackground, paragraph: normalParagraph)
            }
        }
        return output
    }

    /// Exact pixel height matching `NSTextView` layout (zero clipped descenders or wrapped lines).
    static func measureHeight(of attributed: NSAttributedString, width: CGFloat) -> CGFloat {
        guard attributed.length > 0, width > 0 else { return 0 }
        let storage = NSTextStorage(attributedString: attributed)
        let container = NSTextContainer(size: NSSize(width: width, height: .greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        let layout = NSLayoutManager()
        layout.addTextContainer(container)
        storage.addLayoutManager(layout)
        layout.ensureLayout(for: container)
        return ceil(layout.usedRect(for: container).height)
    }

    private static func appendInline(_ text: String, to output: NSMutableAttributedString,
                                     regular: NSFont, bold: NSFont, mono: NSFont,
                                     color: NSColor, codeBackground: NSColor, paragraph: NSParagraphStyle) {
        let baseAttrs: [NSAttributedString.Key: Any] = [
            .font: regular,
            .foregroundColor: color,
            .paragraphStyle: paragraph,
        ]
        var index = text.startIndex
        var plainStart = index

        func flushPlain(upTo end: String.Index) {
            guard plainStart < end else { return }
            output.append(NSAttributedString(string: String(text[plainStart..<end]), attributes: baseAttrs))
        }

        while index < text.endIndex {
            let ch = text[index]
            if ch == "`" {
                let contentStart = text.index(after: index)
                if let closing = text[contentStart...].firstIndex(of: "`"), closing > contentStart {
                    flushPlain(upTo: index)
                    let code = String(text[contentStart..<closing])
                    output.append(NSAttributedString(string: code, attributes: [
                        .font: mono,
                        .foregroundColor: color,
                        .backgroundColor: codeBackground,
                        .paragraphStyle: paragraph,
                    ]))
                    index = text.index(after: closing)
                    plainStart = index
                    continue
                }
            } else if ch == "*" {
                let next = text.index(after: index)
                if next < text.endIndex, text[next] == "*" {
                    let contentStart = text.index(after: next)
                    if contentStart < text.endIndex,
                       let closing = text[contentStart...].range(of: "**"),
                       closing.lowerBound > contentStart {
                        flushPlain(upTo: index)
                        let strong = String(text[contentStart..<closing.lowerBound])
                        output.append(NSAttributedString(string: strong, attributes: [
                            .font: bold,
                            .foregroundColor: color,
                            .paragraphStyle: paragraph,
                        ]))
                        index = closing.upperBound
                        plainStart = index
                        continue
                    }
                }
            }
            index = text.index(after: index)
        }
        flushPlain(upTo: text.endIndex)
    }
}

/// Crisp 5-bar native voice waveform driven by throttled ~20 Hz audio levels (honors Reduce Motion).
private final class LiveWaveformView: NSView {
    private static let barCount = 5
    private static let barWidth: CGFloat = 2.5
    private static let barGap: CGFloat = 2.5
    private static let weights: [CGFloat] = [0.46, 0.82, 1.0, 0.76, 0.44]

    static let preferredSize = NSSize(
        width: CGFloat(barCount) * barWidth + CGFloat(barCount - 1) * barGap,
        height: 14
    )

    private var bars: [CALayer] = []
    private var smoothed: [CGFloat] = Array(repeating: 0, count: barCount)
    private var tick: Int = 0
    private var speaking = false
    private var tint: NSColor = LiveStyle.accentColor

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        for _ in 0..<Self.barCount {
            let bar = CALayer()
            bar.cornerRadius = Self.barWidth / 2
            bar.cornerCurve = .continuous
            layer?.addSublayer(bar)
            bars.append(bar)
        }
        renderBars()
    }

    required init?(coder: NSCoder) { nil }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        renderBars()
    }

    func setTint(_ color: NSColor) {
        tint = color
        renderBars()
    }

    func setLevel(_ level: Float, speaking: Bool) {
        self.speaking = speaking
        tick &+= 1
        let clamped = CGFloat(min(1, max(0, level)))
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        for i in 0..<Self.barCount {
            let target: CGFloat
            if reduceMotion {
                target = speaking ? 0.55 * Self.weights[i] : 0.18
            } else {
                let phase = sin(Double(tick) * 0.55 + Double(i) * 1.15) * 0.14
                let raw = max(0, min(1, clamped * Self.weights[i] + CGFloat(phase) * clamped))
                target = speaking ? max(0.22 * Self.weights[i], raw) : max(0.08, raw * 0.45)
            }
            let alpha: CGFloat = target > smoothed[i] ? 0.58 : 0.28
            smoothed[i] += (target - smoothed[i]) * alpha
        }
        renderBars()
    }

    func reset() {
        speaking = false
        for i in 0..<Self.barCount { smoothed[i] = 0 }
        renderBars()
    }

    private func renderBars() {
        let minH: CGFloat = 3
        let maxH = max(minH, bounds.height)
        let color = (speaking ? tint : tint.withAlphaComponent(0.48)).cgColor
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for i in 0..<Self.barCount {
            let h = (minH + (maxH - minH) * smoothed[i]).rounded()
            let x = CGFloat(i) * (Self.barWidth + Self.barGap)
            let y = ((bounds.height - h) / 2).rounded()
            bars[i].frame = CGRect(x: x, y: y, width: Self.barWidth, height: h)
            bars[i].backgroundColor = color
        }
        CATransaction.commit()
    }
}

/// Non-flipped wrapper around the answer scroll view that applies a subtle bottom fade mask when scrollable.
private final class LiveScrollFadeView: NSView {
    private let fadeLayer = CAGradientLayer()
    private var fadeActive = false

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        fadeLayer.startPoint = CGPoint(x: 0.5, y: 1.0) // top (non-flipped)
        fadeLayer.endPoint = CGPoint(x: 0.5, y: 0.0)   // bottom
        fadeLayer.colors = [NSColor.black.cgColor, NSColor.black.cgColor, NSColor.clear.cgColor]
    }

    required init?(coder: NSCoder) { nil }

    override func layout() {
        super.layout()
        syncMask()
    }

    func setFadeActive(_ active: Bool) {
        guard fadeActive != active || active else { return }
        fadeActive = active
        syncMask()
    }

    private func syncMask() {
        guard fadeActive, bounds.height > 28 else {
            layer?.mask = nil
            return
        }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        fadeLayer.frame = bounds
        let stop = max(0, min(1, 1.0 - 24.0 / bounds.height))
        fadeLayer.locations = [0.0, NSNumber(value: Double(stop)), 1.0]
        layer?.mask = fadeLayer
        CATransaction.commit()
    }
}

/// Single cohesive, morphing glass HUD for Slipstream: compact pill at rest, expanding cleanly
/// downward in-place for inline typing or formatted replies with zero detached dropdowns.
final class LivePanel: NSObject, NSWindowDelegate, NSTextFieldDelegate {
    private final class FlippedView: NSView {
        override var isFlipped: Bool { true }
    }

    /// Adaptive subtle scrim behind glass controls so light/dark text always meets >= 4.5:1 AA contrast.
    private final class ScrimView: NSView {
        var paper: LiveStyle.Paper = .glass { didSet { paint() } }
        var radius: CGFloat = 18 { didSet { layer?.cornerRadius = radius } }

        override init(frame frameRect: NSRect) {
            super.init(frame: frameRect)
            wantsLayer = true
            layer?.cornerCurve = .continuous
            layer?.borderWidth = 0.5
        }

        required init?(coder: NSCoder) { nil }

        override func viewDidChangeEffectiveAppearance() {
            super.viewDidChangeEffectiveAppearance()
            paint()
        }

        func paint() {
            effectiveAppearance.performAsCurrentDrawingAppearance {
                if paper == .glass {
                    let dark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                    layer?.backgroundColor = (dark
                        ? NSColor(white: 0.08, alpha: 0.44)
                        : NSColor(white: 0.98, alpha: 0.52)).cgColor
                    layer?.borderColor = (dark
                        ? NSColor.white.withAlphaComponent(0.14)
                        : NSColor.black.withAlphaComponent(0.08)).cgColor
                } else {
                    layer?.backgroundColor = paper.color.withAlphaComponent(0.92).cgColor
                    layer?.borderColor = NSColor.black.withAlphaComponent(0.08).cgColor
                }
            }
        }
    }

    private final class Surface: NSPanel {
        private var glassRadius: CGFloat = 18
        private var scrim: ScrimView?

        init(title: String, size: NSSize) {
            super.init(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless, .nonactivatingPanel],
                       backing: .buffered, defer: false)
            self.title = title
            isFloatingPanel = true
            becomesKeyOnlyIfNeeded = true
            isReleasedWhenClosed = false
            isOpaque = false
            hasShadow = true
            backgroundColor = .clear
            hidesOnDeactivate = false
            level = .statusBar
            collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .stationary]
            animationBehavior = .none
        }

        override var canBecomeKey: Bool { !becomesKeyOnlyIfNeeded }
        override var canBecomeMain: Bool { false }

        func setInputFocusable(_ focusable: Bool) {
            becomesKeyOnlyIfNeeded = !focusable
            // Keep unfinished typed commands private during screen sharing; show the idle HUD normally.
            sharingType = focusable ? .none : .readOnly
        }

        func paint(_ paper: LiveStyle.Paper) {
            let color = paper == .glass ? nil : paper.color
            appearance = color == nil ? nil : NSAppearance(named: .vibrantLight)
            if #available(macOS 26, *), let glass = contentView as? NSGlassEffectView {
                glass.tintColor = color
            }
            scrim?.paper = paper
        }

        func installGlass(radius: CGFloat) -> FlippedView {
            glassRadius = radius
            let bounds = NSRect(origin: .zero, size: frame.size)
            let scrimView = ScrimView(frame: bounds)
            scrimView.radius = radius
            scrimView.autoresizingMask = [.width, .height]
            scrim = scrimView

            let root = FlippedView(frame: bounds)
            root.autoresizingMask = [.width, .height]

            if #available(macOS 26, *) {
                let glass = NSGlassEffectView(frame: bounds)
                glass.style = .clear
                glass.cornerRadius = radius
                glass.autoresizingMask = [.width, .height]
                let host = NSView(frame: bounds)
                host.autoresizingMask = [.width, .height]
                host.addSubview(scrimView)
                host.addSubview(root)
                glass.contentView = host
                contentView = glass
                scrimView.paint()
                return root
            }

            let blur = NSVisualEffectView(frame: bounds)
            blur.material = .popover
            blur.state = .active
            blur.blendingMode = .behindWindow
            blur.autoresizingMask = [.width, .height]
            blur.addSubview(scrimView)
            blur.addSubview(root)
            blur.maskImage = Self.roundedMask(size: frame.size, radius: radius)
            contentView = blur
            scrimView.paint()
            return root
        }

        func setGeometry(size: NSSize, top: CGFloat, midX: CGFloat) {
            let origin = NSPoint(x: (midX - size.width / 2).rounded(), y: (top - size.height).rounded())
            let targetFrame = NSRect(origin: origin, size: size)
            let sizeChanged = frame.size != size
            setFrame(targetFrame, display: true)
            guard sizeChanged else { return }
            let bounds = NSRect(origin: .zero, size: size)
            if #available(macOS 26, *), let glass = contentView as? NSGlassEffectView {
                glass.frame = bounds
                glass.contentView?.frame = bounds
            } else if let blur = contentView as? NSVisualEffectView {
                blur.frame = bounds
                blur.maskImage = Self.roundedMask(size: size, radius: glassRadius)
            }
            scrim?.frame = bounds
        }

        private static func roundedMask(size: NSSize, radius: CGFloat) -> NSImage {
            NSImage(size: size, flipped: false) { bounds in
                NSColor.black.setFill()
                NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius).fill()
                return true
            }
        }
    }

    private final class TargetCapture {
        var snapshot: JSON
        var resolving = false
        var onResolved: ((JSON) -> Void)?

        init(snapshot: JSON) {
            self.snapshot = snapshot
        }
    }

    // Unified HUD geometry constants.
    private static let compactWidth: CGFloat = 304
    private static let expandedWidth: CGFloat = 420
    private static let headerHeight: CGFloat = 52
    private static let editorHeight: CGFloat = 46
    private static let answerPadLeft: CGFloat = 16
    private static let answerPadRight: CGFloat = 40
    private static let answerPadY: CGFloat = 14
    private static let answerMaxHeight: CGFloat = 280
    private static let cornerRadius: CGFloat = 18

    private let panel = Surface(title: "Slipstream by Aux", size: NSSize(width: compactWidth, height: headerHeight))
    private var root: FlippedView!

    // Header bar controls (always anchored to top `headerHeight`).
    private let badge = NSButton()
    private let name = NSTextField(labelWithString: "Slipstream")
    private let taskButton = NSButton()
    private let waveform = LiveWaveformView(frame: NSRect(origin: .zero, size: LiveWaveformView.preferredSize))
    private let label = NSTextField(labelWithString: "")
    private let editButton = NSButton()
    private let mic = NSButton()
    private let stopButton = NSButton()

    // Shared subtle hairline between header and expanded section.
    private let divider = NSView()

    // Inline editor drawer (inside the same unified surface).
    private let editorSection = FlippedView()
    private let field = NSTextField()
    private let sendButton = NSButton()
    private var editorOpen = false

    // Inline answer drawer (inside the same unified surface).
    private let answerSection = FlippedView()
    private let answerFade = LiveScrollFadeView()
    private let answerScroll = NSScrollView()
    private let answerTextView = NSTextView()
    private let answerDismiss = NSButton()
    private var answerVisible = false
    private var answerText = ""
    private var answerError = false
    private var answerFullHeight: CGFloat = 0
    private var answerViewportHeight: CGFloat = 0
    private var dismissAnswer: DispatchWorkItem?

    // Styling & session state.
    private var style = LiveStyle()
    private var takeover = LiveTakeover()
    private var lastReply = ""
    private var tasks = LiveTasks()
    private var dodged = false
    private var requests = LiveVoiceRequests()
    private var gapTimer: (head: UUID, work: DispatchWorkItem)?
    private var deferredStatus: LiveStatus?
    private var speechSequence = 0
    private var recognitionCapture: (id: LiveUtterance?, capture: TargetCapture)?
    private var speech: LiveSpeech?
    private var voiceMode: LiveVoice.Mode?
    private var listening = false
    private var hearingSpeech = false
    private let micHelp = "Start listening · Click again to stop"
    private var status: LiveStatus
    private var escape = LiveEscape()
    private var monitors: [Any] = []
    private var screen: NSScreen?
    private var targetEpoch = 0
    private var editorCapture: TargetCapture?
    private var spokenTargets = LiveSpokenTargets<TargetCapture>()
    private var work = LiveWork()
    private let onStop: () -> Void

    init(status: LiveStatus, onStop: @escaping () -> Void) {
        self.status = status
        self.onStop = onStop
        super.init()
        configureSurface()
        layoutHUD()
        watchEscape()
        NotificationCenter.default.addObserver(self, selector: #selector(position),
                                               name: NSApplication.didChangeScreenParametersNotification, object: nil)
        let workspace = NSWorkspace.shared.notificationCenter
        for notification in [NSWorkspace.willSleepNotification, NSWorkspace.sessionDidResignActiveNotification] {
            workspace.addObserver(self, selector: #selector(stop), name: notification, object: nil)
        }
        update(status)
        panel.orderFront(nil)
        panel.displayIfNeeded()
        Output.send("live", ["event": "ready"])
    }

    private func configureSurface() {
        panel.delegate = self
        root = panel.installGlass(radius: Self.cornerRadius)

        // Brand badge (no dropdown menu; tapping quietly toggles last reply if available).
        badge.frame = NSRect(x: 10, y: 9, width: 34, height: 34)
        badge.isBordered = false
        badge.title = ""
        badge.imagePosition = .imageOnly
        badge.image = NSImage(size: badge.frame.size, flipped: false) { rect in
            let path = NSBezierPath(roundedRect: rect, xRadius: 11, yRadius: 11)
            let sea = NSColor(srgbRed: 0.04, green: 0.28, blue: 0.80, alpha: 1)
            let sky = NSColor(srgbRed: 0.24, green: 0.76, blue: 0.99, alpha: 1)
            NSGradient(starting: sea, ending: sky)?.draw(in: path, angle: 65)
            let mark = Bundle.main.image(forResource: "SlipstreamMark") ?? Bundle.main.image(forResource: "MenuBarIcon")
            mark?.draw(in: rect.insetBy(dx: 3, dy: 3))
            return true
        }
        badge.setAccessibilityLabel("Slipstream by Aux")
        badge.toolTip = "Slipstream by Aux"
        badge.target = self
        badge.action = #selector(toggleLastReply)
        root.addSubview(badge)

        // Header title & calm status line (never renders raw interim or spoken transcript text).
        name.font = .systemFont(ofSize: 13.5, weight: .semibold)
        let titleWidth = min(104, ceil(name.intrinsicContentSize.width) + 2)
        name.frame = NSRect(x: 52, y: 9, width: titleWidth, height: 17)
        root.addSubview(name)

        waveform.isHidden = true
        root.addSubview(waveform)

        label.font = .systemFont(ofSize: 12, weight: .regular)
        label.lineBreakMode = .byTruncatingTail
        root.addSubview(label)

        // Click anywhere in center header to open inline command input.
        editButton.title = ""
        editButton.isBordered = false
        editButton.target = self
        editButton.action = #selector(toggleEditor)
        editButton.setAccessibilityLabel("Type a command")
        root.addSubview(editButton)

        // Compact active-task cancel pill sits ABOVE editButton in z-order so clicks cancel tasks instead of opening the editor.
        taskButton.isBordered = false
        taskButton.wantsLayer = true
        taskButton.layer?.cornerRadius = 8.5
        taskButton.layer?.cornerCurve = .continuous
        taskButton.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .semibold)
        taskButton.target = self
        taskButton.action = #selector(cancelActiveTask)
        taskButton.isHidden = true
        root.addSubview(taskButton)

        // Header action buttons (same 34x34 size, clean alignment).
        configureMic()
        root.addSubview(mic)

        configureButton(stopButton, symbol: "stop.fill", size: 12, title: "Stop Slipstream", action: #selector(stop))
        stopButton.sendAction(on: .leftMouseDown)
        root.addSubview(stopButton)

        // Subtle separator between header and expanded section.
        divider.wantsLayer = true
        divider.isHidden = true
        root.addSubview(divider)

        // Inline editor section.
        editorSection.isHidden = true
        field.placeholderString = "Ask Aux…"
        field.setAccessibilityLabel("Command")
        field.font = .systemFont(ofSize: 14, weight: .regular)
        field.isBordered = false
        field.drawsBackground = false
        field.usesSingleLineMode = true
        field.focusRingType = .none
        field.delegate = self
        editorSection.addSubview(field)

        configureButton(sendButton, symbol: "arrow.up.circle.fill", size: 21, title: "Submit command",
                        action: #selector(submitField), cornerRadius: 10)
        editorSection.addSubview(sendButton)
        root.addSubview(editorSection)

        // Inline answer section (read-only selectable NSTextView + bottom scroll fade + non-overlapping dismiss).
        answerSection.isHidden = true
        answerScroll.drawsBackground = false
        answerScroll.borderType = .noBorder
        answerScroll.scrollerStyle = .overlay
        answerScroll.autohidesScrollers = true
        answerScroll.contentView.postsBoundsChangedNotifications = true
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(answerDidScroll),
            name: NSView.boundsDidChangeNotification,
            object: answerScroll.contentView
        )

        answerTextView.isEditable = false
        answerTextView.isSelectable = true
        answerTextView.isRichText = true
        answerTextView.isAutomaticLinkDetectionEnabled = false
        answerTextView.drawsBackground = false
        answerTextView.backgroundColor = .clear
        answerTextView.textContainerInset = .zero
        answerTextView.textContainer?.lineFragmentPadding = 0
        answerTextView.textContainer?.widthTracksTextView = true
        answerTextView.isHorizontallyResizable = false
        answerTextView.isVerticallyResizable = true
        answerScroll.documentView = answerTextView
        answerFade.addSubview(answerScroll)
        answerSection.addSubview(answerFade)

        answerDismiss.image = NSImage(systemSymbolName: "xmark", accessibilityDescription: "Dismiss reply")
        answerDismiss.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 10.5, weight: .semibold)
        answerDismiss.title = ""
        answerDismiss.isBordered = false
        answerDismiss.wantsLayer = true
        answerDismiss.layer?.cornerRadius = 8
        answerDismiss.layer?.cornerCurve = .continuous
        answerDismiss.target = self
        answerDismiss.action = #selector(hideAnswer)
        answerDismiss.toolTip = "Dismiss reply"
        answerDismiss.setAccessibilityLabel("Dismiss reply")
        answerSection.addSubview(answerDismiss)
        root.addSubview(answerSection)

        applyStyle()
    }

    private func configureButton(_ button: NSButton, symbol: String, size: CGFloat, title: String,
                                 action: Selector, cornerRadius: CGFloat = 11) {
        button.isBordered = false
        button.wantsLayer = true
        button.layer?.cornerRadius = cornerRadius
        button.layer?.cornerCurve = .continuous
        button.imagePosition = .imageOnly
        button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: title)
        button.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: size, weight: .medium)
        button.target = self
        button.action = action
        button.toolTip = title
        button.setAccessibilityLabel(title)
    }

    private func configureMic() {
        let icon = listening ? "waveform" : "mic.fill"
        let help = listening ? "Stop listening" : speech == nil ? micHelp : "Cancel microphone"
        configureButton(mic, symbol: icon, size: 15, title: help, action: #selector(toggleSpeech))
        let accent = LiveStyle.accentColor
        mic.contentTintColor = listening ? .white : accent
        mic.layer?.backgroundColor = (listening ? accent : accent.withAlphaComponent(0.11)).cgColor
        waveform.isHidden = !listening
        if !listening { waveform.reset() }
    }

    private func applyStyle() {
        panel.paint(style.paper)
        let primary = style.primaryTextColor
        let secondary = style.secondaryTextColor
        let accent = LiveStyle.accentColor

        name.textColor = primary
        field.textColor = primary
        label.textColor = answerError && !answerVisible ? style.errorTextColor : secondary
        stopButton.contentTintColor = primary.withAlphaComponent(0.82)
        stopButton.layer?.backgroundColor = primary.withAlphaComponent(0.08).cgColor
        sendButton.contentTintColor = accent
        divider.layer?.backgroundColor = style.separatorColor.cgColor
        answerDismiss.contentTintColor = secondary
        answerDismiss.layer?.backgroundColor = primary.withAlphaComponent(0.06).cgColor
        waveform.setTint(accent)
        taskButton.layer?.backgroundColor = accent.withAlphaComponent(0.90).cgColor
        updateTaskButtonStyle()
        configureMic()

        if answerVisible && !answerText.isEmpty {
            renderAnswerText(answerText, error: answerError)
            layoutHUD()
        }
    }

    private func updateTaskButtonStyle() {
        let active = tasks.activeCount
        let visible = active > 0
        taskButton.isHidden = !visible
        guard visible else { return }
        let title = NSAttributedString(string: "\(active) ×", attributes: [
            .font: NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .semibold),
            .foregroundColor: NSColor.white,
        ])
        taskButton.attributedTitle = title
        let width = max(30, min(52, ceil(title.size().width) + 12))
        let maxRight = currentWidth - 92
        let x = min(maxRight - width, name.frame.maxX + 6)
        taskButton.frame = NSRect(x: x, y: 9.5, width: width, height: 17)
        let hint = active == 1 ? "Cancel " + (tasks.tasks.first(where: \.isActive)?.label ?? "task") : "\(active) active tasks · Choose a task to cancel"
        taskButton.toolTip = hint
        taskButton.setAccessibilityLabel(hint)
    }

    private var currentWidth: CGFloat {
        (editorOpen || answerVisible) ? Self.expandedWidth : Self.compactWidth
    }

    private func layoutHUD() {
        let screens = NSScreen.screens
        if screen.map(screens.contains) != true {
            screen = screens.first { $0.frame.contains(NSEvent.mouseLocation) } ?? NSScreen.main
        }
        guard let screen else { return }

        let width = currentWidth
        let micX = width - 82
        let stopX = width - 42

        // Header layout.
        mic.frame = NSRect(x: micX, y: 9, width: 34, height: 34)
        stopButton.frame = NSRect(x: stopX, y: 9, width: 34, height: 34)
        editButton.frame = NSRect(x: 48, y: 4, width: max(60, micX - 54), height: 44)
        updateTaskButtonStyle()

        let statusLeft: CGFloat
        if listening {
            waveform.frame = NSRect(x: 52, y: 27, width: LiveWaveformView.preferredSize.width,
                                    height: LiveWaveformView.preferredSize.height)
            statusLeft = 52 + LiveWaveformView.preferredSize.width + 6
        } else {
            statusLeft = 52
        }
        label.frame = NSRect(x: statusLeft, y: 26, width: max(40, micX - statusLeft - 8), height: 16)

        // Expanded section layout.
        var totalHeight = Self.headerHeight
        let expanded = editorOpen || answerVisible
        divider.isHidden = !expanded
        divider.frame = NSRect(x: 14, y: Self.headerHeight, width: width - 28, height: 0.5)

        if editorOpen {
            editorSection.isHidden = false
            answerSection.isHidden = true
            editorSection.frame = NSRect(x: 0, y: Self.headerHeight + 0.5, width: width, height: Self.editorHeight)
            field.frame = NSRect(x: 16, y: 12, width: width - 64, height: 22)
            sendButton.frame = NSRect(x: width - 42, y: 7, width: 32, height: 32)
            totalHeight += 0.5 + Self.editorHeight
        } else if answerVisible {
            editorSection.isHidden = true
            answerSection.isHidden = false
            let textWidth = width - Self.answerPadLeft - Self.answerPadRight
            let sectionHeight = answerViewportHeight + Self.answerPadY * 2
            answerSection.frame = NSRect(x: 0, y: Self.headerHeight + 0.5, width: width, height: sectionHeight)
            answerFade.frame = NSRect(x: Self.answerPadLeft, y: Self.answerPadY,
                                      width: textWidth, height: answerViewportHeight)
            answerScroll.frame = answerFade.bounds
            answerScroll.hasVerticalScroller = answerFullHeight > answerViewportHeight
            answerTextView.frame = NSRect(x: 0, y: 0, width: textWidth, height: answerFullHeight)
            answerDismiss.frame = NSRect(x: width - 34, y: 10, width: 24, height: 24)
            totalHeight += 0.5 + sectionHeight
        } else {
            editorSection.isHidden = true
            answerSection.isHidden = true
        }

        let visible = screen.visibleFrame
        let top = min(visible.maxY, screen.frame.maxY - screen.safeAreaInsets.top) - 8
        panel.setGeometry(size: NSSize(width: width, height: ceil(totalHeight)), top: top, midX: visible.midX)
        root.frame = NSRect(origin: .zero, size: panel.frame.size)
        updateAnswerFade()
    }

    @objc private func position() {
        layoutHUD()
    }

    private func setStyle(_ next: LiveStyle) {
        let changed = style.motion != next.motion
        style = next
        applyStyle()
        if changed {
            let mode = next.motion == .system ? "default" : next.motion == .glide ? "glide" : "instant"
            Output.send("live", ["event": "cursor", "motion": mode])
        }
        if !answerVisible && !work.active && !tasks.hasWorking {
            setStatusLabel(changed ? "Cursor: " + style.motion.rawValue : defaultIdleCaption(), error: false)
        }
    }

    @objc private func toggleLastReply() {
        guard !lastReply.isEmpty else { return }
        if answerVisible && !editorOpen && answerText == lastReply {
            hideAnswer()
        } else {
            closeEditor(restoreFocus: true)
            showAnswer(lastReply, error: false)
        }
    }

    @objc private func cancelActiveTask() {
        let active = tasks.tasks.filter(\.isActive)
        guard let only = active.first else { return }
        if active.count == 1 {
            Output.send("live", ["event": "cancelTask", "taskId": only.id])
            return
        }
        let menu = NSMenu()
        for task in active {
            let item = menu.addItem(withTitle: "Cancel " + task.label, action: #selector(cancelSelectedTask(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = task.id
        }
        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: taskButton.bounds.maxY), in: taskButton)
    }

    @objc private func cancelSelectedTask(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String,
              tasks.tasks.contains(where: { $0.id == id && $0.isActive }) else { return }
        Output.send("live", ["event": "cancelTask", "taskId": id])
    }

    func dodge(_ hide: Bool) {
        guard dodged != hide else { return }
        dodged = hide
        panel.alphaValue = dodged ? 0 : 1
        panel.ignoresMouseEvents = dodged
    }

    func update(_ next: LiveStatus) {
        status = next
        work.receive(next.state)
        if next.state == .done && !next.text.isEmpty {
            lastReply = next.text
            badge.toolTip = "Show last reply"
        }
        guard speech == nil || (listening && !hearingSpeech) else {
            deferredStatus = next
            return
        }
        deferredStatus = nil
        present(next)
    }

    private func present(_ next: LiveStatus) {
        let cleaned = next.text.trimmingCharacters(in: .whitespacesAndNewlines)
        switch next.state {
        case .ready:
            hideAnswer()
            setStatusLabel(cleaned.isEmpty || cleaned == "Ask Aux" ? defaultIdleCaption() : cleaned, error: false)
        case .working:
            // Some providers stream narration before a tool call. Reserve the
            // drawer for committed answers and failures. Short previews fit in place.
            hideAnswer()
            let preview = !cleaned.isEmpty && !shouldExpandReply(cleaned)
            setStatusLabel(preview || LiveStatus.isCalmWorkingStatus(cleaned) ? cleaned : "Working…", error: false)
        case .done:
            if cleaned.isEmpty {
                setStatusLabel(defaultIdleCaption(), error: false)
                hideAnswer()
            } else if !editorOpen && shouldExpandReply(cleaned) {
                showAnswer(cleaned, error: false)
            } else {
                hideAnswer()
                setStatusLabel(cleaned, error: false)
            }
        case .error:
            let message = cleaned.isEmpty ? "Needs attention" : cleaned
            if !editorOpen && shouldExpandReply(message) {
                showAnswer(message, error: true)
            } else {
                hideAnswer()
                setStatusLabel(message, error: true)
            }
        }
    }

    func updateTasks(_ next: LiveTasks) {
        tasks = next
        updateTaskButtonStyle()
    }

    private func defaultIdleCaption() -> String {
        if listening { return hearingSpeech ? "Listening" : "Listening…" }
        return "Ask Aux"
    }

    private var compactLabelWidth: CGFloat {
        let statusLeft: CGFloat = listening ? (52 + LiveWaveformView.preferredSize.width + 6) : 52
        return max(40, (Self.compactWidth - 82) - statusLeft - 8)
    }

    private func shouldExpandReply(_ text: String) -> Bool {
        if text.contains("\n") { return true }
        let limitWidth = compactLabelWidth
        return labelTextWidth(text) > limitWidth
    }

    private func labelTextWidth(_ text: String) -> CGFloat {
        let font = label.font ?? .systemFont(ofSize: 12)
        return ceil((text as NSString).size(withAttributes: [.font: font]).width)
    }

    private func setStatusLabel(_ text: String, error: Bool) {
        label.stringValue = text
        label.textColor = error ? style.errorTextColor : style.secondaryTextColor
        editButton.setAccessibilityHelp(text)
    }

    private func renderAnswerText(_ text: String, error: Bool) {
        let textWidth = Self.expandedWidth - Self.answerPadLeft - Self.answerPadRight
        let attributed = LiveFormatting.attributed(
            text,
            fontSize: LiveFormatting.bodyFontSize,
            color: error ? style.errorTextColor : style.primaryTextColor,
            codeBackground: style.inlineCodeBackground
        )
        answerTextView.textContainer?.containerSize = NSSize(width: textWidth, height: .greatestFiniteMagnitude)
        answerTextView.textStorage?.setAttributedString(attributed)
        answerFullHeight = max(20, LiveFormatting.measureHeight(of: attributed, width: textWidth) + 2)
        answerViewportHeight = min(Self.answerMaxHeight, answerFullHeight)
    }

    private func showAnswer(_ text: String, error: Bool) {
        answerVisible = true
        answerText = text
        answerError = error
        renderAnswerText(text, error: error)

        setStatusLabel(error ? "Needs attention" : defaultIdleCaption(), error: error)
        layoutHUD()
        answerScroll.contentView.scroll(to: .zero)
        answerScroll.reflectScrolledClipView(answerScroll.contentView)
        updateAnswerFade()

        dismissAnswer?.cancel()
        let task = DispatchWorkItem { [weak self] in self?.hideAnswer() }
        dismissAnswer = task
        let delay = LiveStatus.readingTime(text, error: error, scrolling: answerFullHeight > answerViewportHeight)
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: task)
    }

    @objc private func answerDidScroll() {
        updateAnswerFade()
    }

    private func updateAnswerFade() {
        guard answerVisible, answerFullHeight > answerViewportHeight + 1 else {
            answerFade.setFadeActive(false)
            return
        }
        let maxY = answerScroll.documentVisibleRect.maxY
        answerFade.setFadeActive(answerFullHeight - maxY > 4)
    }

    @objc private func hideAnswer() {
        dismissAnswer?.cancel()
        dismissAnswer = nil
        guard answerVisible else { return }
        answerVisible = false
        answerText = ""
        answerError = false
        answerFullHeight = 0
        answerViewportHeight = 0
        answerTextView.string = ""
        answerFade.setFadeActive(false)
        let active = tasks.tasks.last(where: \.isActive)
        let caption = active?.state == .watching ? "Watching button" : active != nil ? "Working…" : defaultIdleCaption()
        setStatusLabel(caption, error: false)
        layoutHUD()
    }

    /// Freeze the originating application before focus enters the editor or when speech begins.
    /// Captures appName immediately and enriches windowId, windowTitle, and safe non-secure selectedText off-main.
    private func makeCapture() -> TargetCapture {
        let epoch = targetEpoch
        guard let app = NSWorkspace.shared.frontmostApplication, let bundle = app.bundleIdentifier,
              app.processIdentifier != getpid() else {
            return TargetCapture(snapshot: [:])
        }
        let pid = app.processIdentifier
        var initial: JSON = ["bundleId": bundle, "pid": Int(pid)]
        if let localized = app.localizedName, !localized.isEmpty {
            initial["appName"] = LiveFormatting.truncateUtf16(localized, maxUnits: 120)
        }
        let capture = TargetCapture(snapshot: initial)
        guard AXIsProcessTrusted() else { return capture }

        let isAux = bundle == "dev.aux.browser"
        // Non-Aux apps need windowId before dispatch; Aux submits immediately while selection enriches in parallel.
        if !isAux { capture.resolving = true }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let appElement = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(appElement, isAux ? 0.12 : 0.25)

            var windowId: CGWindowID?
            var windowTitle: String?
            if !isAux, let window: AXUIElement = AX.attribute(appElement, kAXFocusedWindowAttribute) {
                windowId = AXActions.windowId(of: window)
                if let title = AX.string(window, kAXTitleAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !title.isEmpty {
                    windowTitle = LiveFormatting.truncateUtf16(title, maxUnits: 240)
                }
            }
            let selected = Self.safeSelectedText(for: appElement)

            DispatchQueue.main.async {
                guard let self, self.targetEpoch == epoch else { return }
                capture.resolving = false
                if let windowId, windowId != 0 { capture.snapshot["windowId"] = Int(windowId) }
                if let windowTitle { capture.snapshot["windowTitle"] = windowTitle }
                if let selected { capture.snapshot["selectedText"] = selected }
                let callback = capture.onResolved
                capture.onResolved = nil
                callback?(capture.snapshot)
            }
        }
        return capture
    }

    /// Reads selected text from the focused control only when it is NOT a password/secure field.
    private static func safeSelectedText(for appElement: AXUIElement) -> String? {
        guard let focused: AXUIElement = AX.attribute(appElement, kAXFocusedUIElementAttribute),
              !AX.isSecure(focused),
              let raw = AX.string(focused, kAXSelectedTextAttribute) else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let clamped = LiveFormatting.truncateUtf16(trimmed, maxUnits: 500)
        return clamped.isEmpty ? nil : clamped
    }

    private func invalidateTargets() {
        targetEpoch += 1
        editorCapture = nil
        spokenTargets.clear()
    }

    @objc private func toggleEditor() {
        if editorOpen {
            closeEditor(restoreFocus: true)
            return
        }
        hideAnswer()
        editorCapture = makeCapture()
        editorOpen = true
        panel.setInputFocusable(true)
        layoutHUD()
        panel.makeKeyAndOrderFront(nil)
        panel.makeFirstResponder(field)
    }

    private func closeEditor(restoreFocus: Bool) {
        guard editorOpen else { return }
        editorOpen = false
        panel.setInputFocusable(false)
        if restoreFocus && panel.isKeyWindow {
            panel.resignKey()
        }
        layoutHUD()
    }

    func windowDidResignKey(_ notification: Notification) {
        closeEditor(restoreFocus: false)
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        guard commandSelector == #selector(NSResponder.insertNewline(_:)) else { return false }
        submitField()
        return true
    }

    @objc private func submitField() {
        let text = field.stringValue
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        field.stringValue = ""
        let capture = editorCapture
        editorCapture = nil
        closeEditor(restoreFocus: true)
        submit(text, capture: capture, spoken: false)
    }

    private func submit(_ text: String, capture: TargetCapture?, spoken: Bool) {
        var next = style
        if next.apply(text) {
            if let capture { discardSpeechTarget(capture.snapshot) }
            setStyle(next)
            return
        }
        setStatusLabel("Working…", error: false)
        if let capture, capture.resolving {
            let previous = capture.onResolved
            let microphone = requests.microphone
            capture.onResolved = { [weak self] target in
                previous?(target)
                guard let self, !spoken || self.requests.microphone == microphone else { return }
                self.dispatchSubmit(text, target: target, spoken: spoken)
            }
            return
        }
        dispatchSubmit(text, target: capture?.snapshot ?? [:], spoken: spoken)
    }

    private func submit(_ text: String, target: JSON, spoken: Bool) {
        var next = style
        if next.apply(text) {
            discardSpeechTarget(target)
            setStyle(next)
            return
        }
        setStatusLabel("Working…", error: false)
        dispatchSubmit(text, target: target, spoken: spoken)
    }

    private func dispatchSubmit(_ text: String, target: JSON, spoken: Bool) {
        deferredStatus = nil
        takeover.arm(at: NSEvent.mouseLocation)
        work.submitted()
        var event = target
        event["event"] = "submit"
        event["text"] = text
        if spoken { event["spoken"] = true }
        Output.send("live", event)
    }

    @objc private func toggleSpeech() {
        if speech != nil { return cancelSpeech() }
        closeEditor(restoreFocus: true)
        setStatusLabel("Starting mic…", error: false)
        speech = LiveSpeech()
        configureMic()
        layoutHUD()
        Output.send("live", ["event": "voice", "id": requests.start().uuidString])
    }

    func startSpeech(_ voice: LiveVoice) {
        guard voice.id == requests.microphone, let session = speech, !listening else { return }
        voiceMode = voice.mode
        session.start(voice) { [weak self, weak session] event in
            guard let self, let session, session === self.speech else { return }
            switch event {
            case .listening:
                self.listening = true
                self.hearingSpeech = false
                self.configureMic()
                self.layoutHUD()
                self.restoreStatusAfterSpeech()
            case .began(let id):
                self.beganSpeaking(id)
            case .ended:
                self.endedSpeaking()
            case .activity(let id):
                // Recognition without an acoustic onset is still usable. Keep
                // its identity separate from every ended phrase.
                if !self.hearingSpeech, self.recognitionCapture == nil,
                   id.flatMap({ self.spokenTargets.take($0, consume: false) }) == nil {
                    self.recognitionCapture = (id, self.makeCapture())
                }
            case .level(let level):
                self.waveform.setLevel(level, speaking: self.hearingSpeech)
            case .command(let text, let id):
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty else { return }
                let capture = id.flatMap { self.spokenTargets.take($0, consume: true) }
                    ?? self.takeRecognitionCapture(id) ?? self.makeCapture()
                if self.voiceMode == .system {
                    self.submit(trimmed, capture: capture, spoken: true)
                } else {
                    self.transcribeRawText(trimmed, capture: capture)
                }
            case .audio(let pcm, let isFinal):
                self.sendAudioChunk(pcm, isFinal: isFinal)
            case .error(let message):
                self.cancelSpeech()
                self.showAnswer(message, error: true)
            }
        }
    }

    private func takeRecognitionCapture(_ id: LiveUtterance?) -> TargetCapture? {
        guard recognitionCapture?.id == id else { return nil }
        defer { recognitionCapture = nil }
        return recognitionCapture?.capture
    }

    private func discardSpeechTarget(_ target: JSON) {
        guard let sequence = target["utterance"] as? Int else { return }
        Output.send("live", ["event": "speechDiscard", "utterance": sequence])
    }

    private func transcribeRawText(_ value: String, capture: TargetCapture) {
        guard let microphone = requests.microphone else { return }
        let id = requests.request(target: capture.snapshot)
        if capture.resolving {
            let previous = capture.onResolved
            capture.onResolved = { [weak self] target in
                previous?(target)
                self?.requests.updateTarget(target, for: id)
            }
        }
        Output.send("live", ["event": "transcribe", "microphone": microphone.uuidString,
                             "id": id.uuidString, "rawText": value])
    }

    /// Streams >14 s continuation chunks under one utterance ID (`more: true`), then finalizes on `.ended`.
    private func sendAudioChunk(_ pcm: Data, isFinal: Bool) {
        guard let microphone = requests.microphone else { return }
        let continuing = requests.activeUtterance != nil
        guard !pcm.isEmpty || continuing else { return }
        let capture: TargetCapture?
        if continuing {
            if isFinal { _ = spokenTargets.take(.clip, consume: true) }
            capture = nil
        } else {
            capture = spokenTargets.take(.clip, consume: isFinal) ?? makeCapture()
        }
        let outcome = requests.utterance(target: capture?.snapshot ?? [:], isFinal: isFinal)
        if outcome.created, let capture, capture.resolving {
            let id = outcome.id
            let previous = capture.onResolved
            capture.onResolved = { [weak self] target in
                previous?(target)
                self?.requests.updateTarget(target, for: id)
            }
        }
        if isFinal && !hearingSpeech {
            setStatusLabel("Transcribing…", error: false)
        }
        var payload: JSON = [
            "event": "transcribe",
            "microphone": microphone.uuidString,
            "id": outcome.id.uuidString,
        ]
        if !pcm.isEmpty { payload["pcm"] = pcm.base64EncodedString() }
        if !isFinal { payload["more"] = true }
        Output.send("live", payload)
    }

    func transcribed(_ reply: LiveTranscript) {
        if reply.failed && reply.id == requests.microphone {
            hearingSpeech = false
            cancelSpeech()
            let detail = reply.text.trimmingCharacters(in: .whitespacesAndNewlines)
            showAnswer(detail.isEmpty ? "Check Dictation in Settings › Voice" : detail, error: true)
            return
        }
        let outcome = requests.receive(reply)
        guard outcome.accepted else { return }
        deliver(outcome.ready)
    }

    private func deliver(_ completed: [LiveVoiceRequests.Completed]) {
        if gapTimer?.head != requests.blockedHead {
            gapTimer?.work.cancel()
            gapTimer = nil
            if let head = requests.blockedHead {
                let work = DispatchWorkItem { [weak self] in
                    guard let self, self.gapTimer?.head == head else { return }
                    self.gapTimer = nil
                    let ready = self.requests.releaseGap(at: head)
                    self.deliver(ready)
                }
                gapTimer = (head, work)
                DispatchQueue.main.asyncAfter(deadline: .now() + LiveVoiceRequests.reorderWindow, execute: work)
            }
        }
        for item in completed {
            if item.reply.failed || item.reply.text.isEmpty { discardSpeechTarget(item.target) }
            if item.reply.failed {
                // Keep the mic alive on transient per-utterance STT errors; show actionable feedback cleanly.
                let detail = item.reply.text.trimmingCharacters(in: .whitespacesAndNewlines)
                showAnswer(detail.isEmpty ? "Transcription failed · Check Settings › Voice" : detail,
                           error: true)
                continue
            }
            if item.reply.text.isEmpty {
                if !hearingSpeech && !work.active && !tasks.hasWorking && requests.pending.isEmpty {
                    setStatusLabel("Listening…", error: false)
                }
            } else {
                submit(item.reply.text, target: item.target, spoken: false)
            }
        }
    }

    private func beganSpeaking(_ id: LiveUtterance) {
        hearingSpeech = true
        setStatusLabel("Listening", error: false)
        let capture = takeRecognitionCapture(id) ?? makeCapture()
        recognitionCapture = nil
        speechSequence += 1
        capture.snapshot["utterance"] = speechSequence
        for discarded in spokenTargets.began(id, capture: capture, at: ProcessInfo.processInfo.systemUptime) {
            discardSpeechTarget(discarded.snapshot)
        }
        var event = capture.snapshot
        event["event"] = "speechStart"
        Output.send("live", event)
    }

    private func endedSpeaking() {
        hearingSpeech = false
        waveform.setLevel(0, speaking: false)
        spokenTargets.end(at: ProcessInfo.processInfo.systemUptime)
        restoreStatusAfterSpeech()
    }

    private func restoreStatusAfterSpeech() {
        if let next = deferredStatus {
            deferredStatus = nil
            present(next)
        } else if !work.active && !tasks.hasWorking && requests.pending.isEmpty {
            setStatusLabel(defaultIdleCaption(), error: false)
        }
    }

    private func clearSpeechState() {
        gapTimer?.work.cancel()
        gapTimer = nil
        recognitionCapture = nil
        deferredStatus = nil
        spokenTargets.clear()
        hearingSpeech = false
        waveform.reset()
    }

    private func cancelSpeech() {
        guard let session = speech else { return }
        clearSpeechState()
        requests.stop()
        Output.send("live", ["event": "mute"])
        speech = nil
        voiceMode = nil
        listening = false
        hearingSpeech = false
        session.cancel()
        configureMic()
        layoutHUD()
        if !answerVisible {
            let idle = status.text.isEmpty || shouldExpandReply(status.text)
                ? "Ask Aux"
                : status.text
            setStatusLabel(idle, error: status.state == .error && idle != "Ask Aux")
        }
    }

    private func interrupt() {
        if work.interrupt() || tasks.hasWorking {
            Output.send("live", ["event": "interrupt"])
        }
    }

    private func watchEscape() {
        let local = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            self?.handleEscape(event) == true ? nil : event
        }
        if let local { monitors.append(local) }
        // Don't request Accessibility or Input Monitoring when the person opens Live.
        guard AXIsProcessTrusted() else { return }
        let global = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] event in
            _ = self?.handleEscape(event)
        }
        if let global { monitors.append(global) }
        let movement = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved, .leftMouseDragged, .rightMouseDragged]) { [weak self] event in
            guard let self, self.work.active || self.tasks.hasWorking, self.style.yieldToPointer, self.status.text != "Review in Mini",
                  let source = event.cgEvent?.getIntegerValueField(.eventSourceStateID) else { return }
            if self.takeover.moved(to: NSEvent.mouseLocation, physical: source == Int64(CGEventSourceStateID.hidSystemState.rawValue)) {
                self.interrupt()
            }
        }
        if let movement { monitors.append(movement) }
    }

    private func handleEscape(_ event: NSEvent) -> Bool {
        guard event.keyCode == kVK_Escape, !event.isARepeat,
              event.modifierFlags.intersection([.command, .control, .option, .shift]).isEmpty else { return false }
        if escape.isStop(at: event.timestamp) {
            stop()
        } else {
            invalidateTargets()
            closeEditor(restoreFocus: true)
            hideAnswer()
            interrupt()
            if listening {
                speech?.interrupt()
                clearSpeechState()
                if requests.hasPending || requests.activeUtterance != nil {
                    requests.interrupt()
                    Output.send("live", ["event": "cancelTranscription"])
                }
                setStatusLabel(defaultIdleCaption(), error: false)
            }
        }
        return true
    }

    @objc private func stop() {
        Output.send("live", ["event": "stop"])
        onStop()
    }

    func close() {
        invalidateTargets()
        monitors.forEach(NSEvent.removeMonitor)
        monitors.removeAll()
        NotificationCenter.default.removeObserver(self)
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        closeEditor(restoreFocus: false)
        hideAnswer()
        panel.orderOut(nil)
        cancelSpeech()
    }
}
