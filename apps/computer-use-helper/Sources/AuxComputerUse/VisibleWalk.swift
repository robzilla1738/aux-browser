import ApplicationServices
import CoreGraphics
import Foundation
import AuxComputerUseKit

typealias VisibleWalk = AuxComputerUseKit.VisibleWalk

/// An Accessibility element as a dictionary key: the system's own equality and hash, so the same control
/// found again in a later walk is the same key.
struct AXKey: Hashable {
    let element: AXUIElement
    static func == (left: AXKey, right: AXKey) -> Bool { CFEqual(left.element, right.element) }
    func hash(into hasher: inout Hasher) { hasher.combine(CFHash(element)) }
}

/// What a control could do when it was last asked. Asking costs two to four round trips to the app, so a
/// snapshot that replaces an earlier one of the same window reuses the answer for the same element while
/// its role, subrole and enabled state are unchanged. `act.perform` still asks the control itself.
struct Ability: Equatable {
    let role: String, subrole: String?, enabled: Bool, offered: [String]

    func stands(role: String, subrole: String?, enabled: Bool) -> Bool {
        self.role == role && self.subrole == subrole && self.enabled == enabled
    }
}
