import Foundation
import Testing
import UIKit
@testable import Aux

struct SidebarTests {
    @Test(arguments: [
        (393.0, false, false),  // iPhone portrait
        (956.0, false, false),  // iPhone landscape
        (610.0, true, false),   // narrow iPad window
        (768.0, true, true),    // small iPad upright
        (834.0, true, true),    // 11-inch iPad upright
        (1032.0, true, true),   // large iPad upright
        (1376.0, true, true),   // large iPad landscape
    ])
    func sidebarUsesAvailableIPadSpace(width: Double, isPad: Bool, isColumn: Bool) {
        #expect(SidebarPlacement(window: width, isPad: isPad, shown: true).isColumn == isColumn)
        #expect(SidebarPlacement(window: width, isPad: isPad, shown: false).isColumn == isColumn)
    }

    @Test(arguments: [
        (82.0, 951.0, 0.0, 144.0, false, true),   // iPhone Duo, unfolded
        (82.0, 669.0, 0.0, 144.0, false, true),   // unfolded, held upright
        (82.0, 678.0, 84.0, 0.0, false, true),    // folded on its side, the camera at the leading end
        (82.0, 466.0, 0.0, 200.0, false, false),  // folded and upright: too little beside the clock and camera
        (0.0, 678.0, 8.0, 8.0, false, false),     // folded on its other side, the camera at the bottom
        (62.0, 402.0, 0.0, 0.0, false, false),    // iPhone portrait
        (82.0, 440.0, 0.0, 0.0, false, false),    // an island in the middle of a tall status bar
        (0.0, 956.0, 0.0, 0.0, false, false),     // large iPhone landscape
        (32.0, 1376.0, 0.0, 0.0, true, false),    // iPad
        (82.0, 1376.0, 80.0, 0.0, true, false),   // an iPad never moves its bars there, however tall its status bar
    ])
    func onlyARowWithRoomBesideTheClockHoldsABar(
        safeTop: Double, width: Double, leading: Double, trailing: Double, isPad: Bool, holdsBar: Bool
    ) {
        let row = StatusRow(safeTop: safeTop, width: width, leading: leading, trailing: trailing, isPad: isPad)
        #expect((row != nil) == holdsBar)
    }

    @Test func statusRowKeepsBarsClearOfTheClockAndTheScreensSides() throws {
        let row = try #require(StatusRow(safeTop: 82, width: 951, leading: 0, trailing: 144, isPad: false))
        #expect(row.leading == StatusRow.margin)
        #expect(row.trailing == 144)
        // A 50 pt bar on the clock's line fits inside the row.
        #expect(row.midline - 25 >= 0 && row.midline + 25 <= row.height)
    }

    @Test func aTitleSitsInTheMiddleOfTheScreenWhereItFits() throws {
        let row = try #require(StatusRow(safeTop: 82, width: 951, leading: 0, trailing: 144, isPad: false))
        // Between the two 44 pt buttons and the 10 pt beside each.
        let start = row.leading + 54, middle = 951 - row.leading - row.trailing - 108
        #expect(start + ShiftedCenter.offset(of: 150, in: middle, shift: row.titleShift) + 75 == 475.5)
        // A long one stops at its neighbor, and one with no room at all starts at the leading edge.
        #expect(ShiftedCenter.offset(of: 180, in: 200, shift: 64) == 20)
        #expect(ShiftedCenter.offset(of: 180, in: 200, shift: -64) == 0)
        #expect(ShiftedCenter.offset(of: 240, in: 200, shift: 64) == 0)
    }

    /// Behind a sheet on the folded, upright iPhone Duo, the header keeps off the clock at the side. Nowhere else.
    @Test(arguments: [
        (82.0, 466.0, 0.0, 200.0, false, 0.0, 84.0),   // folded and upright
        (82.0, 466.0, 200.0, 0.0, false, 84.0, 0.0),   // right to left, where the clock's corner leads
        (82.0, 669.0, 0.0, 144.0, false, 0.0, 0.0),    // unfolded: the clock stays in the row
        (82.0, 678.0, 84.0, 0.0, false, 0.0, 0.0),     // folded on its side
        (62.0, 402.0, 0.0, 0.0, false, 0.0, 0.0),      // iPhone portrait
        (82.0, 440.0, 0.0, 0.0, false, 0.0, 0.0),      // an island in the middle
        (82.0, 466.0, 80.0, 0.0, true, 0.0, 0.0),      // a narrow iPad window
    ])
    func aHeaderBehindASheetKeepsOffTheClockAtTheSide(
        safeTop: Double, width: Double, leading: Double, trailing: Double, isPad: Bool, clearLeading: Double, clearTrailing: Double
    ) {
        let room = StatusRow.sideClockRoom(safeTop: safeTop, width: width, leading: leading, trailing: trailing, isPad: isPad)
        #expect(room.leading == clearLeading && room.trailing == clearTrailing)
    }

    @MainActor @Test func aTurnWithNoKeyboardUpLeavesTheDockInPlace() {
        func shows(_ height: CGFloat) -> Bool {
            Notification(name: UIResponder.keyboardWillShowNotification, userInfo: [
                UIResponder.keyboardFrameEndUserInfoKey: CGRect(x: 0, y: 669 - height, width: 951, height: height),
            ]).showsKeyboard
        }
        #expect(!shows(0))
        #expect(shows(226))
    }

    @Test func sidebarColumnLeavesAUsableChatBesideIt() {
        let window = SidebarPlacement.columnMinimum
        #expect(SidebarPlacement(window: window - 1, isPad: true, shown: true) == .drawer)
        let column = SidebarPlacement(window: window, isPad: true, shown: true)
        #expect(column == .column(shown: true))
        #expect(window - column.inset(in: window) >= 500)
    }

    @Test func onlyAShownColumnTakesRoomFromTheScreen() {
        #expect(SidebarPlacement(window: 1376, isPad: true, shown: true).inset(in: 1376) == 320)
        #expect(SidebarPlacement(window: 834, isPad: true, shown: true).inset(in: 834) == 250)
        #expect(SidebarPlacement(window: 1376, isPad: true, shown: false).inset(in: 1376) == 0)
        // The drawer lies over the screen whatever the saved choice, most of a phone wide.
        #expect(SidebarPlacement(window: 393, isPad: false, shown: true).inset(in: 393) == 0)
        #expect(abs(SidebarPlacement.drawer.width(in: 393) - 353.7) < 0.001)
        #expect(SidebarPlacement.drawer.width(in: 610) == 380)
    }

    @Test func sidebarShowsUntilHiddenAndStaysHidden() throws {
        let saved = try JSONEncoder().encode(AppSettings())
        var object = try #require(JSONSerialization.jsonObject(with: saved) as? [String: Any])
        object.removeValue(forKey: "sidebarShown")
        let older = try JSONDecoder().decode(AppSettings.self, from: JSONSerialization.data(withJSONObject: object))
        #expect(older.sidebarShown)

        var settings = AppSettings()
        settings.sidebarShown = false
        let decoded = try JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(settings))
        #expect(!decoded.sidebarShown)
    }
}
