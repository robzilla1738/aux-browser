import CoreGraphics

/// Where a chat's transcript opens, and when it's shown. The transcript is placed on its first layouts and again, then
/// shown, once its scene is active: laid out while Aux was still coming forward from an alert's tap, it could stand at
/// the end of its estimated height, blank, with no later layout to correct it.
struct TranscriptPlacement: Equatable {
    let chat: String?
    let active: Bool

    enum Target: Equatable {
        /// Back at the message that was at the top when you left.
        case remembered(String)
        case end
        case top
    }

    /// Back where you left it while it's still being placed, at its end when it's taller than its room, else its top.
    static func target(remembered: String?, placed: Bool, messageIDs: some Sequence<String>, overflows: Bool) -> Target {
        if !placed, let remembered, messageIDs.contains(remembered) { return .remembered(remembered) }
        return overflows ? .end : .top
    }

    /// A keyboard or preview can take the space that held a complete turn.
    /// Leave a long, growing reply pinned until the reader asks to jump.
    static func lostRoomForTurn(from oldHeight: CGFloat, to height: CGFloat, questionTop: CGFloat?, rowsHeight: CGFloat) -> Bool {
        guard height < oldHeight, let questionTop, questionTop >= 0 else { return false }
        let turn = rowsHeight - questionTop
        return turn <= oldHeight && turn > height
    }

    /// A follow-up can rise to the top, but never scroll beyond it into an empty tail.
    static func turnFloor(viewport: CGFloat, questionTop: CGFloat?) -> CGFloat? {
        guard let questionTop, questionTop > 0, viewport > 0 else { return nil }
        return questionTop + viewport
    }
}
