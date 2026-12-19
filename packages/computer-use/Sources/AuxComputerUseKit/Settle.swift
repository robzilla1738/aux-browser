import Foundation

/// How long to wait after an action before reading its result: for what the app says about itself, not
/// for a fixed time. Kept pure, with its clock and sleep passed in, so it is unit-tested.
public enum Settle {
    public struct Outcome: Equatable {
        /// How many notifications arrived since the action began.
        public let activity: Int
        /// False when they were still arriving at the limit.
        public let settled: Bool

        public init(activity: Int, settled: Bool) {
            self.activity = activity
            self.settled = settled
        }
    }
    /// A pause with no notification that counts as the app having finished, and the longest wait in all.
    public static let quiet: TimeInterval = 0.025, limit: TimeInterval = 0.8
    /// The least wait for a first notification, however fast the caller would otherwise go on: tight enough
    /// that silent/local actions complete near-instantly while still hearing immediate AX updates.
    public static let leastFirst: TimeInterval = 0.015
    /// An element that posted this many notifications in `noisyWindow` before an action is talking anyway
    /// (a clock, a progress bar, a blinking caret): ignore that noisy element so it never stalls the whole app.
    public static let noisyCount = 3, noisyWindow: TimeInterval = 1
    /// Whole-app noise threshold: only when many distinct elements flood the app simultaneously.
    public static let noisyAppCount = 12, noisyAppElements = 4
    /// A menu that is open when an action begins closes before the app acts on it: it blinks the chosen item and
    /// fades first, saying nothing meanwhile. Its closing is waited for this long at most, and the app then gets
    /// `afterMenu` to say what the choice changed.
    public static let menuLimit: TimeInterval = 0.6, afterMenu: TimeInterval = 0.12

    /// Waits until `done()` or for `limit`; → whether it was done.
    public static func until(_ done: () -> Bool, limit: TimeInterval, step: TimeInterval = 0.005, now: () -> TimeInterval, sleep: (TimeInterval) -> Void) -> Bool {
        let start = now()
        while !done() {
            let left = limit - (now() - start)
            if left <= 0 { return false }
            sleep(max(0.001, min(step, left)))
        }
        return true
    }

    /// `recent`: when the app's latest notifications arrived, oldest first.
    public static func isNoisy(recent: [TimeInterval], now: TimeInterval) -> Bool {
        recent.count >= noisyCount && now - recent[recent.count - noisyCount] <= noisyWindow
    }

    /// Per-element noise isolation: identifies individual elements (clocks, progress bars, blinking carets)
    /// that were already firing steadily before the action, so they don't poison settling for the rest of the app.
    public static func noisyElements<Key: Hashable>(history: [Key: [TimeInterval]], now: TimeInterval) -> Set<Key> {
        var noisy = Set<Key>()
        for (key, times) in history where isNoisy(recent: times, now: now) {
            noisy.insert(key)
        }
        return noisy
    }

    /// Waits for the first notification for at most `first`; once one came, until `quiet` passes without
    /// another, at most `limit` in all. Time is counted from this call, made when the action's last input
    /// was sent. `activity()` → how many came since the action began and when the last did, on `now`'s clock.
    public static func wait(first: TimeInterval, quiet: TimeInterval = quiet, limit: TimeInterval = limit, step: TimeInterval = 0.005,
                     now: () -> TimeInterval, activity: () -> (count: Int, last: TimeInterval), sleep: (TimeInterval) -> Void) -> Outcome {
        let start = now()
        while true {
            let (count, last) = activity(), elapsed = now() - start
            if count == 0 {
                if elapsed >= first { return Outcome(activity: 0, settled: true) }
                // Never less than a millisecond: a wait too short for the clock to count would never end.
                sleep(max(0.001, min(step, first - elapsed)))
                continue
            }
            let silence = now() - last
            if silence >= quiet { return Outcome(activity: count, settled: true) }
            if elapsed >= limit { return Outcome(activity: count, settled: false) }
            sleep(max(0.001, min(step, quiet - silence, limit - elapsed)))
        }
    }
}
