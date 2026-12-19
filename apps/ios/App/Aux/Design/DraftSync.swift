import SwiftUI

/// What a message field and the draft it saves into last agreed on. The field owns its text and caret while you type
/// and the draft follows it; only a change the field didn't make (sent, restored, dictated, cleared) goes back into it.
/// Bound straight to the draft, the field's text went through the store on every key while its caret stayed in the
/// view, and an update landing between the two put the caret back a key: fast typing came out of order ("40497865 20"
/// as "4497865 200").
struct DraftSync: Equatable {
    private(set) var agreed = ""

    /// The field's text changed: the draft to save, or nil when the draft already holds it.
    mutating func fieldChanged(_ text: String) -> String? {
        guard text != agreed else { return nil }
        agreed = text
        return text
    }

    /// The draft changed: the text to put in the field, or nil when it's the field's own change coming back.
    mutating func draftChanged(_ draft: String) -> String? {
        guard draft != agreed else { return nil }
        agreed = draft
        return draft
    }

    /// Text set in the field and the draft together, with a caret placed in it, needs no passing back either way.
    mutating func placed(_ text: String) {
        agreed = text
    }
}

extension View {
    /// Keeps a field's own `text` and the `draft` it saves into in step through `sync` (see `DraftSync`).
    func syncsDraft(_ text: Binding<String>, with draft: String, sync: Binding<DraftSync>, save: @escaping (String) -> Void) -> some View {
        modifier(DraftSyncing(text: text, draft: draft, sync: sync, save: save))
    }
}

private struct DraftSyncing: ViewModifier {
    @Binding var text: String
    var draft: String
    @Binding var sync: DraftSync
    var save: (String) -> Void

    func body(content: Content) -> some View {
        content
            .onChange(of: text) { _, typed in
                if let saved = sync.fieldChanged(typed) { save(saved) }
            }
            .onChange(of: draft, initial: true) { _, changed in
                if let shown = sync.draftChanged(changed) { text = shown }
            }
    }
}
