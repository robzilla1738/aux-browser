#if DEBUG
import SwiftUI

/// A menu's own items laid out as a list, for screenshots of menus the simulator can't open by touch:
/// `-AuxChatMenuDemo more` (the chat's ⋯), `message` (a sent message's long-press) or `send` (Steer or Queue).
/// Debug builds only.
struct MenuCaptureSheet<Items: View>: View {
    var title: String
    @ViewBuilder var items: Items
    @Environment(\.palette) private var palette

    var body: some View {
        NavigationStack {
            List { items }
                .font(AuxFont.row)
                .foregroundStyle(palette.ink)
                .tint(palette.ink)
                .scrollContentBackground(.hidden)
                .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
                .sheetHeader(title)
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
    }

    /// Which menu the launch asked for.
    static var requested: String? { UserDefaults.standard.string(forKey: "AuxChatMenuDemo") }
}
#endif
