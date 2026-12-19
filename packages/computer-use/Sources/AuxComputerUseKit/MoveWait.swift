import CoreGraphics
import Foundation

/// What a gesture does when it finds its window somewhere else. The user may drag the window Aux is
/// working in: a window that only moved is the same window, so the gesture waits for it to come to rest
/// and carries on at the same window-local points. A window that changed size, closed, or is still moving
/// after `limit` ends the gesture safely. Kept pure, with its clock and sleep passed in, so it is unit-tested.
public enum MoveWait {
    public enum Outcome: Equatable {
        /// The window rests here now, the same size as before.
        case steady(CGRect)
        /// Resized, closed, or still moving at the limit.
        case stopped
    }
    /// How long the bounds must stay the same to count as at rest, how often they are read, and the longest wait.
    public static let still: TimeInterval = 0.12, poll: TimeInterval = 0.03, limit: TimeInterval = 30

    /// Follows a window that left `frame` until it rests. `bounds()` → where it is now, nil once it is
    /// closed. `sleep` may throw (Stop, secure input), which ends the wait with that error.
    public static func follow(from frame: CGRect, bounds: () -> CGRect?, now: () -> TimeInterval, sleep: (TimeInterval) throws -> Void) rethrows -> Outcome {
        let start = now()
        var last: CGRect?, since = start
        while true {
            guard let current = bounds(), current.size == frame.size else { return .stopped }
            if current != last {
                last = current
                since = now()
            } else if now() - since >= still {
                return .steady(current)
            }
            if now() - start >= limit { return .stopped }
            try sleep(poll)
        }
    }
}
