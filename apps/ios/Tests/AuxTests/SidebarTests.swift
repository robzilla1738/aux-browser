import Foundation
import Testing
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
