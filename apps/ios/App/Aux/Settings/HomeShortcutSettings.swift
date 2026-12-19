import SwiftUI

/// The system draws only the first few actions. Move a Space or recent-chat slot up to put it on the Home Screen.
struct HomeShortcutSettings: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        let actions = model.homeShortcuts(forSettings: true)
        List {
            Section {
                ForEach(actions) { action in
                    Label(action.title, systemImage: action.icon)
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                }
                .onMove { offsets, destination in
                    var ids = actions.map(\.id)
                    ids.move(fromOffsets: offsets, toOffset: destination)
                    model.settings.homeShortcutOrder = ids
                }
            } header: {
                Text("Touch and hold the Aux icon")
            } footer: {
                Text("Drag your favorites to the top. The Home Screen shows the first actions that fit. Recent chats appear when available, newest first.")
            }
            .themedRows()
            if !model.settings.homeShortcutOrder.isEmpty {
                Button("Reset Order") { model.settings.homeShortcutOrder = [] }
                    .foregroundStyle(palette.ink)
                    .themedRows()
            }
        }
        .environment(\.editMode, .constant(.active))
        .navigationTitle("Quick Actions")
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
    }
}

struct NewTabSpacePicker: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        NavigationStack {
            List(model.menuSpaces) { space in
                Button {
                    model.beginTab(in: space.id)
                } label: {
                    HStack(spacing: 14) {
                        SpaceIcon(space: space, palette: model.palette(for: space))
                        Text(space.name).font(AuxFont.row)
                        Spacer()
                        Image(systemName: "plus").foregroundStyle(palette.inkTertiary)
                    }
                    .foregroundStyle(palette.ink)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .themedRows()
            }
            .navigationTitle("New Tab in Space")
            .navigationBarTitleDisplayMode(.inline)
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette) }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { model.sheet = nil }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}
