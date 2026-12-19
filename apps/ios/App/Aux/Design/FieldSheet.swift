import SwiftUI

/// A small sheet with one field, in place of an alert with a text field: renaming a chat, a Mac or a bookmark, naming a
/// folder. Return or Done saves; the close button leaves it as it was.
struct FieldSheet: View {
    var title: String
    var placeholder: String
    var initial: String
    var footer: String?
    /// A second way out, like going back to the Mac's own name.
    var alternative: (title: String, action: () -> Void)?
    var save: (String) -> Void

    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        NavigationStack {
            Form {
                Group {
                    Section {
                        TextField(placeholder, text: $text)
                            .font(AuxFont.body)
                            .focused($focused)
                            .submitLabel(.done)
                            .onSubmit {
                                save(text)
                                dismiss()
                            }
                    } footer: {
                        if let footer { Text(footer).font(AuxFont.meta) }
                    }
                    if let alternative {
                        Section {
                            Button(alternative.title) {
                                alternative.action()
                                dismiss()
                            }
                            .font(AuxFont.row)
                        }
                    }
                }
                .themedRows()
            }
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .sheetHeader(title) { save(text) }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(role: .close) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .onAppear {
            text = initial
            focused = true
        }
    }
}
