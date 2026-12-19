import SwiftUI

/// Wide Code overviews keep the chat list first and projects within reach beside it.
struct CodeOverviewColumns<Chats: View, Projects: View>: View {
    @ViewBuilder var chats: Chats
    @ViewBuilder var projects: Projects

    var body: some View {
        HStack(alignment: .top, spacing: 28) {
            VStack(alignment: .leading, spacing: 28) { chats }
                .frame(maxWidth: .infinity, alignment: .leading)
            VStack(alignment: .leading, spacing: 28) { projects }
                .frame(width: 248, alignment: .leading)
        }
    }
}

/// A list's heading that folds its rows away and back, the way the desktop's chat groups do. Folded, it says how many
/// it holds. Each heading remembers its own state.
struct FoldableSection<Content: View>: View {
    var title: String
    var count: Int
    @ViewBuilder var content: Content
    @AppStorage private var remembered: Bool
    @State private var temporary = false
    var filtered: Bool
    private var folded: Bool { filtered ? temporary : remembered }
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(_ title: String, count: Int, key: String, filtered: Bool = false, @ViewBuilder content: () -> Content) {
        self.title = title
        self.count = count
        self.content = content()
        self.filtered = filtered
        _remembered = AppStorage(wrappedValue: false, "folded.\(key).\(title)")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button {
                Haptics.tick()
                withAnimation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion)) {
                    if filtered { temporary.toggle() } else { remembered.toggle() }
                }
            } label: {
                HStack(spacing: 6) {
                    Text(title)
                    if folded {
                        Text("\(count)")
                            .monospacedDigit()
                            .transition(.opacity)
                    }
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9, weight: .bold))
                        .rotationEffect(.degrees(folded ? -90 : 0))
                    Spacer(minLength: 0)
                }
                .font(AuxFont.row)
                .foregroundStyle(palette.inkSecondary)
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .onChange(of: filtered) { temporary = false }
            .accessibilityLabel(title)
            .accessibilityValue(folded ? "Collapsed, \(count)" : "Expanded")
            .accessibilityHint(folded ? "Expands the section" : "Collapses the section")
            if !folded {
                content.transition(.opacity)
            }
        }
    }
}

/// Rows on one card, as a list of chats sits in Code.
struct CardRows<Item: Identifiable, Row: View>: View {
    var items: [Item]
    var cornerRadius: CGFloat = 22
    @ViewBuilder var row: (Item) -> Row
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(spacing: 0) {
            ForEach(items) { item in
                row(item).transition(.opacity)
            }
        }
        .padding(.vertical, 4)
        .background(palette.workspaceCardFill, in: .rect(cornerRadius: cornerRadius, style: .continuous))
    }
}
