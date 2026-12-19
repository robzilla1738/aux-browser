import AuxCore
import AuxRemote
import SwiftUI

/// What sits in a dock slot: a fixed screen or a pin.
enum DockItem: Hashable {
    case screen(Screen)
    case pin(DockPin)

    var id: String {
        switch self {
        case .screen(let screen): "screen:\(screen)"
        case .pin(let pin): pin.id
        }
    }
}

/// The dock as every screen shows it, chats included: what's selected follows the screen you're on, and a tap
/// goes there, closing a chat on the way.
struct WorkspaceDock: View {
    var compact = false
    var arriving: String?
    /// Height above the dock occupied by a floating composer so the transient switch label clears it.
    var labelClearance: CGFloat = 0

    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Dock(selection: selection, arriving: arriving, compact: compact, labelClearance: labelClearance) { item in
            Haptics.tick()
            withAnimation(reduceMotion ? nil : .snappy(duration: 0.24)) {
                switch item {
                case .screen(let target): model.go(to: target)
                case .pin(.tool(let tool)): model.perform(tool)
                case .pin(.project(let id, _, let host)): model.openProject(id, host: host)
                }
            }
        }
    }

    private var selection: DockItem? {
        // Under a chat, the dock marks where the chat lives: a Mac chat in its pinned project, any other in Code.
        if compact {
            if model.agent.target == .mac,
               let project = model.agent.remoteSession?.projectID ?? (model.agent.remoteSession == nil ? model.remote.newChat.projectID : nil),
               let pin = model.dockPins.first(where: { $0.isSame(as: .project(id: project, name: "", host: model.remote.selectedHostID)) }) {
                return .pin(pin)
            }
            return .screen(.code)
        }
        return switch model.settings.screen {
        case .code: .screen(.code)
        case .browse: .screen(.browse)
        case .more: .screen(.more)
        case .project(let id):
            model.dockPins.first { pin in
                guard case .project(let pinned, _, let host) = pin else { return false }
                return pinned == id && (host == nil || host == model.remote.selectedHostID)
            }.map { .pin($0) } ?? .screen(.code)
        }
    }
}

/// The bar under every screen, in Liquid Glass: Code and Browse, then what you've pinned, then More. The screen you're on
/// sits under a lens you can tap to move or drag along the bar, as the system's tab bars do; it swells into glass while
/// it's held. Touch and hold an item for its recent chats and what you can start there, or to unpin it; switching shows
/// the item's name above it for a moment. Under a chat it's a size smaller.
struct Dock: View {
    var selection: DockItem?
    /// A pin still in flight from More: its slot waits empty until it lands.
    var arriving: String?
    var compact = false
    var labelClearance: CGFloat = 0
    var open: (DockItem) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// The item just switched to, named above it for a moment.
    @State private var named: DockItem?
    /// Where the lens is while a finger drags it, from the bar's leading edge; nil when it rests on the selection.
    @State private var dragX: CGFloat?
    /// The slot the dragged lens is over, for a tick as it crosses into each.
    @State private var hovered: Int?
    /// When the last drag let go: the item under the finger at that moment isn't also tapped.
    @State private var dragEnded = Date.distantPast

    /// The most pins the dock holds beside Code, Browse and More, bounded by the actual usable bar width
    /// (respecting the iPhone `520 pt` cap and `20 pt` horizontal margins).
    /// A window narrower than that (portrait, Split View, Slide Over) shows the first ones that fit; the rest stay
    /// pinned and in the sidebar.
    static var maxPins: Int {
        let screens = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.screen.bounds.size }
        let side = screens.map { max($0.width, $0.height) }.max() ?? 0
        return maxPins(forLongSide: side, isPad: Device.isPad)
    }

    static func maxPins(forLongSide longSide: CGFloat, isPad: Bool) -> Int {
        guard longSide > 0 else { return 5 }
        let barWidth = (isPad ? longSide : min(longSide, 520)) - 40
        return max(5, Int((barWidth - 8) / minimumSlot) - 3)
    }

    static func selectedIndex(for selection: DockItem?, in items: [DockItem]) -> Int? {
        guard let selection else { return nil }
        if let exact = items.firstIndex(of: selection) { return exact }
        if case .pin(.project) = selection { return items.firstIndex(of: .screen(.code)) }
        return nil
    }

    /// Breathing room between the switch label pill's bottom edge and the composer (or dock rim when no composer shows).
    nonisolated static let labelGap: CGFloat = 10

    /// The switch label pill's bottom-edge Y relative to the dock's top (`y = 0`).
    nonisolated static func labelBottomY(clearance: CGFloat) -> CGFloat {
        -(max(0, clearance) + labelGap)
    }

    /// Clamps the switch label's horizontal center inside `[0, containerWidth]` so edge slots never clip.
    nonisolated static func clampedLabelCenterX(target: CGFloat, pillWidth: CGFloat, containerWidth: CGFloat) -> CGFloat {
        guard containerWidth > 0 else { return target }
        let half = min(pillWidth, containerWidth) / 2
        return min(containerWidth - half, max(half, target))
    }

    private static let minimumSlot: CGFloat = 44

    private func items(width: CGFloat) -> [DockItem] {
        let fits = max(0, Int((width - 2 * inset) / Self.minimumSlot) - 3)
        return [.screen(.code), .screen(.browse)] + model.dockPins.prefix(min(Self.maxPins, fits)).map { .pin($0) } + [.screen(.more)]
    }
    private var height: CGFloat { Self.height(compact: compact) }
    static func height(compact: Bool) -> CGFloat { compact ? 44 : 54 }
    private var inset: CGFloat { 4 }

    var body: some View {
        GeometryReader { geometry in
            let items = items(width: geometry.size.width)
            let slot = min(compact ? 58 : 66, max(Self.minimumSlot, (geometry.size.width - 2 * inset) / CGFloat(items.count)))
            let selected = Self.selectedIndex(for: selection, in: items)
            let barWidth = CGFloat(items.count) * slot + 2 * inset
            let barLeading = (geometry.size.width - barWidth) / 2
            HStack(spacing: 0) {
                ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                    self.item(item, width: slot, highlighted: dragX == nil ? index == selected : index == hovered)
                        .transition(.opacity)
                }
            }
            .padding(inset)
            .background(alignment: .leading) { lens(slot: slot, selected: selected, count: items.count) }
            .workspaceGlass(in: .capsule)
            .simultaneousGesture(drag(slot: slot, count: items.count, items: items))
            .frame(maxWidth: .infinity)
            .overlay {
                DockLabelLayout(bottomY: Self.labelBottomY(clearance: labelClearance)) {
                    ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                        if named == item {
                            let targetX = barLeading + inset + (CGFloat(index) + 0.5) * slot
                            DockSwitchLabel(text: label(item))
                                .layoutValue(key: DockLabelTargetXKey.self, value: targetX)
                                .motionTransition(.opacity.combined(with: .offset(y: 4)))
                        }
                    }
                }
                .allowsHitTesting(false)
            }
        }
        .frame(height: height)
        .onChange(of: selection) { old, new in
            guard old != nil, let new, !compact else {
                named = nil
                return
            }
            withAnimation(Motion.respectingReduceMotion(.snappy(duration: 0.2), reduceMotion)) { named = new }
            Task {
                try? await Task.sleep(for: .seconds(1.1))
                if named == new { withAnimation(.easeOut(duration: 0.25)) { named = nil } }
            }
        }
        .onChange(of: compact) { _, isCompact in
            if isCompact { named = nil }
        }
    }

    /// The selection: a soft well at rest, swelling into clear glass while it's dragged.
    @ViewBuilder
    private func lens(slot: CGFloat, selected: Int?, count: Int) -> some View {
        let held = dragX != nil
        if let x = dragX ?? selected.map({ CGFloat($0) * slot }) {
            Capsule()
                .fill(palette.ink.opacity(held ? 0.04 : (palette.isDark ? 0.14 : 0.1)))
                .glassEffect(held ? .clear.interactive() : .identity, in: .capsule)
                .frame(width: slot, height: height - 2 * inset)
                .scaleEffect(held ? 1.18 : 1)
                .offset(x: inset + x)
                .animation(reduceMotion ? nil : held ? .interactiveSpring(response: 0.18, dampingFraction: 0.86) : .spring(response: 0.34, dampingFraction: 0.78), value: x)
                .animation(reduceMotion ? nil : .spring(response: 0.3, dampingFraction: 0.7), value: held)
                .allowsHitTesting(false)
        }
    }

    private func drag(slot: CGFloat, count: Int, items: [DockItem]) -> some Gesture {
        DragGesture(minimumDistance: 10, coordinateSpace: .local)
            .onChanged { value in
                let x = min(CGFloat(count - 1) * slot, max(0, value.location.x - inset - slot / 2))
                let over = min(count - 1, max(0, Int((x + slot / 2) / slot)))
                if dragX == nil { Haptics.tap() }
                dragX = x
                if over != hovered {
                    if hovered != nil { Haptics.tick() }
                    hovered = over
                }
            }
            .onEnded { _ in
                let target = hovered
                dragEnded = .now
                withAnimation(reduceMotion ? nil : .spring(response: 0.34, dampingFraction: 0.78)) {
                    dragX = nil
                    hovered = nil
                }
                if let target, items.indices.contains(target), items[target] != selection { open(items[target]) }
            }
    }

    /// A tap, unless it's the end of a drag along the bar, which has already chosen.
    private func tap(_ item: DockItem) {
        guard dragX == nil, Date.now.timeIntervalSince(dragEnded) > 0.35 else { return }
        open(item)
    }

    /// Tap opens the item; touch and hold pulls its menu up above it, the way a toolbar button's menu opens, so the
    /// icon stays in its slot rather than lifting out as a context menu's preview (which iOS shifts up off the dock
    /// to clear the screen's bottom edge, over its neighbours).
    @ViewBuilder
    private func item(_ item: DockItem, width: CGFloat, highlighted: Bool) -> some View {
        Group {
            if item == .screen(.more) {
                Button { tap(item) } label: { glyph(item, width: width, highlighted: highlighted) }
                    .buttonStyle(.plain)
            } else {
                Menu {
                    DockMenu(item: item)
                } label: {
                    glyph(item, width: width, highlighted: highlighted)
                } primaryAction: {
                    tap(item)
                }
                .menuOrder(.fixed)
                .menuStyle(.button)
                .buttonStyle(.plain)
            }
        }
        .accessibilityLabel(label(item))
        .accessibilityValue(value(item))
        .accessibilityAddTraits(selection == item ? .isSelected : [])
    }

    private func glyph(_ item: DockItem, width: CGFloat, highlighted: Bool) -> some View {
        DockGlyph(item: item, selected: highlighted)
            .scaleEffect(compact ? 0.9 : 1)
            .frame(width: 22, height: 22)
            .anchorPreference(key: GlyphLocations.self, value: .bounds) { [.dock(item.id): $0] }
            .opacity(arriving == item.id ? 0 : 1)
            .animation(nil, value: arriving == item.id)
            .foregroundStyle(highlighted ? palette.ink : palette.inkSecondary)
            .frame(width: width, height: height - 2 * inset)
            .contentShape(.rect)
            .pointerHighlight(in: .capsule)
    }

    private func label(_ item: DockItem) -> String {
        switch item {
        case .screen(.code): "Code"
        case .screen(.browse): "Browse"
        case .screen(.more): "More"
        case .screen: ""
        case .pin(let pin): pin.title
        }
    }

    private func value(_ item: DockItem) -> String {
        guard item == .screen(.code) else { return "" }
        switch model.remote.needsYouAcrossMacs.count {
        case 0: return ""
        case 1: return "1 chat needs you"
        case let count: return "\(count) chats need you"
        }
    }
}

/// What touching and holding a dock item offers: its recent chats and what you can start there, or a pin's Unpin.
private struct DockMenu: View {
    var item: DockItem
    @Environment(AppModel.self) private var model

    var body: some View {
        switch item {
        case .screen(.code):
            if model.settings.chatsOn == .phone {
                localChats
            } else {
                macChats(model.remote.needsYou + model.remote.pinned + model.remote.recent)
            }
            if model.remote.canPrepareChat {
                Button("New Chat on \(model.remote.host?.name ?? "Your Mac")", systemImage: "macbook") { newMacChat(project: nil) }
            }
            Button("New Chat on This \(Device.kind)", systemImage: Device.symbol) {
                Haptics.summon()
                model.agent.newChat(target: .phone)
                model.showChat()
            }
        case .screen(.browse):
            Button("New Tab", systemImage: "plus") { model.go(to: .browse); model.beginSearch() }
            if model.spaces.count > 1 {
                Menu("New Tab in Space", systemImage: "square.stack.3d.up") {
                    ForEach(model.menuSpaces) { space in
                        Button(space.name) { model.beginTab(in: space.id) }
                    }
                }
            }
            Button("New Private Tab", systemImage: "eye.slash") { model.beginPrivateTab() }
            if model.canReopenClosedTab {
                Button("Reopen Closed Tab", systemImage: "arrow.uturn.backward") { model.reopenClosedTab() }
            }
        case .screen:
            EmptyView()
        case .pin(.project(let id, _, let host)):
            let targetHost = host ?? model.remote.selectedHostID
            macChats(projectSessions(id: id, host: targetHost), host: targetHost)
            if canStartChat(on: targetHost) {
                Button("New Chat Here", systemImage: "square.and.pencil") { newMacChat(project: id, host: targetHost) }
            }
            if case .pin(let pin) = item { unpin(pin) }
        case .pin(let pin):
            unpin(pin)
        }
    }

    @ViewBuilder
    private var localChats: some View {
        if !model.localChats.isEmpty {
            Section {
                ForEach(model.localChats.prefix(5)) { chat in
                    Button(chat.title.isEmpty ? "New chat" : chat.title, systemImage: "bubble.left") {
                        model.agent.openLocal(chat)
                        model.showChat(chatID: chat.id)
                    }
                }
            }
        }
    }

    private func projectSessions(id: String, host: String?) -> [RemoteSession] {
        if host == nil || host == model.remote.selectedHostID {
            return (model.remote.needsYou + model.remote.pinned + model.remote.recent).filter { $0.projectID == id }
        }
        let hostChats = model.remote.sidebarChatGroups.first { $0.host.id == host }?.chats ?? []
        let filtered = hostChats.filter { $0.projectID == id }
        let needs = filtered.filter(\.needsYou)
        let rest = filtered.filter { !$0.needsYou }
        return needs + rest.filter(\.pinned) + rest.filter { !$0.pinned }
    }

    private func canStartChat(on host: String?) -> Bool {
        if let host, host != model.remote.selectedHostID {
            return model.remote.hosts.contains { $0.id == host }
        }
        return model.remote.canPrepareChat
    }

    @ViewBuilder
    private func macChats(_ sessions: [RemoteSession], host: String? = nil) -> some View {
        if !sessions.isEmpty {
            Section {
                ForEach(sessions.prefix(5)) { session in
                    Button {
                        if let host, host != model.remote.selectedHostID {
                            _ = model.remote.selectSidebarChatHost(host)
                        }
                        Task { await model.agent.openRemote(session) }
                        model.showChat(chatID: session.id)
                    } label: {
                        Label(session.displayTitle, systemImage: session.needsYou ? "hand.raised" : session.isWorking ? "circle.dotted" : "bubble.left")
                    }
                }
            }
        }
    }

    private func newMacChat(project: String?, host: String? = nil) {
        Haptics.summon()
        if let host, host != model.remote.selectedHostID, model.remote.hosts.contains(where: { $0.id == host }) {
            model.remote.selectedHostID = host
        }
        if let project { model.remote.newChat.projectID = project }
        model.agent.newChat(target: .mac)
        model.showChat()
    }

    private func unpin(_ pin: DockPin) -> some View {
        Button("Unpin from Dock", systemImage: "pin.slash", role: .destructive) {
            withAnimation(PinArrival.layout) { model.togglePin(pin) }
        }
    }
}

/// A dock slot's icon. Code, Browse and More are line glyphs that fill when selected; pins keep their colors.
struct DockGlyph: View {
    var item: DockItem
    var selected = false
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        switch item {
        case .screen(let screen):
            Image(systemName: Self.symbol(screen))
                .font(.system(size: 19, weight: selected ? .semibold : .medium))
                .overlay(alignment: .topTrailing) {
                    if screen == .code, !model.remote.needsYouAcrossMacs.isEmpty {
                        Circle()
                            .fill(RemoteTone.attention(palette.isDark))
                            .frame(width: 8, height: 8)
                            .offset(x: 5, y: -3)
                    }
                }
                .accessibilityHidden(true)
        case .pin(let pin):
            PinGlyph(pin: pin, selected: selected)
        }
    }

    static func symbol(_ screen: Screen) -> String {
        switch screen {
        case .code, .project: "chevron.left.forwardslash.chevron.right"
        case .browse: "square.on.square"
        case .more: "square.grid.2x2"
        }
    }
}

/// A pin's mark, drawn like the dock's own icons: a tool's symbol, or a project's folder.
struct PinGlyph: View {
    var pin: DockPin
    var selected = false

    var body: some View {
        switch pin {
        case .project: ProjectGlyph(size: 21, selected: selected)
        case .tool(let tool):
            Image(systemName: tool.symbol)
                .font(.system(size: 19, weight: selected ? .semibold : .medium))
                .accessibilityHidden(true)
        }
    }
}

/// A More card's mark: a tool's symbol or a project's folder on a tile of its own color, drawn like the provider
/// tiles (`GlossTile`), so the library reads at a glance. Once pinned, the dock draws the same item as a plain outline.
struct CatalogGlyph: View {
    var pin: DockPin
    /// The tile's height; its width follows.
    var size: CGFloat = 30

    var body: some View {
        GlossTile(fill: AnyShapeStyle(LinearGradient(colors: [color.top, color.bottom], startPoint: .top, endPoint: .bottom)), size: size) {
            Image(systemName: symbol)
                .font(.system(size: size * 0.5, weight: .semibold))
                .symbolVariant(.fill)
                .foregroundStyle(.white)
                .shadow(color: .black.opacity(0.16), radius: 1, y: 0.5)
        }
    }

    private var symbol: String {
        switch pin {
        case .tool(let tool): tool.symbol
        case .project: "folder"
        }
    }

    /// One clear color per tool, each a little lighter at the top and tuned so white glyphs stay crisp
    /// across both light and dark Spaces; a project's comes from its name, so it keeps it.
    private var color: (top: Color, bottom: Color) {
        func hex(_ top: UInt32, _ bottom: UInt32) -> (Color, Color) { (Color(rgb: top), Color(rgb: bottom)) }
        switch pin {
        case .tool(let tool):
            switch tool {
            case .macTabs: return hex(0x3D8BFF, 0x1D5FE0)
            case .playbooks: return hex(0x14B8A6, 0x0F766E)
            case .swarm: return hex(0x7C8CFF, 0x4F46E5)
            case .widgets: return hex(0x297CEE, 0x3847BC)
            case .routines: return hex(0xA875FF, 0x7C3AED)
            case .bookmarks: return hex(0xFF9F1C, 0xE06D00)
            case .history: return hex(0x1AB2D6, 0x0284C7)
            case .extensions: return hex(0x22C55E, 0x15803D)
            case .privateTab: return hex(0x5A5A66, 0x34343C)
            case .speak: return hex(0xFF5A7A, 0xE11D48)
            case .settings: return hex(0x9A9AA3, 0x6B6B74)
            }
        case .project(_, let name, _):
            let hue = Double(name.unicodeScalars.reduce(UInt32(7)) { ($0 &* 31) &+ $1.value } % 360) / 360
            return (Color(hue: hue, saturation: 0.62, brightness: 0.80), Color(hue: hue, saturation: 0.74, brightness: 0.62))
        }
    }
}

extension Color {
    init(rgb: UInt32) {
        self.init(red: Double((rgb >> 16) & 0xFF) / 255, green: Double((rgb >> 8) & 0xFF) / 255, blue: Double(rgb & 0xFF) / 255)
    }
}

enum GlyphLocation: Hashable {
    case card(String), dock(String)
}

struct GlyphLocations: PreferenceKey {
    static var defaultValue: [GlyphLocation: Anchor<CGRect>] { [:] }
    static func reduce(value: inout [GlyphLocation: Anchor<CGRect>], nextValue: () -> [GlyphLocation: Anchor<CGRect>]) {
        value.merge(nextValue(), uniquingKeysWith: { _, latest in latest })
    }
}

/// A pin on its way from a card in More to its new slot in the dock.
struct PinArrival: Identifiable, Equatable {
    let id = UUID()
    let pin: DockPin

    static let layout = Animation.smooth(duration: 0.38)
}

/// The pinned glyph lifts off its card, arcs down and settles into the dock.
struct PinFlight: View {
    let pin: DockPin
    let end: CGRect
    let begin: () -> Void
    let finish: () -> Void
    @State private var start: CGRect
    @State private var progress: CGFloat = 0

    init(pin: DockPin, start: CGRect, end: CGRect, begin: @escaping () -> Void, finish: @escaping () -> Void) {
        self.pin = pin
        self.end = end
        self.begin = begin
        self.finish = finish
        _start = State(initialValue: start)
    }

    var body: some View {
        FlightGlyph(pin: pin, start: start, end: end, progress: progress)
            .onAppear {
                begin()
                withAnimation(.linear(duration: 0.57), completionCriteria: .removed) {
                    progress = 1
                } completion: { finish() }
            }
            .onDisappear(perform: finish)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

private struct FlightGlyph: View, Animatable {
    let pin: DockPin
    let start: CGRect
    let end: CGRect
    var progress: CGFloat

    nonisolated var animatableData: CGFloat {
        get { progress }
        set { progress = newValue }
    }

    var body: some View {
        let t = min(1, max(0, progress))
        let travel = smoothStep((t - 0.12) / 0.88)
        let lift = pow(sin(.pi * min(1, t / 0.62)), 2)
        let size = (start.height + (end.height - start.height) * travel) * (1 + 0.26 * lift)
        // It lifts off as its colored tile and lands as the dock's outline.
        let blend = smoothStep((t - 0.71) / 0.29)
        ZStack {
            CatalogGlyph(pin: pin, size: 22).opacity(1 - blend)
            PinGlyph(pin: pin).foregroundStyle(.primary).opacity(blend)
        }
            .scaleEffect(size / 22)
            .frame(width: size, height: size)
            .shadow(color: .black.opacity(0.18 * lift), radius: 8 * lift, y: 4 * lift)
            .position(x: start.midX + (end.midX - start.midX) * travel,
                      y: start.midY + (end.midY - start.midY) * travel - 22 * lift)
    }

    private func smoothStep(_ value: CGFloat) -> CGFloat {
        let x = min(1, max(0, value))
        return x * x * (3 - 2 * x)
    }
}

private struct DockLabelTargetXKey: LayoutValueKey {
    static let defaultValue: CGFloat = 0
}

/// Places the transient switch label pill with its bottom edge at `bottomY` (above the dock and any
/// floating composer) and its horizontal center clamped inside the dock's container width.
private struct DockLabelLayout: SwiftUI.Layout {
    var bottomY: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        proposal.replacingUnspecifiedDimensions()
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for subview in subviews {
            let size = subview.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
            let centerX = Dock.clampedLabelCenterX(
                target: subview[DockLabelTargetXKey.self],
                pillWidth: size.width,
                containerWidth: bounds.width
            )
            subview.place(
                at: CGPoint(x: bounds.minX + centerX, y: bounds.minY + bottomY),
                anchor: .bottom,
                proposal: ProposedViewSize(size)
            )
        }
    }
}

/// The transient pill showing a destination's name above the dock after switching.
private struct DockSwitchLabel: View {
    var text: String
    @Environment(\.palette) private var palette

    var body: some View {
        Text(text)
            .font(AuxFont.meta)
            .foregroundStyle(palette.ink)
            .lineLimit(1)
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .frame(minHeight: 24)
            .glassEffect(.clear, in: .capsule)
    }
}
