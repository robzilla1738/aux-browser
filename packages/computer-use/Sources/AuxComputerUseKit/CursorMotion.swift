import CoreGraphics
import Foundation

/// The ghost cursor's motion and geometry, kept pure so it is unit-tested. Points are global screen
/// points with a top-left origin (as Accessibility positions and CGWindowList bounds are).
public enum CursorMotion {
    /// How long a glide takes: quick for a short hop, longer but never slow for a long reach
    /// (logarithmic in distance, like a hand's), and nothing for a point already reached.
    public static func duration(from start: CGPoint, to end: CGPoint) -> TimeInterval {
        let distance = hypot(end.x - start.x, end.y - start.y)
        guard distance >= 1 else { return 0 }
        return min(0.75, max(0.22, 0.22 + 0.09 * log2(1 + distance / 24)))
    }

    /// Actions that come one right after another (the steps of one batch) are paced as a quick hand's: an
    /// action is back to back when it starts within `quickGap` of the last one's end in the same window.
    public static let quickGap: TimeInterval = 0.4
    public static func isBackToBack(lastEnd: TimeInterval?, lastWindow: CGWindowID?, window: CGWindowID, now: TimeInterval) -> Bool {
        guard let lastEnd, lastWindow == window else { return false }
        return now >= lastEnd && now - lastEnd <= quickGap
    }

    /// A back-to-back glide: a third of the usual time, never so short that the cursor seems to jump.
    public static func quick(_ duration: TimeInterval) -> TimeInterval {
        duration > 0 ? max(0.06, duration / 3) : 0
    }

    /// How long the cursor's press shows before the action is sent.
    public static func pressPause(quick: Bool) -> TimeInterval { quick ? 0.05 : 0.12 }

    /// The two control points of the cubic Bézier the cursor follows: a gentle arc to one side of the
    /// straight line, at most 60 pt high, so travel reads as a hand's rather than a robot's.
    public static func controls(from start: CGPoint, to end: CGPoint) -> (CGPoint, CGPoint) {
        let dx = end.x - start.x, dy = end.y - start.y, distance = hypot(dx, dy)
        guard distance >= 1 else { return (start, end) }
        // The normal on the travel's left; flipped for leftward travel so arcs bow upward on screen.
        let side: CGFloat = dx >= 0 ? -1 : 1
        let nx = -dy / distance * side, ny = dx / distance * side
        let height = min(60, distance * 0.12)
        return (CGPoint(x: start.x + dx * 0.3 + nx * height, y: start.y + dy * 0.3 + ny * height),
                CGPoint(x: start.x + dx * 0.75 + nx * height * 0.6, y: start.y + dy * 0.75 + ny * height * 0.6))
    }

    /// A point on the cubic Bézier at t in 0...1 (for tests and for the presentation fallback).
    public static func point(at t: CGFloat, from start: CGPoint, to end: CGPoint) -> CGPoint {
        let (c1, c2) = controls(from: start, to: end), u = 1 - t
        let a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t
        return CGPoint(x: a * start.x + b * c1.x + c * c2.x + d * end.x, y: a * start.y + b * c1.y + c * c2.y + d * end.y)
    }

    /// A CGWindowList rectangle (top-left origin) as an AppKit frame (bottom-left origin of the primary screen).
    public static func cocoaFrame(_ bounds: CGRect, primaryScreenHeight: CGFloat) -> CGRect {
        CGRect(x: bounds.minX, y: primaryScreenHeight - bounds.maxY, width: bounds.width, height: bounds.height)
    }

    /// A global point inside a window's bounds, in that window's own top-left coordinates.
    public static func local(_ point: CGPoint, in bounds: CGRect) -> CGPoint {
        CGPoint(x: point.x - bounds.minX, y: point.y - bounds.minY)
    }

    /// Where macOS shows its sharing pill on a streamed window, in window-local points: over the window's
    /// own buttons (`buttons`, their union, window-local), a little larger. The ghost cursor first appears
    /// from there. A window without buttons uses the usual size in its top-left corner.
    public static let badgeSize = CGSize(width: 66, height: 22)
    public static func badgeFrame(window: CGSize, buttons: CGRect?) -> CGRect {
        var frame = CGRect(x: 7, y: 6, width: badgeSize.width, height: badgeSize.height)
        if let buttons, buttons.width > 0, buttons.height > 0 {
            // Never past the window's edge, and never thinner than the pill's own height.
            let pad = min(6, max(2, buttons.minX - 3)), height = max(badgeSize.height, buttons.height + 6)
            frame = CGRect(x: buttons.minX - pad, y: buttons.midY - height / 2, width: buttons.width + pad * 2, height: height)
        }
        // Whole inside the window where the window is big enough to hold it.
        frame.origin.x = min(max(frame.minX, 0), max(0, window.width - frame.width))
        frame.origin.y = min(max(frame.minY, 0), max(0, window.height - frame.height))
        return frame
    }

    /// A window-local point pulled back inside a window of the given size.
    public static func clamp(_ point: CGPoint, to size: CGSize) -> CGPoint {
        CGPoint(x: min(max(point.x, 0), size.width), y: min(max(point.y, 0), size.height))
    }
}
