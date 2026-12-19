import SwiftUI

/// A project on this device: its name, and instructions every chat in it follows.
struct LocalProjectSheet: View {
    @State var project: LocalProject
    var onSave: (LocalProject) -> Void
    var onDelete: () -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var confirmDelete = false
    @FocusState private var focused: Field?

    private enum Field { case name, instructions }

    private var isNew: Bool { model.localProject(project.id) == nil }
    private var trimmedName: String { project.name.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                Form {
                    Group {
                        Section("Name") {
                            TextField("Name", text: $project.name, prompt: palette.prompt("Project name"))
                                .font(AuxFont.body)
                                .textInputAutocapitalization(.words)
                                .focused($focused, equals: .name)
                                .id(Field.name)
                        }
                        Section {
                            TextField("Instructions", text: $project.instructions,
                                      prompt: palette.prompt("What every chat in this project should know or do"), axis: .vertical)
                                .font(AuxFont.body)
                                .lineLimit(6...)
                                .focused($focused, equals: .instructions)
                                .id(Field.instructions)
                        } header: {
                            Text("Instructions")
                        } footer: {
                            Text("Chats in this project run on this \(Device.kind) with your own model and follow these, along with your Reply Instructions.")
                        }
                        if !isNew {
                            Section {
                                Button("Delete Project", role: .destructive) { confirmDelete = true }
                                    .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                            } footer: {
                                Text("Its chats stay on this \(Device.kind).")
                            }
                        }
                    }
                    .themedRows()
                }
                .scrollContentBackground(.hidden)
                .scrollDismissesKeyboard(.interactively)
                // A solid bar, so what scrolls under it never shows through the title and its buttons.
                .toolbarBackground(palette.background, for: .navigationBar)
                .toolbarBackgroundVisibility(.visible, for: .navigationBar)
                .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
                .navigationTitle(isNew ? "New Project" : "Edit Project")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(role: .close) { dismiss() }
                            .accessibilityLabel("Cancel")
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button(role: .confirm) {
                            Haptics.success()
                            project.name = trimmedName
                            onSave(project)
                            dismiss()
                        }
                        .disabled(trimmedName.isEmpty)
                        .accessibilityLabel(isNew ? "Create" : "Done")
                    }
                }
                .revealsFocus(focused, in: proxy)
                .confirmationDialog("Delete \(trimmedName)?", isPresented: $confirmDelete, titleVisibility: .visible) {
                    Button("Delete Project", role: .destructive) {
                        Haptics.warning()
                        onDelete()
                        dismiss()
                    }
                } message: {
                    Text("Its chats stay on this \(Device.kind), outside any project.")
                }
            }
        }
        .tint(palette.ink)
        .presentationDetents([.large])
        .presentationCornerRadius(34)
        .onAppear { if isNew { focused = .name } }
    }
}
