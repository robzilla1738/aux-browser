import AppKit

/// These preferences belong to a single panel. Only the native menu or a completed user
/// command can change them. Neither a page nor a provider reply enters this parser.
struct LiveStyle {
    enum Paper: String, CaseIterable {
        case glass, pearl, mint, blue, lavender, peach
        var color: NSColor {
            switch self {
            case .glass: return .clear
            case .pearl: return .init(srgbRed: 0.98, green: 0.99, blue: 1, alpha: 1)
            case .mint: return .init(srgbRed: 0.86, green: 1, blue: 0.94, alpha: 1)
            case .blue: return .init(srgbRed: 0.85, green: 0.94, blue: 1, alpha: 1)
            case .lavender: return .init(srgbRed: 0.94, green: 0.91, blue: 1, alpha: 1)
            case .peach: return .init(srgbRed: 1, green: 0.92, blue: 0.85, alpha: 1)
            }
        }
    }

    enum Ink: String, CaseIterable {
        case graphite, blue, teal, purple, red
        var color: NSColor {
            switch self {
            case .graphite: return .init(srgbRed: 0.1, green: 0.13, blue: 0.17, alpha: 1)
            case .blue: return .init(srgbRed: 0.06, green: 0.24, blue: 0.58, alpha: 1)
            case .teal: return .init(srgbRed: 0.02, green: 0.31, blue: 0.28, alpha: 1)
            case .purple: return .init(srgbRed: 0.33, green: 0.15, blue: 0.57, alpha: 1)
            case .red: return .init(srgbRed: 0.56, green: 0.08, blue: 0.16, alpha: 1)
            }
        }
    }

    enum Motion: String, CaseIterable {
        case system = "Follow Aux", glide = "Glide", instant = "Instant"
    }

    var paper: Paper = .glass
    var ink: Ink = .graphite
    var motion: Motion = .instant
    var yieldToPointer = true

    /// Adaptive Signal blue accent (#0071E8 in light mode, vibrant #2997FF in dark mode).
    static let accentColor = NSColor(name: nil) { appearance in
        let dark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        return dark
            ? NSColor(srgbRed: 0.16, green: 0.59, blue: 1.0, alpha: 1)
            : NSColor(srgbRed: 0.0, green: 0.443, blue: 0.910, alpha: 1)
    }

    var primaryTextColor: NSColor {
        paper == .glass && ink == .graphite ? .labelColor : ink.color
    }

    var secondaryTextColor: NSColor {
        paper == .glass && ink == .graphite ? .secondaryLabelColor : ink.color.withAlphaComponent(0.72)
    }

    /// Semantic error ink that keeps >= 4.5:1 WCAG AA contrast in both light and dark modes.
    var errorTextColor: NSColor {
        paper == .glass ? .systemRed : NSColor(srgbRed: 0.72, green: 0.10, blue: 0.16, alpha: 1)
    }

    var inlineCodeBackground: NSColor {
        paper == .glass ? NSColor.labelColor.withAlphaComponent(0.09) : ink.color.withAlphaComponent(0.09)
    }

    var separatorColor: NSColor {
        paper == .glass ? NSColor.separatorColor.withAlphaComponent(0.55) : ink.color.withAlphaComponent(0.14)
    }

    mutating func apply(_ text: String) -> Bool {
        let words = text.lowercased().split { $0.isWhitespace }.joined(separator: " ")
            .trimmingCharacters(in: CharacterSet(charactersIn: ".!"))
        switch words {
        case "speed up the cursor", "speed up the mouse", "use instant cursor": motion = .instant
        case "slow down the cursor", "slow down the mouse", "use glide cursor": motion = .glide
        case "reset slipstream colors", "use clear glass", "use liquid glass": paper = .glass; ink = .graphite
        default:
            // A target is required so "make it blue" remains a correction to the current task.
            let prefixes = ["make the ", "change the ", "set the ", "make ", "change ", "set "]
            guard let prefix = prefixes.first(where: words.hasPrefix) else { return false }
            var rest = words.dropFirst(prefix.count)
            for target in ["slipstream ", "overlay ", "popup ", "reply "] where rest.hasPrefix(target) {
                rest = rest.dropFirst(target.count)
                break
            }
            guard let subject = ["background ", "text "].first(where: rest.hasPrefix) else { return false }
            rest = rest.dropFirst(subject.count)
            if rest.hasPrefix("color ") { rest = rest.dropFirst(6) }
            if rest.hasPrefix("to ") { rest = rest.dropFirst(3) }
            let color = String(rest)
            if subject == "text ", let value = Ink(rawValue: color == "black" ? "graphite" : color) {
                ink = value
            } else if subject == "background ", let value = Paper(rawValue: color == "white" ? "pearl" : color) {
                paper = value
            } else { return false }
        }
        return true
    }
}

/// Physical movement yields the task, while Aux's private event source and small pointer jitter do not.
struct LiveTakeover {
    private var origin: CGPoint?
    mutating func arm(at point: CGPoint) { origin = point }
    mutating func moved(to point: CGPoint, physical: Bool) -> Bool {
        guard physical, let origin, hypot(point.x - origin.x, point.y - origin.y) >= 6 else { return false }
        self.origin = nil
        return true
    }
}
