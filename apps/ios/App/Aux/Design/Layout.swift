import SwiftUI
import UIKit

/// What this device is called in copy, so iPad says "iPad".
enum Device {
    @MainActor static var isPad: Bool { UIDevice.current.userInterfaceIdiom == .pad }
    @MainActor static var kind: String { isPad ? "iPad" : "iPhone" }
    @MainActor static var symbol: String { isPad ? "ipad" : "iphone" }
}

/// Column widths for wide windows: text stays at a comfortable measure, bars stay reachable.
enum Layout {
    static let reading: CGFloat = 720
    static let bar: CGFloat = 680
    static let workspace: CGFloat = 1040
    static let panel: CGFloat = 640
    static let onboarding: CGFloat = 520

    /// On a drawer layout the clear margin doubles as the sidebar's swipe target. A wide
    /// landscape window can have more space outside the centered card than its minimum inset.
    static func inboxGutter(in width: CGFloat) -> CGFloat {
        max(32, (width - panel) / 2)
    }
}

extension EnvironmentValues {
    /// The detail pane has room for both a readable chat list and a project column.
    @Entry var hasWideWorkspace = false
}

/// How the sidebar sits in a window: a drawer over the screen, or, on a window wide enough for both, a column beside
/// the screen that the header's button shows and hides.
enum SidebarPlacement: Equatable {
    case drawer
    case column(shown: Bool)

    /// A portrait iPad has room for a rail and a complete chat, while a narrow Split View needs a drawer.
    static let columnMinimum: CGFloat = 760

    init(window: CGFloat, isPad: Bool, shown: Bool) {
        self = isPad && window >= Self.columnMinimum ? .column(shown: shown) : .drawer
    }

    var isColumn: Bool { self != .drawer }

    func width(in window: CGFloat) -> CGFloat {
        if isColumn { return min(320, max(250, window * 0.28)) }
        return min(window * 0.9, 380)
    }

    /// The room the column takes from the screen's leading edge.
    func inset(in window: CGFloat) -> CGFloat {
        self == .column(shown: true) ? width(in: window) : 0
    }
}

/// The room the sidebar's column takes from the screen, for what's drawn over the whole window but belongs to the
/// screen, like a toast.
struct ScreenInset: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

/// Where the screen's bottom bar (its composer, and the dock under it) begins, in global space, so a toast with Undo
/// can sit just above it, in reach of the thumb. The highest bar on screen wins.
struct ToastFloor: PreferenceKey {
    static let defaultValue: CGFloat? = nil
    static func reduce(value: inout CGFloat?, nextValue: () -> CGFloat?) {
        guard let next = nextValue() else { return }
        value = min(value ?? next, next)
    }
}

extension View {
    /// Marks this as the screen's bottom bar for `ToastFloor`, while it's the one in front.
    func toastFloor(_ active: Bool = true) -> some View {
        background { GeometryReader { Color.clear.preference(key: ToastFloor.self, value: active ? $0.frame(in: .global).minY : nil) } }
    }
}

extension View {
    func workspacePanel(expanded: Bool, inset: CGFloat = 22) -> some View {
        frame(maxWidth: expanded ? Layout.workspace : Layout.panel, alignment: .leading)
            .padding(.horizontal, expanded ? 32 : inset)
    }

    /// Centers content in a column no wider than `width`.
    func column(_ width: CGFloat) -> some View {
        frame(maxWidth: width).frame(maxWidth: .infinity)
    }

    /// A form's focused field rises to the top once the keyboard is up, with what follows it below, so the keyboard never
    /// covers the next control. Each field carries `.id(field)`.
    func revealsFocus<Field: Hashable>(_ field: Field?, in proxy: ScrollViewProxy) -> some View {
        onChange(of: field) { _, field in
            guard let field else { return }
            Task {
                try? await Task.sleep(for: .milliseconds(320))
                withAnimation(Motion.snappy) { proxy.scrollTo(field, anchor: .top) }
            }
        }
    }
}

/// Lays content out to fill the space it's given, and scrolls it instead once large text makes it
/// taller than that space.
struct FitOrScroll<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        ViewThatFits(in: .vertical) {
            content
            ScrollView { content }
                .scrollBounceBehavior(.basedOnSize)
        }
    }
}
