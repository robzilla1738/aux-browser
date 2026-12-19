import CoreGraphics
import Foundation

/// Which controls a window snapshot leaves out because they are scrolled out of view, so a long table or
/// page costs what its visible part costs. Kept pure so it is unit-tested.
public enum VisibleWalk {
    /// Out-of-view controls still returned (each `offscreen: true`), so a window with a few scrolled-out
    /// controls reads whole. Past this they are only counted.
    public static let budget = 200
    /// A table, outline or list with more children than this is walked by the visible set the app gives.
    public static let manyChildren = 60
    /// Roles whose frame is the part of their content that shows.
    public static let clipRoles: Set<String> = ["AXScrollArea", "AXWebArea"]
    /// Roles that are drawn over their window, wherever in the tree they hang: an open pop-up's menu is a
    /// child of its button, and reaches past the scroll area the button sits in. They and what is in them
    /// are never out of view.
    public static let floatingRoles: Set<String> = ["AXMenu", "AXPopover", "AXSheet", "AXDrawer", "AXWindow", "AXHelpTag"]

    /// The clip an element is measured against: none for one that floats over its window.
    public static func clip(for role: String, under clip: CGRect?) -> CGRect? { floatingRoles.contains(role) ? nil : clip }
    public static let rowRoles: Set<String> = ["AXTable", "AXOutline"]
    public static let listRoles: Set<String> = ["AXList", "AXCollection", "AXGrid", "AXContentList", "AXTable", "AXOutline"]
    /// Containers that say nothing by themselves: one skipped with no label and no children hid no control.
    public static let structuralRoles: Set<String> = ["AXGroup", "AXUnknown", "AXLayoutArea", "AXLayoutItem", "AXScrollArea", "AXSplitGroup"]

    /// Out of view: it has a place, and no part of it meets what its scroll or web area shows. With no
    /// such area above it (`clip` nil) nothing is out of view: a sheet or popover can reach past its window.
    public static func isOutside(_ frame: CGRect?, clip: CGRect?) -> Bool {
        guard let clip, let frame, frame.width > 0, frame.height > 0 else { return false }
        return !frame.intersects(clip)
    }

    /// What an element's children are clipped to: its own frame within its parent's clip when it is a
    /// scroll or web area with a place, else the parent's clip. An area that is itself out of view gives
    /// the null rectangle, which nothing meets.
    public static func childClip(role: String, frame: CGRect?, clip: CGRect?) -> CGRect? {
        guard clipRoles.contains(role), let frame, frame.width > 0, frame.height > 0 else { return clip }
        return clip.map { $0.intersection(frame) } ?? frame
    }

    /// Roles that hold their children within themselves: when one is out of view, so is everything in it.
    public static func holdsItsChildren(_ role: String) -> Bool { role == "AXRow" || role == "AXCell" }

    /// The part of a control its scroll or web area lets show, when that is less than all of it. nil when
    /// it shows whole or not at all.
    public static func shown(_ frame: CGRect, clip: CGRect) -> CGRect? {
        let part = frame.intersection(clip)
        guard !part.isNull, part.width > 0, part.height > 0, part != frame else { return nil }
        return part
    }

    /// Whether a skipped out-of-view element adds to `outside`.
    public static func counts(role: String, labelled: Bool, hasChildren: Bool) -> Bool {
        labelled || hasChildren || !structuralRoles.contains(role)
    }

    /// A table's or outline's children to walk: everything that is not a row, and the rows that show.
    /// → which children to keep, in their own order, and how many rows were left out. nil when the app
    /// gave no visible rows (the frame rule decides then).
    public static func rows<Key: Hashable>(children: [Key], rows: [Key]?, visible: [Key]?) -> (keep: [Bool], hidden: Int)? {
        guard let rows, let visible, !visible.isEmpty else { return nil }
        let all = Set(rows), shown = Set(visible)
        let keep = children.map { !all.contains($0) || shown.contains($0) }
        return (keep, children.indices.filter { !keep[$0] }.count)
    }

    /// A list's or collection's children to walk: the ones the app says show. nil when it gave none, or
    /// named none of these children.
    public static func list<Key: Hashable>(children: [Key], visible: [Key]?) -> (keep: [Bool], hidden: Int)? {
        guard let visible, !visible.isEmpty else { return nil }
        let shown = Set(visible), keep = children.map(shown.contains)
        guard keep.contains(true) else { return nil }
        return (keep, keep.filter { !$0 }.count)
    }
}
