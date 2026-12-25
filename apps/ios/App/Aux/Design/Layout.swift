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

/// The tall status row across the top of an iPhone Duo. The clock and signal, or on the folded phone the camera, take one
/// end. Unfolded, or folded and on its side, the rest is wide enough for a bar, so a screen puts its own there, as Safari
/// does, rather than leave the row empty and start under it.
struct StatusRow: Equatable {
    var height: CGFloat
    /// What a bar keeps clear of at each end.
    var leading: CGFloat
    var trailing: CGFloat

    /// The smallest gap between a bar and the screen's side.
    static let margin: CGFloat = 16
    /// The browser bar's 50 pt with a little air. An ordinary iPhone's status bar isn't as tall.
    static let minimumHeight: CGFloat = 70
    /// Room for the browser bar, or a header with a long Space name. The folded phone held upright leaves 250 pt.
    static let minimumRoom: CGFloat = 400

    /// Where the clock is centered: below the row's own middle, clear of the screen's rounded corner.
    var midline: CGFloat { height - 34 }

    /// How far a title centered between the two ends sits from the screen's own center.
    var titleShift: CGFloat { (trailing - leading) / 2 }

    /// `leading` and `trailing` are what the system says its own things take of the row's ends. It says nothing of a
    /// Dynamic Island, which is in the middle, where a bar would run under it.
    init?(safeTop: CGFloat, width: CGFloat, leading: CGFloat, trailing: CGFloat, isPad: Bool) {
        guard !isPad, safeTop >= Self.minimumHeight, max(leading, trailing) > Self.margin else { return nil }
        height = safeTop
        self.leading = max(Self.margin, leading)
        self.trailing = max(Self.margin, trailing)
        guard width - self.leading - self.trailing >= Self.minimumRoom else { return nil }
    }

    /// The strip iOS gives a clock at the screen's side.
    static let sideClock: CGFloat = 84

    /// What a header under the row leaves free at each end while a sheet is up. Only a phone whose clock is in a corner of
    /// a tall row, with no room there for a bar, moves it down to the side, into the header.
    static func sideClockRoom(safeTop: CGFloat, width: CGFloat, leading: CGFloat, trailing: CGFloat, isPad: Bool) -> EdgeInsets {
        guard !isPad, safeTop >= minimumHeight, width < minimumRoom + max(leading, trailing) + margin else { return EdgeInsets() }
        return EdgeInsets(top: 0, leading: leading > margin ? sideClock : 0, bottom: 0, trailing: trailing > margin ? sideClock : 0)
    }

    static func sideClockRoom(_ geometry: GeometryProxy, isPad: Bool) -> EdgeInsets {
        let corners = geometry.containerCornerInsets
        return sideClockRoom(safeTop: geometry.safeAreaInsets.top, width: geometry.size.width, leading: corners.topLeading.width,
                             trailing: corners.topTrailing.width, isPad: isPad)
    }

    init?(_ geometry: GeometryProxy, isPad: Bool) {
        let corners = geometry.containerCornerInsets
        self.init(safeTop: geometry.safeAreaInsets.top, width: geometry.size.width, leading: corners.topLeading.width,
                  trailing: corners.topTrailing.width, isPad: isPad)
    }
}

extension View {
    /// Follows the status row as the phone folds and turns. The view must keep to the safe area.
    func onStatusRowChange(perform action: @escaping (StatusRow?) -> Void) -> some View {
        onGeometryChange(for: StatusRow?.self) { [isPad = Device.isPad] geometry in
            StatusRow(geometry, isPad: isPad)
        } action: { action($0) }
    }
}

/// Fills a row's middle and centers its one view there, moved by `shift` as far as there's room, so a title between
/// uneven neighbors still sits in the middle of the screen.
struct ShiftedCenter: SwiftUI.Layout {
    var shift: CGFloat = 0

    /// Where the view starts in a middle `width` wide.
    static func offset(of content: CGFloat, in width: CGFloat, shift: CGFloat) -> CGFloat {
        let slack = max(0, width - content) / 2
        return slack + min(slack, max(-slack, shift))
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let size = subviews.first?.sizeThatFits(proposal) ?? .zero
        return CGSize(width: max(size.width, proposal.replacingUnspecifiedDimensions(by: size).width), height: size.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let title = subviews.first else { return }
        let size = title.sizeThatFits(ProposedViewSize(bounds.size))
        title.place(at: CGPoint(x: bounds.minX + Self.offset(of: size.width, in: bounds.width, shift: shift), y: bounds.midY),
                    anchor: .leading, proposal: ProposedViewSize(size))
    }
}

/// Gives a scroll view its content's height, up to `limit` and the room there is.
struct HuggingHeight: SwiftUI.Layout {
    var limit: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let ideal = subviews.first?.sizeThatFits(ProposedViewSize(width: proposal.width, height: nil)) ?? .zero
        return CGSize(width: proposal.width ?? ideal.width, height: min(ideal.height, limit, proposal.height ?? .infinity))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
    }
}

/// Whether the notification's keyboard takes room on screen. Turning or folding the phone announces a keyboard with no
/// height when none is up.
extension Notification {
    @MainActor var showsKeyboard: Bool {
        guard let frame = userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else { return true }
        return frame.height > 0
    }
}

/// The app's open sheets, the front one last. With one over part of the folded, upright iPhone Duo, iOS stands the clock
/// at the screen's side, whatever the app asks for, and tells the screens behind nothing about it. They read here what to
/// leave free for it.
@MainActor @Observable
final class OpenSheets {
    static let shared = OpenSheets()
    private var ids: [UUID] = []
    /// `StatusRow.sideClockRoom` for the phone as it's held now.
    var clockRoom = EdgeInsets()

    /// What the app's own header leaves free.
    var roomBehind: EdgeInsets { ids.isEmpty ? EdgeInsets() : clockRoom }
    /// What a sheet leaves free: something only while another is over it.
    func roomBehind(_ id: UUID) -> EdgeInsets { ids.contains(id) && ids.last != id ? clockRoom : EdgeInsets() }

    func opened(_ id: UUID) { if !ids.contains(id) { ids.append(id) } }
    func closed(_ id: UUID) { ids.removeAll { $0 == id } }
}

/// Lists a sheet as open. Preferences stop at a presentation, so one that arrives here is from this same sheet, which
/// has asked twice: the inner one stands for both.
private struct ListedSheet: ViewModifier {
    @State private var id = UUID()
    @State private var isListedInside = false

    func body(content: Content) -> some View {
        content
            .onPreferenceChange(ListedSheetKey.self) { inside in
                isListedInside = inside
                if inside { OpenSheets.shared.closed(id) }
            }
            .background { SheetSafeArea(room: OpenSheets.shared.roomBehind(id)) }
            .preference(key: ListedSheetKey.self, value: true)
            .onAppear { if !isListedInside { OpenSheets.shared.opened(id) } }
            .onDisappear { OpenSheets.shared.closed(id) }
    }
}

/// Adds to a sheet's own safe area, which its navigation bar keeps to as well. SwiftUI's `safeAreaPadding` stops at a
/// `NavigationStack`.
private struct SheetSafeArea: UIViewRepresentable {
    var room: EdgeInsets

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ view: UIView, context: Context) {
        let isRightToLeft = context.environment.layoutDirection == .rightToLeft
        let insets = UIEdgeInsets(top: room.top, left: isRightToLeft ? room.trailing : room.leading, bottom: room.bottom,
                                  right: isRightToLeft ? room.leading : room.trailing)
        // After this update: the sheet lays out again as soon as its insets change.
        Task { @MainActor in
            guard let sheet = sequence(first: view as UIResponder, next: \.next).lazy.compactMap({ $0 as? UIViewController }).first,
                  sheet.additionalSafeAreaInsets != insets else { return }
            UIView.animate(springDuration: 0.3, bounce: 0) {
                sheet.additionalSafeAreaInsets = insets
                sheet.view.layoutIfNeeded()
            }
        }
    }
}

private struct ListedSheetKey: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
}

extension View {
    /// Lets the screen reach both side edges of an unfolded iPhone Duo. iOS otherwise keeps a strip there for a vertical
    /// status bar and toolbar, which a screen that draws its own bars leaves empty. The status bar moves back to the top.
    /// Every presentation asks for this itself. A sheet is also listed as open, so what's behind it can clear the clock.
    @ViewBuilder
    func usesFullWidth(inSheet: Bool = true) -> some View {
        // Xcode 26 has no such API, and still builds the app.
        #if compiler(>=6.4.2)
        if #available(iOS 27.1, *) {
            if inSheet {
                toolbarVerticalBehavior(.disabled).modifier(ListedSheet())
            } else {
                toolbarVerticalBehavior(.disabled)
            }
        } else {
            self
        }
        #else
        self
        #endif
    }
}

extension View {
    /// What every sheet wears: the app's corner, and the full width.
    func sheetChrome() -> some View {
        presentationCornerRadius(34).usesFullWidth()
    }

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
